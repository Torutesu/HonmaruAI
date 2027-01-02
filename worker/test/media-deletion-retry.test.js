import { env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { retryMediaDeletions } from "../src/files.js";

const now = Date.UTC(2026, 11, 27);
const iso = (time) => new Date(time).toISOString();
const key = (n) => `file-f_${n.toString(16).padStart(24, "0")}`;
const enqueue = (key, { org = "team:a", attempts = 0, created = now - 1000, due = now } = {}) =>
  env.DB.prepare("INSERT INTO media_deletions (key, org_id, attempts, created_at, next_at) VALUES (?, ?, ?, ?, ?)")
    .bind(key, org, attempts, iso(created), iso(due));
const queued = async () => (await env.DB.prepare(
  "SELECT key, org_id, attempts, last_error, next_at FROM media_deletions ORDER BY key",
).all()).results;
const bulkWrite = (sql) => sql.startsWith("DELETE FROM media_deletions") && sql.includes("json_each");

test("batches only the 100 oldest due keys across workspaces and leaves future rows", async () => {
  const due = Array.from({ length: 101 }, (_, n) => enqueue(key(n), {
    org: n % 2 ? "team:b" : null, due: now - 101 + n,
  }));
  await env.DB.batch([...due, enqueue(key(101), { due: now + 1 })]);
  const bucket = { delete: vi.fn((keys) => env.MEDIA.delete(keys)) };
  await env.MEDIA.put(key(0), "due");
  await env.MEDIA.put(key(1), "due");
  await env.MEDIA.put(key(100), "past the limit");
  await env.MEDIA.put(key(101), "future");
  const db = { prepare: vi.fn((sql) => env.DB.prepare(sql)) };

  expect(await retryMediaDeletions({ DB: db, MEDIA: bucket }, now)).toEqual({ deleted: 100, failed: 0 });
  expect(bucket.delete.mock.calls).toEqual([[Array.from({ length: 100 }, (_, n) => key(n))]]);
  expect(db.prepare).toHaveBeenCalledTimes(2);
  expect((await queued()).map((row) => row.key)).toEqual([key(100), key(101)]);
  expect((await env.MEDIA.list()).objects.map((object) => object.key)).toEqual([key(100), key(101)]);
});

test("keeps empty and single-key calls on the existing path", async () => {
  const bucket = { delete: vi.fn((value) => env.MEDIA.delete(value)) };
  expect(await retryMediaDeletions({ MEDIA: null }, now)).toEqual({ deleted: 0, failed: 0 });
  expect(await retryMediaDeletions({ DB: env.DB, MEDIA: bucket }, now)).toEqual({ deleted: 0, failed: 0 });
  expect(bucket.delete).not.toHaveBeenCalled();

  await enqueue(key(0)).run();
  expect(await retryMediaDeletions({ DB: env.DB, MEDIA: bucket }, now)).toEqual({ deleted: 1, failed: 0 });
  expect(bucket.delete.mock.calls).toEqual([[key(0)]]);
  expect(await queued()).toEqual([]);
});

test("keeps a sweep with a reusable temporary export key on the serial path", async () => {
  const exportKey = "org/team%3Aa/document-exports/job/hash";
  await env.DB.batch([enqueue(exportKey, { due: now - 1 }), enqueue(key(0))]);
  const bucket = { delete: vi.fn((value) => env.MEDIA.delete(value)) };

  expect(await retryMediaDeletions({ DB: env.DB, MEDIA: bucket }, now)).toEqual({ deleted: 2, failed: 0 });
  expect(bucket.delete.mock.calls).toEqual([[exportKey], [key(0)]]);
});

test("retries individual keys after partial R2 failure and backs off only the refused key", async () => {
  const error = "x".repeat(250);
  await env.DB.batch([
    enqueue(key(0), { due: now - 2 }),
    enqueue(key(1), { due: now - 1, attempts: 1 }),
    enqueue(key(2)),
  ]);
  await Promise.all([0, 1, 2].map((n) => env.MEDIA.put(key(n), "data")));
  const bucket = { delete: vi.fn(async (value) => {
    if (Array.isArray(value)) {
      await env.MEDIA.delete(value[0]);
      throw new Error("partial delete");
    }
    if (value === key(1)) throw new Error(error);
    await env.MEDIA.delete(value);
  }) };

  expect(await retryMediaDeletions({ DB: env.DB, MEDIA: bucket }, now)).toEqual({ deleted: 2, failed: 1 });
  expect(bucket.delete.mock.calls).toEqual([[[key(0), key(1), key(2)]], [key(0)], [key(1)], [key(2)]]);
  expect(await queued()).toEqual([{
    key: key(1), org_id: "team:a", attempts: 2, last_error: error.slice(0, 200), next_at: iso(now + 240_000),
  }]);
  expect((await env.MEDIA.list()).objects.map((object) => object.key)).toEqual([key(1)]);
});

test("retries both generated key types after R2 deletes them but loses the acknowledgement", async () => {
  const attachment = `org/team%3Aa/files/${key(0).slice("file-".length)}`;
  const upload = "org/team%3Aa/workspace-files/00000000-0000-4000-8000-000000000000";
  await env.DB.batch([enqueue(attachment, { due: now - 1 }), enqueue(upload)]);
  await Promise.all([attachment, upload].map((value) => env.MEDIA.put(value, "data")));
  const bucket = { delete: vi.fn(async (value) => {
    await env.MEDIA.delete(value);
    if (Array.isArray(value)) throw new Error("lost R2 acknowledgement");
  }) };

  expect(await retryMediaDeletions({ DB: env.DB, MEDIA: bucket }, now)).toEqual({ deleted: 2, failed: 0 });
  expect(bucket.delete.mock.calls).toEqual([[[attachment, upload]], [attachment], [upload]]);
  expect(await queued()).toEqual([]);
});

test.each(["before commit", "after commit"])("recovers D1 cleanup failure %s without repeating R2", async (when) => {
  await env.DB.batch([enqueue(key(0), { due: now - 1 }), enqueue(key(1))]);
  const bucket = { delete: vi.fn((keys) => env.MEDIA.delete(keys)) };
  const db = { prepare(sql) {
    const statement = env.DB.prepare(sql);
    if (!bulkWrite(sql)) return statement;
    return { bind: (...values) => ({ async run() {
      if (when === "after commit") await statement.bind(...values).run();
      throw new Error("lost D1 acknowledgement");
    } }) };
  } };

  expect(await retryMediaDeletions({ DB: db, MEDIA: bucket }, now)).toEqual({ deleted: 2, failed: 0 });
  expect(bucket.delete.mock.calls).toEqual([[[key(0), key(1)]]]);
  expect(await queued()).toEqual([]);
});

test("a failed retry preserves newer backoff set by an overlapping retry", async () => {
  await enqueue(key(0)).run();
  const next = iso(now + 480_000);
  const bucket = { async delete(value) {
    await env.DB.prepare("UPDATE media_deletions SET attempts = 3, last_error = 'newer error', next_at = ?1 WHERE key = ?2")
      .bind(next, value).run();
    throw new Error("older error");
  } };

  expect(await retryMediaDeletions({ DB: env.DB, MEDIA: bucket }, now)).toEqual({ deleted: 0, failed: 1 });
  expect(await queued()).toEqual([{
    key: key(0), org_id: "team:a", attempts: 3, last_error: "newer error", next_at: next,
  }]);
});

test("keeps a row requeued while the bulk R2 call was in flight", async () => {
  await env.DB.batch([enqueue(key(0), { due: now - 1 }), enqueue(key(1))]);
  const bucket = { async delete(value) {
    await env.MEDIA.delete(value);
    if (!Array.isArray(value)) return;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM media_deletions WHERE key = ?1").bind(key(1)),
      enqueue(key(1), { org: "team:b", created: now + 1, due: now + 1 }),
    ]);
  } };

  expect(await retryMediaDeletions({ DB: env.DB, MEDIA: bucket }, now)).toEqual({ deleted: 2, failed: 0 });
  expect(await queued()).toEqual([{
    key: key(1), org_id: "team:b", attempts: 0, last_error: null, next_at: iso(now + 1),
  }]);
});
