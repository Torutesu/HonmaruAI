import { env } from "cloudflare:test";
import { beforeEach, expect, test, vi } from "vitest";
import schemaSql from "../schema.sql?raw";
import { joined, message } from "./helpers.js";
import { memberRef } from "../src/team.js";
import { OrgRelay } from "../src/relay.js";
import { handleTyping, TYPING_BUDGET } from "../src/typing.js";

// "Aki is typing…": the relay passes it to whoever can read the conversation
// it is typed in, under the name they give it, and to nobody else — not the
// people outside a private channel, not a third person beside a direct
// conversation, and not the typist's own tabs.

const ORG = "typing-team";
const typing = (pred = () => true) => (m) => m.type === "CUSTOM" && m.name === "typing" && pred(m.value);
const say = (ws, payload, type = "typing") => ws.send(JSON.stringify({ type, payload }));
const now = () => new Date().toISOString();

/// A relay that only records what it would send, for the checks that
/// something is never sent: awaited to the end, nothing is left in flight.
/// Everybody has a socket open, and a stranger one that never joined.
function recorder(orgId = ORG) {
  const sent = [];
  const socket = (login, authed = true) => ({ login, deserializeAttachment: () => ({ orgId, userId: login, authed }) });
  const sockets = [socket("toru"), socket("mika"), socket("kenji"), socket(null, false)];
  return {
    sent,
    db: env.DB,
    state: { getWebSockets: () => sockets },
    constructor: { deliver: (ws, text) => sent.push({ to: ws.login, value: JSON.parse(text).value }) },
  };
}
const as = (login, githubId, orgId = ORG) => ({ orgId, userId: login, githubId, authed: true });

/// The database, losing the lookup of whether a channel is private from the
/// `from`th time it is asked: one query failed, as D1 fails one now and then.
function losing(db, from) {
  let asked = 0;
  return {
    prepare(sql) {
      if (!/FROM businesses/.test(sql) || (asked += 1) < from) return db.prepare(sql);
      return { bind: () => ({ first: () => Promise.reject(new Error("D1_ERROR: overloaded")) }) };
    },
  };
}

/// The database, answering nothing prepared between `hold()` and `pass()`
/// until `release()`: a slow query, with the socket's next message let in
/// while it is awaited.
function slow(db) {
  let gate = null;
  let open = () => {};
  const wrap = (stmt, wait) => ({
    bind: (...args) => wrap(stmt.bind(...args), wait),
    first: async (...args) => { await wait; return stmt.first(...args); },
    all: async (...args) => { await wait; return stmt.all(...args); },
    run: async (...args) => { await wait; return stmt.run(...args); },
  });
  return {
    db: { prepare: (sql) => wrap(db.prepare(sql), gate) },
    hold() { gate = new Promise((r) => { open = r; }); },
    pass() { gate = null; },
    release() { open(); },
  };
}

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await env.DB.prepare("DELETE FROM businesses WHERE org_id = ?1").bind(ORG).run();
  await env.DB.prepare("DELETE FROM conversation_members WHERE org_id = ?1").bind(ORG).run();
  const { createSession, upsertUser, upsertMembership } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "3001", login: "toru", name: "Toru", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "3002", login: "mika", name: "Mika", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "3003", login: "kenji", name: "Kenji", avatarUrl: null, locale: "en" });
  for (const id of ["3001", "3002", "3003"]) await upsertMembership(env.DB, ORG, id, "member");
  // A private channel with Toru and Mika in it, and not Kenji.
  await env.DB.prepare("INSERT INTO businesses (org_id, slug, name, created_at, private) VALUES (?1, 'payroll', 'Payroll', ?2, 1)").bind(ORG, now()).run();
  for (const login of ["toru", "mika"]) {
    await env.DB.prepare("INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, 'b:payroll', ?2, ?3)").bind(ORG, login, now()).run();
  }
  globalThis.__typT = await createSession(env.DB, "3001", "gho_t");
  globalThis.__typM = await createSession(env.DB, "3002", "gho_m");
  globalThis.__typK = await createSession(env.DB, "3003", "gho_k");
});

test("typing in a channel reaches the others there, with the thread it is in, and none of the typist's tabs", async () => {
  const toru = await joined(ORG, globalThis.__typT);
  const toruElsewhere = await joined(ORG, globalThis.__typT);
  const mika = await joined(ORG, globalThis.__typM);

  say(toru.ws, { channel: "b:general", parentId: null });
  const seen = await message(mika.messages, typing());
  expect(seen.value).toEqual({ channel: "b:general", parentId: null, who: { ref: await memberRef(ORG, "3001"), name: "Toru" } });

  // In a thread, which one; and done, said so.
  say(toru.ws, { channel: "b:general", parentId: "m-1" }, "typing_stop");
  const stopped = await message(mika.messages, typing((v) => v.stop));
  expect(stopped.value).toMatchObject({ channel: "b:general", parentId: "m-1", stop: true });

  expect(toru.messages.some(typing())).toBe(false);
  expect(toruElsewhere.messages.some(typing())).toBe(false);
});

test("a private channel's typing reaches its members and never anyone outside it", async () => {
  const toru = await joined(ORG, globalThis.__typT);
  const mika = await joined(ORG, globalThis.__typM);
  const kenji = await joined(ORG, globalThis.__typK);

  say(toru.ws, { channel: "b:payroll" });
  await message(mika.messages, typing((v) => v.channel === "b:payroll"));
  // Kenji hears typing where he can read, which comes after the payroll
  // one on the same socket: had that one been sent to him, it is here.
  say(toru.ws, { channel: "b:general" });
  await message(kenji.messages, typing((v) => v.channel === "b:general"));
  expect(kenji.messages.some(typing((v) => v.channel === "b:payroll"))).toBe(false);

  // Nor can he type into it: nobody is told anything.
  const r = recorder();
  await handleTyping(r, as("kenji", "3003"), "typing", { channel: "b:payroll" });
  expect(r.sent).toEqual([]);
  await handleTyping(r, as("toru", "3001"), "typing", { channel: "b:payroll" });
  expect(r.sent.map((s) => s.to)).toEqual(["mika"]);
});

test("a private channel's typing stays with its members when the database loses a query", async () => {
  // Who hears it is who the channel was resolved to, once: nothing is looked
  // up a second time that could fail and call the channel public.
  const r = recorder();
  r.db = losing(env.DB, 2);
  await handleTyping(r, as("toru", "3001"), "typing", { channel: "b:payroll" });
  expect(r.sent.map((s) => s.to)).toEqual(["mika"]);
});

test("when the first lookup of a private channel fails, nobody hears its typing", async () => {
  // Not knowing whether a channel is private is not knowing who may read it:
  // resolveChannel lets nobody in (worker/src/channels.js), so neither a
  // member nor somebody outside it is heard by anyone.
  const r = recorder();
  r.db = losing(env.DB, 1);
  await handleTyping(r, as("toru", "3001"), "typing", { channel: "b:payroll" });
  expect(r.sent).toEqual([]);
  r.db = losing(env.DB, 1);
  await handleTyping(r, as("kenji", "3003"), "typing", { channel: "b:payroll" });
  expect(r.sent).toEqual([]);
});

test("private room typing uses the audience after a slow typist lookup", async () => {
  const r = recorder();
  const held = slow(env.DB);
  let markLookupStarted;
  const lookupStarted = new Promise((resolve) => { markLookupStarted = resolve; });
  held.hold();
  r.db = {
    prepare(sql) {
      if (!/\bJOIN users\b/.test(sql)) return env.DB.prepare(sql);
      markLookupStarted();
      return held.db.prepare(sql);
    },
  };

  const typed = handleTyping(r, as("toru", "3001"), "typing", { channel: "b:payroll" });
  try {
    await lookupStarted;
    await env.DB.prepare("UPDATE conversation_members SET login = 'kenji' WHERE org_id = ?1 AND channel = 'b:payroll' AND login = 'mika'").bind(ORG).run();
  } finally {
    held.release();
    await typed;
  }

  expect(r.sent.map((s) => s.to)).toEqual(["kenji"]);
});

test("a typing held up by a slow query does not land after the stop that followed it", async () => {
  const r = recorder();
  const held = slow(env.DB);
  r.db = held.db;
  const toru = as("toru", "3001");

  held.hold();
  const typed = handleTyping(r, toru, "typing", { channel: "b:general" });
  held.pass();
  await handleTyping(r, toru, "typing_stop", { channel: "b:general" });
  held.release();
  await typed;
  // The stop, and no "typing" after it to leave a line nobody is typing.
  expect(r.sent.map((s) => [s.to, Boolean(s.value.stop)])).toEqual([["mika", true], ["kenji", true]]);

  // Somewhere else is another line: one does not hold back the other.
  r.sent.length = 0;
  held.hold();
  const inThread = handleTyping(r, toru, "typing", { channel: "b:general", parentId: "m-1" });
  held.pass();
  await handleTyping(r, toru, "typing_stop", { channel: "b:general" });
  held.release();
  await inThread;
  expect(r.sent.map((s) => [s.value.parentId, Boolean(s.value.stop)])).toEqual([[null, true], [null, true], ["m-1", false], ["m-1", false]]);

  // And the next one goes out as ever.
  r.sent.length = 0;
  await handleTyping(r, toru, "typing", { channel: "b:general" });
  expect(r.sent.map((s) => s.to)).toEqual(["mika", "kenji"]);
});

test("a direct conversation's typing reaches the other one, under their name for it, and nobody beside it", async () => {
  const [toruRef, mikaRef] = await Promise.all([memberRef(ORG, "3001"), memberRef(ORG, "3002")]);
  const toru = await joined(ORG, globalThis.__typT);
  const mika = await joined(ORG, globalThis.__typM);
  const kenji = await joined(ORG, globalThis.__typK);

  say(toru.ws, { channel: `dm:${mikaRef}` });
  const seen = await message(mika.messages, typing());
  // Mika names it by the other person in it: Toru.
  expect(seen.value).toMatchObject({ channel: `dm:${toruRef}`, who: { ref: toruRef, name: "Toru" } });

  say(toru.ws, { channel: "b:general" });
  await message(kenji.messages, typing((v) => v.channel === "b:general"));
  expect(kenji.messages.some(typing((v) => v.channel.startsWith("dm:")))).toBe(false);

  // A direct conversation somebody is not in cannot even be named.
  const r = recorder();
  await handleTyping(r, as("kenji", "3003"), "typing", { channel: "dm:nobody" });
  expect(r.sent).toEqual([]);
});

test("a guest hears typing only in the channels they were let into", async () => {
  const GUESTS = "typing-guests";
  const { upsertMembership } = await import("../src/db.js");
  await upsertMembership(env.DB, GUESTS, "3001", "member");
  await upsertMembership(env.DB, GUESTS, "3002", "member");
  await upsertMembership(env.DB, GUESTS, "3003", "guest");
  await env.DB.prepare("INSERT OR IGNORE INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, 'b:launch', 'kenji', ?2)").bind(GUESTS, now()).run();

  const r = recorder(GUESTS);
  await handleTyping(r, as("toru", "3001", GUESTS), "typing", { channel: "b:general" });
  expect(r.sent.map((s) => s.to)).toEqual(["mika"]);
  r.sent.length = 0;
  await handleTyping(r, as("toru", "3001", GUESTS), "typing", { channel: "b:launch" });
  expect(r.sent.map((s) => s.to).sort()).toEqual(["kenji", "mika"]);

  r.sent.length = 0;
  await handleTyping(r, as("kenji", "3003", GUESTS), "typing", { channel: "b:general" });
  expect(r.sent).toEqual([]);
  await handleTyping(r, as("kenji", "3003", GUESTS), "typing", { channel: "b:launch" });
  expect(r.sent.map((s) => s.to).sort()).toEqual(["mika", "toru"]);
});

test("a public channel's typing goes to everyone who joined but the typist, never to a socket that did not", async () => {
  const r = recorder();
  await handleTyping(r, as("toru", "3001"), "typing", { channel: "b:general", parentId: "m-1" });
  expect(r.sent.map((s) => s.to)).toEqual(["mika", "kenji"]);
  expect(r.sent[0].value).toMatchObject({ channel: "b:general", parentId: "m-1", who: { name: "Toru" } });
});

test("a public channel without guests reads only the typist's profile and falls back to their login", async () => {
  await env.DB.prepare("UPDATE users SET name = NULL WHERE github_id = '3001'").run();
  const r = recorder();
  const prepare = vi.fn((sql) => env.DB.prepare(sql));
  r.db = { prepare };

  await handleTyping(r, as("toru", "3001"), "typing", { channel: "b:general" });

  expect(r.sent.map((s) => s.to)).toEqual(["mika", "kenji"]);
  expect(r.sent[0].value.who).toEqual({ ref: await memberRef(ORG, "3001"), name: "toru" });
  const profileReads = prepare.mock.calls.filter(([sql]) => /\bJOIN users\b/.test(sql));
  expect(profileReads).toHaveLength(1);
  expect(profileReads[0][0]).toMatch(/\buser_github_id\s*=\s*\?2/);
});

test("an old socket cannot type under a login now held by another member", async () => {
  await env.DB.prepare("UPDATE users SET login = 'toru-new' WHERE github_id = '3001'").run();
  await env.DB.prepare("UPDATE users SET login = 'toru' WHERE github_id = '3003'").run();
  const r = recorder();
  for (const channel of ["b:general", "b:payroll"]) {
    await handleTyping(r, as("toru", "3001"), "typing", { channel });
  }
  await handleTyping(r, as("Toru-new", "3001"), "typing", { channel: "b:general" });
  expect(r.sent).toEqual([]);

  await handleTyping(r, as("toru-new", "3001"), "typing", { channel: "b:general" });
  expect(r.sent[0].value.who).toEqual({ ref: await memberRef(ORG, "3001"), name: "Toru" });
});

test("membership in another workspace cannot keep a removed typist in a room", async () => {
  const { upsertMembership } = await import("../src/db.js");
  await upsertMembership(env.DB, "typing-other-team", "3001", "member");
  await env.DB.prepare("DELETE FROM memberships WHERE org_id = ?1 AND user_github_id = '3001'").bind(ORG).run();
  const r = recorder();

  for (const channel of ["b:general", "b:payroll"]) {
    await handleTyping(r, as("toru", "3001"), "typing", { channel });
  }

  expect(r.sent).toEqual([]);
});

test("a failed typist lookup drops the signal and the next signal can be sent", async () => {
  const r = recorder();
  r.db = {
    prepare(sql) {
      if (/\bJOIN users\b/.test(sql)) throw new Error("D1_ERROR: overloaded");
      return env.DB.prepare(sql);
    },
  };
  const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await handleTyping(r, as("toru", "3001"), "typing", { channel: "b:general" });
  } finally {
    quiet.mockRestore();
  }
  expect(r.sent).toEqual([]);

  r.db = env.DB;
  await handleTyping(r, as("toru", "3001"), "typing", { channel: "b:general" });
  expect(r.sent.map((s) => s.to)).toEqual(["mika", "kenji"]);
});

test("a thread named wrongly is dropped, not turned into the conversation", async () => {
  const r = recorder();
  for (const parentId of ["../x", 42, "x".repeat(81), { id: "m-1" }]) {
    await handleTyping(r, as("toru", "3001"), "typing", { channel: "b:payroll", parentId });
  }
  expect(r.sent).toEqual([]);
});

test("typing has an allowance of its own, and past it is dropped without a word", async () => {
  const r = new OrgRelay({ getWebSockets: () => [], acceptWebSocket() {} }, { DB: null });
  const sent = [];
  const ws = {
    deserializeAttachment: () => ({ orgId: "acme/web", userId: "octocat", agui: true, authed: true }),
    serializeAttachment() {},
    send: (t) => sent.push(t),
    close() { this.closed = true; },
  };
  // No database here: each one that is let through fails quietly too.
  const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (let i = 0; i < TYPING_BUDGET + 20; i += 1) {
      await r.webSocketMessage(ws, JSON.stringify({ type: "typing", payload: { channel: "b:general" } }));
    }
  } finally {
    quiet.mockRestore();
  }
  expect(sent).toEqual([]);
  expect(ws.closed).toBeUndefined();
  // Spent on typing, and only on typing.
  expect(r.overBudget("octocat", "typing")).toBe(true);
  expect(r.overBudget("octocat")).toBe(false);
});
