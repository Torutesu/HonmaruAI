import { env } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";

// SCIM 2.0 (docs/sso-and-domain-join.md §11): the company's identity
// provider adds people and takes them out, and a person it stops loses every
// session at once. Only the workspace's verified domains, and never an owner.

const ORG = "team:acme";
let owner;
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const call = async (path, { token, key, method = "GET", body, db = env.DB } = {}) => {
  const res = await worker.fetch(new Request(`https://example.com${path}`, {
    method,
    headers: {
      "content-type": "application/scim+json", "cf-connecting-ip": "203.0.113.5",
      ...(token ? { "x-session-token": token } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }), db === env.DB ? env : { ...env, DB: db }, ctx);
  while (pending.length) await pending.shift();
  return res;
};
const makeKey = async (scopes = ["scim:write"]) => {
  const res = await call("/orgs/keys", { token: owner, method: "POST", body: { orgId: ORG, name: "Okta", scopes } });
  expect(res.status).toBe(201);
  return (await res.json()).key;
};
const provision = (key, userName, extra = {}) => call("/scim/v2/Users", {
  key, method: "POST",
  body: { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName, name: { givenName: "Ken", familyName: "Sato" }, emails: [{ value: userName, primary: true }], active: true, ...extra },
});
const isMember = async (githubId) => Boolean(await env.DB.prepare("SELECT 1 FROM memberships WHERE org_id = ?1 AND user_github_id = ?2").bind(ORG, githubId).first());

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await env.DB.exec("DELETE FROM rate_limits; DELETE FROM audit_events; DELETE FROM sessions; DELETE FROM memberships; DELETE FROM org_keys; DELETE FROM org_key_ips; DELETE FROM org_domains; DELETE FROM users; DELETE FROM scim_users; DELETE FROM scim_groups; DELETE FROM user_groups; DELETE FROM user_group_members;");
  const { createSession, upsertUser, upsertMembership } = await import("../src/db.js");
  for (const [id, login, name, role, email] of [["8601", "u:toru@acme.jp", "Toru", "owner", "toru@acme.jp"], ["8602", "u:aya@acme.jp", "Aya", "member", "aya@acme.jp"]]) {
    await upsertUser(env.DB, { githubId: id, login, name, avatarUrl: null, locale: "en" });
    await env.DB.prepare("UPDATE users SET email = ?2 WHERE github_id = ?1").bind(id, email).run();
    await upsertMembership(env.DB, ORG, id, role);
  }
  await env.DB.prepare("INSERT INTO org_domains (domain, org_id, verify_token, verified_at, created_by, created_at) VALUES ('acme.jp', ?1, 't', ?2, '8601', ?2)")
    .bind(ORG, new Date().toISOString()).run();
  owner = await createSession(env.DB, "8601", "x");
});

test("a key without scim:write, or no key, is refused; the provider config is served", async () => {
  expect((await call("/scim/v2/Users")).status).toBe(401);
  const readOnly = await makeKey(["members:read"]);
  expect((await call("/scim/v2/Users", { key: readOnly })).status).toBe(403);
  const key = await makeKey();
  const config = await (await call("/scim/v2/ServiceProviderConfig", { key })).json();
  expect(config.patch.supported).toBe(true);
  expect(config.bulk.supported).toBe(false);
  const list = await call("/scim/v2/Users", { key });
  expect(list.headers.get("content-type")).toBe("application/scim+json");
  expect((await list.json()).totalResults).toBe(0);
});

test("provisioning: a new person joins; the same address twice is a conflict; another company's domain is refused", async () => {
  const key = await makeKey();
  const made = await provision(key, "ken@acme.jp");
  expect(made.status).toBe(201);
  const user = await made.json();
  expect(user).toMatchObject({ userName: "ken@acme.jp", active: true, displayName: "Ken Sato" });
  const row = await env.DB.prepare("SELECT user_github_id FROM scim_users WHERE id = ?1").bind(user.id).first();
  expect(row.user_github_id).toMatch(/^scim:/);
  expect(await isMember(row.user_github_id)).toBe(true);
  const via = await env.DB.prepare("SELECT joined_via FROM memberships WHERE org_id = ?1 AND user_github_id = ?2").bind(ORG, row.user_github_id).first();
  expect(via.joined_via).toBe("scim");

  const again = await provision(key, "KEN@acme.jp");
  expect(again.status).toBe(409);
  expect((await again.json()).scimType).toBe("uniqueness");
  const outside = await provision(key, "someone@gmail.com");
  expect(outside.status).toBe(400);
  expect((await outside.json()).scimType).toBe("invalidValue");

  // The filter every provider sends before it creates someone.
  const found = await (await call(`/scim/v2/Users?filter=${encodeURIComponent('userName eq "ken@acme.jp"')}`, { key })).json();
  expect(found.totalResults).toBe(1);
  expect(found.Resources[0].id).toBe(user.id);
  expect((await call(`/scim/v2/Users?filter=${encodeURIComponent('title co "x"')}`, { key })).status).toBe(400);
});

test("someone already here is linked, not duplicated", async () => {
  const key = await makeKey();
  const user = await (await provision(key, "aya@acme.jp")).json();
  const row = await env.DB.prepare("SELECT user_github_id FROM scim_users WHERE id = ?1").bind(user.id).first();
  expect(row.user_github_id).toBe("8602");
  const role = await env.DB.prepare("SELECT role FROM memberships WHERE org_id = ?1 AND user_github_id = '8602'").bind(ORG).first();
  expect(role.role).toBe("member");
});

test("deactivated: out of the workspace and every session signed out of it at once; active again brings them back", async () => {
  const key = await makeKey();
  const user = await (await provision(key, "aya@acme.jp")).json();
  const { createSession } = await import("../src/db.js");
  await createSession(env.DB, "8602", "x");
  await createSession(env.DB, "8602", "y");
  // Okta's way: {path: "active", value: false}.
  const off = await call(`/scim/v2/Users/${user.id}`, { key, method: "PATCH", body: { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", path: "active", value: false }] } });
  expect(off.status).toBe(200);
  expect((await off.json()).active).toBe(false);
  expect(await isMember("8602")).toBe(false);
  // Out of this workspace on every device; not out of anyone else's.
  const ended = await env.DB.prepare("SELECT COUNT(*) AS n FROM session_workspaces w JOIN sessions s ON s.token = w.token WHERE s.github_id = '8602' AND w.org_id = ?1 AND w.ended_at IS NOT NULL").bind(ORG).first();
  expect(ended.n).toBe(2);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE github_id = '8602'").first()).n).toBe(2);
  const logged = await env.DB.prepare("SELECT severity FROM audit_events WHERE org_id = ?1 AND action = 'scim.user_deactivated'").bind(ORG).first();
  expect(logged.severity).toBe("warning");
  // Entra's way: {value: {active: true}}.
  const on = await call(`/scim/v2/Users/${user.id}`, { key, method: "PATCH", body: { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", value: { active: "True" } }] } });
  expect((await on.json()).active).toBe(true);
  expect(await isMember("8602")).toBe(true);
  // DELETE takes them out and forgets the SCIM id.
  expect((await call(`/scim/v2/Users/${user.id}`, { key, method: "DELETE" })).status).toBe(204);
  expect(await isMember("8602")).toBe(false);
  expect((await call(`/scim/v2/Users/${user.id}`, { key })).status).toBe(404);
});

test("deactivated stays deactivated: a fresh sign-in at the domain, an invitation and the relay do not bring them back", async () => {
  const key = await makeKey();
  const user = await (await provision(key, "aya@acme.jp")).json();
  const OTHER = "team:elsewhere";
  const { createSession, upsertMembership } = await import("../src/db.js");
  await upsertMembership(env.DB, OTHER, "8602", "member");
  await env.DB.prepare("UPDATE users SET email_verified_at = ?2 WHERE github_id = ?1").bind("8602", new Date().toISOString()).run();
  await env.DB.prepare("UPDATE org_domains SET join_policy = 'auto' WHERE domain = 'acme.jp'").run();
  const patch = (active) => call(`/scim/v2/Users/${user.id}`, { key, method: "PATCH", body: { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", path: "active", value: active }] } });
  expect((await patch(false)).status).toBe(200);
  expect(await isMember("8602")).toBe(false);

  // A new email-code sign-in: the domain lets everyone else in, not them.
  const fresh = await createSession(env.DB, "8602", "x");
  const { signedIn } = await import("../src/sessions.js");
  await signedIn(env, null, fresh, "8602", "email_code");
  expect(await isMember("8602")).toBe(false);
  // Nor does an invitation.
  const invite = await (await call("/invites/create", { token: owner, method: "POST", body: { orgId: ORG, role: "member" } })).json();
  expect(invite.code).toBeTruthy();
  const accepted = await call("/invites/accept", { token: fresh, method: "POST", body: { code: invite.code } });
  expect(accepted.status).toBe(403);
  expect((await accepted.json()).message).toMatch(/directory/);
  expect(await isMember("8602")).toBe(false);
  // A membership that came back some other way opens nothing, and the
  // directory saying "inactive" again takes it away.
  await upsertMembership(env.DB, ORG, "8602", "member");
  const refused = await call(`/members?orgId=${encodeURIComponent(ORG)}`, { token: fresh });
  expect(refused.status).toBe(403);
  expect((await refused.json()).code).toBe("deactivated");
  const { authorizeOrgAccess } = await import("../src/membership.js");
  const { getSession } = await import("../src/db.js");
  expect((await authorizeOrgAccess(env, await getSession(env.DB, fresh), ORG)).ok).toBe(false);
  expect((await patch(false)).status).toBe(200);
  expect(await isMember("8602")).toBe(false);
  // Their other workspace is not this directory's.
  expect((await call(`/members?orgId=${encodeURIComponent(OTHER)}`, { token: fresh })).status).toBe(200);

  // The directory turning them on again is what lets them back in.
  expect((await patch(true)).status).toBe(200);
  expect(await isMember("8602")).toBe(true);
  expect((await call(`/members?orgId=${encodeURIComponent(ORG)}`, { token: await createSession(env.DB, "8602", "x") })).status).toBe(200);
});

test("an owner is never deactivated by provisioning", async () => {
  const key = await makeKey();
  const user = await (await provision(key, "toru@acme.jp")).json();
  const off = await call(`/scim/v2/Users/${user.id}`, { key, method: "PUT", body: { userName: "toru@acme.jp", active: false } });
  expect(off.status).toBe(403);
  expect(await isMember("8601")).toBe(true);
});

test("groups become user groups, and follow the provider's members", async () => {
  const key = await makeKey();
  const ken = await (await provision(key, "ken@acme.jp")).json();
  const aya = await (await provision(key, "aya@acme.jp")).json();
  const made = await call("/scim/v2/Groups", { key, method: "POST", body: { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "Sales Team", members: [{ value: ken.id }] } });
  expect(made.status).toBe(201);
  const group = await made.json();
  expect(group.members.map((m) => m.value)).toEqual([ken.id]);
  const handle = await env.DB.prepare("SELECT handle, name FROM user_groups WHERE org_id = ?1").bind(ORG).first();
  expect(handle).toEqual({ handle: "sales-team", name: "Sales Team" });

  const patch = (Operations) => call(`/scim/v2/Groups/${group.id}`, { key, method: "PATCH", body: { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations } });
  await patch([{ op: "add", path: "members", value: [{ value: aya.id }] }]);
  const logins = async () => (await env.DB.prepare("SELECT login FROM user_group_members WHERE org_id = ?1 AND handle = 'sales-team' ORDER BY login").bind(ORG).all()).results.map((r) => r.login);
  expect(await logins()).toEqual(["u:aya@acme.jp", "u:ken@acme.jp"]);
  await patch([{ op: "remove", path: `members[value eq "${ken.id}"]` }, { op: "replace", path: "displayName", value: "Sales" }]);
  expect(await logins()).toEqual(["u:aya@acme.jp"]);
  // The handle people have been writing stays; the name follows.
  expect((await env.DB.prepare("SELECT handle, name FROM user_groups WHERE org_id = ?1").bind(ORG).first())).toEqual({ handle: "sales-team", name: "Sales" });

  const byName = await (await call(`/scim/v2/Groups?filter=${encodeURIComponent('displayName eq "sales"')}&excludedAttributes=members`, { key })).json();
  expect(byName.totalResults).toBe(1);
  expect(byName.Resources[0].members).toBeUndefined();

  expect((await call(`/scim/v2/Groups/${group.id}`, { key, method: "DELETE" })).status).toBe(204);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM user_groups WHERE org_id = ?1").bind(ORG).first()).n).toBe(0);
});

function trackReads(matches, fail = () => false) {
  const reads = [];
  const db = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (!matches(sql)) return statement;
      return {
        bind(...values) {
          const bound = statement.bind(...values);
          const read = async (method, args) => {
            reads.push(values);
            if (fail(values)) throw new Error("Test dropped a directory read");
            return bound[method](...args);
          };
          return { all: (...args) => read("all", args), first: (...args) => read("first", args) };
        },
      };
    },
  };
  return { db, reads };
}

test("SCIM hydrates names only for the filtered user page", async () => {
  const key = await makeKey();
  await env.DB.prepare(
    `WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n < 249)
     INSERT INTO scim_users SELECT ?1, printf('%03d', n),
       CASE n WHEN 1 THEN '8602' ELSE printf('missing-%d', n) END,
       printf('user%03d@acme.jp', n), CASE WHEN n < 3 THEN 'match' ELSE NULL END,
       CASE WHEN n = 0 THEN NULL ELSE 'Directory name' END, 1, '2026', '2026' FROM seq`
  ).bind(ORG).run();
  await env.DB.prepare("INSERT INTO scim_users VALUES ('other', 'foreign', '8601', 'foreign@other.test', 'match', NULL, 1, '2026', '2026')").run();

  const names = trackReads((sql) => /SELECT github_id, (?:name|login, name).*FROM users/.test(sql));
  const list = async (query, db = names.db) => (await call(`/scim/v2/Users?${query}`, { key, db })).json();
  const page = await list("startIndex=2&count=2");
  expect(page).toMatchObject({ totalResults: 250, startIndex: 2, itemsPerPage: 2, Resources: [
    { id: "001", displayName: "Aya" }, { id: "002", displayName: "Directory name" },
  ] });
  expect(names.reads).toEqual([[JSON.stringify(["8602", "missing-2"])]]);
  names.reads.length = 0;
  const filter = encodeURIComponent('externalId eq "match"');
  expect(await list(`filter=${filter}&count=0`)).toMatchObject({ totalResults: 3, itemsPerPage: 0, Resources: [] });
  expect(await list("startIndex=999999999999999999999")).toMatchObject({ totalResults: 250, Resources: [] });
  expect(names.reads).toEqual([]);
  expect(await list(`filter=${filter}&startIndex=3`)).toMatchObject({ totalResults: 3, Resources: [{ id: "002" }] });
  expect(await list(`filter=${encodeURIComponent('emails.value eq " USER000@ACME.JP "')}`))
    .toMatchObject({ totalResults: 1, Resources: [{ id: "000", displayName: "user000@acme.jp" }] });
  const capped = await list("count=999");
  expect(capped.itemsPerPage).toBe(200);
  expect(capped.Resources.at(-1).id).toBe("199");

  const dropped = trackReads(
    (sql) => /SELECT github_id, (?:name|login, name).*FROM users/.test(sql),
    ([id]) => id.startsWith("[") || id === "8602",
  );
  expect(await list("count=2", dropped.db)).toMatchObject({ totalResults: 250, Resources: [
    { id: "000", displayName: "user000@acme.jp" }, { id: "001", displayName: "Directory name" },
  ] });
  expect(dropped.reads).toEqual([[JSON.stringify(["missing-0", "8602"])], ["missing-0"], ["8602"]]);
});

test("SCIM reads only visible group members and keeps workspace and member ordering", async () => {
  const key = await makeKey();
  await env.DB.prepare(
    `INSERT INTO scim_users VALUES
      (?1, 'a', '8601', 'z@acme.jp', NULL, NULL, 1, '2026', '2026'),
      (?1, 'z', '8602', 'a@acme.jp', NULL, NULL, 1, '2026', '2026'),
      ('other', 'foreign', '8602', 'foreign@other.test', NULL, NULL, 1, '2026', '2026')`
  ).bind(ORG).run();
  await env.DB.prepare(
    `INSERT INTO scim_groups VALUES
      (?1, '3', 'off-page', '営業', NULL, '2026', '2026'),
      (?1, '2', 'empty', 'Empty', 'External', '2026', '2026'),
      (?1, '1', 'visible', ' Équipe ', NULL, '2026', '2026'),
      ('other', 'foreign', 'visible', 'Équipe', NULL, '2026', '2026')`
  ).bind(ORG).run();
  await env.DB.prepare(
    `INSERT INTO user_group_members VALUES
      (?1, 'visible', 'u:toru@acme.jp'), (?1, 'visible', 'u:aya@acme.jp'),
      (?1, 'off-page', 'u:aya@acme.jp'), ('other', 'visible', 'u:aya@acme.jp')`
  ).bind(ORG).run();

  const matches = (sql) => sql.includes("FROM user_group_members g");
  const members = trackReads(matches, ([, handle]) => handle === "off-page");
  const list = async (query, db = members.db) => (await call(`/scim/v2/Groups?${query}`, { key, db })).json();
  const page = await list("count=2");
  expect(page).toMatchObject({ totalResults: 3, itemsPerPage: 2, Resources: [
    { id: "1", members: [
      { value: "z", display: "a@acme.jp", $ref: "https://example.com/scim/v2/Users/z" },
      { value: "a", display: "z@acme.jp", $ref: "https://example.com/scim/v2/Users/a" },
    ] },
    { id: "2", members: [] },
  ] });
  expect(members.reads).toEqual([[ORG, JSON.stringify(["visible", "empty"])]]);
  members.reads.length = 0;
  const filter = encodeURIComponent('displayName eq "équipe"');
  const excluded = await list(`filter=${filter}&excludedAttributes=MeMbErS`);
  expect(excluded).toMatchObject({ totalResults: 1, Resources: [{ id: "1" }] });
  expect(excluded.Resources[0]).not.toHaveProperty("members");
  expect(await list("count=0")).toMatchObject({ totalResults: 3, Resources: [] });
  expect(members.reads).toEqual([]);
  expect(await list(`filter=${encodeURIComponent('externalId eq "External"')}`))
    .toMatchObject({ totalResults: 1, Resources: [{ id: "2", members: [] }] });

  const dropped = trackReads(matches, ([, handle]) => handle.startsWith("["));
  expect(await list("count=2", dropped.db)).toEqual(page);
  expect(dropped.reads).toEqual([[ORG, JSON.stringify(["visible", "empty"])], [ORG, "visible"], [ORG, "empty"]]);
  const unavailable = trackReads(matches, () => true);
  expect((await call("/scim/v2/Groups?count=2", { key, db: unavailable.db })).status).toBe(500);
});
