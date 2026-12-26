import { env } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import { addMembers } from "../src/access.js";
import { createSession, sessionKey, upsertBusiness, upsertMembership, upsertUser } from "../src/db.js";
import worker from "../src/index.js";
import { memberRef } from "../src/team.js";

const orgId = "personal:room-receipts";
const room = "b:room";
const at = "2026-01-01T00:00:00.000Z";
const beforeMessage = "2025-12-31T23:59:59.999Z";
const rosterQuery = /SELECT m\.user_github_id\s+AS userId/;
let token;

beforeEach(async () => {
  await upsertUser(env.DB, { githubId: "100", login: "reader", name: "Reader" });
  await upsertUser(env.DB, { githubId: "101", login: "writer", name: "Writer" });
  await upsertMembership(env.DB, orgId, "100", "member");
  await upsertMembership(env.DB, orgId, "101", "member");
  await upsertBusiness(env.DB, orgId, { name: "Room", createdBy: "101" });
  token = await createSession(env.DB, "100", "fixture");
  await env.DB.prepare(`INSERT INTO channel_messages (id, org_id, channel, author_login, body, created_at, parent_id)
    VALUES ('parent', ?1, ?2, 'writer', 'Parent message', ?3, NULL),
           ('reply', ?1, ?2, 'writer', 'Thread reply', ?3, 'parent'),
           ('other', ?1, 'b:other', 'writer', 'Other room', ?3, NULL)`).bind(orgId, room, at).run();
});

function client({ dropRoster = false, failedQuery } = {}) {
  const queries = [];
  const deliveries = [];
  const DB = {
    prepare(sql) {
      queries.push(sql);
      if (dropRoster && rosterQuery.test(sql)) {
        return { bind: () => ({ async all() {
          await new Promise((resolve) => setTimeout(resolve, 15));
          throw new Error("Fixture roster read dropped");
        } }) };
      }
      if (failedQuery && sql.includes(failedQuery)) throw new Error("Fixture database read dropped");
      return env.DB.prepare(sql);
    },
    batch: env.DB.batch.bind(env.DB),
  };
  const ORG_RELAY = {
    idFromName: (id) => id,
    get: () => ({ async fetch(_url, { body }) {
      deliveries.push(...JSON.parse(body).deliveries);
      return new Response();
    } }),
  };
  return {
    queries, deliveries,
    async post(body, action = "read") {
      const jobs = [];
      const request = new Request(`https://example.com/channels/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-session-token": token },
        body: JSON.stringify({ orgId, channel: room, at, ...body }),
      });
      const response = await worker.fetch(request, { DB, ORG_RELAY }, { waitUntil: (job) => jobs.push(job) });
      await Promise.all(jobs);
      return { status: response.status, body: await response.json() };
    },
  };
}

async function expectNoReceipts() {
  expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM channel_reads WHERE org_id = ?").bind(orgId).first()).count).toBe(0);
  expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM activity_reads WHERE org_id = ?").bind(orgId).first()).count).toBe(0);
}

test.each([2, 5000])("room receipts skip the workspace roster with %i members", async (size) => {
  if (size > 2) {
    await env.DB.prepare(`WITH RECURSIVE seed(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seed WHERE n < ?3)
      INSERT INTO memberships(org_id, user_github_id, role, created_at)
      SELECT ?1, 'fixture-' || n, 'member', ?2 FROM seed`).bind(orgId, at, size - 2).run();
  }
  const api = client({ dropRoster: size === 5000 });
  expect(await api.post({})).toEqual({ status: 200, body: { lastReadAt: at, readVersion: 1 } });
  expect(await api.post({ thread: "parent" })).toEqual({ status: 200, body: { lastReadAt: at, readVersion: 1 } });
  expect(await api.post({ messageId: "reply" }, "unread")).toEqual({
    status: 200, body: { lastReadAt: beforeMessage, readVersion: 2, thread: "parent" },
  });
  expect(await api.post({ messageId: "parent" }, "unread")).toEqual({
    status: 200, body: { lastReadAt: beforeMessage, readVersion: 2, thread: null },
  });
  expect(api.queries.filter((sql) => rosterQuery.test(sql))).toHaveLength(0);
  expect(api.deliveries.map(({ to, event }) => [to, event.name, event.value])).toEqual([
    ["reader", "reads_changed", { view: room, thread: null, lastReadAt: at, readVersion: 1 }],
    ["reader", "reads_changed", { view: room, thread: "parent", lastReadAt: at, readVersion: 1 }],
    ["reader", "reads_changed", { items: ["m:parent"] }],
    ["reader", "reads_changed", { view: room, thread: "parent", lastReadAt: beforeMessage, readVersion: 2, unread: true }],
    ["reader", "reads_changed", { view: room, thread: null, lastReadAt: beforeMessage, readVersion: 2, unread: true }],
  ]);
  expect((await env.DB.prepare("SELECT item FROM activity_reads WHERE org_id = ? AND login = 'reader'").bind(orgId).all()).results)
    .toEqual([{ item: "m:parent" }]);
});

test.each(["guest", "private", "tombstone", "removed member", "expired session"])(
  "%s still blocks receipts without moving any read position", async (state) => {
    let denial = { status: 404, body: { message: "No such channel." } };
    if (state === "guest") await upsertMembership(env.DB, orgId, "100", "guest");
    if (state === "private") {
      await env.DB.prepare("UPDATE businesses SET private = 1 WHERE org_id = ? AND slug = 'room'").bind(orgId).run();
    }
    if (state === "tombstone") {
      await env.DB.prepare("INSERT INTO hx_room_access (org_id, channel, version, deleted_at) VALUES (?, ?, 1, ?)")
        .bind(orgId, room, at).run();
    }
    if (state === "removed member") {
      await env.DB.prepare("DELETE FROM memberships WHERE org_id = ? AND user_github_id = '100'").bind(orgId).run();
      denial = { status: 403, body: { message: "not a member of this org" } };
    }
    if (state === "expired session") {
      await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE token = ?").bind(at, await sessionKey(token)).run();
      denial = { status: 401, body: { message: "Please sign in." } };
    }
    const api = client();
    expect(await api.post({ thread: "parent" })).toEqual(denial);
    expect(await api.post({ messageId: "parent" }, "unread")).toEqual(denial);
    expect(api.deliveries).toEqual([]);
    await expectNoReceipts();
  },
);

test("a guest can mark a joined room read and loses access on removal", async () => {
  await upsertMembership(env.DB, orgId, "100", "guest");
  await addMembers(env.DB, { orgId, key: room, logins: ["reader"], addedBy: "101" });
  const api = client({ dropRoster: true });
  expect((await api.post({ thread: "parent" })).status).toBe(200);
  await env.DB.prepare("DELETE FROM conversation_members WHERE org_id = ? AND channel = ? AND login = 'reader'").bind(orgId, room).run();
  expect((await api.post({ messageId: "parent" }, "unread")).status).toBe(404);
  expect((await env.DB.prepare("SELECT read_version FROM channel_reads WHERE org_id = ? AND login = 'reader'").bind(orgId).all()).results)
    .toEqual([{ read_version: 1 }]);
});

test("wrong-channel messages, deleted unread targets, and dropped room lookups cannot write receipts", async () => {
  const api = client();
  expect(await api.post({ thread: "other" })).toEqual({ status: 404, body: { message: "No such thread." } });
  await env.DB.prepare("UPDATE channel_messages SET deleted_at = ? WHERE org_id = ? AND id = 'reply'").bind(at, orgId).run();
  expect(await api.post({ messageId: "reply" }, "unread")).toEqual({ status: 404, body: { message: "No such message." } });
  for (const failedQuery of ["SELECT private, created_at FROM businesses", "SELECT 1 AS deleted FROM hx_room_access"]) {
    expect(await client({ failedQuery }).post({ thread: "parent" })).toEqual({ status: 404, body: { message: "No such channel." } });
  }
  expect(api.deliveries).toEqual([]);
  await expectNoReceipts();
});

test("DM receipts still resolve and announce the member alias", async () => {
  const api = client();
  const channel = `dm:${await memberRef(orgId, "101")}`;
  expect(await api.post({ channel })).toEqual({ status: 200, body: { lastReadAt: at, readVersion: 1 } });
  expect(api.queries.some((sql) => rosterQuery.test(sql))).toBe(true);
  expect(api.deliveries).toMatchObject([{ to: "reader", event: { name: "reads_changed", value: { view: channel } } }]);
  expect((await env.DB.prepare("SELECT channel FROM channel_reads WHERE org_id = ? AND login = 'reader'").bind(orgId).all()).results)
    .toEqual([{ channel: "dm:reader|writer" }]);
  expect((await api.post({ channel: "dm:reader|writer" })).status).toBe(404);
});
