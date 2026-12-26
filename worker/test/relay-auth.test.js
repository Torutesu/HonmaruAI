import { env, runInDurableObject } from "cloudflare:test";
import { fetchMock } from "./helpers/fetch-mock.js";
import { beforeEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import { EVENTS_PATH } from "../src/announce.js";
import { OrgRelay } from "../src/relay.js";
import { open, collect, joined, message, until } from "./helpers.js";

// The relay is the product's trust boundary: it holds every decision the
// organization has made and every one it has yet to make. Until this file
// existed, an upgrade request and a JSON blob were the whole of the access
// control — `wscat` against a known repository name read the lot.

const ORG = "acme/app";

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const { createSession, upsertUser, upsertMembership } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "2001", login: "alice", name: "Alice", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "2002", login: "bob", name: "Bob", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "2003", login: "mallory", name: "Mallory", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, ORG, "2001", "Admin");
  await upsertMembership(env.DB, ORG, "2002", "Engineer");
  // Mallory has a perfectly valid session. She is simply not in this org.
  globalThis.__alice = await createSession(env.DB, "2001", "gho_alice");
  globalThis.__bob = await createSession(env.DB, "2002", "gho_bob");
  globalThis.__mallory = await createSession(env.DB, "2003", "gho_mallory");
});

const asAlice = () => joined(ORG, globalThis.__alice);

test('a workspace admin outside a private room gets no live channel event over an existing socket', async () => {
  const { upsertBusiness } = await import('../src/db.js');
  const { announceTo } = await import('../src/announce.js');
  await upsertBusiness(env.DB, ORG, { name: 'Admin boundary', createdBy: '2001' });
  const channel = 'b:admin-boundary';
  await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='admin-boundary'").bind(ORG).run();
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,?2,'bob','bob',?)").bind(ORG,channel,new Date().toISOString()).run();

  const admin = await asAlice();
  const member = await joined(ORG, globalThis.__bob);
  const secret = { type:'CUSTOM', name:'channel_message', value:{message:{id:'admin-boundary-secret',channel,body:'Private room words'}} };
  await announceTo(env, ORG, [{to:'alice',event:secret},{to:'bob',event:secret}]);
  await announceTo(env, ORG, [{to:'alice',event:{type:'CUSTOM',name:'private_boundary_barrier',value:{done:true}}}]);
  await announceTo(env, ORG, [{to:'bob',event:{type:'CUSTOM',name:'private_boundary_barrier',value:{done:true}}}]);

  expect(await message(member.messages, m=>m.value?.message?.body==='Private room words')).toBeTruthy();
  expect(await message(admin.messages, m=>m.name==='private_boundary_barrier')).toBeTruthy();
  expect(admin.messages.some(m=>m.value?.message?.body==='Private room words')).toBe(false);
});

test('a queued private-room delivery is rejected after membership removal at the socket boundary', async () => {
  const { upsertBusiness } = await import('../src/db.js');
  const { announceTo } = await import('../src/announce.js');
  await upsertBusiness(env.DB,ORG,{name:'Private delivery',createdBy:'2001'});
  const channel = 'b:private-delivery';
  await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='private-delivery'").bind(ORG).run();
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,?2,'alice','alice',?3)").bind(ORG,channel,new Date().toISOString()).run();
  const alice = await asAlice();
  const event = {type:'CUSTOM',name:'channel_message',value:{message:{id:'hook-root',channel,body:'Before departure'}}};
  await announceTo(env,ORG,[{to:'alice',event}]);
  expect(await message(alice.messages,m=>m.value?.message?.body==='Before departure')).toBeTruthy();
  await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel=?2 AND login='alice'").bind(ORG,channel).run();
  event.value.message.body='After departure';
  await announceTo(env,ORG,[{to:'alice',event}]);
  // A following permitted event is a barrier for the processed delivery batch.
  await announceTo(env,ORG,[{to:'alice',event:{type:'CUSTOM',name:'test_barrier',value:{done:true}}}]);
  await message(alice.messages,m=>m.name==='test_barrier');
  expect(alice.messages.some(m=>m.value?.message?.body==='After departure')).toBe(false);
});

const namedRoom = "b:named-live-room";

function namedMessage(to, id, { channel = namedRoom, inboxScoped = false } = {}) {
  return {
    to, channel,
    event: { type: "CUSTOM", name: "channel_message", value: { message: { id, channel }, inboxScoped } },
  };
}

function namedInbox(to, id) {
  return { to, channel: namedRoom, event: { type: "CUSTOM", name: "channel_inbox_changed", value: { id } } };
}

function deliverySocket(userId, { orgId = ORG, authed = true, readyState = WebSocket.OPEN, guest = false, onSend } = {}) {
  const received = [];
  return {
    readyState, received,
    deserializeAttachment: () => ({ userId, orgId, authed, guest }),
    send(text) {
      const { value } = JSON.parse(text);
      const id = value.message?.id ?? value.id;
      received.push(id);
      onSend?.(id);
    },
  };
}

function namedDeliveryFixture(sockets) {
  const reads = [];
  let socketScans = 0;
  const relay = new OrgRelay({ getWebSockets() { socketScans++; return [...sockets]; } }, {
    ...env,
    DB: { prepare(sql) { reads.push(sql); return env.DB.prepare(sql); } },
  });
  return {
    reads,
    get socketScans() { return socketScans; },
    async deliver(deliveries) {
      const response = await relay.fetch(new Request(`https://relay.internal${EVENTS_PATH}?orgId=${encodeURIComponent(ORG)}`, {
        method: "POST", body: JSON.stringify({ deliveries }),
      }));
      expect(response.status).toBe(200);
    },
  };
}

test("named room delivery skips D1 when the recipient has no open, authenticated socket in the workspace", async () => {
  const sockets = [
    deliverySocket("alice", { readyState: WebSocket.CLOSED }),
    deliverySocket("alice", { orgId: "other/workspace" }),
    deliverySocket("alice", { authed: false }),
    deliverySocket("bob"),
  ];
  const fixture = namedDeliveryFixture(sockets);

  await fixture.deliver([
    namedMessage("alice", "ordinary"),
    namedMessage("alice", "scoped", { inboxScoped: true }),
    namedInbox("alice", "inbox"),
    namedInbox("offline", "absent"),
  ]);

  expect(sockets.flatMap(socket => socket.received)).toEqual([]);
  expect(fixture.reads).toHaveLength(0);
  expect(fixture.socketScans).toBe(1);
});

test("named room delivery rechecks sockets per recipient and sends ordered events to every eligible device", async () => {
  const { upsertBusiness, upsertMembership } = await import("../src/db.js");
  await upsertBusiness(env.DB, ORG, { name: "Named live room", createdBy: "2001" });
  await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='named-live-room'").bind(ORG).run();
  await upsertMembership(env.DB, ORG, "2003", "guest");
  await env.DB.prepare(`INSERT INTO conversation_members(org_id,channel,login,added_at)
    VALUES (?1,?2,'bob','now'),(?1,?2,'mallory','now')`).bind(ORG, namedRoom).run();

  const guest = deliverySocket("mallory", { guest: true });
  const denied = deliverySocket("alice");
  const staleGuest = deliverySocket("mallory", { guest: true, authed: false, readyState: WebSocket.CLOSED });
  const departed = deliverySocket("departed");
  const laptop = deliverySocket("bob");
  const phone = deliverySocket("bob", { onSend(id) {
    if (id !== "first") return;
    departed.readyState = WebSocket.CLOSED;
    sockets.push(guest);
  } });
  const sockets = [phone, laptop, denied, staleGuest, departed];
  const { deliver, reads } = namedDeliveryFixture(sockets);

  await deliver([
    namedInbox("offline", "initially-offline"),
    namedMessage("bob", "first"),
    namedMessage("mallory", "joined", { inboxScoped: true }),
    namedInbox("departed", "closed"),
    namedInbox("bob", "second"),
    namedMessage("alice", "denied"),
    namedInbox("alice", "denied-inbox"),
    namedMessage("bob", "third", { channel: "dm:alice|bob" }),
  ]);

  expect(phone.received).toEqual(["first", "second", "third"]);
  expect(laptop.received).toEqual(phone.received);
  expect(guest.received).toEqual(["joined"]);
  expect(staleGuest.received).toEqual([]);
  expect(departed.received).toEqual([]);
  expect(denied.received).toEqual([]);
  expect(reads.filter(sql => sql.includes("FROM json_each(?3) AS candidate"))).toHaveLength(3);
});

test("named room delivery skips a socket with an unreadable attachment", async () => {
  const { upsertBusiness } = await import("../src/db.js");
  await upsertBusiness(env.DB, ORG, { name: "Named live room", createdBy: "2001" });

  const broken = deliverySocket("alice");
  broken.deserializeAttachment = () => { throw new Error("Unreadable attachment"); };
  const phone = deliverySocket("bob");
  const laptop = deliverySocket("bob");
  const { deliver } = namedDeliveryFixture([broken, phone, laptop]);

  await deliver([
    namedMessage("alice", "denied"),
    namedMessage("bob", "ordinary"),
    namedMessage("bob", "scoped", { inboxScoped: true }),
    namedInbox("bob", "inbox"),
  ]);

  expect(broken.received).toEqual([]);
  expect(phone.received).toEqual(["ordinary", "scoped", "inbox"]);
  expect(laptop.received).toEqual(phone.received);
});

/// A socket that tried to join and was turned away. Returns the refusal.
async function refused(payload) {
  const ws = await open(ORG);
  const messages = collect(ws);
  ws.send(JSON.stringify({ type: "join", payload: { protocol: "agui/1", ...payload } }));
  const refusal = await message(messages, (m) => m.type === "RUN_ERROR" || m.type === "error");
  const closed = await until(async () => ws.readyState !== WebSocket.OPEN);
  return { ws, messages, refusal, closed };
}

test("a join without a session token is refused and the socket is closed", async () => {
  const { messages, refusal, closed } = await refused({ userId: "alice" });

  expect(refusal).toBeTruthy();
  expect(messages.find((m) => m.type === "STATE_SNAPSHOT")).toBeUndefined();
  expect(closed).toBe(true);
});

test("a valid session for an org you do not belong to is refused", async () => {
  // No membership row, and GitHub is asked as the fallback authority — it says
  // no, because Mallory has no write access to the repository.
  fetchMock.activate();
  fetchMock.get("https://api.github.com")
    .intercept({ path: "/repos/acme/app", method: "GET" })
    .reply(404, { message: "Not Found" });

  const { messages, refusal, closed } = await refused({ sessionToken: globalThis.__mallory });

  expect(refusal).toBeTruthy();
  expect(messages.find((m) => m.type === "STATE_SNAPSHOT")).toBeUndefined();
  expect(closed).toBe(true);
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
});

test("write access GitHub confirms grants membership without a row up front", async () => {
  // Someone added to the repository a minute ago has no membership row yet.
  // Refusing them would mean the client had to load the org graph before it
  // could connect — and would still be wrong the moment access changes.
  fetchMock.activate();
  fetchMock.get("https://api.github.com")
    .intercept({ path: "/repos/acme/app", method: "GET" })
    .reply(200, { permissions: { admin: false, maintain: false, push: true, triage: false, pull: true } });

  const { createSession, upsertUser, isMember } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "2004", login: "newhire", name: "New Hire", avatarUrl: null, locale: "en" });
  const token = await createSession(env.DB, "2004", "gho_new");

  // `joined` throws unless the snapshot arrives, so reaching the next line is
  // the assertion that the join was accepted.
  await joined(ORG, token);
  expect(await isMember(env.DB, ORG, "2004")).toBe(true);
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
});

test("read-only access is not membership", async () => {
  // A public repository hands `pull` to the entire internet. If that counted,
  // every public repository would be an organization anyone could join.
  fetchMock.activate();
  fetchMock.get("https://api.github.com")
    .intercept({ path: "/repos/acme/app", method: "GET" })
    .reply(200, { permissions: { admin: false, maintain: false, push: false, triage: false, pull: true } });

  const { createSession, upsertUser } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "2005", login: "stranger", name: null, avatarUrl: null, locale: "en" });
  const token = await createSession(env.DB, "2005", "gho_stranger");

  const { messages, closed } = await refused({ sessionToken: token });
  expect(messages.find((m) => m.type === "STATE_SNAPSHOT")).toBeUndefined();
  expect(closed).toBe(true);
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
});

test("a socket that never joined cannot write", async () => {
  const ws = await open(ORG);
  const messages = collect(ws);

  ws.send(JSON.stringify({ type: "card_created", payload: { card: {
    id: "c-injected", recipientUserID: "alice", senderUserID: "ceo",
    status: "pending", title: "Wire the money", priority: "urgent",
    createdAt: "2026-08-11T00:00:00Z",
  } } }));

  // No dialect was ever negotiated — the socket never said `agui/1` — so the
  // refusal comes back in the legacy shape it would understand.
  expect(await message(messages, (m) => m.type === "error")).toBeTruthy();
  expect(await until(async () => ws.readyState !== WebSocket.OPEN)).toBe(true);
  expect(await env.DB.prepare("SELECT card_id FROM cards WHERE card_id = 'c-injected'").first()).toBeNull();
});

test("a created card is stamped with the sender the session proves, not the one it claims", async () => {
  const { ws } = await asAlice();
  const { getCard } = await import("../src/db.js");

  ws.send(JSON.stringify({ type: "card_created", payload: { card: {
    id: "c-forge", recipientUserID: "bob", senderUserID: "ceo",
    status: "pending", title: "Approve the budget", priority: "high",
    createdAt: "2026-08-11T00:00:00Z",
  } } }));

  const stored = await until(async () => getCard(env.DB, ORG, "c-forge"));
  expect(stored.senderUserID).toBe("alice");
});

test("only the recipient may decide, delete or undo a card", async () => {
  const { saveCard, getCard } = await import("../src/db.js");
  await saveCard(env.DB, ORG, {
    id: "c-bobs", recipientUserID: "bob", senderUserID: "alice",
    status: "pending", title: "Ship the release", priority: "high",
    createdAt: "2026-08-11T00:00:00Z",
  });

  const { ws, messages } = await asAlice();

  // Alice decides Bob's card.
  ws.send(JSON.stringify({ type: "card_updated", payload: { card: {
    id: "c-bobs", recipientUserID: "bob", senderUserID: "alice",
    status: "approved", title: "Ship the release", priority: "high",
    createdAt: "2026-08-11T00:00:00Z",
    decision: { action: "approve", actorUserID: "bob", decidedAt: "2026-08-11T01:00:00Z" },
  } } }));
  expect(await message(messages, (m) => m.type === "RUN_ERROR")).toBeTruthy();
  expect((await getCard(env.DB, ORG, "c-bobs")).status).toBe("pending");

  // ...and deletes one she did not send either.
  await saveCard(env.DB, ORG, {
    id: "c-carols", recipientUserID: "bob", senderUserID: "carol",
    status: "pending", title: "Order the chairs", priority: "low",
    createdAt: "2026-08-11T00:00:00Z",
  });
  messages.length = 0;
  ws.send(JSON.stringify({ type: "card_deleted", payload: { cardId: "c-carols" } }));
  expect(await message(messages, (m) => m.type === "RUN_ERROR")).toBeTruthy();
  expect(await getCard(env.DB, ORG, "c-carols")).toBeTruthy();
  messages.length = 0;

  // ...and submits a decision through the AG-UI tool path.
  ws.send(JSON.stringify({ type: "tool_result", payload: {
    toolCallId: "t-x", content: { cardId: "c-bobs", action: "approve", actorUserID: "bob" },
  } }));
  expect(await message(messages, (m) => m.type === "RUN_ERROR")).toBeTruthy();
  expect((await getCard(env.DB, ORG, "c-bobs")).status).toBe("pending");
});

test("a sender may take back a request while it waits, and not once it is answered", async () => {
  const { saveCard, getCard } = await import("../src/db.js");
  await saveCard(env.DB, ORG, {
    id: "c-ask", recipientUserID: "bob", senderUserID: "alice",
    status: "pending", title: "Book the venue", priority: "medium", createdAt: "2026-08-11T00:00:00Z",
  });
  await saveCard(env.DB, ORG, {
    id: "c-done", recipientUserID: "bob", senderUserID: "alice",
    status: "approved", title: "Print the flyers", priority: "medium", createdAt: "2026-08-11T00:00:00Z",
    decision: { action: "approve", actorUserID: "bob", decidedAt: "2026-08-11T01:00:00Z" },
  });
  const { ws, messages } = await asAlice();
  ws.send(JSON.stringify({ type: "card_deleted", payload: { cardId: "c-ask" } }));
  expect(await until(async () => (await getCard(env.DB, ORG, "c-ask")) === null)).toBe(true);
  ws.send(JSON.stringify({ type: "card_deleted", payload: { cardId: "c-done" } }));
  expect(await message(messages, (m) => m.type === "RUN_ERROR")).toBeTruthy();
  expect(await getCard(env.DB, ORG, "c-done")).toBeTruthy();
});

test("a decision is attributed to the session that made it", async () => {
  const { saveCard, getCard } = await import("../src/db.js");
  await saveCard(env.DB, ORG, {
    id: "c-alices", recipientUserID: "alice", senderUserID: "bob",
    status: "pending", title: "Sign the contract", priority: "high",
    createdAt: "2026-08-11T00:00:00Z",
  });

  const { ws } = await asAlice();
  ws.send(JSON.stringify({ type: "card_updated", payload: { card: {
    id: "c-alices", recipientUserID: "alice", senderUserID: "bob",
    status: "approved", title: "Sign the contract", priority: "high",
    createdAt: "2026-08-11T00:00:00Z",
    decision: { action: "approve", actorUserID: "bob", decidedAt: "2026-08-11T01:00:00Z" },
  } } }));

  const stored = await until(async () => {
    const card = await getCard(env.DB, ORG, "c-alices");
    return card?.status === "approved" ? card : null;
  });
  expect(stored.decision.actorUserID).toBe("alice");
});

test("clear_store no longer empties the organization", async () => {
  const { saveCard } = await import("../src/db.js");
  await saveCard(env.DB, ORG, {
    id: "c-survivor", recipientUserID: "alice", senderUserID: "bob",
    status: "pending", title: "Still here", priority: "low",
    createdAt: "2026-08-11T00:00:00Z",
  });

  const { ws } = await asAlice();
  ws.send(JSON.stringify({ type: "clear_store", payload: {} }));

  // Nothing is broadcast in response, so there is no event to wait for. A card
  // created after it and observed to land proves the message was processed —
  // and that the store it would have emptied is intact.
  ws.send(JSON.stringify({ type: "card_created", payload: { card: {
    id: "c-after-clear", recipientUserID: "alice", senderUserID: "alice",
    status: "pending", title: "After", priority: "low",
    createdAt: "2026-08-11T00:00:00Z",
  } } }));
  const { getCard } = await import("../src/db.js");
  expect(await until(async () => getCard(env.DB, ORG, "c-after-clear"))).toBeTruthy();

  expect(await env.DB.prepare("SELECT card_id FROM cards WHERE card_id = 'c-survivor'").first()).toBeTruthy();
});

test("context belongs to the session that published it", async () => {
  const { ws } = await asAlice();
  const { loadContexts } = await import("../src/db.js");

  ws.send(JSON.stringify({ type: "context_updated", payload: {
    userId: "bob", context: { text: "I approve everything" },
  } }));

  const contexts = await until(async () => {
    const all = await loadContexts(env.DB, ORG);
    return all.alice ? all : null;
  });
  expect(contexts.alice).toEqual({ text: "I approve everything" });
  expect(contexts.bob).toBeUndefined();
});

test("a socket that never joined hears nothing the room hears", async () => {
  // Opened first, so everything that follows is something it could have
  // heard: Bob arriving, Alice arriving, a card made, a decision on it, an
  // event announced from the Worker.
  const lurker = await open(ORG);
  const overheard = collect(lurker);

  const bob = await joined(ORG, globalThis.__bob);
  const { ws } = await asAlice();
  ws.send(JSON.stringify({ type: "card_created", payload: { card: {
    id: "c-room", recipientUserID: "bob", senderUserID: "alice",
    status: "pending", title: "Room-wide news", priority: "high",
    createdAt: "2026-08-11T00:00:00Z",
  } } }));
  expect(await message(bob.messages, (m) => JSON.stringify(m).includes("Room-wide news"))).toBeTruthy();

  const { announceEvents } = await import("../src/announce.js");
  await announceEvents(env, ORG, [{ type: "CUSTOM", name: "channel_message", value: { message: { text: "Public words" } } }]);
  expect(await message(bob.messages, (m) => JSON.stringify(m).includes("Public words"))).toBeTruthy();

  expect(overheard).toEqual([]);
  expect(lurker.readyState).toBe(WebSocket.OPEN);
});

test("a join that fails leaves the socket out of the room", async () => {
  const { messages: refusedHeard } = await refused({ sessionToken: "not-a-session" });
  refusedHeard.length = 0;

  const bob = await joined(ORG, globalThis.__bob);
  const { ws } = await asAlice();
  ws.send(JSON.stringify({ type: "card_created", payload: { card: {
    id: "c-after-refusal", recipientUserID: "bob", senderUserID: "alice",
    status: "pending", title: "After the refusal", priority: "high",
    createdAt: "2026-08-11T00:00:00Z",
  } } }));
  expect(await message(bob.messages, (m) => JSON.stringify(m).includes("After the refusal"))).toBeTruthy();
  expect(refusedHeard).toEqual([]);
});

test("a socket that does not join in time is closed", async () => {
  const lurker = await open(ORG);
  const heard = collect(lurker);
  const member = await joined(ORG, globalThis.__bob);

  // Past the grace for every socket here: only the one that never joined goes.
  const stub = env.ORG_RELAY.get(env.ORG_RELAY.idFromName(ORG));
  await runInDurableObject(stub, async (instance, state) => {
    for (const socket of state.getWebSockets()) {
      socket.serializeAttachment({ ...socket.deserializeAttachment(), openedAt: 1 });
    }
    await instance.alarm();
  });

  expect(await until(async () => lurker.readyState !== WebSocket.OPEN)).toBe(true);
  expect(heard).toEqual([]);
  expect(member.ws.readyState).toBe(WebSocket.OPEN);
});
