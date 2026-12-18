import { env, SELF } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import { createSession, getCard, upsertMembership, upsertUser } from "../src/db.js";
import { OrgRelay } from "../src/relay.js";

const orgId = "team:card-history";
const otherOrg = "team:other-card-history";
const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
let sessionToken;

function card(id, minute, { status = "approved", recipient = "alice", sender = "bob", createdAt = at(minute), ...extra } = {}) {
  return {
    id, type: "approval", title: id, status, priority: "medium", createdAt,
    recipientUserID: recipient, senderUserID: sender,
    ...(status !== "pending" ? { decision: { action: "approve", decidedAt: at(minute) } } : {}),
    ...extra,
  };
}

function seed(org, cards) {
  return env.DB.prepare(`INSERT INTO cards (org_id, card_id, recipient_user_id, sender_user_id, created_at, status, decided_at, data)
    SELECT ?1, json_extract(value, '$.id'), json_extract(value, '$.recipientUserID'), json_extract(value, '$.senderUserID'),
      json_extract(value, '$.createdAt'), json_extract(value, '$.status'), json_extract(value, '$.decision.decidedAt'), value
    FROM json_each(?2)`).bind(org, JSON.stringify(cards)).run();
}

beforeEach(async () => {
  await upsertUser(env.DB, { githubId: "9891", login: "alice", name: "Alice", locale: "en" });
  await upsertMembership(env.DB, orgId, "9891", "member");
  sessionToken = await createSession(env.DB, "9891", "x");
});

test("join reads and sends the newest 300 decisions and every pending card", async () => {
  await seed(orgId, [
    ...Array.from({ length: 700 }, (_, i) => card(`done-${i}`, i)),
    ...Array.from({ length: 1100 }, (_, i) => card(`legacy-done-${i}`, -i - 3)),
    card("decided-recently", 701, { createdAt: at(-2) }),
    card("private", 699, { sender: "bob", recipient: "bob", visibility: "personal" }),
    card("pending", -1, { status: "pending" }),
    card("pending-legacy", -2, { status: "pending" }),
  ]);
  await env.DB.prepare(`UPDATE cards SET status = NULL WHERE org_id = ?1
    AND (card_id LIKE 'legacy-done-%' OR card_id IN ('pending-legacy', 'decided-recently'))`).bind(orgId).run();
  await seed(otherOrg, [card("not-here", 702)]);
  const events = [];
  let attachment = { orgId };
  const socket = {
    deserializeAttachment: () => attachment,
    serializeAttachment: (value) => { attachment = value; },
    send: (raw) => events.push(JSON.parse(raw)),
    close() {},
  };
  let rowsRead = 0;
  const relay = new OrgRelay({
    getWebSockets: () => [socket],
    storage: { getAlarm: async () => null, setAlarm: async () => {} },
  }, env);
  relay.db = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (!/\bFROM cards\b/.test(sql)) return statement;
      return { bind: (...args) => ({ async all() {
        const result = await statement.bind(...args).all();
        rowsRead += result.meta.rows_read;
        return result;
      } }) };
    },
  };
  const send = (type, payload) => relay.webSocketMessage(socket, JSON.stringify({ type, payload }));
  await send("join", { protocol: "agui/1", sessionToken });
  const snapshot = events.find((event) => event.type === "STATE_SNAPSHOT");
  expect(snapshot, JSON.stringify(events)).toBeDefined();
  const ids = Object.keys(snapshot.snapshot.cardsById);
  expect(ids).toHaveLength(301);
  expect(ids.sort()).toEqual([
    "pending", "pending-legacy", "decided-recently",
    ...Array.from({ length: 298 }, (_, i) => `done-${402 + i}`),
  ].sort());
  expect(rowsRead).toBeGreaterThan(0);
  expect(rowsRead).toBeLessThan(400);

  relay.db = env.DB;
  await send("tool_result", { content: { cardId: "pending", action: "approve" } });
  await send("tool_result", { content: { cardId: "pending-legacy", action: "decline" } });
  expect((await getCard(env.DB, orgId, "pending")).status).toBe("approved");
  expect((await getCard(env.DB, orgId, "pending-legacy")).status).toBe("rejected");
  await send("rollback", { cardId: "done-0" });
  expect((await getCard(env.DB, orgId, "done-0")).status).toBe("pending");
});

test("history pages through your settled requests, including older cards with the same decision time", async () => {
  await seed(orgId, [
    card("c", 3), card("b", 2, { sender: "alice", recipient: "bob" }),
    card("a", 2, { decision: { action: "approve", decidedAt: at(2).replace(".000Z", "Z") } }),
    card("old", 1), card("waiting", 4, { status: "pending" }),
    card("someone-elses", 5, { sender: "bob", recipient: "carol", visibility: "personal" }),
  ]);
  await seed(otherOrg, [card("other-workspace", 6)]);
  const request = (org, suffix = "", token = sessionToken) => SELF.fetch(
    `https://example.com/cards?orgId=${encodeURIComponent(org)}&limit=2${suffix}`,
    { headers: { "x-session-token": token } },
  );
  expect((await request(orgId, "", "invalid")).status).toBe(401);
  expect((await request(otherOrg)).status).toBe(403);
  expect((await request(orgId, "&before=invalid")).status).toBe(400);

  const first = await request(orgId);
  expect(first.status).toBe(200);
  const { cards: recent, next } = await first.json();
  expect(recent.map(({ id }) => id)).toEqual(["c", "b"]);
  expect(next).toBeTruthy();
  const second = await request(orgId, `&before=${encodeURIComponent(next)}`);
  const { cards: older, next: end } = await second.json();
  expect(older.map(({ id }) => id)).toEqual(["a", "old"]);
  expect(end).toBeNull();
  const old = await SELF.fetch(`https://example.com/cards/old?orgId=${encodeURIComponent(orgId)}`, {
    headers: { "x-session-token": sessionToken },
  });
  expect(old.status).toBe(200);
  expect((await old.json()).card.id).toBe("old");
  const count = await request(orgId, "&count=1");
  expect(await count.json()).toEqual({ decidedCount: 3 });
});

test("standing approval checks the previous two matching decisions even outside the live snapshot", async () => {
  await seed(orgId, [
    ...Array.from({ length: 320 }, (_, i) => card(`unrelated-${i}`, i + 10, { business: "other" })),
    card("first", 1, { business: "design" }),
    card("second", 2, { business: "design" }),
    card("wrong-sender", 4, { business: "design", sender: "carol" }),
    card("wrong-type", 5, { business: "design", type: "choice" }),
    card("wrong-recipient", 6, { business: "design", recipient: "bob", sender: "alice" }),
    card("older-pending", 7, { business: "design", status: "pending" }),
    card("newest", 400, { business: "design" }),
  ]);
  await seed(otherOrg, [card("decided-elsewhere", 8, { business: "design" })]);
  const request = (id, org = orgId) => SELF.fetch(
    `https://example.com/cards/${id}/approval-history?orgId=${encodeURIComponent(org)}`,
    { headers: { "x-session-token": sessionToken } },
  );
  const history = await request("newest");
  expect(history.status).toBe(200);
  expect(await history.json()).toEqual({ actions: ["approve", "approve"] });
  expect((await request("wrong-recipient")).status).toBe(404);
  expect((await request("newest", otherOrg)).status).toBe(403);

  await seed(orgId, [card("declined", 3, {
    business: "design", status: "rejected", decision: { action: "decline", decidedAt: at(3) },
  })]);
  expect(await (await request("newest")).json()).toEqual({ actions: ["decline", "approve"] });
});
