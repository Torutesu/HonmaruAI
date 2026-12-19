import { env } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { createSession, getSession, upsertBusiness, upsertMembership, upsertUser } from "../src/db.js";

// #1233: the iPhone share extension held the person's full session token.
// It now holds one that opens only the four requests it makes.

const ORG = "personal:share-token";
let toru;
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const call = async (method, path, token, body) => {
  const headers = { "x-session-token": token };
  if (body !== undefined) headers["content-type"] = typeof body === "string" ? "text/plain" : "application/json";
  if (typeof body === "string") headers["content-length"] = String(body.length);
  const res = await worker.fetch(new Request(`https://example.com${path}`, { method, headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }), env, ctx);
  while (pending.length) await pending.shift();
  return res;
};
const mint = async (token) => (await (await call("POST", "/sessions/share-token", token)).json()).token;

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await upsertUser(env.DB, { githubId: "9901", login: "toru", name: "Toru", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, ORG, "9901", "admin");
  await upsertBusiness(env.DB, ORG, { name: "Cafe", createdBy: "9901" });
  toru = await createSession(env.DB, "9901", "gho_t");
});

test("a share token opens the share extension's four requests as its person", async () => {
  const share = await mint(toru);
  expect(share).toMatch(/^shr_/);
  expect((await call("GET", `/channels?orgId=${encodeURIComponent(ORG)}`, share)).status).toBe(200);
  const businesses = await (await call("GET", `/businesses?orgId=${encodeURIComponent(ORG)}`, share)).json();
  expect(businesses.businesses.map((b) => b.slug)).toContain("cafe");
  const sent = await call("POST", "/channels/messages", share, { orgId: ORG, channel: "b:cafe", body: "shared link" });
  expect(sent.status).toBe(201);
  expect((await sent.json()).message).toMatchObject({ authorName: "Toru", mine: true });
  const upload = await call("POST", `/channels/files?orgId=${encodeURIComponent(ORG)}&channel=b:cafe&name=a.txt`, share, "hello");
  expect(upload.status).toBe(201);
});

test("a share token opens nothing else: not history, not settings, not another token", async () => {
  const share = await mint(toru);
  expect((await call("GET", `/channels/messages?orgId=${encodeURIComponent(ORG)}&channel=b:cafe`, share)).status).toBe(401);
  expect((await call("GET", "/sessions", share)).status).toBe(401);
  expect((await call("POST", "/sessions/share-token", share)).status).toBe(401);
  expect((await call("POST", "/auth/logout", share)).status).toBe(401);
  expect((await call("PUT", "/channels/messages", share, { orgId: ORG, channel: "b:cafe", messageId: "x", body: "y" })).status).toBe(401);
  // Outside a request, or read as an ordinary token, it is not a session.
  expect(await getSession(env.DB, share)).toBeNull();
  // The full session still works everywhere.
  expect((await call("GET", "/sessions", toru)).status).toBe(200);
});

test("a new share token replaces the last, and signing out ends it", async () => {
  const first = await mint(toru);
  const second = await mint(toru);
  expect((await call("GET", `/businesses?orgId=${encodeURIComponent(ORG)}`, first)).status).toBe(401);
  expect((await call("GET", `/businesses?orgId=${encodeURIComponent(ORG)}`, second)).status).toBe(200);
  expect((await call("POST", "/auth/logout", toru)).status).toBe(200);
  expect((await call("GET", `/businesses?orgId=${encodeURIComponent(ORG)}`, second)).status).toBe(401);
  const { pruneSessionTraces } = await import("../src/sessions.js");
  await pruneSessionTraces(env.DB);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM share_tokens").first()).n).toBe(0);
});
