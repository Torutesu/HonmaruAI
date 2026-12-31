import { env } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import { recipientsOf } from "../src/pushes.js";
import { translateMessages, sourceHash } from "../src/translate.js";
import { readThreadsSeenInActivity } from "../src/channels.js";
import { retainMemberships } from "../src/db.js";

// D1 refuses a statement with more than 100 bound values; the SQLite these
// tests run on allows far more, so a list bound one value per item passed
// here and failed in production once a workspace grew past it. `limited`
// is the database as D1 is.

function limited(db) {
  const wrap = (statement) => new Proxy(statement, {
    get(target, prop) {
      if (prop === "bind") {
        return (...args) => {
          if (args.length > 100) throw new Error("D1_ERROR: too many SQL variables");
          return wrap(target.bind(...args));
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql) => wrap(target.prepare(sql));
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const ORG = "team:big";
const people = Array.from({ length: 130 }, (_, i) => `u${i}`);

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
});

test("a message to a group of 130 finds its 129 recipients", async () => {
  await env.DB.batch(people.map((login) => env.DB.prepare(
    "INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, 'g:all', ?2, '2026-01-01')"
  ).bind(ORG, login)));
  const members = people.map((login) => ({ login, ref: login, name: login, aliases: [] }));
  const row = { id: "m1", kind: "message", channel: "g:all", author_login: "u0", body: "Lunch is here" };
  const out = await recipientsOf(limited(env.DB), ORG, row, members);
  expect(out.length).toBe(129);
});

test("130 conversation previews are read from the translation cache, not sent to the model again", async () => {
  const rows = people.map((p, i) => ({ id: `msg${i}`, body: `今日の会議は${i}時からです。よろしくお願いします。` }));
  await env.DB.batch(rows.map((r) => env.DB.prepare(
    "INSERT INTO message_translations (org_id, message_id, locale, source_hash, body, created_at) VALUES (?1, ?2, 'en', ?3, 'Translated', '2026-01-01')"
  ).bind(ORG, r.id, sourceHash(r.body))));
  const out = await translateMessages(limited(env.DB), ORG, rows, { locale: "en", provider: null });
  expect(Object.keys(out.byId).length).toBe(130);
  expect(out.failed).toEqual({});
});

test("marking 120 threads read from Activity is one statement D1 accepts", async () => {
  const keys = Array.from({ length: 120 }, (_, i) => `m:reply${i}`);
  await expect(readThreadsSeenInActivity(limited(env.DB), ORG, "u0", keys)).resolves.toEqual([]);
});

test("a GitHub organization of 130 collaborators is still pruned", async () => {
  const { upsertMembership } = await import("../src/db.js");
  const keep = Array.from({ length: 130 }, (_, i) => String(1000 + i));
  for (const id of [...keep.slice(0, 3), "999"]) await upsertMembership(env.DB, "acme/web", id, "member");
  const out = await retainMemberships(limited(env.DB), "acme/web", keep);
  expect(out.removed).toBe(1);
});

// The planner's choice, pinned: the sidebar and Activity read an index, not
// every message the workspace has ever had; the gateway sweep likewise.
test("the sidebar, Activity and the gateway sweep each read an index", async () => {
  // The sidebar's index is built by migrations.sql (it names columns added there).
  const migrations = (await import("../migrations.sql?raw")).default;
  await env.DB.exec(migrations.split("\n").find((line) => line.includes("idx_channel_messages_latest ON")));
  const plan = async (sql, ...args) => (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...args).all()).results.map((r) => r.detail).join(" | ");
  const sidebar = await plan(`SELECT channel, MAX(created_at) AS at FROM channel_messages
    WHERE org_id = ?1 AND deleted_at IS NULL AND (parent_id IS NULL OR also_channel = 1) AND kind != 'joined' GROUP BY channel`, ORG);
  expect(sidebar).toContain("COVERING INDEX idx_channel_messages_latest");
  const recent = await plan("SELECT id FROM channel_messages m WHERE m.org_id = ?1 AND m.created_at >= ?2 ORDER BY m.created_at DESC LIMIT 500", ORG, "2026-01-01");
  expect(recent).toContain("idx_channel_messages_org_created");
  expect(recent).not.toContain("TEMP B-TREE");
  const sweep = await plan("SELECT id FROM hx_gateway_jobs WHERE (status = 'running' AND lease_until <= ?1) OR (status = 'queued' AND created_at < ?1)", 0);
  expect(sweep).toContain("hx_gateway_jobs_status");
});
