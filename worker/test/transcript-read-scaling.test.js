import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { transcriptUpTo } from "../src/channels.js";

const org = "team:transcript";
const before = "2026-01-01T00:00:00.000Z";
const cutoff = "2026-01-02T00:00:00.000Z";

function add(channel, id, {
  orgId = org, at = cutoff, parent = null, quote = null, body = id, kind = "message", deleted = null,
} = {}) {
  return env.DB.prepare(`INSERT INTO channel_messages
    (org_id, channel, id, created_at, parent_id, reply_to_id, body, kind, deleted_at, author_login)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'author')`)
    .bind(orgId, channel, id, at, parent, quote, body, kind, deleted);
}

async function addHistory(channel, count) {
  await env.DB.prepare(`WITH RECURSIVE history(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < ?4
  )
  INSERT INTO channel_messages (org_id, channel, id, created_at, body, author_login)
  SELECT ?1, ?2, ?2 || '-history-' || n, ?3, 'older history', 'author' FROM history`)
    .bind(org, channel, before, count).run();
}

async function read(channel, options) {
  let rowsRead = 0;
  const db = {
    prepare(sql) {
      return { bind: (...args) => ({ async all() {
        const result = await env.DB.prepare(sql).bind(...args).all();
        rowsRead += result.meta.rows_read;
        return result;
      } }) };
    },
  };
  const lines = await transcriptUpTo(db, org, channel, cutoff, options);
  return { lines, rowsRead };
}

test.each([false, true])("whole-channel transcripts read a bounded page (ANALYZE: %s)", async (analyze) => {
  const room = "b:small";
  const dm = "ag:large";
  const original = "x".repeat(520);
  await addHistory(room, 30);
  await addHistory(dm, 5000);
  await env.DB.batch([room, dm].flatMap(channel => [
    add(channel, `${channel}-quoted`, { at: before, body: original }),
    add(channel, `${channel}-z-earlier`, { quote: `${channel}-quoted`, body: "earlier" }),
    add(channel, `${channel}-skip`),
    add(channel, `${channel}-deleted`, { deleted: cutoff }),
    add(channel, `${channel}-joined`, { kind: "joined" }),
    add(channel, `${channel}-foreign`, { orgId: "team:other" }),
    add(channel, `${channel}-a-through`, { quote: `${channel}-quoted`, body: "through" }),
    add(channel, `${channel}-b-later`),
  ]));
  if (analyze) await env.DB.exec("ANALYZE");

  for (const channel of [room, dm]) {
    const { lines, rowsRead } = await read(channel, {
      limit: 2, throughId: `${channel}-a-through`, skip: r => r.id === `${channel}-skip`,
    });
    expect(lines).toEqual([
      `01-02 00:00 someone (replying to someone: "${original.slice(0, 120)}…"): earlier`,
      `01-02 00:00 someone (replying to someone: "${original.slice(0, 500)}…"): through`,
    ]);
    expect(rowsRead).toBeGreaterThan(0);
    expect(rowsRead).toBeLessThan(128);
  }
});

test.each([false, true])("sparse threads keep the root and bound reply reads (ANALYZE: %s)", async (analyze) => {
  const room = "b:thread";
  const root = "thread-root";
  await addHistory(room, 5000);
  await env.DB.batch([
    add(room, root, { at: before, parent: root, body: "root" }),
    add(room, "old", { parent: root }),
    add(room, "z-earlier", { parent: root, quote: root }),
    add(room, "other-thread", { parent: "other-root" }),
    add("b:other", "other-room", { parent: root }),
    add(room, "other-workspace", { parent: root, orgId: "team:other" }),
    add(room, "a-through", { parent: root, quote: root }),
    add(room, "tied-later", { parent: root }),
  ]);
  if (analyze) await env.DB.exec("ANALYZE");

  const { lines, rowsRead } = await read(room, { limit: 3, threadId: root, throughId: "a-through" });
  expect(lines).toEqual([
    "01-01 00:00 someone: root",
    '01-02 00:00 someone (replying to someone: "root"): z-earlier',
    '01-02 00:00 someone (replying to someone: "root"): a-through',
  ]);
  expect(rowsRead).toBeGreaterThan(0);
  expect(rowsRead).toBeLessThan(128);

  await env.DB.prepare("UPDATE channel_messages SET deleted_at = ?1 WHERE org_id = ?2 AND id = ?3")
    .bind(cutoff, org, root).run();
  const withoutRoot = await read(room, { limit: 2, threadId: root, throughId: "a-through" });
  expect(withoutRoot.lines).toEqual(["01-02 00:00 someone: z-earlier", "01-02 00:00 someone: a-through"]);
});
