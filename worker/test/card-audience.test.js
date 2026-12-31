import { env } from "cloudflare:test";
import { beforeEach, afterEach, expect, test } from "vitest";
import { fetchMock } from "./helpers/fetch-mock.js";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { EVENTS_PATH } from "../src/announce.js";
import { OrgRelay } from "../src/relay.js";
import { until } from "./helpers.js";

// What is said about a card is its readers' to hear: the workspace's event
// log, a comment, a reaction, a mention. A personal card (someone's own mail)
// is its person's; a card filed in a private room is that room's members'.

const ORG = "acme/web";
let toru, mika, ken;
const call = (path, init = {}, over = {}) =>
  worker.fetch(new Request("https://example.com" + path, init), { ...env, ...over }, { waitUntil() {} });
const headers = (token) => ({ "content-type": "application/json", "x-session-token": token });
const get = (path, token, over) => call(path, { headers: { "x-session-token": token } }, over);
const send = (method, path, token, body, over) => call(path, { method, headers: headers(token), body: JSON.stringify(body) }, over);

function recordingRelay() {
  const calls = [];
  return {
    calls,
    idFromName: (name) => ({ name }),
    get: () => ({ fetch: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response("{}"); } }),
  };
}

const MAIL = { id: "c-mail", recipientUserID: "toru", senderUserID: "toru", sourceApp: "Gmail", status: "pending", title: "Lease renewal from the landlord", priority: "high", createdAt: "2026-09-20T00:00:00Z" };
const SECRET = { id: "c-room", recipientUserID: "mika", senderUserID: "toru", business: "board", status: "pending", title: "Layoff plan", priority: "high", createdAt: "2026-09-20T00:00:00Z" };
const OPEN = { id: "c-open", recipientUserID: "mika", senderUserID: "toru", status: "pending", title: "Spring menu", priority: "medium", createdAt: "2026-09-20T00:00:00Z" };

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const { createSession, upsertUser, upsertMembership, saveCard } = await import("../src/db.js");
  const { appendCardEvent } = await import("../src/events.js");
  for (const [id, login, email] of [["701", "toru", "toru@x.jp"], ["702", "mika", "mika@x.jp"], ["703", "ken", "ken@x.jp"]]) {
    await upsertUser(env.DB, { githubId: id, login, name: login[0].toUpperCase() + login.slice(1), avatarUrl: null, locale: "en", email });
    await env.DB.prepare("UPDATE users SET email = ?1 WHERE github_id = ?2").bind(email, id).run();
    await upsertMembership(env.DB, ORG, id, "member");
  }
  await env.DB.prepare("INSERT INTO businesses (org_id, slug, name, created_at, private) VALUES (?1, 'board', 'Board', '2026-01-01', 1)").bind(ORG).run();
  for (const login of ["toru", "mika"]) {
    await env.DB.prepare("INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, 'b:board', ?2, '2026-01-01')").bind(ORG, login).run();
  }
  for (const card of [MAIL, SECRET, OPEN]) {
    await saveCard(env.DB, ORG, card);
    await appendCardEvent(env.DB, ORG, { cardId: card.id, type: "created", actorUserId: card.senderUserID, note: `note on ${card.title}`, snapshot: card });
  }
  // A private room's card that was since deleted: its history keeps its snapshot.
  await appendCardEvent(env.DB, ORG, { cardId: "c-gone", type: "created", actorUserId: "toru", note: "salary bands", snapshot: { ...SECRET, id: "c-gone" } });
  toru = await createSession(env.DB, "701", "gho_toru");
  mika = await createSession(env.DB, "702", "gho_mika");
  ken = await createSession(env.DB, "703", "gho_ken");
});
afterEach(() => fetchMock.deactivate());

test("the workspace's event log shows each person only the cards they may read", async () => {
  const ids = async (token) => (await (await get(`/orgs/${ORG}/events?limit=50`, token)).json()).events.map((e) => e.cardId).sort();
  expect(await ids(ken)).toEqual(["c-open"]);
  expect(await ids(mika)).toEqual(["c-gone", "c-open", "c-room"]);
  expect(await ids(toru)).toEqual(["c-gone", "c-mail", "c-open", "c-room"]);
});

test("a deleted card's history is judged by its last snapshot, not opened to every member", async () => {
  for (const path of ["/cards/c-gone/events?orgId=" + encodeURIComponent(ORG), `/orgs/${ORG}/cards/c-gone/events`]) {
    expect((await get(path, ken)).status).toBe(404);
    const mine = await (await get(path, mika)).json();
    expect(mine.events.map((e) => e.note)).toEqual(["salary bands"]);
  }
});

test("a comment and a reaction are handed to the relay as the card's, not the workspace's", async () => {
  const ORG_RELAY = recordingRelay();
  expect((await send("POST", "/cards/c-room/comments", toru, { orgId: ORG, body: "Keep this quiet." }, { ORG_RELAY })).status).toBe(201);
  expect((await send("POST", "/cards/c-room/reactions", mika, { orgId: ORG, emoji: "👍" }, { ORG_RELAY })).status).toBe(200);
  const bodies = ORG_RELAY.calls.filter((c) => c.url.includes(EVENTS_PATH)).map((c) => c.body);
  // Nothing about the card goes out as an event for everyone.
  expect(bodies.flatMap((b) => b.events || []).filter((e) => JSON.stringify(e).includes("c-room"))).toEqual([]);
  const grouped = bodies.flatMap((b) => b.cardEvents || []);
  expect(grouped.map((g) => g.card.id)).toEqual(["c-room", "c-room"]);
  expect(JSON.stringify(grouped[0].events)).toContain("Keep this quiet.");
});

test("the relay sends a card's events to its readers only", async () => {
  const socket = (userId, guest = false) => {
    const sent = [];
    return { sent, deserializeAttachment: () => ({ orgId: ORG, userId, agui: true, authed: true, guest }), send: (t) => sent.push(t) };
  };
  const [t, m, k] = [socket("toru"), socket("mika"), socket("ken")];
  const relay = new OrgRelay({ getWebSockets: () => [t, m, k], acceptWebSocket() {} }, { DB: env.DB });
  const post = (card) => relay.fetch(new Request(`https://relay.internal${EVENTS_PATH}?orgId=${encodeURIComponent(ORG)}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ cardEvents: [{ card, events: [{ type: "CUSTOM", name: "comment", value: { cardId: card.id } }] }] }),
  }));
  await post(MAIL);
  expect([t.sent.length, m.sent.length, k.sent.length]).toEqual([1, 0, 0]);
  await post(SECRET);
  expect([t.sent.length, m.sent.length, k.sent.length]).toEqual([2, 1, 0]);
  await post(OPEN);
  expect([t.sent.length, m.sent.length, k.sent.length]).toEqual([3, 2, 1]);
});

// Held by the notification job's own access check (notificationJobs.js); kept
// here so that stays true.
test("a mention does not send a private room's card to someone outside the room", async () => {
  const sent = [];
  fetchMock.activate();
  fetchMock.get("https://api.resend.com").intercept({ path: "/emails", method: "POST" })
    .reply(200, (opts) => { sent.push(JSON.parse(opts.body)); return { id: "queued" }; }).persist();
  const mail = { RESEND_API_KEY: "re_test", NOTIFY_EMAIL_FROM: "Honmaru <no-reply@x.jp>" };
  const res = await send("POST", "/cards/c-room/comments", toru, { orgId: ORG, body: "@Ken see the plan" }, mail);
  expect(res.status).toBe(201);
  // Ken is named, so the mention is recorded; he is still not sent the card.
  expect((await res.json()).comment.mentions).toEqual(["ken"]);
  await until(() => sent.length >= 1);
  await new Promise((r) => setTimeout(r, 300));
  expect(sent.map((m) => String(m.to))).toEqual([expect.stringContaining("mika@x.jp")]);
  expect(JSON.stringify(sent)).not.toContain("ken@x.jp");
});

test("saving 'How I work' over HTTP tells only its owner's sockets", async () => {
  const ORG_RELAY = recordingRelay();
  expect((await send("PUT", "/me/context", ken, { orgId: ORG, text: "I am interviewing elsewhere" }, { ORG_RELAY })).status).toBe(200);
  const bodies = ORG_RELAY.calls.map((c) => c.body);
  expect(bodies.flatMap((b) => b.events || [])).toEqual([]);
  const deliveries = bodies.flatMap((b) => b.deliveries || []);
  expect(deliveries.length).toBeGreaterThan(0);
  expect(deliveries.every((d) => d.to === "ken")).toBe(true);
});
