import { env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { queueMessagePushes } from "../src/pushes.js";

const orgId = "fixture";
const post = { id: "broadcast", kind: "message", channel: "b:room", author_login: "sender", body: "@channel Standup" };
const membersOfSize = count => Array.from({ length: count }, (_, i) => ({ login: `member-${String(i).padStart(3, "0")}` }));
const queueFor = async id => (await env.DB.prepare(
  "SELECT login, reason FROM push_queue WHERE org_id = ?1 AND message_id = ?2 ORDER BY id"
).bind(orgId, id).all()).results;

// Enforce the hosted D1 limit even when the local SQLite runtime permits more.
const limitedDb = () => ({
  prepare(sql) {
    return { bind(...values) {
      if (values.length > 100) throw new Error(`D1 statement has ${values.length} bindings (maximum 100)`);
      return env.DB.prepare(sql).bind(...values);
    } };
  },
  batch: statements => env.DB.batch(statements),
});

test.each([1, 98, 99, 1000])("queues @channel for %i recipients in roster order", async count => {
  const members = membersOfSize(count).reverse();
  expect(await queueMessagePushes({ DB: limitedDb() }, orgId, post, { members })).toBe(count);
  expect(await queueFor(post.id)).toEqual(members.map(({ login }) => ({ login, reason: "mention" })));
});

test("a large private thread respects preferences and current access", async () => {
  const members = membersOfSize(110);
  const joined = members.slice(0, -1).map(({ login }) => login).concat("departed");
  const authors = [...joined, members.at(-1).login];
  await env.DB.batch([
    env.DB.prepare("INSERT INTO businesses (org_id, slug, name, created_at, private) VALUES (?1, 'room', 'Room', 'now', 1)").bind(orgId),
    env.DB.prepare(`INSERT INTO conversation_members (org_id, channel, login, added_at)
      SELECT ?1, 'b:room', value, 'now' FROM json_each(?2)`).bind(orgId, JSON.stringify(joined)),
    env.DB.prepare(`INSERT INTO channel_messages (id, org_id, channel, author_login, body, created_at)
      VALUES ('root', ?1, 'b:room', 'sender', 'Root', 'now')`).bind(orgId),
    env.DB.prepare(`INSERT INTO channel_messages (id, org_id, channel, author_login, body, created_at, parent_id)
      SELECT value, ?1, 'b:room', value, 'Reply', 'now', 'root' FROM json_each(?2)`).bind(orgId, JSON.stringify(authors)),
    env.DB.prepare(`INSERT INTO channel_prefs (org_id, login, channel, level) VALUES
      (?1, 'member-000', 'b:room', 'mute'), (?1, 'member-001', 'b:room', 'mentions'),
      (?1, 'member-004', 'b:room', 'mute'), (?1, 'member-005', 'b:elsewhere', 'mute'),
      ('other-workspace', 'member-005', 'b:room', 'mute')`).bind(orgId),
    env.DB.prepare(`INSERT INTO channel_thread_mutes (org_id, login, message_id)
      VALUES (?1, 'member-002', 'root'), (?1, 'member-004', 'root')`).bind(orgId),
    env.DB.prepare(`INSERT INTO channel_thread_leaves (org_id, login, message_id)
      VALUES (?1, 'member-003', 'root')`).bind(orgId),
  ]);

  const penv = { DB: limitedDb() };
  const reply = { ...post, id: "new-reply", parent_id: "root", body: "@member-004 @member-003 @member-109 Follow-up" };
  const threadRecipients = members.slice(5, -1).map(({ login }) => ({ login, reason: "thread" }));
  expect(await queueMessagePushes(penv, orgId, reply, { members })).toBe(threadRecipients.length + 1);
  const [mention, ...thread] = await queueFor(reply.id);
  expect(mention).toEqual({ login: "member-004", reason: "mention" });
  expect(thread.sort((a, b) => a.login.localeCompare(b.login))).toEqual(threadRecipients);

  await env.DB.prepare(`INSERT INTO hx_room_access (org_id, channel, version, deleted_at)
    VALUES (?1, 'b:room', 1, 'now')`).bind(orgId).run();
  expect(await queueMessagePushes(penv, orgId, { ...reply, id: "after-delete" }, { members })).toBe(0);
  expect(await queueFor("after-delete")).toEqual([]);
});

test("a dropped preference read stops announcements and queue writes", async () => {
  const drop = new Error("D1 connection dropped");
  const readPrefs = vi.fn().mockRejectedValue(drop);
  const db = limitedDb();
  const DB = {
    ...db,
    prepare: sql => sql.includes("channel_prefs") ? { bind: () => ({ all: readPrefs }) } : db.prepare(sql),
  };
  const idFromName = vi.fn();
  const dm = { ...post, id: "dm", channel: "dm:member-000|sender", body: "Hello" };
  await expect(queueMessagePushes({ DB, ORG_RELAY: { idFromName } }, orgId, dm, { members: membersOfSize(1) })).rejects.toBe(drop);
  expect(readPrefs).toHaveBeenCalledTimes(1);
  expect(idFromName).not.toHaveBeenCalled();
  expect(await queueFor(dm.id)).toEqual([]);
});
