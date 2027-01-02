import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { pruneAudit } from "../src/auditRetention.js";

const NOW = Date.UTC(2026, 10, 1);
const DAY = 86_400_000;
const CURSOR = "cursor:pruneAudit";

function seal(orgId) {
  return env.DB.prepare(
    "INSERT INTO audit_seals (org_id, hour, from_seq, to_seq, digest_sha256, sealed_at) VALUES (?1, 'fixture', 1, 1, 'fixture', 'fixture')"
  ).bind(orgId);
}

function event(orgId, ageDays, seq = 1) {
  return env.DB.prepare(
    `INSERT INTO audit_events (org_id, seq, id, created_at, action, category, severity, outcome, actor_type, body, enc)
     VALUES (?1, ?2, ?3, ?4, 'fixture', 'fixture', 'info', 'success', 'system', '{}', 1)`
  ).bind(orgId, seq, `${orgId}-${seq}`, (NOW - ageDays * DAY) / 1000);
}

function settings(orgId, days, hold = 0) {
  return env.DB.prepare(
    "INSERT INTO org_audit_settings (org_id, retention_days, legal_hold, updated_by, updated_at) VALUES (?1, ?2, ?3, 'fixture', 'fixture')"
  ).bind(orgId, days, hold);
}

function trackReads({ failPrefilter = false, beforeSettings = () => {} } = {}) {
  const settingsReads = [];
  let prefilterReads = 0;
  const db = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (sql.includes("FROM json_each(")) {
        return { bind: (...params) => ({ all: async () => {
          prefilterReads++;
          if (failPrefilter) throw new Error("prefilter read failed");
          return statement.bind(...params).all();
        } }) };
      }
      if (sql.startsWith("SELECT * FROM org_audit_settings")) {
        return { bind: (orgId) => ({ first: async () => {
          settingsReads.push(orgId);
          await beforeSettings(orgId);
          return statement.bind(orgId).first();
        } }) };
      }
      return statement;
    },
  };
  return { db, settingsReads, prefilterReads: () => prefilterReads };
}

function run(db, perRun) {
  return pruneAudit({ ...env, DB: db }, { now: NOW, perRun });
}

async function cursor() {
  return (await env.DB.prepare("SELECT value FROM kv WHERE key = ?1").bind(CURSOR).first()).value;
}

test("skips empty and recent workspaces while applying the original policy to possible matches", async () => {
  const orgs = ["boundary", "custom-long", "custom-min", "empty", "legacy-real", "legacy-short", "recent", "unsealed"];
  await env.DB.batch([
    ...orgs.map(seal),
    event("boundary", 30), settings("boundary", 30),
    event("custom-long", 220), settings("custom-long", 365),
    event("custom-min", 31), settings("custom-min", 30),
    event("legacy-real", 12), settings("legacy-real", 7.5),
    event("legacy-short", 12), settings("legacy-short", 7),
    event("recent", 2),
    event("unsealed", 220, 2),
  ]);
  const { db, settingsReads } = trackReads();
  expect(await run(db)).toEqual([
    { orgId: "custom-min", count: 1 },
    { orgId: "legacy-real", count: 1 },
    { orgId: "legacy-short", count: 1 },
  ]);
  expect(settingsReads).toEqual(["custom-long", "custom-min", "legacy-real", "legacy-short", "unsealed"]);
  const { results } = await env.DB.prepare(
    "SELECT org_id FROM audit_events WHERE action = 'fixture' ORDER BY org_id"
  ).all();
  expect(results.map(row => row.org_id)).toEqual(["boundary", "custom-long", "recent", "unsealed"]);
});

test("idle pages count toward the same cursor limit and wraparound", async () => {
  const orgs = Array.from({ length: 54 }, (_, index) => `workspace-${String(index).padStart(2, "0")}`);
  const { db, settingsReads, prefilterReads } = trackReads();
  expect(await run(db, 52)).toEqual([]);
  expect(await cursor()).toBe("");
  expect(prefilterReads()).toBe(0);
  await env.DB.batch([...orgs.map(seal), event(orgs[0], 220), event(orgs[53], 220)]);
  expect(await run(db, 52)).toEqual([{ orgId: orgs[0], count: 1 }]);
  expect(await cursor()).toBe(orgs[51]);
  expect(await run(db, 52)).toEqual([{ orgId: orgs[53], count: 1 }]);
  expect(await cursor()).toBe("");
  expect(await run(db, 52)).toEqual([]);
  expect(await cursor()).toBe(orgs[51]);
  expect(settingsReads).toEqual([orgs[0], orgs[53]]);
  expect(prefilterReads()).toBe(3);
});

test("the original settings read sees a late hold and still fails closed", async () => {
  await env.DB.batch([seal("new-hold"), seal("unreadable"), event("new-hold", 220), event("unreadable", 220)]);
  const { db, settingsReads, prefilterReads } = trackReads({
    beforeSettings: async (orgId) => {
      if (orgId === "unreadable") throw new Error("settings read failed");
      await settings(orgId, 180, 1).run();
    },
  });
  expect(await run(db)).toEqual([]);
  expect(prefilterReads()).toBe(1);
  expect(settingsReads).toEqual(["new-hold", "unreadable"]);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE org_id IN ('new-hold', 'unreadable')").first()).n).toBe(2);
});

test("a failed optional read falls back to visiting every selected workspace", async () => {
  await env.DB.batch([seal("due"), seal("idle"), event("due", 220), event("idle", 2)]);
  const { db, settingsReads, prefilterReads } = trackReads({ failPrefilter: true });
  expect(await run(db)).toEqual([{ orgId: "due", count: 1 }]);
  expect(settingsReads).toEqual(["due", "idle"]);
  expect(prefilterReads()).toBe(1);
});
