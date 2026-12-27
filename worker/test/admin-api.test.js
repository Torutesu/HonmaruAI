import { env } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { ipAllowed, parseCidr } from "../src/orgKeys.js";
import { memberRef } from "../src/team.js";

// A workspace's own keys and the admin API they open
// (docs/admin-controls.md §2): only an owner makes one, the value is shown
// once, and a key does what its scopes say — never read a message, never
// touch an owner.

const ORG = "team:hr";
let owner; let admin;
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const call = async (path, { token, key, method = "GET", body, ip = "203.0.113.5", headers = {}, bindings = env } = {}) => {
  const res = await worker.fetch(new Request(`https://example.com${path}`, {
    method,
    headers: {
      "content-type": "application/json", "cf-connecting-ip": ip,
      ...(token ? { "x-session-token": token } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }), bindings, ctx);
  while (pending.length) await pending.shift();
  return res;
};
const makeKey = async (extra = {}) => {
  const res = await call("/orgs/keys", { token: owner, method: "POST", body: { orgId: ORG, name: "Workday", scopes: ["members:read", "members:write", "channels:read", "channels:write", "audit:read"], ...extra } });
  expect(res.status).toBe(201);
  return res.json();
};

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await env.DB.exec("DELETE FROM rate_limits; DELETE FROM audit_events; DELETE FROM sessions; DELETE FROM memberships; DELETE FROM org_keys; DELETE FROM org_key_ips; DELETE FROM admin_idempotency; DELETE FROM businesses; DELETE FROM invites; DELETE FROM conversation_members;");
  const { createSession, upsertUser, upsertMembership } = await import("../src/db.js");
  for (const [id, login, name, role, email] of [["7601", "u:toru@hr.jp", "Toru", "owner", "toru@hr.jp"], ["7602", "u:mika@hr.jp", "Mika", "admin", "mika@hr.jp"], ["7603", "u:aya@hr.jp", "Aya", "member", "aya@hr.jp"]]) {
    await upsertUser(env.DB, { githubId: id, login, name, avatarUrl: null, locale: "en" });
    await env.DB.prepare("UPDATE users SET email = ?2 WHERE github_id = ?1").bind(id, email).run();
    await upsertMembership(env.DB, ORG, id, role);
  }
  owner = await createSession(env.DB, "7601", "x");
  admin = await createSession(env.DB, "7602", "x");
});

test("address ranges: IPv4 and IPv6, a single address, and nonsense refused", () => {
  expect(ipAllowed("203.0.113.9", ["203.0.113.0/24"])).toBe(true);
  expect(ipAllowed("203.0.114.9", ["203.0.113.0/24"])).toBe(false);
  expect(ipAllowed("198.51.100.7", ["198.51.100.7"])).toBe(true);
  expect(ipAllowed("2001:db8::1", ["2001:db8::/32"])).toBe(true);
  expect(ipAllowed("2001:db9::1", ["2001:db8::/32"])).toBe(false);
  expect(ipAllowed("203.0.113.9", ["2001:db8::/32"])).toBe(false);
  expect(parseCidr("300.1.1.1/8")).toBe(null);
  expect(parseCidr("10.0.0.0/33")).toBe(null);
});

test("only an owner makes a key; its value is shown once and never again", async () => {
  expect((await call("/orgs/keys", { token: admin, method: "POST", body: { orgId: ORG, name: "x", scopes: ["members:read"] } })).status).toBe(403);
  const made = await makeKey();
  expect(made.key).toMatch(/^hmo_[0-9a-f]{64}$/);
  expect(made.expiresAt).toBeTruthy();
  const listed = await (await call(`/orgs/keys?orgId=${ORG}`, { token: admin })).json();
  expect(listed.canEdit).toBe(false);
  expect(JSON.stringify(listed)).not.toContain(made.key);
  expect(listed.keys[0]).toMatchObject({ prefix: made.key.slice(0, 12), name: "Workday", revoked: false });
  // Never expiring needs a reason.
  expect((await call("/orgs/keys", { token: owner, method: "POST", body: { orgId: ORG, name: "Forever", scopes: ["members:read"], neverExpires: true } })).status).toBe(400);
  const row = await env.DB.prepare("SELECT severity FROM audit_events WHERE org_id = ?1 AND action = 'org_key.created'").bind(ORG).first();
  expect(row.severity).toBe("critical");
});

test("the admin API: members with their email, a role changed, an owner out of reach, sessions ended", async () => {
  const { key } = await makeKey();
  const none = await call("/admin/v1/members");
  expect(none.status).toBe(401);
  expect((await none.json()).error.code).toBe("invalid_key");
  const list = await (await call("/admin/v1/members", { key })).json();
  expect(list.data.map((m) => m.email).sort()).toEqual(["aya@hr.jp", "mika@hr.jp", "toru@hr.jp"]);
  const aRef = await memberRef(ORG, "7603");
  const tRef = await memberRef(ORG, "7601");
  const up = await call(`/admin/v1/members/${aRef}`, { key, method: "PATCH", body: { role: "admin" } });
  expect(up.status).toBe(200);
  expect((await up.json()).data.role).toBe("admin");
  expect((await call(`/admin/v1/members/${tRef}`, { key, method: "DELETE" })).status).toBe(403);
  expect((await call(`/admin/v1/members/${aRef}`, { key, method: "PATCH", body: { role: "owner" } })).status).toBe(403);
  const { createSession } = await import("../src/db.js");
  await createSession(env.DB, "7603", "x");
  expect((await (await call(`/admin/v1/members/${aRef}/sign-out`, { key, method: "POST" })).json()).data.ended).toBe(1);
  expect((await call(`/admin/v1/members/${aRef}`, { key, method: "DELETE" })).status).toBe(200);
  expect(await env.DB.prepare("SELECT 1 FROM memberships WHERE org_id = ?1 AND user_github_id = '7603'").bind(ORG).first()).toBe(null);
  // Recorded as the key, not as a person.
  const removed = JSON.parse((await env.DB.prepare("SELECT body FROM audit_events WHERE org_id = ?1 AND action = 'member.removed'").bind(ORG).first()).body);
  expect(removed.actor).toMatchObject({ type: "api_key", name: "Workday", via: { type: "org_key" } });
});

function trackEmailReads({ failGroup = false, failId } = {}) {
  const grouped = [];
  const individual = [];
  const bindings = {
    ...env,
    DB: {
      prepare(sql) {
        const statement = env.DB.prepare(sql);
        if (/^SELECT github_id, email FROM users/i.test(sql)) {
          return { bind: (ids) => ({ async all() {
            grouped.push(JSON.parse(ids));
            if (failGroup) throw new Error("grouped email read failed");
            return statement.bind(ids).all();
          } }) };
        }
        if (/^SELECT email FROM users/i.test(sql)) {
          return { bind: (id) => ({ async first() {
            individual.push(id);
            if (id === failId) throw new Error("individual email read failed");
            return statement.bind(id).first();
          } }) };
        }
        return statement;
      },
    },
  };
  return { bindings, grouped, individual };
}

test("member pages read emails only for their workspace and page, preserving order and guest channels", async () => {
  const { key } = await makeKey({ scopes: ["members:read"] });
  await env.DB.prepare("UPDATE memberships SET created_at = '2026-01-01' WHERE org_id = ?1").bind(ORG).run();
  await env.DB.prepare("UPDATE memberships SET role = 'guest' WHERE org_id = ?1 AND user_github_id = '7602'").bind(ORG).run();
  await env.DB.prepare("UPDATE users SET email = NULL WHERE github_id = '7603'").run();
  await env.DB.prepare(`INSERT INTO users (github_id, login, email, created_at)
    VALUES ('external-member', 'u:external@example.test', 'external@example.test', '2026-01-01')`).run();
  await env.DB.prepare(`INSERT INTO memberships (org_id, user_github_id, created_at)
    VALUES ('other-team', 'external-member', '2026-01-01')`).run();
  await env.DB.prepare(`INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES
    (?1, 'b:guest-room', 'u:mika@hr.jp', '2026-01-01'),
    ('other-team', 'b:other-room', 'u:mika@hr.jp', '2026-01-01')`).bind(ORG).run();

  const { bindings, grouped, individual } = trackEmailReads();
  const get = async (query) => {
    const res = await call(`/admin/v1/members?${query}`, { key, bindings });
    expect(res.status).toBe(200);
    return res.json();
  };
  const first = await get(`limit=2&cursor=${encodeURIComponent(btoa("-1"))}`);
  expect(first).toEqual({ data: [
    { ref: await memberRef(ORG, "7601"), name: "Toru", email: "toru@hr.jp", role: "owner", joined_at: "2026-01-01", joined_via: null },
    { ref: await memberRef(ORG, "7602"), name: "Mika", email: "mika@hr.jp", role: "guest", joined_at: "2026-01-01", joined_via: null, channels: ["guest-room"] },
  ], next_cursor: btoa("2") });
  const last = await get(`limit=2&cursor=${encodeURIComponent(first.next_cursor)}`);
  expect(last.data).toHaveLength(1);
  expect(last.data[0]).toMatchObject({ ref: await memberRef(ORG, "7603"), email: null });
  expect(last.next_cursor).toBeNull();
  expect(await get(`cursor=${encodeURIComponent(btoa("3"))}`)).toEqual({ data: [], next_cursor: null });
  expect(grouped).toEqual([["7601", "7602"]]);
  expect(individual).toEqual(["7603"]);
});

test("member pages retry failed grouped email reads per member and missing emails stay null", async () => {
  const { key } = await makeKey();
  await env.DB.prepare("UPDATE memberships SET created_at = '2026-01-01' WHERE org_id = ?1").bind(ORG).run();
  const { bindings, grouped, individual } = trackEmailReads({ failGroup: true, failId: "7602" });
  const page = await call("/admin/v1/members?limit=2", { key, bindings });
  expect(page.status).toBe(200);
  expect((await page.json()).data.map(({ email }) => email)).toEqual(["toru@hr.jp", null]);
  expect(grouped).toEqual([["7601", "7602"]]);
  expect(individual).toEqual(["7601", "7602"]);

  const single = await call(`/admin/v1/members/${await memberRef(ORG, "7602")}`, { key, bindings });
  expect(single.status).toBe(200);
  expect((await single.json()).data.email).toBeNull();
  expect(grouped).toHaveLength(1);
  expect(individual).toEqual(["7601", "7602", "7602"]);
});

test("the API describes itself without a key", async () => {
  const spec = await (await call("/admin/v1/openapi.json")).json();
  expect(spec.openapi).toBe("3.0.3");
  expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(["/members", "/members/{ref}", "/invites", "/channels", "/audit/logs"]));
});

test("scopes are kept to: a key that reads channels cannot read people", async () => {
  const { key } = await makeKey({ scopes: ["channels:read"] });
  const res = await call("/admin/v1/members", { key });
  expect(res.status).toBe(403);
  expect((await res.json()).error.code).toBe("insufficient_scope");
  expect((await call("/admin/v1/channels", { key })).status).toBe(200);
});

test("channels: made private with people by email, one taken out, archived — and an Idempotency-Key answers once", async () => {
  const { key } = await makeKey();
  const first = await call("/admin/v1/channels", { key, method: "POST", body: { name: "Payroll", private: true, members: ["mika@hr.jp", "aya@hr.jp"] }, headers: { "idempotency-key": "make-payroll" } });
  expect(first.status).toBe(201);
  const again = await call("/admin/v1/channels", { key, method: "POST", body: { name: "Payroll", private: true, members: ["mika@hr.jp"] }, headers: { "idempotency-key": "make-payroll" } });
  expect(again.status).toBe(201);
  expect(again.headers.get("idempotent-replayed")).toBe("true");
  expect(await again.json()).toEqual(await first.json());
  const out = await call("/admin/v1/channels/payroll/members", { key, method: "PUT", body: { remove: [await memberRef(ORG, "7603")] } });
  expect((await out.json()).data.removed).toHaveLength(1);
  expect((await call("/admin/v1/channels/payroll", { key, method: "PATCH", body: { archived: true } })).status).toBe(200);
  const { listBusinesses } = await import("../src/db.js");
  expect((await listBusinesses(env.DB, ORG, { viewer: "u:mika@hr.jp" })).map((b) => b.slug)).not.toContain("payroll");
});

test("invitations made and withdrawn; the audit log read by key", async () => {
  const { key } = await makeKey();
  const inv = await (await call("/admin/v1/invites", { key, method: "POST", body: { role: "member" } })).json();
  expect(inv.data.code).toMatch(/^[0-9a-f]{32}$/);
  expect((await call(`/admin/v1/invites/${inv.data.ref}`, { key, method: "DELETE" })).status).toBe(200);
  const log = await (await call("/admin/v1/audit/logs", { key })).json();
  expect(log.data.map((e) => e.action)).toEqual(expect.arrayContaining(["invite.created", "invite.revoked"]));
});

test("a key refuses addresses it was not given, and stops when revoked or expired", async () => {
  const { key, id } = await makeKey({ allowedIps: ["203.0.113.0/24"] });
  expect((await call("/admin/v1/members", { key, ip: "203.0.113.77" })).status).toBe(200);
  const far = await call("/admin/v1/members", { key, ip: "198.51.100.1" });
  expect(far.status).toBe(403);
  expect((await far.json()).error.code).toBe("ip_not_allowed");
  await env.DB.prepare("UPDATE org_keys SET expires_at = ?2 WHERE id = ?1").bind(id, new Date(Date.now() - 1000).toISOString()).run();
  expect((await (await call("/admin/v1/members", { key })).json()).error.code).toBe("key_expired");
  await env.DB.prepare("UPDATE org_keys SET expires_at = NULL WHERE id = ?1").bind(id).run();
  expect((await call(`/orgs/keys/${id}?orgId=${ORG}`, { token: owner, method: "DELETE" })).status).toBe(200);
  expect((await call("/admin/v1/members", { key })).status).toBe(401);
});

test("a key used from somewhere new is noted in the log", async () => {
  const { key } = await makeKey();
  await call("/admin/v1/channels", { key, ip: "203.0.113.5" });
  await env.DB.prepare("UPDATE org_keys SET last_used_at = ?1").bind(new Date(Date.now() - 600000).toISOString()).run();
  await call("/admin/v1/channels", { key, ip: "198.51.100.44" });
  const seen = await env.DB.prepare("SELECT severity FROM audit_events WHERE org_id = ?1 AND action = 'org_key.used_from_new_ip'").bind(ORG).first();
  expect(seen?.severity).toBe("warning");
});

test("a workspace's key signs a person out of that workspace, not out of every other one they are in", async () => {
  const { key } = await makeKey();
  const { createSession, upsertMembership } = await import("../src/db.js");
  // Aya also works in someone else's workspace.
  await upsertMembership(env.DB, "team:other", "7603", "member");
  const aya = await createSession(env.DB, "7603", "x");
  const aRef = await memberRef(ORG, "7603");
  expect((await call(`/admin/v1/members/${aRef}/sign-out`, { key, method: "POST" })).status).toBe(200);
  expect((await call(`/businesses?orgId=${encodeURIComponent(ORG)}`, { token: aya })).status).toBe(401);
  expect((await call(`/businesses?orgId=${encodeURIComponent("team:other")}`, { token: aya })).status).toBe(200);
});

// An Idempotency-Key was written down only once its request had finished, so
// two copies sent together both made an invitation; and one older than a day
// was ignored on reading but kept the new answer from being written, so every
// retry after that made another.

const invite = (key, idem, over = env) => worker.fetch(new Request("https://example.com/admin/v1/invites", {
  method: "POST",
  headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.5", authorization: `Bearer ${key}`, "idempotency-key": idem },
  body: JSON.stringify({ role: "member" }),
}), over, ctx);
const invites = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM invites WHERE org_id = ?1").bind(ORG).first()).n;

test("an Idempotency-Key used again after its day is a new request, and its retries replay that one", async () => {
  const { key } = await makeKey();
  const keyId = (await env.DB.prepare("SELECT id FROM org_keys WHERE org_id = ?1").bind(ORG).first()).id;
  await env.DB.prepare("INSERT INTO admin_idempotency (key_id, idem_key, status, body, created_at) VALUES (?1, 'daily-onboarding', 201, '{\"old\":true}', ?2)")
    .bind(keyId, new Date(Date.now() - 25 * 3_600_000).toISOString()).run();
  const fresh = await invite(key, "daily-onboarding");
  expect(fresh.status).toBe(201);
  expect(fresh.headers.get("idempotent-replayed")).toBeNull();
  const retry = await invite(key, "daily-onboarding");
  expect(retry.headers.get("idempotent-replayed")).toBe("true");
  expect((await retry.json()).data.code).toBe((await fresh.json()).data.code);
  expect(await invites()).toBe(1);
});

test("two copies of one request sent together make one invitation; the second is told to try again, and then gets the first's answer", async () => {
  const { key } = await makeKey();
  let second;
  let held = false;
  const DB = new Proxy(env.DB, {
    get(t, p) {
      if (p === "prepare") {
        return (sql) => {
          const stmt = t.prepare(sql);
          if (held || !/^INSERT INTO invites/.test(sql)) return stmt;
          held = true;
          // The first is making its invitation when the copy arrives.
          return { bind: (...args) => ({ run: async () => { second = await invite(key, "invite-onboarding-123"); return stmt.bind(...args).run(); } }) };
        };
      }
      const v = Reflect.get(t, p);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const first = await invite(key, "invite-onboarding-123", { ...env, DB });
  expect(first.status).toBe(201);
  expect(second.status).toBe(409);
  expect((await second.json()).error.code).toBe("idempotency_in_progress");
  const later = await invite(key, "invite-onboarding-123");
  expect(later.headers.get("idempotent-replayed")).toBe("true");
  expect((await later.json()).data.code).toBe((await first.json()).data.code);
  expect(await invites()).toBe(1);
});

test("a claim on an Idempotency-Key that nobody finished is taken over after ten minutes", async () => {
  const { key } = await makeKey();
  const keyId = (await env.DB.prepare("SELECT id FROM org_keys WHERE org_id = ?1").bind(ORG).first()).id;
  await env.DB.prepare("INSERT INTO admin_idempotency (key_id, idem_key, status, body, created_at) VALUES (?1, 'stuck', 0, '', ?2)")
    .bind(keyId, new Date(Date.now() - 60_000).toISOString()).run();
  expect((await invite(key, "stuck")).status).toBe(409);
  await env.DB.prepare("UPDATE admin_idempotency SET created_at = ?2 WHERE key_id = ?1").bind(keyId, new Date(Date.now() - 11 * 60_000).toISOString()).run();
  expect((await invite(key, "stuck")).status).toBe(201);
  expect((await invite(key, "stuck")).headers.get("idempotent-replayed")).toBe("true");
  expect(await invites()).toBe(1);
});

test('a deleted managed room cannot be restored or repopulated through the admin API',async()=>{
  const {key}=await makeKey();
  expect((await call('/admin/v1/channels',{key,method:'POST',body:{name:'Lifecycle',private:true,members:['toru@hr.jp']}})).status).toBe(201);
  const {initializeRoomRoles,deleteManagedRoom}=await import('../src/harness/roomRoles.js');
  expect(await initializeRoomRoles(env.DB,ORG,'b:lifecycle','7601')).toEqual({version:1});
  expect(await deleteManagedRoom(env.DB,ORG,'b:lifecycle',{actorId:'7601',version:1})).toMatchObject({deleted:true});
  expect((await call('/admin/v1/channels/lifecycle',{key,method:'PATCH',body:{archived:false}})).status).toBe(404);
  expect((await call('/admin/v1/channels/lifecycle/members',{key,method:'PUT',body:{add:['mika@hr.jp']}})).status).toBe(404);
  const listed=await (await call('/admin/v1/channels',{key})).json();
  expect(listed.data.some(room=>room.slug==='lifecycle')).toBe(false);
});

test('managed room bulk edits protect the last admin before adding other members',async()=>{
  const {key}=await makeKey();
  expect((await call('/admin/v1/channels',{key,method:'POST',body:{name:'Managed',private:true,members:['toru@hr.jp']}})).status).toBe(201);
  const {initializeRoomRoles}=await import('../src/harness/roomRoles.js');
  await initializeRoomRoles(env.DB,ORG,'b:managed','7601');
  const response=await call('/admin/v1/channels/managed/members',{key,method:'PUT',body:{add:['mika@hr.jp'],remove:[await memberRef(ORG,'7601')]}});
  expect(response.status).toBe(409);
  const {membersOf}=await import('../src/access.js');
  expect(await membersOf(env.DB,ORG,'b:managed')).toEqual(['u:toru@hr.jp']);
  expect((await call('/admin/v1/channels/managed/members',{key,method:'PUT',body:{add:['mika@hr.jp']}})).status).toBe(200);
  expect(await membersOf(env.DB,ORG,'b:managed')).toContain('u:mika@hr.jp');
});

test('managed archive API updates the room version and rejects a mixed unauthorized rename without partial changes',async()=>{
 const {key}=await makeKey();
 await call('/admin/v1/channels',{key,method:'POST',body:{name:'Lifecycle edit',private:true,members:['toru@hr.jp']}});
 const {initializeRoomRoles}=await import('../src/harness/roomRoles.js');
 await initializeRoomRoles(env.DB,ORG,'b:lifecycle-edit','7601');
 const patch=body=>call('/admin/v1/channels/lifecycle-edit',{key,method:'PATCH',body});
 expect((await patch({name:'Renamed',archived:true,version:1})).status).toBe(200);
 expect(await env.DB.prepare("SELECT version FROM hx_room_access WHERE org_id=?1 AND channel='b:lifecycle-edit'").bind(ORG).first('version')).toBe(2);
 expect((await patch({name:'Stale rename',archived:false,version:1})).status).toBe(409);
 expect(await env.DB.prepare("SELECT name FROM businesses WHERE org_id=?1 AND slug='lifecycle-edit'").bind(ORG).first('name')).toBe('Renamed');
 await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:lifecycle-edit'").bind(ORG).run();
 expect((await patch({name:'Not allowed',archived:false,version:2})).status).toBe(403);
 expect(await env.DB.prepare("SELECT archived_at FROM businesses WHERE org_id=?1 AND slug='lifecycle-edit'").bind(ORG).first('archived_at')).toBeTruthy();
 // Workspace ownership allows restoration but does not enroll or grant reading.
 expect((await patch({archived:false,version:2})).status).toBe(200);
 expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM conversation_members WHERE org_id=?1 AND channel='b:lifecycle-edit'").bind(ORG).first('n')).toBe(0);
});
