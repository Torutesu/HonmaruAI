import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { createSession, sessionKey, upsertUser, upsertMembership } from "../src/db.js";
import worker from "../src/index.js";

async function call(path, token, db = env.DB) {
  const pending = [];
  const response = await worker.fetch(new Request(`https://api.example.test${path}`, {
    headers: token ? { "x-session-token": token } : {},
  }), { ...env, DB: db }, { waitUntil: (work) => pending.push(work) });
  await Promise.allSettled(pending);
  return response;
}

test("restore verifies the session and returns only the usual ordered memberships", async () => {
  await upsertUser(env.DB, { githubId: "1", login: "reader", name: "Reader", locale: "en" });
  for (const org of ["a/new", "z/old", "b/new"]) {
    await upsertMembership(env.DB, org, "1", "member");
  }
  await env.DB.exec("UPDATE memberships SET created_at = '2020-01-02' WHERE org_id IN ('a/new', 'b/new'); UPDATE memberships SET created_at = '2020-01-01' WHERE org_id = 'z/old';");
  await upsertMembership(env.DB, "a/other-account", "2", "member");
  const token = await createSession(env.DB, "1", "");
  const lookups = [];
  const db = {
    prepare(sql) {
      lookups.push(sql);
      return env.DB.prepare(sql);
    },
  };

  const restore = await call("/me?view=restore", token, db);
  expect(restore.status).toBe(200);
  expect(restore.headers.get("cache-control")).toBe("no-store");
  expect(restore.headers.get("vary")).toBe("*");
  const orgs = [{ id: "z/old" }, { id: "a/new" }, { id: "b/new" }];
  expect(await restore.json()).toEqual({ login: "reader", orgs });
  expect(lookups).toHaveLength(3);

  const profile = await (await call("/me", token)).json();
  expect(profile).toMatchObject({
    login: "reader", name: "Reader", emailEditable: true, notificationCopy: { locale: "en" },
  });
  expect(profile.orgs.map(({ id }) => ({ id }))).toEqual(orgs);
  expect(profile.orgs[0]).toMatchObject({ role: "member", icon: null });
  expect(await (await call("/me?orgId=z%2Fold", token)).json()).toEqual({ ...profile, role: "member" });

  await env.DB.prepare("UPDATE sessions SET expires_at = '2000-01-01' WHERE token = ?1")
    .bind(await sessionKey(token)).run();
  expect((await call("/me?view=restore", token)).status).toBe(401);
  expect((await call("/me?view=restore")).status).toBe(401);
  const missingUser = await createSession(env.DB, "3", "");
  expect((await call("/me?view=restore", missingUser)).status).toBe(409);
});
