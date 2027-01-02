import { env } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import { joined, message, until } from "./helpers.js";
import { handleJamMessage, jamState, iceServers, leaveJam, transcriptMessage } from "../src/jam.js";
import { OrgRelay } from "../src/relay.js";
import { createSession, removeBusiness, upsertMembership, upsertUser } from "../src/db.js";

// A Jam: the relay introduces the browsers in it and passes their offers,
// answers and candidates between them; everyone who can see the channel is
// told who is talking; the channel hears when it starts and ends.

const ORG = "jam-team";
const custom = (name, pred = () => true) => (m) => m.type === "CUSTOM" && m.name === name && pred(m.value);

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await env.DB.exec("DELETE FROM channel_messages;");
  await upsertUser(env.DB, { githubId: "2001", login: "toru", name: "Toru", avatarUrl: null, locale: "ja" });
  await upsertUser(env.DB, { githubId: "2002", login: "mika", name: "Mika", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "2003", login: "kenji", name: "Kenji", avatarUrl: null, locale: "en" });
  for (const id of ["2001", "2002", "2003"]) await upsertMembership(env.DB, ORG, id, "member");
  globalThis.__jamT = await createSession(env.DB, "2001", "gho_1");
  globalThis.__jamM = await createSession(env.DB, "2002", "gho_2");
  globalThis.__jamK = await createSession(env.DB, "2003", "gho_3");
});

test.each(["public with guests", "private", "deleted"])("named Jam delivery in a %s room scans sockets at most once for delivery", async (room) => {
  const channel = "b:audience";
  const since = new Date().toISOString();
  const isPrivate = room !== "public with guests";
  await env.DB.prepare("INSERT INTO businesses (org_id, slug, name, private, created_at) VALUES (?, 'audience', 'Audience', ?, ?)")
    .bind(ORG, Number(isPrivate), since).run();
  await upsertMembership(env.DB, ORG, "2002", "guest");
  await upsertUser(env.DB, { githubId: "2004", login: "guest", name: "Guest" });
  await upsertMembership(env.DB, ORG, "2004", "guest");
  for (const login of ["toru", "mika"]) {
    await env.DB.prepare("INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES (?, ?, ?, ?)")
      .bind(ORG, channel, login, since).run();
  }
  const deleted = room === "deleted";
  if (deleted) expect(await removeBusiness(env.DB, ORG, "audience", { actorId: "2001", createdAt: since, wasPrivate: true })).toBeTruthy();

  function socket(userId, extra = {}, readyState = 1) {
    let attachment = { orgId: ORG, userId, authed: true, ...extra };
    const events = [];
    return {
      events, readyState,
      deserializeAttachment: () => structuredClone(attachment),
      serializeAttachment: (value) => { attachment = structuredClone(value); },
      send: (text) => events.push(JSON.parse(text)),
    };
  }
  const actor = socket("toru", { githubId: "2001", jam: { key: channel, peerId: "host", since } });
  const actorOtherDevice = socket("toru");
  const invited = socket("mika", { guest: true, jam: { key: channel, peerId: "guest", since } });
  const dropped = socket("mika", { guest: true });
  dropped.send = () => { throw new Error("socket closed during delivery"); };
  const invitedOtherDevice = socket("mika", { guest: true });
  const member = socket("kenji");
  const denied = [socket("guest", { guest: true }), socket("mika", { authed: false }),
    socket("mika", { orgId: "other-workspace" }), socket("mika", { guest: true }, 3), socket("stale-login")];
  const recipients = [actor, actorOtherDevice, invited, invitedOtherDevice, ...(isPrivate ? [] : [member])];
  const sockets = [actor, actorOtherDevice, invited, dropped, invitedOtherDevice, member, ...denied];
  let scans = 0;
  const relay = new OrgRelay({ storage: { get: async () => null }, getWebSockets: () => { scans++; return sockets; } }, env);
  for (const [type, payload, name, peerScans] of [
    ["jam_react", { emoji: "👏" }, "jam_reaction", 0],
    ["jam_transcript", { text: "Hello" }, "jam_transcript", 0],
    ["jam_mute", { muted: true }, "jam_state", 1],
  ]) {
    scans = 0;
    for (const ws of sockets) ws.events.length = 0;
    await handleJamMessage(relay, actor, actor.deserializeAttachment(), type, payload);
    for (const ws of sockets) {
      const expected = !deleted && recipients.includes(ws) ? [{ name, value: { channel } }] : [];
      expect(ws.events).toMatchObject(expected);
    }
    expect.soft(scans).toBe(peerScans + Number(!deleted));
  }

  if (!deleted) {
    for (const ws of sockets) ws.events.length = 0;
    await leaveJam(relay, actor, actor.deserializeAttachment());
    for (const ws of recipients) {
      expect(ws.events).toMatchObject([{ name: "jam_state", value: { channel, participants: [{ peerId: "guest" }] } }]);
    }
    for (const ws of denied) expect(ws.events).toEqual([]);
  }
});

test("two people in a Jam are introduced, pass signals, and the channel hears it start and end", async () => {
  const toru = await joined(ORG, globalThis.__jamT);
  const mika = await joined(ORG, globalThis.__jamM);
  const kenji = await joined(ORG, globalThis.__jamK);

  toru.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "b:general", mode: "full" } }));
  const first = await message(toru.messages, custom("jam_joined"));
  expect(first.value).toMatchObject({ channel: "b:general", peers: [], mode: "full" });
  expect(first.value.iceServers[0].urls).toContain("stun:stun.cloudflare.com:3478");

  // Everyone who can see the channel is told, and the channel hears it.
  const seen = await message(kenji.messages, custom("jam_state", (v) => v.active && v.participants.length === 1));
  expect(seen.value).toMatchObject({ channel: "b:general", mode: "full", recorderPeerId: first.value.peerId });
  expect(seen.value.participants[0]).toMatchObject({ name: "Toru", muted: false });
  const started = await message(kenji.messages, custom("channel_message", (v) => v.message?.kind === "ai"));
  // In the language of whoever started it.
  expect(started.value.message.body).toBe("ToruさんがJamを始めました。");

  mika.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "b:general", mode: "off", muted: true } }));
  const second = await message(mika.messages, custom("jam_joined"));
  // The Jam keeps the mode it started with; the newcomer calls those in it.
  expect(second.value).toMatchObject({ peers: [first.value.peerId], mode: "full" });

  mika.ws.send(JSON.stringify({ type: "jam_signal", payload: { to: first.value.peerId, data: { sdp: { type: "offer", sdp: "v=0" } } } }));
  const offer = await message(toru.messages, custom("jam_signal"));
  expect(offer.value).toEqual({ from: second.value.peerId, data: { sdp: { type: "offer", sdp: "v=0" } } });
  // Nobody else hears a signal meant for one.
  expect(kenji.messages.some(custom("jam_signal"))).toBe(false);

  const two = await message(kenji.messages, custom("jam_state", (v) => v.participants.length === 2));
  expect(two.value.participants.map((p) => [p.name, p.muted])).toEqual([["Toru", false], ["Mika", true]]);

  mika.ws.send(JSON.stringify({ type: "jam_mute", payload: { muted: false } }));
  await message(kenji.messages, custom("jam_state", (v) => v.participants.length === 2 && !v.participants[1].muted));

  // Toru leaves; Mika — now the earliest — records from here.
  toru.ws.send(JSON.stringify({ type: "jam_leave", payload: {} }));
  const left = await message(kenji.messages, custom("jam_state", (v) => v.participants.length === 1 && v.participants[0].name === "Mika"));
  expect(left.value.recorderPeerId).toBe(second.value.peerId);

  // The last one out — by closing the tab — ends it.
  mika.ws.close(1000, "bye");
  const ended = await message(kenji.messages, custom("jam_state", (v) => !v.active));
  expect(ended.value.participants).toEqual([]);
  const said = await until(async () => env.DB.prepare(
    "SELECT body FROM channel_messages WHERE org_id = ?1 AND channel = 'b:general' AND body LIKE 'Jam%'"
  ).bind(ORG).first());
  expect(said.body).toMatch(/^Jam ended · \d+ min · Toru, Mika$/);
});

test('concurrent authorized Jam joins are serialized and both participants are introduced',async()=>{
  const toru=await joined(ORG,globalThis.__jamT),mika=await joined(ORG,globalThis.__jamM);
  toru.ws.send(JSON.stringify({type:'jam_join',payload:{channel:'b:general'}}));
  mika.ws.send(JSON.stringify({type:'jam_join',payload:{channel:'b:general'}}));
  const [a,b]=await Promise.all([message(toru.messages,custom('jam_joined')),message(mika.messages,custom('jam_joined'))]);
  expect([a.value.peers.length,b.value.peers.length].sort()).toEqual([0,1]);
  const first=a.value.peers.length?b:a,second=a.value.peers.length?a:b;
  expect(second.value.peers).toEqual([first.value.peerId]);
  toru.ws.send(JSON.stringify({type:'jam_leave',payload:{}}));
  mika.ws.send(JSON.stringify({type:'jam_leave',payload:{}}));
});

test('two people can switch rooms in opposite directions without deadlocking',async()=>{
  const toru=await joined(ORG,globalThis.__jamT),mika=await joined(ORG,globalThis.__jamM);
  toru.ws.send(JSON.stringify({type:'jam_join',payload:{channel:'b:general'}}));
  mika.ws.send(JSON.stringify({type:'jam_join',payload:{channel:'b:ops'}}));
  await Promise.all([message(toru.messages,custom('jam_joined',v=>v.channel==='b:general')),message(mika.messages,custom('jam_joined',v=>v.channel==='b:ops'))]);
  toru.ws.send(JSON.stringify({type:'jam_join',payload:{channel:'b:ops'}}));
  mika.ws.send(JSON.stringify({type:'jam_join',payload:{channel:'b:general'}}));
  await Promise.all([message(toru.messages,custom('jam_joined',v=>v.channel==='b:ops')),message(mika.messages,custom('jam_joined',v=>v.channel==='b:general'))]);
  toru.ws.send(JSON.stringify({type:'jam_leave',payload:{}}));
  mika.ws.send(JSON.stringify({type:'jam_leave',payload:{}}));
});

test("a direct conversation's Jam is only the two people's", async () => {
  const toru = await joined(ORG, globalThis.__jamT);
  const kenji = await joined(ORG, globalThis.__jamK);
  // A channel that does not resolve is refused, in words.
  toru.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "dm:nobody" } }));
  const refused = await message(toru.messages, custom("jam_error"));
  expect(refused.value.message).toBe("No such channel.");
  expect(kenji.messages.some(custom("jam_state"))).toBe(false);
});

test("a signal before joining goes nowhere", async () => {
  const toru = await joined(ORG, globalThis.__jamT);
  const mika = await joined(ORG, globalThis.__jamM);
  mika.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "b:ops" } }));
  const joinedMika = await message(mika.messages, custom("jam_joined"));
  toru.ws.send(JSON.stringify({ type: "jam_signal", payload: { to: joinedMika.value.peerId, data: { candidate: {} } } }));
  // Toru was never in it: nothing reaches Mika. A later join proves the
  // relay went on working.
  toru.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "b:ops" } }));
  await message(toru.messages, custom("jam_joined"));
  expect(mika.messages.some(custom("jam_signal"))).toBe(false);
  toru.ws.send(JSON.stringify({ type: "jam_leave", payload: {} }));
  mika.ws.send(JSON.stringify({ type: "jam_leave", payload: {} }));
  await message(toru.messages, custom("jam_state", (v) => v.channel === "b:ops" && !v.active));
});

test("a Jam as it is told: earliest first, recorded by the earliest unless it is not recorded", () => {
  const peer = (userId, since, jam = {}) => ({ att: { userId, jam: { peerId: `p-${userId}`, since, muted: false, mode: "notes", ...jam } } });
  const members = [{ login: "a", name: "A", ref: "r-a" }, { login: "b", name: "B", ref: "r-b" }];
  const state = jamState([peer("a", "1"), peer("b", "2", { muted: true })], members, { startedAt: "0", mode: "notes" });
  expect(state).toEqual({
    active: true,
    participants: [
      { peerId: "p-a", ref: "r-a", name: "A", muted: false, since: "1", video: false, screen: false, avatarUrl: null },
      { peerId: "p-b", ref: "r-b", name: "B", muted: true, since: "2", video: false, screen: false, avatarUrl: null },
    ],
    startedAt: "0",
    mode: "notes",
    recorderPeerId: "p-a",
    messageId: null,
  });
  expect(jamState([peer("a", "1")], members, { mode: "off" }).recorderPeerId).toBe(null);
  expect(jamState([], members, null)).toMatchObject({ active: false, startedAt: null, recorderPeerId: null });
});

test("TURN is offered when the deployment has one", async () => {
  const servers = await iceServers({ JAM_TURN_URLS: "turn:turn.example.com:3478, turns:turn.example.com:5349", JAM_TURN_USERNAME: "u", JAM_TURN_CREDENTIAL: "p" });
  expect(servers[1]).toEqual({ urls: ["turn:turn.example.com:3478", "turns:turn.example.com:5349"], username: "u", credential: "p" });
  expect(await iceServers({})).toHaveLength(1);
});

test("a camera, a shared screen, a reaction and a live transcript go to everyone; the transcript is kept for the thread", async () => {
  const toru = await joined(ORG, globalThis.__jamT);
  const mika = await joined(ORG, globalThis.__jamM);
  const kenji = await joined(ORG, globalThis.__jamK);
  toru.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "b:design", mode: "off" } }));
  const first = await message(toru.messages, custom("jam_joined"));
  // The Jam's own message: its thread is where the transcript goes.
  const started = await message(kenji.messages, custom("jam_state", (v) => v.channel === "b:design" && v.messageId));
  expect(started.value.messageId).toBeTruthy();

  toru.ws.send(JSON.stringify({ type: "jam_media", payload: { video: true, screen: true } }));
  const shown = await message(kenji.messages, custom("jam_state", (v) => v.participants[0]?.screen));
  expect(shown.value.participants[0]).toMatchObject({ video: true, screen: true });

  toru.ws.send(JSON.stringify({ type: "jam_react", payload: { emoji: "👏" } }));
  const clap = await message(kenji.messages, custom("jam_reaction"));
  expect(clap.value).toMatchObject({ channel: "b:design", peerId: first.value.peerId, name: "Toru", emoji: "👏" });
  // Not an emoji: nothing.
  toru.ws.send(JSON.stringify({ type: "jam_react", payload: { emoji: "<img>" } }));

  toru.ws.send(JSON.stringify({ type: "jam_transcript", payload: { text: "Let's ship on Friday", final: true } }));
  const line = await message(kenji.messages, custom("jam_transcript", (v) => v.final));
  expect(line.value).toMatchObject({ channel: "b:design", name: "Toru", text: "Let's ship on Friday" });

  // Joined late: what was said so far comes with the welcome.
  mika.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "b:design" } }));
  const late = await message(mika.messages, custom("jam_joined", (v) => v.channel === "b:design"));
  expect(late.value.transcript.map((l) => l.text)).toEqual(["Let's ship on Friday"]);
  expect(late.value.messageId).toBe(started.value.messageId);

  // Ended: the transcript is a reply under the Jam's message.
  toru.ws.send(JSON.stringify({ type: "jam_leave", payload: {} }));
  mika.ws.send(JSON.stringify({ type: "jam_leave", payload: {} }));
  const reply = await until(async () => env.DB.prepare(
    "SELECT body FROM channel_messages WHERE org_id = ?1 AND parent_id = ?2"
  ).bind(ORG, started.value.messageId).first());
  expect(reply.body).toContain("Toru: Let's ship on Friday");
  expect(clap.value.emoji).toBe("👏");
});

// Taken out of a private channel, a person's socket stayed in its Jam: still
// signalling, still introduced to whoever joined next, and nobody told to
// hang up on them.
test("someone taken out of a private channel is out of its Jam too, and cannot come back", async () => {
  const { SELF } = await import("cloudflare:test");
  const { memberRef } = await import("../src/team.js");
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT OR REPLACE INTO businesses (org_id, slug, name, private, created_at) VALUES (?1, 'board', 'Board', 1, ?2)").bind(ORG, now).run();
  for (const login of ["toru", "mika", "kenji"]) {
    await env.DB.prepare("INSERT OR IGNORE INTO conversation_members (org_id, channel, login, added_by, added_at) VALUES (?1, 'b:board', ?2, 'toru', ?3)").bind(ORG, login, now).run();
  }
  const toru = await joined(ORG, globalThis.__jamT);
  const mika = await joined(ORG, globalThis.__jamM);
  const kenji = await joined(ORG, globalThis.__jamK);
  toru.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "b:board" } }));
  const t = await message(toru.messages, custom("jam_joined"));
  mika.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "b:board" } }));
  const m = await message(mika.messages, custom("jam_joined"));
  await message(toru.messages, custom("jam_state", (v) => v.participants.length === 2));

  const removed = await SELF.fetch("https://example.com/channels/members", {
    method: "DELETE",
    headers: { "content-type": "application/json", "x-session-token": globalThis.__jamT },
    body: JSON.stringify({ orgId: ORG, channel: "b:board", ref: await memberRef(ORG, "2002") }),
  });
  expect(removed.status).toBe(200);
  // The others are told they are gone, which hangs up on them; they are told why.
  await message(toru.messages, custom("jam_state", (v) => v.participants.length === 1 && v.participants[0].peerId === t.value.peerId));
  expect((await message(mika.messages, custom("jam_error"))).value.message).toBe("You are no longer in this channel.");

  // Their signals reach nobody, the next to join is not introduced to them,
  // and they cannot join again.
  mika.ws.send(JSON.stringify({ type: "jam_signal", payload: { to: t.value.peerId, data: { candidate: {} } } }));
  kenji.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "b:board" } }));
  expect((await message(kenji.messages, custom("jam_joined"))).value.peers).toEqual([t.value.peerId]);
  const errors = mika.messages.filter(custom("jam_error")).length;
  mika.ws.send(JSON.stringify({ type: "jam_join", payload: { channel: "b:board" } }));
  await until(() => mika.messages.filter(custom("jam_error")).length > errors);
  expect(mika.messages.some(custom("jam_joined", (v) => v.peerId !== m.value.peerId))).toBe(false);
  expect(toru.messages.some(custom("jam_signal", (v) => v.from === m.value.peerId))).toBe(false);
  toru.ws.send(JSON.stringify({ type: "jam_leave", payload: {} }));
  kenji.ws.send(JSON.stringify({ type: "jam_leave", payload: {} }));
  await message(toru.messages, custom("jam_state", (v) => !v.active));
});

test.each(['legacy-private','managed-public'])('deleting a %s room disconnects every Jam participant',async kind=>{
  const {SELF}=await import('cloudflare:test');
  const now=new Date().toISOString();
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,created_by,created_at,private) VALUES (?,'deleted-jam','Deleted Jam','2001',?,?)").bind(ORG,now,Number(kind==='legacy-private')).run();
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES (?,'b:deleted-jam','toru',?)").bind(ORG,now).run();
  if(kind==='legacy-private')await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES (?,'b:deleted-jam','mika',?)").bind(ORG,now).run();
  if(kind==='managed-public') {
    const {initializeRoomRoles}=await import('../src/harness/roomRoles.js');
    expect(await initializeRoomRoles(env.DB,ORG,'b:deleted-jam','2001')).toEqual({version:1});
    expect(await env.DB.prepare("SELECT 1 FROM conversation_members WHERE org_id=? AND channel='b:deleted-jam' AND login='mika'").bind(ORG).first()).toBeNull();
  }
  const toru=await joined(ORG,globalThis.__jamT),mika=await joined(ORG,globalThis.__jamM);
  toru.ws.send(JSON.stringify({type:'jam_join',payload:{channel:'b:deleted-jam'}}));
  await message(toru.messages,custom('jam_joined'));
  mika.ws.send(JSON.stringify({type:'jam_join',payload:{channel:'b:deleted-jam'}}));
  await message(mika.messages,custom('jam_joined'));
  const external=await SELF.fetch(`https://example.com/internal/evict?${new URLSearchParams({orgId:ORG})}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({channel:'b:deleted-jam',allInChannel:true})});
  expect(external.status).toBe(404);
  const removed=await SELF.fetch('https://example.com/businesses',{method:'DELETE',headers:{'content-type':'application/json','x-session-token':globalThis.__jamT},body:JSON.stringify({orgId:ORG,slug:'deleted-jam',...(kind==='managed-public'?{version:1}:{})})});
  expect(removed.status).toBe(200);
  expect((await message(toru.messages,custom('jam_error'))).value.message).toBe('You are no longer in this channel.');
  expect((await message(mika.messages,custom('jam_error'))).value.message).toBe('You are no longer in this channel.');
  mika.ws.send(JSON.stringify({type:'jam_join',payload:{channel:'b:deleted-jam'}}));
  expect(await until(()=>mika.messages.filter(custom('jam_error')).length>=2)).toBeTruthy();
});

test("a transcript message names each speaker and stays inside a message's length", () => {
  const body = transcriptMessage("en", [{ name: "A", text: "hi" }, { name: "B", text: "x".repeat(20000) }]);
  expect(body.startsWith("*Transcript*\nA: hi\nB: ")).toBe(true);
  expect(body.length).toBeLessThanOrEqual(8000);
});
