import assert from "node:assert/strict";
import { env } from "cloudflare:test";
import { beforeEach, test } from "vitest";
import worker from "../src/index.js";
import { createSession, upsertMembership, upsertUser } from "../src/db.js";

const orgId = "personal:app-cards";
const appId = "app-card-fixture";
const tableId = "table-card-fixture";
const date = "2026-10-01T00:00:00.000Z";
const columns = [{ id: "title", name: "Title", type: "text" }];
const definition = { views: [{ id: "ordered", type: "table", name: "Sorted", sort: "-title" }] };
let token;

beforeEach(async () => {
  for (const [id, role] of [["9201", "admin"], ["9202", "member"]]) {
    await upsertUser(env.DB, { githubId: id, login: "card-" + id, name: "Card fixture", locale: "en" });
    await upsertMembership(env.DB, orgId, id, role);
  }
  token = await createSession(env.DB, "9202", "email-auth");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO hx_tables (id, org_id, name, columns, created_by, created_at, updated_at) VALUES (?1, ?2, 'Cards', ?3, '9201', ?4, ?4)")
      .bind(tableId, orgId, JSON.stringify(columns), date),
    env.DB.prepare("INSERT INTO hx_apps (id, org_id, name, table_id, definition, created_by, created_at, updated_at) VALUES (?1, ?2, 'Cards', ?3, ?4, '9201', ?5, ?5)")
      .bind(appId, orgId, tableId, JSON.stringify(definition), date),
    ...[["h", 3], ["d", 0], ["c", 0, "2026-10-02T00:00:00.000Z"], ["b", 0], ["a", 1], ["f", 2], ["e", 2], ["g", 3]].map(([id, position, createdAt = date]) => {
      return env.DB.prepare("INSERT INTO hx_rows (id, table_id, org_id, data, position, created_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, '9201', ?6, ?6)")
        .bind(id, tableId, orgId, JSON.stringify({ title: id }), position, createdAt);
    }),
  ]);
});

function getApp({ preview, db = env.DB } = {}) {
  const url = new URL(`https://example.com/apps/${appId}`);
  url.searchParams.set("orgId", orgId);
  if (preview) url.searchParams.set("preview", preview);
  return worker.fetch(new Request(url, { headers: { "x-session-token": token } }), { ...env, DB: db });
}

function observeRowRead(onRead) {
  return {
    batch: statements => env.DB.batch(statements),
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (!sql.startsWith("SELECT * FROM hx_rows WHERE table_id")) return statement;
      return {
        bind(...values) {
          const bound = statement.bind(...values);
          return { async all() {
            const result = await bound.all();
            await onRead(result.results);
            return result;
          } };
        },
      };
    },
  };
}

test("directory cards read six fresh rows in normal order and full opens compute all views", async () => {
  const full = await (await getApp()).json();
  assert.deepEqual(full.rows.map(row => row.id), ["b", "d", "c", "a", "e", "f", "g", "h"]);
  assert.equal(full.views[0].rows.length, 8);
  assert.deepEqual(await (await getApp({ preview: "unknown" })).json(), full);

  const db = observeRowRead(rows => assert.equal(rows.length, 6));
  const response = await getApp({ preview: "card", db });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await response.json(), { ...full, rows: full.rows.slice(0, 6), views: [] });

  await env.DB.prepare("UPDATE hx_rows SET position = -1 WHERE org_id = ?1 AND table_id = ?2 AND id = 'h'").bind(orgId, tableId).run();
  const fresh = await (await getApp({ preview: "card" })).json();
  assert.equal(fresh.rows[0].id, "h");
});

test("published custom and relation directory cards get complete App data", async () => {
  const custom = { ...definition, custom: { published: "<p>Preview fixture</p>" } };
  const updateDefinition = "UPDATE hx_apps SET definition = ?3 WHERE org_id = ?1 AND id = ?2";
  await env.DB.prepare(updateDefinition).bind(orgId, appId, JSON.stringify(custom)).run();
  const published = await (await getApp()).json();
  assert.equal(published.rows.length, 8);
  assert.deepEqual(await (await getApp({ preview: "card" })).json(), published);

  await env.DB.prepare(updateDefinition).bind(orgId, appId, JSON.stringify(definition)).run();
  const relation = { id: "related", name: "Related", type: "relation", targetEntity: "primary" };
  await env.DB.prepare("UPDATE hx_tables SET columns = ?3 WHERE org_id = ?1 AND id = ?2")
    .bind(orgId, tableId, JSON.stringify([...columns, relation])).run();
  const related = await (await getApp()).json();
  assert.equal(related.rows.length, 8);
  assert.deepEqual(await (await getApp({ preview: "card" })).json(), related);
});

test("directory cards discard rows when access is revoked during the read", async () => {
  let revoked = false;
  const db = observeRowRead(async () => {
    await env.DB.prepare("INSERT INTO hx_app_access (org_id, app_id, visibility, version) VALUES (?1, ?2, 'private', 1)")
      .bind(orgId, appId).run();
    revoked = true;
  });

  const response = await getApp({ preview: "card", db });
  assert.equal(revoked, true);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { message: "No such app." });
  const denied = await getApp({ preview: "card", db: observeRowRead(() => assert.fail("Revoked card read rows")) });
  assert.equal(denied.status, 404);
});
