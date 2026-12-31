import {env} from "cloudflare:test";
import { fetchMock } from "./helpers/fetch-mock.js";
import { beforeEach, afterEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { createSession, upsertUser, upsertMembership } from "../src/db.js";
import { inboundTokenFromAddress, userForInboundAddress, inboundAddressFor, verifyMailgunWebhook } from "../src/connectors/email.js";

const SIGNING_KEY = "mailgun-test-key";
const INBOUND_TOKEN = "b16b00b54242";
const INBOUND_ADDR = `u-${INBOUND_TOKEN}@in.honmaru.ai`;
const CONFIGURED = {
  ...env,
  ORG_RELAY: undefined, // the harness cannot follow a hand-made env into a Durable Object
  OPENAI_API_KEY: "sk-test",
  MAILGUN_WEBHOOK_SIGNING_KEY: SIGNING_KEY,
  INBOUND_EMAIL_DOMAIN: "in.honmaru.ai",
};
const SELF = { fetch: (url, init) => worker.fetch(new Request(url, init), CONFIGURED) };

async function sign(timestamp, token) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(SIGNING_KEY),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}${token}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let nonce = 0;
async function post(overrides = {}) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const token = `tok-${nonce++}`;
  const body = {
    timestamp, token, signature: await sign(timestamp, token),
    recipient: INBOUND_ADDR,
    sender: "billing@acme.com",
    subject: "Invoice #42 needs approval",
    "stripped-text": "Please approve the attached invoice by Friday.",
    "Message-Id": `<m-${nonce}@acme.com>`,
    ...overrides,
  };
  return SELF.fetch("https://example.com/webhooks/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const triageReply = (content) =>
  fetchMock.get("https://api.openai.com")
    .intercept({ path: "/v1/chat/completions", method: "POST" })
    .reply(200, () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }));

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await upsertUser(env.DB, { githubId: "4242", login: "octocat", name: "Octo", avatarUrl: "", locale: "en" });
  await upsertMembership(env.DB, "acme/web", "4242", "Engineer");
  // A fixed token so the tests can name the address mail should arrive on.
  await env.DB.prepare("UPDATE users SET inbound_token = ?1 WHERE github_id = ?2").bind(INBOUND_TOKEN, "4242").run();
});
beforeEach(() => fetchMock.activate());
afterEach(() => fetchMock.assertNoPendingInterceptors());

test("a signed message that needs a decision becomes a card for the addressee", async () => {
  triageReply({
    needsDecision: true, cardType: "approval", title: "Approve invoice 42",
    summary: "Billing is waiting.", context: "amount: 42", priority: "high",
  });

  const res = await post();
  expect(res.status).toBe(200);
  expect((await res.json()).status).toBe("card created");

  const row = await env.DB
    .prepare("SELECT recipient_user_id, data FROM cards WHERE org_id='acme/web' ORDER BY created_at DESC LIMIT 1")
    .first();
  expect(row.recipient_user_id).toBe("octocat");
  expect(JSON.parse(row.data).sourceApp).toBe("Email");
});

test("mail that needs nothing is recorded and creates no card", async () => {
  triageReply({ needsDecision: false });
  const res = await post({ subject: "Your receipt", "Message-Id": "<receipt@acme.com>" });
  expect((await res.json()).status).toBe("no decision needed");
});

// The reference relay allowed a request carrying no signature fields, which
// meant anyone who knew the URL could put an approval card in someone's feed.
test("an unsigned request is refused", async () => {
  const res = await SELF.fetch("https://example.com/webhooks/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recipient: INBOUND_ADDR, sender: "a@b.com", subject: "hi" }),
  });
  expect(res.status).toBe(401);
});

test("a forged signature is refused", async () => {
  const res = await post({ signature: "deadbeef" });
  expect(res.status).toBe(401);
});

// The signature covers timestamp and token, never the body — so without this a
// captured request could be replayed with different mail attached.
test("a replayed token is refused even though its signature is genuine", async () => {
  triageReply({ needsDecision: false });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const token = "tok-replay";
  const signature = await sign(timestamp, token);
  const send = () => SELF.fetch("https://example.com/webhooks/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      timestamp, token, signature, recipient: INBOUND_ADDR,
      sender: "a@b.com", subject: "Replay me", "stripped-text": "hi",
      "Message-Id": "<replay@acme.com>",
    }),
  });

  expect((await send()).status).toBe(200);
  expect((await send()).status).toBe(401);
});

test("a stale timestamp is refused", async () => {
  const timestamp = String(Math.floor(Date.now() / 1000) - 60 * 60);
  const token = "tok-stale";
  const res = await post({ timestamp, token, signature: await sign(timestamp, token) });
  expect(res.status).toBe(401);
});

// The reference relay sent every email to "the first user in the org's store" —
// insertion order, so the same message could reach different people depending
// on what the process happened to have seen.
test("an address that names nobody is accepted and dropped, not routed at random", async () => {
  const res = await post({ recipient: "hello@in.honmaru.ai", "Message-Id": "<nobody@acme.com>" });
  expect(res.status).toBe(200);
  expect((await res.json()).status).toBe("unroutable");
});

test("the same message delivered twice makes one card", async () => {
  triageReply({ needsDecision: false });
  const id = "<twice@acme.com>";
  expect((await post({ "Message-Id": id })).status).toBe(200);
  const second = await post({ "Message-Id": id });
  expect((await second.json()).status).toBe("duplicate");
});

test("the inbound address names its owner by a secret, not an id", async () => {
  expect(inboundTokenFromAddress(INBOUND_ADDR)).toBe(INBOUND_TOKEN);
  expect(inboundTokenFromAddress("support@in.honmaru.ai")).toBeNull();
  expect(inboundTokenFromAddress("u-4242@in.honmaru.ai")).toBeNull(); // too short: ids are no longer addresses
  const found = await userForInboundAddress({ DB: env.DB }, INBOUND_ADDR);
  expect(found.github_id).toBe("4242");
  expect(await userForInboundAddress({ DB: env.DB }, "u-notissued0@in.honmaru.ai")).toBeNull();
});

test("an address minted for one person reaches only them, and mints once", async () => {
  const address = await inboundAddressFor({ ...CONFIGURED, DB: env.DB }, "4242");
  expect(address).toBe(INBOUND_ADDR); // preset above
  // An email-only account — an id that was never a number — gets one too.
  await upsertUser(env.DB, { githubId: "email:solo@honmaru.test", login: "u:solo@honmaru.test", name: "Solo", avatarUrl: "", locale: "en" });
  const solo = await inboundAddressFor({ ...CONFIGURED, DB: env.DB }, "email:solo@honmaru.test");
  expect(solo).toMatch(/^u-[a-z0-9]{32}@in\.honmaru\.ai$/);
  // Idempotent: the second ask returns the same address.
  expect(await inboundAddressFor({ ...CONFIGURED, DB: env.DB }, "email:solo@honmaru.test")).toBe(solo);
});

test("unsigned traffic is allowed only when explicitly opted in", async () => {
  const off = await verifyMailgunWebhook({ ...CONFIGURED }, {});
  const on = await verifyMailgunWebhook({ ...CONFIGURED, ALLOW_UNSIGNED_EMAIL_WEBHOOK: "1" }, {});
  expect(off).toBe(false);
  expect(on).toBe(true);
});

test("GET /connectors/email/address tells a signed-in user where to send mail", async () => {
  const token = await createSession(env.DB, "4242", "gho_email");
  const res = await SELF.fetch("https://example.com/connectors/email/address", {
    headers: { "x-session-token": token },
  });
  expect(res.status).toBe(200);
  expect((await res.json()).address).toBe(INBOUND_ADDR);
});

test("the same message delivered again while the first is still being read makes one card", async () => {
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" })
    .reply(200, () => {
      return { choices: [{ message: { content: JSON.stringify({ needsDecision: true, cardType: "approval", title: "Approve invoice 42", summary: "s", context: "c", priority: "high" }) } }] };
    }).delay(50).persist();
  const id = "<overlap@acme.com>";
  const [a, b] = await Promise.all([post({ "Message-Id": id }), post({ "Message-Id": id })]);
  const statuses = [(await a.json()).status, (await b.json()).status].sort();
  expect(statuses).toEqual(["card created", "duplicate"]);
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE org_id = 'acme/web'").first();
  expect(n).toBe(1);
  fetchMock.deactivate();
  fetchMock.activate();
});
