import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { forgetProviderDocs } from "../src/sso.js";
import { forgetPolicies } from "../src/policy.js";
import { sessionKey } from "../src/db.js";

// Single sign-on against a pretend identity provider that signs real ID
// tokens (docs/sso-and-domain-join.md §6–7, §10): the round trip, every
// check on the token, the one-time hand-off, and making SSO required.

const ORG = "team:acme";
const ISSUER = "https://idp.test";
let owner; let keyPair; let claims; let tokenAnswer; let refreshAnswer; let refreshSeen;
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const realFetch = globalThis.fetch;
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = new TextEncoder();

async function sign(payload, { alg = "RS256", kid = "k1" } = {}) {
  const head = b64url(enc.encode(JSON.stringify({ alg, kid, typ: "JWT" })));
  const body = b64url(enc.encode(JSON.stringify(payload)));
  if (alg === "none") return `${head}.${body}.`;
  const sig = await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, keyPair.privateKey, enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

const call = async (path, token, { method = "GET", body } = {}) => {
  const res = await worker.fetch(new Request(`https://api.example.com${path}`, {
    method, redirect: "manual", headers: { "content-type": "application/json", ...(token ? { "x-session-token": token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  }), env, ctx);
  while (pending.length) await pending.shift();
  return res;
};
const where = (res) => new URL(res.headers.get("location"), "https://app.test");
const hashParams = (res) => new URLSearchParams((res.headers.get("location").split("?")[1] || ""));

/// Go to the provider and come back as `who`.
async function signIn(who, { client = "web", mutate = (c) => c, bind = null } = {}) {
  const start = await call(`/sso/start?orgId=${encodeURIComponent(ORG)}&client=${client}${bind ? `&bind=${bind}` : ""}`);
  expect(start.status).toBe(302);
  const at = where(start);
  expect(at.origin + at.pathname).toBe(`${ISSUER}/authorize`);
  expect(at.searchParams.get("code_challenge_method")).toBe("S256");
  const now = Math.floor(Date.now() / 1000);
  claims = mutate({ iss: ISSUER, aud: "client-1", sub: who.sub, email: who.email, email_verified: true, name: who.name, nonce: at.searchParams.get("nonce"), iat: now, exp: now + 300 });
  return call(`/sso/callback?code=abc&state=${at.searchParams.get("state")}`);
}

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await env.DB.exec("DELETE FROM rate_limits; DELETE FROM audit_events; DELETE FROM sessions; DELETE FROM memberships; DELETE FROM users; DELETE FROM org_domains; DELETE FROM org_sso; DELETE FROM sso_connections; DELETE FROM org_sso_policy; DELETE FROM sso_identities; DELETE FROM sso_states; DELETE FROM sso_handoffs; DELETE FROM sso_logout_tokens;");
  forgetProviderDocs();
  forgetPolicies();
  keyPair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keyPair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  tokenAnswer = null; refreshAnswer = null; refreshSeen = [];
  globalThis.fetch = async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url);
    if (u.origin === ISSUER) {
      if (u.pathname === "/.well-known/openid-configuration") return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks`, scopes_supported: ["openid", "email", "profile", "offline_access"] });
      if (u.pathname === "/jwks") return Response.json({ keys: [jwk] });
      if (u.pathname === "/token") {
        const form = new URLSearchParams(await new Response(init.body).text());
        if (form.get("grant_type") === "refresh_token") {
          refreshSeen.push(form.get("refresh_token"));
          return refreshAnswer ? refreshAnswer() : Response.json({ access_token: "at2" });
        }
        if (!form.get("code_verifier") || form.get("client_secret") !== "s3cret") return Response.json({ error: "invalid_client" }, { status: 401 });
        return Response.json(tokenAnswer || { id_token: await sign(claims), access_token: "at" });
      }
    }
    return realFetch(input, init);
  };
  const { createSession, upsertUser, upsertMembership } = await import("../src/db.js");
  for (const [id, login, name, role, email] of [["7801", "u:toru@acme.co.jp", "Toru", "owner", "toru@acme.co.jp"], ["7802", "u:root@outside.jp", "Root", "owner", "root@outside.jp"], ["7803", "u:mika@acme.co.jp", "Mika", "member", "mika@acme.co.jp"]]) {
    await upsertUser(env.DB, { githubId: id, login, name, avatarUrl: null, locale: "en" });
    await env.DB.prepare("UPDATE users SET email = ?2, email_verified_at = ?3 WHERE github_id = ?1").bind(id, email, new Date().toISOString()).run();
    await upsertMembership(env.DB, ORG, id, role);
  }
  await env.DB.prepare("INSERT INTO org_domains (domain, org_id, verify_token, verified_at, created_by, created_at) VALUES ('acme.co.jp', ?1, 't', ?2, '7801', ?2)").bind(ORG, new Date().toISOString()).run();
  owner = await createSession(env.DB, "7801", "x");
  const put = await call("/orgs/sso", owner, { method: "PUT", body: { orgId: ORG, provider: "okta", issuer: ISSUER, clientId: "client-1", clientSecret: "s3cret", allowedDomains: ["acme.co.jp"] } });
  expect(put.status).toBe(200);
});
afterEach(() => { globalThis.fetch = realFetch; });

test("set up, tested by the owner, then turned on; the secret never comes back out", async () => {
  const shown = await (await call(`/orgs/sso?orgId=${ORG}`, owner)).json();
  expect(shown.sso).toMatchObject({ provider: "okta", clientSecret: "set", status: "draft", testedAt: null });
  expect(JSON.stringify(shown)).not.toContain("s3cret");
  expect((await call("/orgs/sso/activate", owner, { method: "POST", body: { orgId: ORG } })).status).toBe(400);
  const { url } = await (await call("/orgs/sso/test", owner, { method: "POST", body: { orgId: ORG } })).json();
  const at = new URL(url);
  const now = Math.floor(Date.now() / 1000);
  claims = { iss: ISSUER, aud: "client-1", sub: "okta-toru", email: "toru@acme.co.jp", email_verified: true, name: "Toru", nonce: at.searchParams.get("nonce"), iat: now, exp: now + 300 };
  const back = await call(`/sso/callback?code=abc&state=${at.searchParams.get("state")}`);
  expect(back.headers.get("location")).toContain("/tools/sso?tested=1");
  const tested = (await (await call(`/orgs/sso?orgId=${ORG}`, owner)).json()).sso;
  expect(tested.test).toMatchObject({ email: "toru@acme.co.jp", subject: "okta-toru" });
  expect((await call("/orgs/sso/activate", owner, { method: "POST", body: { orgId: ORG } })).status).toBe(200);
  // A test signs nobody in.
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM sso_handoffs").first()).n).toBe(0);
});

const activate = () => env.DB.prepare("UPDATE sso_connections SET status = 'active', tested_at = ?2 WHERE org_id = ?1").bind(ORG, new Date().toISOString()).run();

test("the round trip: a new person is made, joins by SSO, and trades a one-time code for a session", async () => {
  await activate();
  const discovered = await (await call("/auth/discover", null, { method: "POST", body: { email: "aya@acme.co.jp" } })).json();
  expect(discovered.sso).toMatchObject({ orgId: ORG, provider: "okta", enforced: false });
  expect(await (await call("/auth/discover", null, { method: "POST", body: { email: "aya@else.jp" } })).json()).toEqual({});
  const back = await signIn({ sub: "okta-aya", email: "aya@acme.co.jp", name: "Aya" });
  expect(back.status).toBe(302);
  expect(back.headers.get("location")).toContain("/sso/done?code=");
  expect(back.headers.get("location")).not.toMatch(/token=/);
  const code = hashParams(back).get("code");
  expect((await call("/sso/exchange", null, { method: "POST", body: { code, client: "ios" } })).status).toBe(400);
  const session = await (await call("/sso/exchange", null, { method: "POST", body: { code, client: "web" } })).json();
  expect(session.orgId).toBe(ORG);
  // Once.
  expect((await call("/sso/exchange", null, { method: "POST", body: { code, client: "web" } })).status).toBe(400);
  expect((await call(`/members?orgId=${ORG}`, session.token)).status).toBe(200);
  const joined = await env.DB.prepare("SELECT m.joined_via, s.auth_method, s.sso_org_id FROM memberships m JOIN sessions s ON s.github_id = m.user_github_id WHERE m.org_id = ?1 AND s.token = ?2").bind(ORG, await sessionKey(session.token)).first();
  expect(joined).toEqual({ joined_via: "sso", auth_method: "sso", sso_org_id: ORG });
  // An existing, proved account is the same person, not a second one.
  const mika = await signIn({ sub: "okta-mika", email: "mika@acme.co.jp", name: "Mika" });
  const mikaSession = await (await call("/sso/exchange", null, { method: "POST", body: { code: hashParams(mika).get("code"), client: "web" } })).json();
  expect(mikaSession.userId).toBe("7803");
});

test("a sign-in a browser started with its secret is traded only by that browser", async () => {
  await activate();
  const verifier = "browser-a-secret-that-only-this-page-keeps";
  const bind = b64url(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
  const exchange = (code, extra = {}) => call("/sso/exchange", null, { method: "POST", body: { code, client: "web", ...extra } });

  // Opened in a browser that started nothing (no secret), or one with a
  // sign-in of its own under way (another secret): refused, and the code is
  // still good for the browser that started it.
  let code = hashParams(await signIn({ sub: "okta-aya", email: "aya@acme.co.jp", name: "Aya" }, { bind })).get("code");
  expect((await exchange(code)).status).toBe(400);
  expect((await exchange(code, { verifier: "browser-b-secret" })).status).toBe(400);
  const session = await (await exchange(code, { verifier })).json();
  expect(session.token).toBeTruthy();
  // Once.
  expect((await exchange(code, { verifier })).status).toBe(400);

  // A browser holding a secret takes no code that was not started with it:
  // an unbound one sent from elsewhere does not sign it in either.
  code = hashParams(await signIn({ sub: "okta-mika", email: "mika@acme.co.jp", name: "Mika" })).get("code");
  expect((await exchange(code, { verifier })).status).toBe(400);
  // An app from before the secret, which sends none, still finishes its own.
  expect((await (await exchange(code)).json()).userId).toBe("7803");
});

test("every check on the token refuses: audience, nonce, unproved address, other domain, no signature, a replayed state", async () => {
  await activate();
  const refused = async (mutate, want) => {
    const back = await signIn({ sub: "okta-x", email: "x@acme.co.jp", name: "X" }, { mutate });
    const error = hashParams(back).get("error") || "";
    expect(error, want).toMatch(want);
  };
  await refused((c) => ({ ...c, aud: "someone-else" }), /different application/);
  await refused((c) => ({ ...c, nonce: "stale" }), /not for this sign-in/);
  await refused((c) => ({ ...c, email_verified: false }), /verified email/);
  await refused((c) => ({ ...c, email: "x@elsewhere.jp" }), /not registered for single sign-on/);
  await refused((c) => ({ ...c, exp: Math.floor(Date.now() / 1000) - 3600 }), /expired/);
  await refused((c) => ({ ...c, iss: "https://evil.test" }), /different issuer/);
  // alg: none
  const start = await call(`/sso/start?orgId=${encodeURIComponent(ORG)}&client=web`);
  const at = where(start);
  const now = Math.floor(Date.now() / 1000);
  tokenAnswer = { id_token: await sign({ iss: ISSUER, aud: "client-1", sub: "s", email: "x@acme.co.jp", email_verified: true, nonce: at.searchParams.get("nonce"), iat: now, exp: now + 60 }, { alg: "none" }) };
  const none = await call(`/sso/callback?code=abc&state=${at.searchParams.get("state")}`);
  expect(hashParams(none).get("error")).toMatch(/not accepted/);
  // The same state twice.
  const again = await call(`/sso/callback?code=abc&state=${at.searchParams.get("state")}`);
  expect(hashParams(again).get("error")).toMatch(/expired/);
  const failures = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE org_id = ?1 AND action = 'auth.login_failed'").bind(ORG).first();
  expect(failures.n).toBeGreaterThanOrEqual(7);
});

test("required: only after the owner came through it; then an email-code sign-in at the domain is refused, the outside owner is not", async () => {
  await activate();
  const { createSession } = await import("../src/db.js");
  const tooEarly = await call("/orgs/sso/enforce", owner, { method: "PUT", body: { orgId: ORG, enforce: true } });
  expect((await tooEarly.json()).code).toBe("sso-recent-required");
  const back = await signIn({ sub: "okta-toru", email: "toru@acme.co.jp", name: "Toru" });
  const viaSso = (await (await call("/sso/exchange", null, { method: "POST", body: { code: hashParams(back).get("code"), client: "web" } })).json()).token;
  const mikaOld = await createSession(env.DB, "7803", "x");
  await env.DB.prepare("UPDATE sessions SET auth_method = 'email_code' WHERE token = ?1").bind(mikaOld).run();
  const on = await call("/orgs/sso/enforce", viaSso, { method: "PUT", body: { orgId: ORG, enforce: true } });
  expect(on.status).toBe(200);
  expect(await on.json()).toMatchObject({ breakGlass: 1 });
  // Mika's code-based session was signed out of this workspace when it was
  // required — not out of the others the account is in.
  expect(await env.DB.prepare("SELECT 1 FROM session_workspaces WHERE token = ?1 AND org_id = ?2 AND ended_at IS NOT NULL").bind(await sessionKey(mikaOld), ORG).first()).toBeTruthy();
  expect((await call(`/members?orgId=${ORG}`, mikaOld)).status).toBe(403);
  const mikaNew = await createSession(env.DB, "7803", "x");
  expect(await (await call("/me?view=restore", mikaNew)).json())
    .toEqual({ login: "u:mika@acme.co.jp", orgs: [{ id: ORG }] });
  expect(await (await call("/me", mikaNew)).json()).toMatchObject({ emailManaged: true, emailEditable: false });
  const mode = await call(`/orgs/mode?orgId=${ORG}`, mikaNew);
  expect(mode.status).toBe(403);
  expect(await mode.json()).toMatchObject({ code: "sso-required" });
  const refused = await call(`/members?orgId=${ORG}`, mikaNew);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: "sso-required" });
  // The owner at an outside address is the way in if the provider fails.
  const root = await createSession(env.DB, "7802", "x");
  expect((await call(`/members?orgId=${ORG}`, root)).status).toBe(200);
  expect((await call(`/members?orgId=${ORG}`, viaSso)).status).toBe(200);
  // And an SSO sign-in lasts only its hours.
  await env.DB.prepare("UPDATE sessions SET created_at = ?2 WHERE token = ?1").bind(await sessionKey(viaSso), new Date(Date.now() - 25 * 3_600_000).toISOString()).run();
  const stale = await call(`/members?orgId=${ORG}`, viaSso);
  expect(stale.status).toBe(401);
  expect((await stale.json()).code).toBe("sso-reauth");
});

// ---- Accounts that claimed an address before it was proved ----

test("an unproved member at the address keeps nothing of the registrant's once SSO proves it", async () => {
  await activate();
  const { upsertUser, upsertMembership, createSession } = await import("../src/db.js");
  // Registered with a password by someone who never proved the address, and
  // let in by an invitation.
  await upsertUser(env.DB, { githubId: "email:pat@acme.co.jp", login: "u:pat@acme.co.jp", name: "Pat", avatarUrl: null, locale: "en" });
  await env.DB.prepare("UPDATE users SET email = 'pat@acme.co.jp', password_hash = 'h', password_salt = 's' WHERE github_id = 'email:pat@acme.co.jp'").run();
  await upsertMembership(env.DB, ORG, "email:pat@acme.co.jp", "member", "invite");
  const registrant = await createSession(env.DB, "email:pat@acme.co.jp", "x");

  const session = await ssoSession({ sub: "okta-pat", email: "pat@acme.co.jp", name: "Pat" });
  expect((await call(`/members?orgId=${ORG}`, session)).status).toBe(200);
  expect((await call("/sessions", registrant)).status).toBe(401);
  const pat = await env.DB.prepare("SELECT password_hash, email_verified_at FROM users WHERE github_id = 'email:pat@acme.co.jp'").first();
  expect(pat.password_hash).toBeNull();
  expect(pat.email_verified_at).toBeTruthy();
});

test("a GitHub member who only typed the address in is not linked to the provider's person", async () => {
  await activate();
  const { upsertUser, upsertMembership } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "9901", login: "patgh", name: "Pat", avatarUrl: null, locale: "en" });
  await env.DB.prepare("UPDATE users SET email = 'pat@acme.co.jp' WHERE github_id = '9901'").run();
  await upsertMembership(env.DB, ORG, "9901", "member", "invite");

  const back = await signIn({ sub: "okta-pat", email: "pat@acme.co.jp", name: "Pat" });
  const session = await (await call("/sso/exchange", null, { method: "POST", body: { code: hashParams(back).get("code"), client: "web" } })).json();
  expect(session.userId).not.toBe("9901");
  expect(session.userId).toMatch(/^sso:/);
  expect((await env.DB.prepare("SELECT email FROM users WHERE github_id = '9901'").first()).email).toBeNull();
});

// ---- A domain the workspace stops owning ----

for (const [how, lose] of [
  ["removed", () => env.DB.prepare("DELETE FROM org_domains WHERE domain = 'acme.co.jp'").run()],
  ["no longer verified", () => env.DB.prepare("UPDATE org_domains SET verified_at = NULL WHERE domain = 'acme.co.jp'").run()],
]) {
  test(`a domain ${how}: its provider no longer signs anyone in, links anyone, or is required`, async () => {
    await activate();
    await env.DB.prepare("INSERT INTO org_sso_policy (org_id, enforce, enforce_since, updated_at) VALUES (?1, 1, ?2, ?2)").bind(ORG, new Date().toISOString()).run();
    await lose();

    expect(await (await call("/auth/discover", null, { method: "POST", body: { email: "aya@acme.co.jp" } })).json()).toEqual({});
    const back = await signIn({ sub: "okta-aya", email: "aya@acme.co.jp", name: "Aya" });
    expect(hashParams(back).get("error")).toMatch(/no longer verified/);
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE email = 'aya@acme.co.jp'").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM sso_identities WHERE subject = 'okta-aya'").first()).toBeNull();
    // An existing member at the domain is not linked to the provider either.
    const mika = await signIn({ sub: "okta-mika", email: "mika@acme.co.jp", name: "Mika" });
    expect(hashParams(mika).get("error")).toMatch(/no longer verified/);
    expect(await env.DB.prepare("SELECT 1 FROM sso_identities WHERE subject = 'okta-mika'").first()).toBeNull();

    // And, as the owners were told, it is no longer required.
    const { createSession } = await import("../src/db.js");
    expect((await call(`/members?orgId=${ORG}`, await createSession(env.DB, "7803", "x"))).status).toBe(200);
  });
}

test("a connection over two domains keeps the one still verified", async () => {
  await activate();
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO org_domains (domain, org_id, verify_token, verified_at, created_by, created_at) VALUES ('acme-group.jp', ?1, 't2', ?2, '7801', ?2)").bind(ORG, now).run();
  await env.DB.prepare("UPDATE sso_connections SET allowed_domains = ?2 WHERE org_id = ?1").bind(ORG, JSON.stringify(["acme.co.jp", "acme-group.jp"])).run();
  // Proved by another workspace since: this one's provider no longer speaks for it.
  await env.DB.prepare("UPDATE org_domains SET org_id = 'team:buyer' WHERE domain = 'acme.co.jp'").run();

  const lost = await signIn({ sub: "okta-aya", email: "aya@acme.co.jp", name: "Aya" });
  expect(hashParams(lost).get("error")).toMatch(/no longer verified/);
  const kept = await signIn({ sub: "okta-ken", email: "ken@acme-group.jp", name: "Ken" });
  expect(kept.headers.get("location")).toContain("/sso/done?code=");
  expect((await (await call("/auth/discover", null, { method: "POST", body: { email: "ken@acme-group.jp" } })).json()).sso).toMatchObject({ orgId: ORG });
});

// ---- The provider ending sign-ins (back-channel logout, refresh check) ----

async function ssoSession(who) {
  const back = await signIn(who);
  const code = hashParams(back).get("code");
  return (await (await call("/sso/exchange", null, { method: "POST", body: { code, client: "web" } })).json()).token;
}
const logoutToken = (over = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return sign({ iss: ISSUER, aud: "client-1", iat: now, exp: now + 120, jti: crypto.randomUUID(), events: { "http://schemas.openid.net/event/backchannel-logout": {} }, ...over });
};
const connId = async () => (await env.DB.prepare("SELECT id FROM sso_connections WHERE org_id = ?1").bind(ORG).first()).id;
const postLogout = async (token, id) => worker.fetch(new Request(`https://api.example.com/sso/oidc/${id || await connId()}/backchannel-logout`, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ logout_token: token }),
}), env, ctx);

test("the provider signs one sign-in out (sid), once; a bad logout token ends nothing", async () => {
  await activate();
  // Sign in twice, as two sign-ins at the provider.
  const sessions = [];
  for (const sid of ["sid-A", "sid-B"]) {
    const start = await call(`/sso/start?orgId=${encodeURIComponent(ORG)}&client=web`);
    const at = where(start);
    expect(at.searchParams.get("scope")).toContain("offline_access");
    const now = Math.floor(Date.now() / 1000);
    claims = { iss: ISSUER, aud: "client-1", sub: "okta-aya", email: "aya@acme.co.jp", email_verified: true, name: "Aya", nonce: at.searchParams.get("nonce"), iat: now, exp: now + 300, sid };
    tokenAnswer = { id_token: await sign(claims), access_token: "at", refresh_token: "rt-aya" };
    const back = await call(`/sso/callback?code=abc&state=${at.searchParams.get("state")}`);
    sessions.push((await (await call("/sso/exchange", null, { method: "POST", body: { code: hashParams(back).get("code"), client: "web" } })).json()).token);
  }
  const stored = await env.DB.prepare("SELECT sso_sid, sso_subject, sso_refresh FROM sessions WHERE token = ?1").bind(await sessionKey(sessions[0])).first();
  expect(stored).toMatchObject({ sso_sid: "sid-A", sso_subject: "okta-aya" });
  // Sealed for this session in this workspace: copied to another row, it
  // does not open.
  expect(stored.sso_refresh).toMatch(/^v2:/);
  expect(stored.sso_refresh).not.toContain("rt-aya");
  {
    const { openSecret } = await import("../src/sso.js");
    const key = await sessionKey(sessions[0]);
    expect(await openSecret(env, stored.sso_refresh, `sso-refresh\n${ORG}\n${key}`)).toBe("rt-aya");
    await expect(openSecret(env, stored.sso_refresh, `sso-refresh\n${ORG}\nh1:other`)).rejects.toThrow();
  }

  // Refused: another audience, a nonce, no event, too old, unsigned.
  const now = Math.floor(Date.now() / 1000);
  for (const bad of [
    await logoutToken({ sid: "sid-A", aud: "client-2" }),
    await logoutToken({ sid: "sid-A", nonce: "n" }),
    await logoutToken({ sid: "sid-A", events: {} }),
    await logoutToken({ sid: "sid-A", iat: now - 3600, exp: now + 60 }),
    await logoutToken({}),
    await sign({ iss: ISSUER, aud: "client-1", iat: now, jti: "x", sid: "sid-A", events: { "http://schemas.openid.net/event/backchannel-logout": {} } }, { alg: "none" }),
  ]) {
    const res = await postLogout(bad);
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
  }
  expect((await call(`/members?orgId=${ORG}`, sessions[0])).status).toBe(200);
  expect((await postLogout(await logoutToken({ sid: "sid-A" }), "nope")).status).toBe(400);

  const token = await logoutToken({ sid: "sid-A", sub: "okta-aya" });
  expect((await postLogout(token)).status).toBe(200);
  expect((await call(`/members?orgId=${ORG}`, sessions[0])).status).toBe(401);
  // The other sign-in at the provider is still on.
  expect((await call(`/members?orgId=${ORG}`, sessions[1])).status).toBe(200);
  // The same token again is refused.
  expect((await postLogout(token)).status).toBe(400);
  const row = await env.DB.prepare("SELECT action FROM audit_events WHERE org_id = ?1 AND action = 'sso.idp_signed_out'").bind(ORG).first();
  expect(row).toBeTruthy();
});

test("the provider signs a person out everywhere (sub); others stay in", async () => {
  await activate();
  const aya = await ssoSession({ sub: "okta-aya", email: "aya@acme.co.jp", name: "Aya" });
  const aya2 = await ssoSession({ sub: "okta-aya", email: "aya@acme.co.jp", name: "Aya" });
  const mika = await ssoSession({ sub: "okta-mika", email: "mika@acme.co.jp", name: "Mika" });
  expect((await postLogout(await logoutToken({ sub: "okta-aya" }))).status).toBe(200);
  expect((await call(`/members?orgId=${ORG}`, aya)).status).toBe(401);
  expect((await call(`/members?orgId=${ORG}`, aya2)).status).toBe(401);
  expect((await call(`/members?orgId=${ORG}`, mika)).status).toBe(200);
  const shown = await (await call(`/orgs/sso?orgId=${ORG}`, owner)).json();
  expect(shown.connections[0].logoutUrl).toMatch(/\/sso\/oidc\/.+\/backchannel-logout$/);
});

test("now and then the provider is asked again: a refreshed token is kept, a refused one ends the session", async () => {
  await activate();
  const { checkSsoGrants } = await import("../src/sso.js");
  tokenAnswer = null;
  const start = await call(`/sso/start?orgId=${encodeURIComponent(ORG)}&client=web`);
  const at = where(start);
  const now = Math.floor(Date.now() / 1000);
  claims = { iss: ISSUER, aud: "client-1", sub: "okta-aya", email: "aya@acme.co.jp", email_verified: true, name: "Aya", nonce: at.searchParams.get("nonce"), iat: now, exp: now + 300 };
  tokenAnswer = { id_token: await sign(claims), access_token: "at", refresh_token: "rt-1" };
  const back = await call(`/sso/callback?code=abc&state=${at.searchParams.get("state")}`);
  const aya = (await (await call("/sso/exchange", null, { method: "POST", body: { code: hashParams(back).get("code"), client: "web" } })).json()).token;
  // Not due yet.
  expect((await checkSsoGrants(env)).checked).toBe(0);
  const later = Date.now() + 11 * 60_000;
  refreshAnswer = () => Response.json({ access_token: "at2", refresh_token: "rt-2" });
  expect(await checkSsoGrants(env, { now: later })).toEqual({ checked: 1, ended: 0 });
  expect(refreshSeen).toEqual(["rt-1"]);
  // A provider that cannot answer ends nothing.
  refreshAnswer = () => Response.json({ error: "temporarily_unavailable" }, { status: 503 });
  expect(await checkSsoGrants(env, { now: later + 11 * 60_000 })).toEqual({ checked: 1, ended: 0 });
  expect(refreshSeen[1]).toBe("rt-2");
  expect((await call(`/members?orgId=${ORG}`, aya)).status).toBe(200);
  // Switched off at the provider.
  refreshAnswer = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  expect(await checkSsoGrants(env, { now: later + 22 * 60_000 })).toEqual({ checked: 1, ended: 1 });
  expect((await call(`/members?orgId=${ORG}`, aya)).status).toBe(401);
  const row = await env.DB.prepare("SELECT action FROM audit_events WHERE org_id = ?1 AND action = 'sso.session_revoked'").bind(ORG).first();
  expect(row).toBeTruthy();
});

