import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import worker from "../src/index.js";
import { announceTo, EVENTS_PATH } from "../src/announce.js";
import { broadcastStored, broadcastWithParent } from "../src/channelRoutes.js";
import { postMessage } from "../src/channels.js";
import { createSession, upsertBusiness, upsertMembership, upsertUser } from "../src/db.js";
import { OrgRelay } from "../src/relay.js";
import { listMembers } from "../src/team.js";
import { joined, message } from "./helpers.js";

test("only affected readers get an inbox update, and its thread can be read on its own", async () => {
  const orgId = "personal:reply-inbox";
  const channel = "b:cafe";
  const tokens = {};
  for (const login of ["alice", "bob", "carl", "dana", "eve"]) {
    await upsertUser(env.DB, { githubId: login, login, name: login, locale: "en" });
    await upsertMembership(env.DB, orgId, login, login === "alice" ? "admin" : "member");
    tokens[login] = await createSession(env.DB, login, "fixture-token");
  }
  await upsertBusiness(env.DB, orgId, { name: "Cafe", createdBy: "alice" });
  await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='cafe'").bind(orgId).run();
  for (const login of ["alice", "bob", "carl", "dana"]) {
    await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES (?1,?2,?3,?4)")
      .bind(orgId, channel, login, new Date().toISOString()).run();
  }
  await env.DB.prepare("UPDATE users SET notify_keywords=?1 WHERE login IN ('dana','eve')").bind('["roaster"]').run();
  const clients = {};
  for (const login of Object.keys(tokens)) clients[login] = await joined(orgId, tokens[login]);
  const say = async (authorLogin, body, parentId = null) =>
    (await postMessage(env.DB, { orgId, key: channel, authorLogin, body, parentId })).row;
  const parent = await say("alice", "Monday?");
  const other = await say("alice", "Another thread");
  await say("bob", "Another reply", other.id);
  const reply = await say("bob", "Roaster arrives Monday", parent.id);
  await env.DB.prepare("INSERT INTO channel_thread_mutes(org_id,login,message_id) VALUES (?1,'alice',?2)").bind(orgId, parent.id).run();
  let replyFaceReads = 0;
  const db = {
    prepare(sql) {
      if (sql.includes("WITH replies AS MATERIALIZED")) replyFaceReads++;
      return env.DB.prepare(sql);
    },
    batch: (statements) => env.DB.batch(statements),
  };
  await broadcastStored({ ...env, DB: db }, orgId, channel, reply, { liveOnly: true });
  expect(replyFaceReads).toBe(2); // One for the reply and one for the parent across the audience.
  await announceTo(env, orgId, Object.keys(tokens).map(to => ({ to, event: { type: "CUSTOM", name: "barrier" } })));
  for (const client of Object.values(clients)) expect(await message(client.messages, event => event.name === "barrier")).toBeTruthy();

  for (const login of ["alice", "bob", "dana"]) {
    expect(clients[login].messages.filter(event => event.name === "channel_inbox_changed").map(event => event.value))
      .toEqual([{ orgId, channel, parentId: parent.id }]);
  }
  expect(clients.carl.messages.some(event => event.name === "channel_inbox_changed")).toBe(false);
  expect(clients.carl.messages.find(event => event.value?.message?.id === reply.id)?.value)
    .toMatchObject({ inboxScoped: true, message: { id: reply.id, parentId: parent.id, body: reply.body } });
  expect(clients.eve.messages.some(event => event.name === "channel_inbox_changed" || event.value?.message?.id === reply.id)).toBe(false);

  const read = (login) => worker.fetch(new Request(
    `https://example.com/channels/inbox-thread?${new URLSearchParams({ orgId, channel, parentId: parent.id })}`,
    { headers: { "x-session-token": tokens[login] } },
  ), env, { waitUntil() {} });
  expect(await (await read("alice")).json()).toMatchObject({
    thread: { parent: { id: parent.id }, replies: [{ id: reply.id }], unread: true },
    items: [{ message: { id: reply.id }, type: "reply" }],
  });
  expect(await (await read("dana")).json()).toMatchObject({ thread: null, items: [{ message: { id: reply.id }, type: "keyword" }] });
  expect((await read("eve")).status).toBe(404);

  const stale = { key: channel, kind: "business", logins: ["alice", "bob", "carl", "dana"] };
  const memberList = await listMembers(env.DB, orgId, null);
  await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel=?2 AND login='dana'").bind(orgId, channel).run();
  const later = await say("bob", "Another roaster", parent.id);
  clients.dana.messages.length = 0;
  await broadcastWithParent(env, orgId, stale, later, memberList);
  await announceTo(env, orgId, [{ to: "dana", event: { type: "CUSTOM", name: "removed_barrier" } }]);
  expect(await message(clients.dana.messages, event => event.name === "removed_barrier")).toBeTruthy();
  expect(clients.dana.messages.some(event => event.name === "channel_inbox_changed" || event.name === "channel_message")).toBe(false);

  await env.DB.prepare("UPDATE channel_messages SET deleted_at=?1,body='' WHERE org_id=?2 AND id=?3")
    .bind(new Date().toISOString(), orgId, reply.id).run();
  expect(await (await read("alice")).json()).toMatchObject({
    thread: { parent: { id: parent.id }, replies: [{ id: later.id }], replyCount: 1 },
    items: [{ message: { id: later.id } }],
  });
});

test.each(["channel_message", "channel_inbox_changed"])("%s rechecks private-room access during delivery", async name => {
  const orgId = "personal:reply-inbox-race";
  const channel = "b:cafe";
  await upsertBusiness(env.DB, orgId, { name: "Cafe", createdBy: "alice" });
  await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='cafe'").bind(orgId).run();
  const heard = { alice: [], bob: [] };
  const sockets = [];
  for (const login of Object.keys(heard)) {
    await upsertUser(env.DB, { githubId: login, login, name: login, locale: "en" });
    await upsertMembership(env.DB, orgId, login, "member");
    await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES (?1,?2,?3,?4)")
      .bind(orgId, channel, login, new Date().toISOString()).run();
    sockets.push({
      deserializeAttachment: () => ({ orgId, authed: true, userId: login }),
      send: text => heard[login].push(JSON.parse(text)),
    });
  }
  let revoked = false;
  const db = {
    prepare(sql) {
      return {
        bind(...bindings) {
          const statement = env.DB.prepare(sql).bind(...bindings);
          const beforeRead = async () => {
            if (revoked || !heard.alice.length) return;
            // Alice has heard the event. Bob loses room access but stays in the workspace.
            await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel=?2 AND login='bob'")
              .bind(orgId, channel).run();
            revoked = true;
          };
          return {
            async first() { await beforeRead(); return statement.first(); },
            async all() { await beforeRead(); return statement.all(); },
          };
        },
      };
    },
  };
  const relay = new OrgRelay({ getWebSockets: () => sockets }, { ...env, DB: db });
  const value = name === "channel_message"
    ? { inboxScoped: true, message: { id: "reply", parentId: "root", channel, body: "For the room" } }
    : { orgId, channel, parentId: "root" };
  const event = { type: "CUSTOM", name, value };
  const response = await relay.fetch(new Request(`https://relay.internal${EVENTS_PATH}?orgId=${orgId}`, {
    method: "POST",
    body: JSON.stringify({ deliveries: Object.keys(heard).map(to => ({ to, channel, event })) }),
  }));
  expect(response.ok).toBe(true);
  expect(revoked).toBe(true);
  expect(heard.alice).toEqual([event]);
  expect(heard.bob).toEqual([]);
});
