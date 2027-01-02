import { env } from "cloudflare:test";
import { beforeEach, expect, test, vi } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { computeView, normalizeDefinition, specFromPrompt } from "../src/harness/apps.js";
import { addRow, coerce, deleteRow, normalizeColumns, updateRow } from "../src/harness/tables.js";
import { validateValues } from '../src/harness/tableContract.js';
import { joined, message } from "./helpers.js";

test("column schemas reject explicit unsupported types while retaining omitted-type legacy defaults", () => {
  expect(normalizeColumns([{ name: "Name" }]).columns).toMatchObject([{ name: "Name", type: "text" }]);
  expect(normalizeColumns([{ name: "Date", type: "timestamp" }])).toEqual({ error: "Column Date uses an unsupported type." });
  expect(normalizeColumns([{ name: 'Starts', type: 'datetime' }]).columns).toMatchObject([{type:'datetime'}]);
  const column={id:'starts',name:'Starts',type:'datetime'};
  expect(coerce(column,'2028-03-01T09:30:00+09:00')).toBe('2028-03-01T00:30:00.000Z');
  expect(coerce(column,'2028-02-30T09:30:00Z')).toBeNull();
  expect(validateValues([column],{starts:'2028-03-01T00:30:00Z'})).toEqual([]);
  expect(validateValues([column],{starts:'2028-03-01T00:30'})).toHaveLength(1);
});

test('app edit whose creator access is revoked before the version CAS does not commit',async()=>{
 const {app}=await(await send('POST','/apps',toru,{orgId:ORG,template:'tracker',sample:false})).json();
 const racing={prepare:(...args)=>env.DB.prepare(...args),batch:async statements=>{
   await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).run();
   return env.DB.batch(statements);
 }};
 const {updateApp,getApp}=await import('../src/harness/apps.js');
 const {getTable}=await import('../src/harness/tables.js');
 const columns=(await getTable(env.DB,ORG,app.tableId)).columns;
 const result=await updateApp(racing,ORG,app.id,{name:'Must not commit',columns:[...columns,{name:'Added after revoke'}],expectedVersion:app.version},'9101','9101');
 expect(result).toMatchObject({status:409});
 expect(await getApp(env.DB,ORG,app.id)).toMatchObject({name:app.name,version:app.version});
 expect((await getTable(env.DB,ORG,app.tableId)).columns).toEqual(columns);
});

// The harness (docs/kylon-gap-plan.md): a workspace's mode, its Tables, and
// the Apps built on them. Simple stays the default; the harness routes answer
// in either mode.

const ORG = "personal:harness";
let toru, mika, guest, outsider;
let egressTestEnv = env;
let egressGatewayToken = null;
let egressPoller = null;
let egressBusy = false;
const call = (path, init) => worker.fetch(new Request("https://example.com" + path, init), egressTestEnv);
const headers = (token) => ({ "content-type": "application/json", "x-session-token": token });
const get = (path, token) => call(path, { headers: headers(token) });
const send = (method, path, token, body) => call(path, { method, headers: headers(token), body: JSON.stringify(body) });

function startRemoteMcpGateway() {
  if (egressPoller || !egressGatewayToken) return;
  egressPoller = setInterval(async () => {
    if (egressBusy) return;
    egressBusy = true;
    try {
      const nodeRequest = (path, body = {}) => worker.fetch(new Request(`https://example.com/gateways/${path}`, {
        method: "POST", headers: { authorization: `Bearer ${egressGatewayToken}`, "content-type": "application/json" }, body: JSON.stringify(body),
      }), egressTestEnv);
      const job = (await (await nodeRequest("remote-mcp/claim")).json()).job;
      if (!job) return;
      let result;
      try {
        const response = await fetch(job.request.url, { method: job.request.method,
          headers: Object.fromEntries(job.request.headers.map(({ name, value }) => [name, value])),
          ...(job.request.body == null ? {} : { body: job.request.body }), redirect: "manual" });
        const responseHeaders = {};
        for (const name of ["content-type", "mcp-session-id", "www-authenticate"]) {
          const value = response.headers.get(name);
          if (value) responseHeaders[name] = value;
        }
        result = { status: response.status, headers: responseHeaders, body: Buffer.from(await response.arrayBuffer()).toString("utf8") };
      } catch { result = { error: "Gateway could not complete the Remote MCP HTTPS request." }; }
      await nodeRequest(`remote-mcp/jobs/${job.id}/finish`, { lease: job.lease, result });
    } catch { /* app request assertions report unfinished relay requests */ }
    finally { egressBusy = false; }
  }, 250);
}

function stopRemoteMcpGateway() {
  if (egressPoller) clearInterval(egressPoller);
  egressPoller = null;
  egressBusy = false;
}

beforeEach(async () => {
  egressTestEnv = env;
  egressGatewayToken = null;
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const { createSession, upsertUser, upsertMembership } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "9101", login: "toru", name: "Toru", avatarUrl: null, locale: "ja" });
  await upsertUser(env.DB, { githubId: "9102", login: "mika", name: "Mika", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "9103", login: "gina", name: "Gina", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "9104", login: "nobody", name: "Nobody", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, ORG, "9101", "admin");
  await upsertMembership(env.DB, ORG, "9102", "member");
  await upsertMembership(env.DB, ORG, "9103", "guest");
  await upsertMembership(env.DB, "personal:elsewhere", "9104", "admin");
  toru = await createSession(env.DB, "9101", "gho_toru");
  mika = await createSession(env.DB, "9102", "gho_mika");
  guest = await createSession(env.DB, "9103", "gho_gina");
  outsider = await createSession(env.DB, "9104", "gho_nobody");
});

test("a workspace is simple until an admin makes it a harness", async () => {
  const before = await (await get(`/orgs/mode?orgId=${ORG}`, mika)).json();
  expect(before).toMatchObject({ mode: "simple", canEdit: false, modes: ["simple", "harness"] });

  expect((await send("PUT", "/orgs/mode", mika, { orgId: ORG, mode: "harness" })).status).toBe(403);
  expect((await send("PUT", "/orgs/mode", toru, { orgId: ORG, mode: "kylon" })).status).toBe(400);
  const set = await send("PUT", "/orgs/mode", toru, { orgId: ORG, mode: "harness" });
  expect(set.status).toBe(200);
  expect(await set.json()).toMatchObject({ mode: "harness", canEdit: true });
  expect((await (await get(`/orgs/mode?orgId=${ORG}`, mika)).json()).mode).toBe("harness");

  // And back, losing nothing.
  await send("PUT", "/orgs/mode", toru, { orgId: ORG, mode: "simple" });
  expect((await (await get(`/orgs/mode?orgId=${ORG}`, mika)).json()).mode).toBe("simple");
});

test("Simple-only display preference syncs to the same member, not the workspace or other members", async () => {
  await send("PUT", "/orgs/mode", toru, { orgId: ORG, mode: "harness" });
  const initial = await (await get(`/orgs/mode?orgId=${ORG}`, mika)).json();
  expect(initial).toMatchObject({ mode: "harness", simpleOnly: false, revision: 0 });

  const { ws: mikaSocket, messages: mikaMessages } = await joined(ORG, mika);
  const { ws: toruSocket, messages: toruMessages } = await joined(ORG, toru);
  const saved = await send("PUT", "/hx/display-preference", mika, { orgId: ORG, simpleOnly: true, expectedRevision: 0 });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ simpleOnly: true, revision: 1 });
  const changed = await message(mikaMessages, event => event.name === "display_preference_changed");
  expect(changed?.value).toMatchObject({ orgId: ORG, simpleOnly: true, revision: 1 });
  expect(toruMessages.some(event => event.name === "display_preference_changed")).toBe(false);
  expect((await (await get(`/orgs/mode?orgId=${ORG}`, mika)).json())).toMatchObject({ mode: "harness", simpleOnly: true, revision: 1 });
  expect((await (await get(`/orgs/mode?orgId=${ORG}`, toru)).json())).toMatchObject({ mode: "harness", simpleOnly: false, revision: 0 });

  const invalid = await send("PUT", "/hx/display-preference", mika, { orgId: ORG, simpleOnly: "true", expectedRevision: 0 });
  expect(invalid.status).toBe(400);
  expect((await send("PUT", "/hx/display-preference", outsider, { orgId: ORG, simpleOnly: true, expectedRevision: 0 })).status).toBe(403);
  expect((await send("PUT", "/hx/display-preference", guest, { orgId: ORG, simpleOnly: true, expectedRevision: 0 })).status).toBe(200);
  expect((await (await get(`/orgs/mode?orgId=${ORG}`, mika)).json()).mode).toBe("harness");
  mikaSocket.close();
  toruSocket.close();
});

test("voice vocabulary syncs across a member's devices in Simple mode and stays private", async () => {
  const { upsertMembership } = await import("../src/db.js");
  await upsertMembership(env.DB, "personal:another-workspace", "9102", "member");
  const empty = await (await get(`/hx/dictation-vocabulary?orgId=${ORG}`, mika)).json();
  expect(empty).toEqual({ vocabulary: [], corrections: [], shortcut: "Alt+Shift+V", revision: 0 });
  const { ws: mikaOtherWorkspaceSocket, messages: mikaOtherWorkspaceMessages } = await joined("personal:another-workspace", mika);
  const saved = await send("PUT", "/hx/dictation-vocabulary", mika, {
    orgId: ORG, vocabulary: [" Honmaru ", "Honmaru", "Product Ops"], corrections: [{ from: "honmaru", to: "Honmaru" }], shortcut: "Ctrl+Alt+Q", expectedRevision: 0,
  });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ vocabulary: ["Honmaru", "Product Ops"], corrections: [{ from: "honmaru", to: "Honmaru" }], shortcut: "Ctrl+Alt+Q", revision: 1 });
  const otherWorkspaceEvent = await message(mikaOtherWorkspaceMessages, event => event.name === "dictation_vocabulary_changed");
  expect(otherWorkspaceEvent?.value).toMatchObject({ userId: "9102", revision: 1 });
  expect(await (await get(`/hx/dictation-vocabulary?orgId=${ORG}`, mika)).json()).toMatchObject({ vocabulary: ["Honmaru", "Product Ops"], corrections: [{ from: "honmaru", to: "Honmaru" }], shortcut: "Ctrl+Alt+Q", revision: 1 });
  expect(await (await get("/hx/dictation-vocabulary?orgId=personal%3Aanother-workspace", mika)).json()).toMatchObject({ vocabulary: ["Honmaru", "Product Ops"], shortcut: "Ctrl+Alt+Q", revision: 1 });
  expect(await (await get(`/hx/dictation-vocabulary?orgId=${ORG}`, toru)).json()).toMatchObject({ vocabulary: [], corrections: [], shortcut: "Alt+Shift+V", revision: 0 });
  expect(await (await get(`/hx/dictation-vocabulary?orgId=personal%3Aelsewhere`, outsider)).json()).toMatchObject({ vocabulary: [], corrections: [], shortcut: "Alt+Shift+V", revision: 0 });

  const stale = await send("PUT", "/hx/dictation-vocabulary", mika, { orgId: ORG, vocabulary: ["Other"], expectedRevision: 0 });
  expect(stale.status).toBe(409);
  const conflict = await send("PUT", "/hx/dictation-vocabulary", mika, { orgId: ORG, vocabulary: ["Honmaru"], expectedRevision: 1, shortcut: "Ctrl+R" });
  expect(conflict.status).toBe(400);
  const tooLong = await send("PUT", "/hx/dictation-vocabulary", mika, { orgId: ORG, vocabulary: ["x".repeat(81)], expectedRevision: 1 });
  expect(tooLong.status).toBe(400);
  expect((await get(`/hx/dictation-vocabulary?orgId=${ORG}`, outsider)).status).toBe(403);
  mikaOtherWorkspaceSocket.close();
});

test("someone outside the workspace, or a guest in it, reaches none of it", async () => {
  expect((await get(`/orgs/mode?orgId=${ORG}`, outsider)).status).toBe(403);
  expect((await get(`/apps?orgId=${ORG}`, outsider)).status).toBe(403);
  expect((await get(`/tables?orgId=${ORG}`, guest)).status).toBe(403);
  expect((await send("POST", "/apps", guest, { orgId: ORG, template: "crm" })).status).toBe(403);
});

test("a table keeps its values in the column's type", async () => {
  const made = await send("POST", "/tables", mika, {
    orgId: ORG, name: "Leads",
    columns: [
      { name: "Company", type: "text" },
      { name: "Value", type: "number" },
      { name: "Stage", type: "select", options: ["Lead", "Won"] },
      { name: "Close", type: "date" },
      { name: "Hot", type: "checkbox" },
    ],
  });
  expect(made.status).toBe(201);
  const { table } = await made.json();
  expect(table.columns.map((c) => c.id)).toEqual(["company", "value", "stage", "close", "hot"]);

  const row = await (await send("POST", `/tables/${table.id}/rows`, mika, {
    orgId: ORG, values: { Company: "Acme", Value: "$1,200", Stage: "Nope", close: "2026-11-01", hot: "yes", unknown: 1 },
  })).json();
  expect(row.row.values).toEqual({ company: "Acme", value: 1200, stage: null, close: "2026-11-01", hot: true });

  const changed = await (await send("PATCH", `/tables/${table.id}/rows/${row.row.id}`, toru, { orgId: ORG, values: { stage: "Won" } })).json();
  expect(changed.row.values).toMatchObject({ company: "Acme", stage: "Won" });
  expect(changed.row.updatedBy).toBe("9101");

  await send("POST", `/tables/${table.id}/rows`, mika, { orgId: ORG, values: { Company: "Globex", Value: 50 } });
  const sorted = await (await get(`/tables/${table.id}?orgId=${ORG}&sort=-value`, mika)).json();
  expect(sorted.rows.map((r) => r.values.company)).toEqual(["Acme", "Globex"]);
  const found = await (await get(`/tables/${table.id}?orgId=${ORG}&q=glob`, mika)).json();
  expect(found.rows).toHaveLength(1);

  // Renaming a column keeps its data.
  const renamed = await (await send("PUT", `/tables/${table.id}`, mika, {
    orgId: ORG, columns: table.columns.map((c) => (c.id === "company" ? { ...c, name: "Account" } : c)),
  })).json();
  expect(renamed.table.columns[0]).toMatchObject({ id: "company", name: "Account" });
});

test('App record changes enter the workspace audit chain without recording field values', async () => {
  const createdApp = await send('POST', '/apps', toru, { orgId: ORG, name: 'Audited app', columns: [{ name: 'Secret', type: 'text' }] });
  expect(createdApp.status).toBe(201);
  const { app } = await createdApp.json();
  const table = (await (await get(`/apps/${app.id}?orgId=${ORG}`, toru)).json()).table;
  const created = await send('POST', `/tables/${table.id}/rows`, toru, { orgId: ORG, values: { secret: 'do-not-store-this-value' } });
  expect(created.status).toBe(201);
  const { row } = await created.json();
  const updated = await send('PATCH', `/tables/${table.id}/rows/${row.id}`, toru, { orgId: ORG, values: { secret: 'also-private' }, expectedUpdatedAt: row.updatedAt });
  expect(updated.status).toBe(200);
  const current = await updated.json();
  const deleted = await send('DELETE', `/tables/${table.id}/rows/${row.id}?expectedUpdatedAt=${encodeURIComponent(current.row.updatedAt)}&orgId=${encodeURIComponent(ORG)}`, toru, {});
  expect(deleted.status).toBe(200);

  const events = await env.DB.prepare("SELECT action,body FROM audit_events WHERE org_id=?1 AND action LIKE 'app.record_%' ORDER BY seq").bind(ORG).all();
  expect(events.results.map(event => event.action)).toEqual(['app.record_created', 'app.record_updated', 'app.record_deleted']);
  const bodies = events.results.map(event => JSON.parse(event.body));
  expect(bodies.map(body => body.details)).toEqual(expect.arrayContaining([
    expect.objectContaining({ tableId: table.id, rowId: row.id, fieldIds: ['secret'], source: 'app' }),
  ]));
  expect(JSON.stringify(bodies)).not.toContain('do-not-store-this-value');
  expect(JSON.stringify(bodies)).not.toContain('also-private');

  const standalone = await send('POST', '/tables', toru, { orgId: ORG, name: 'Simple table', columns: [{ name: 'Value', type: 'text' }] });
  const { table: simpleTable } = await standalone.json();
  await send('POST', `/tables/${simpleTable.id}/rows`, toru, { orgId: ORG, values: { value: 'simple-mode-value' } });
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE org_id=?1 AND action LIKE 'app.record_%'").bind(ORG).first('n')).toBe(3);
});

test('padded guest memberships cannot read or mutate standalone Harness tables', async () => {
  const made = await send('POST', '/tables', mika, { orgId: ORG, name: 'Standalone', columns: [{ name: 'Secret', type: 'text' }] });
  const { table } = await made.json();
  await env.DB.prepare("UPDATE memberships SET role=' Guest ' WHERE org_id=?1 AND user_github_id='9102'").bind(ORG).run();
  const { mayUseTable } = await import('../src/harness/resourceAccess.js');
  expect(await mayUseTable(env.DB, ORG, table.id, '9102')).toBe(false);
  expect((await get(`/tables/${table.id}?orgId=${ORG}`, mika)).status).not.toBe(200);
  expect((await send('POST', `/tables/${table.id}/rows`, mika, { orgId: ORG, values: { secret: 'blocked' } })).status).not.toBe(200);
  const { callHarnessTool } = await import('../src/harness/mcpTools.js');
  expect((await callHarnessTool(env, { orgId: ORG, githubId: '9102' }, 'query_rows', { tableId: table.id })).isError).toBe(true);
  expect((await callHarnessTool(env, { orgId: ORG, githubId: '9102' }, 'add_row', { tableId: table.id, values: { secret: 'blocked' } })).isError).toBe(true);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_rows WHERE table_id=?1').bind(table.id).first()).toMatchObject({ n: 0 });
});

test("an app from a template: its views, worked out on the server", async () => {
  const at = new Date().toISOString();
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,'sales','Sales',0,'9101',?2)").bind(ORG, at).run();
  const made = await send("POST", "/apps", mika, { orgId: ORG, template: "crm", channel: "b:sales" });
  expect(made.status).toBe(201);
  const { app } = await made.json();
  expect(app).toMatchObject({ name: "Sales CRM", template: "crm", version: 1 });

  const rendered = await (await get(`/apps/${app.id}?orgId=${ORG}`, toru)).json();
  expect(rendered.table.name).toBe("Deals");
  expect(rendered.rows).toHaveLength(3);
  expect(rendered.app.channels).toEqual(["b:sales"]);
  const board = rendered.views.find((v) => v.type === "board");
  expect(board.lanes.map((l) => l.key)).toEqual(["Lead", "Qualified", "Proposal", "Negotiation", "Won", "Lost"]);
  expect(board.lanes.find((l) => l.key === "Proposal").rows[0].values.company).toBe("Acme");
  const forecast = rendered.views.find((v) => v.type === "metrics");
  expect(forecast.values.find((m) => m.label === "Open pipeline").value).toBe(42000);
  expect(forecast.values.find((m) => m.label === "Open deals").value).toBe(3);

  // Linked to the room it was made in, and found from it.
  const inRoom = await (await get(`/apps?orgId=${ORG}&channel=b:sales`, mika)).json();
  expect(inRoom.apps.map((a) => a.id)).toEqual([app.id]);
  expect(inRoom.apps[0].channels).toEqual(["b:sales"]);
});

test("app access lists readable linked business Rooms in order with a fixed query count", async () => {
  const created = await send('POST', '/apps', toru, { orgId: ORG, name: 'Linked Rooms', columns: [{ name: 'Title', type: 'text' }] });
  expect(created.status).toBe(201);
  const { app } = await created.json();
  const path = `/apps/${app.id}/access?orgId=${ORG}`;
  const otherOrg = 'personal:elsewhere';
  const db = env.DB;
  const queries = [];
  egressTestEnv = { ...env, DB: { prepare(sql) { queries.push(sql); return db.prepare(sql); } } };
  const empty = await get(path, toru);
  expect(empty.status).toBe(200);
  expect((await empty.json()).rooms).toEqual([]);
  const emptyQueryCount = queries.length;

  const bulk = Array.from({ length: 130 }, (_, i) => `room-${String(i).padStart(3, '0')}`);
  const malformed = ['Uppercase', 'two words', 'a'.repeat(65), ''];
  const room = (orgId, slug, privacy = 0) => db.prepare(
    "INSERT INTO businesses(org_id,slug,name,private,created_at) VALUES (?1,?2,?2,?3,datetime('now'))"
  ).bind(orgId, slug, privacy);
  const link = (orgId, channel) => db.prepare(
    "INSERT INTO hx_app_links(org_id,app_id,channel,created_by,created_at) VALUES (?1,?2,?3,'9101',datetime('now'))"
  ).bind(orgId, app.id, channel);
  await db.batch([
    ...bulk.slice().reverse().flatMap(slug => [room(ORG, slug), link(ORG, `b:${slug}`)]),
    ...['東京', 'tombstone', ...malformed].flatMap(slug => [room(ORG, slug), link(ORG, `b:${slug}`)]),
    room(ORG, 'legacy-public', ''), link(ORG, 'b:legacy-public'),
    room(ORG, 'private', 1), link(ORG, 'b:private'),
    room(ORG, 'hidden', 1), link(ORG, 'b:hidden'),
    room(otherOrg, 'foreign-room'), link(ORG, 'b:foreign-room'),
    room(ORG, 'foreign-link'), link(otherOrg, 'b:foreign-link'),
    link(ORG, 'b:missing'), link(ORG, 'B:東京'), link(ORG, 'dm:mika|toru'),
    db.prepare("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES (?1,'b:tombstone',1,datetime('now'))").bind(ORG),
    db.prepare(`INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES
      (?1,'b:private','toru',datetime('now')), (?2,'b:hidden','toru',datetime('now'))`).bind(ORG, otherOrg),
  ]);

  queries.length = 0;
  const populated = await get(path, toru);
  expect(populated.status).toBe(200);
  const publicRooms = ['b:legacy-public', ...bulk.map(slug => `b:${slug}`), 'b:東京'];
  expect((await populated.json()).rooms).toEqual([publicRooms[0], 'b:private', ...publicRooms.slice(1)]);
  expect(queries.filter(sql => /\bFROM hx_app_links\b/.test(sql))).toHaveLength(1);
  expect(queries).toHaveLength(emptyQueryCount);
  expect((await get(path, guest)).status).toBe(403);
  expect((await get(path, outsider)).status).toBe(403);
  expect((await get(`/apps/${app.id}/access?orgId=${otherOrg}`, outsider)).status).toBe(404);
  await db.prepare(`INSERT INTO hx_app_person_access(org_id,app_id,user_github_id,permission,updated_at)
    VALUES (?1,?2,'9102','none',datetime('now'))`).bind(ORG, app.id).run();
  expect((await get(path, mika)).status).toBe(404);

  await db.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:private' AND login='toru'").bind(ORG).run();
  const revoked = await get(path, toru);
  expect(revoked.status).toBe(200);
  expect((await revoked.json()).rooms).toEqual(publicRooms);
});

test.each(['membership downgrade', 'room access read failure'])('app access keeps linked Rooms private on %s', async (scenario) => {
  const created = await send('POST', '/apps', toru, { orgId: ORG, name: 'Linked Room', columns: [{ name: 'Title', type: 'text' }] });
  expect(created.status).toBe(201);
  const { app } = await created.json();
  const db = env.DB;
  const path = `/apps/${app.id}/access?orgId=${ORG}`;
  await db.batch([
    db.prepare("INSERT INTO businesses(org_id,slug,name,private,created_at) VALUES (?1,'restricted','Restricted',1,datetime('now'))").bind(ORG),
    db.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES (?1,'b:restricted','toru',datetime('now'))").bind(ORG),
    db.prepare("INSERT INTO hx_app_links(org_id,app_id,channel,created_by,created_at) VALUES (?1,?2,'b:restricted','9101',datetime('now'))").bind(ORG, app.id),
  ]);
  expect((await (await get(path, toru)).json()).rooms).toEqual(['b:restricted']);

  const disrupt = scenario === 'membership downgrade'
    ? () => db.prepare("UPDATE memberships SET role=' GUEST ' WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).run()
    : () => db.prepare('DROP TABLE hx_room_access').run();
  egressTestEnv = { ...env, DB: { prepare(sql) {
    if (!/\bFROM hx_app_links\b/.test(sql)) return db.prepare(sql);
    return { bind(...args) {
      return { async all() {
        await disrupt();
        return db.prepare(sql).bind(...args).all();
      } };
    } };
  } } };

  const response = await get(path, toru);
  const body = await response.json();
  if (scenario === 'membership downgrade') {
    expect(response.status).toBe(200);
    expect(body.rooms).toEqual([]);
  } else {
    expect(response.status).toBe(500);
    expect(body.rooms).toBeUndefined();
  }
});

test("room links require app authority and room access, and hidden room names are filtered from app listings", async () => {
  const at = new Date().toISOString();
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,'confidential','Confidential',1,'9101',?2)").bind(ORG, at).run();
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES (?1,'b:confidential','toru','toru',?2)").bind(ORG, at).run();

  const created = await send("POST", "/apps", toru, { orgId: ORG, name: "Private room link", columns: [{ name: "Title", type: "text" }] });
  expect(created.status).toBe(201);
  const { app } = await created.json();
  await env.DB.prepare("INSERT INTO hx_app_links(app_id,org_id,channel,created_by,created_at) VALUES (?1,?2,'b:confidential','9101',?3)").bind(app.id, ORG, at).run();
  const accessPath = `/apps/${app.id}/access`;
  const ownerAccess = await (await get(`${accessPath}?orgId=${ORG}`, toru)).json();
  expect(ownerAccess.rooms).toEqual(['b:confidential']);
  expect(ownerAccess.access.roomChannel).toBeNull();
  const roomScopedCreated = await send('POST', '/apps', toru, { orgId: ORG, name: 'Room scoped app', columns: [{ name: 'Title', type: 'text' }] });
  const { app: roomScopedApp } = await roomScopedCreated.json();
  const roomScopedAccessPath = `/apps/${roomScopedApp.id}/access`;
  expect((await send('PUT', roomScopedAccessPath, toru, { orgId: ORG, visibility: 'room', channel: 'b:confidential', version: 0, people: [{ userId: '9102', permission: 'view' }] })).status).toBe(200);
  expect((await (await get(`${roomScopedAccessPath}?orgId=${ORG}`, toru)).json()).access.roomChannel).toBe('b:confidential');
  const viewerAccessResponse = await get(`${roomScopedAccessPath}?orgId=${ORG}`, mika);
  expect(viewerAccessResponse.status).toBe(200);
  const viewerAccess = await viewerAccessResponse.json();
  expect(viewerAccess.rooms).toEqual([]);
  expect(viewerAccess.access).toMatchObject({ visibility: 'room', roomChannel: null });

  const privateDirect = await send("POST", "/apps", toru, { orgId: ORG, name: "Private direct app", channel: "b:confidential", columns: [{ name: "Title", type: "text" }] });
  expect(privateDirect.status).toBe(201);
  const { app: directApp } = await privateDirect.json();
  expect(await env.DB.prepare("SELECT visibility FROM hx_app_access WHERE org_id=?1 AND app_id=?2").bind(ORG, directApp.id).first()).toEqual({ visibility: "private" });
  expect(await (await get(`/apps/${directApp.id}?orgId=${ORG}`, mika)).status).toBe(404);

  const privateTemplate = await send("POST", "/apps", toru, { orgId: ORG, template: "tracker", channel: "b:confidential", sample: false });
  expect(privateTemplate.status).toBe(201);
  const { app: templateApp } = await privateTemplate.json();
  expect(await env.DB.prepare("SELECT visibility FROM hx_app_access WHERE org_id=?1 AND app_id=?2").bind(ORG, templateApp.id).first()).toEqual({ visibility: "private" });

  // A source conversation without a persisted business room (DM or group)
  // must inherit private visibility just like a private room. Otherwise a
  // template created from a private conversation could become workspace-wide.
  const directChannel = "dm:mika|toru";
  const groupChannel = "g:aaaaaaaaaaaaaaaa";
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES (?1,?2,'toru','toru',?3), (?1,?2,'mika','toru',?3)").bind(ORG, groupChannel, at).run();
  for (const [threadId, channel] of [["private-source-dm", directChannel], ["private-source-group-thread", groupChannel]]) {
    await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at,parent_id) VALUES(?,?,?,'toru','message','Create a private app from this conversation',?,NULL)").bind(threadId, ORG, channel, at).run();
    const createdFromThread = await send("POST", "/apps", toru, { orgId: ORG, template: "tracker", sourceThreadId: threadId, sample: false });
    expect(createdFromThread.status, JSON.stringify(await createdFromThread.clone().json())).toBe(201);
    const { app: privateConversationApp } = await createdFromThread.json();
    expect(await env.DB.prepare("SELECT visibility FROM hx_app_access WHERE org_id=?1 AND app_id=?2").bind(ORG, privateConversationApp.id).first()).toEqual({ visibility: "private" });
    expect((await get(`/apps/${privateConversationApp.id}?orgId=${ORG}`, mika)).status).toBe(404);
  }

  const hidden = await (await get(`/apps/${app.id}?orgId=${ORG}`, mika)).json();
  expect(hidden.app.channels).toEqual([]);
  expect(hidden.canCustomize).toBe(false);
  const snapshotHidden=await (await get(`/hx/personal-views/${app.id}?orgId=${ORG}`,mika)).json();
  expect(snapshotHidden.snapshot.app.channels).toEqual([]);
  expect(snapshotHidden.snapshot.canCustomize).toBe(false);
  const snapshotOwner=await (await get(`/hx/personal-views/${app.id}?orgId=${ORG}`,toru)).json();
  expect(snapshotOwner.snapshot.app.channels).toEqual(['b:confidential']);
  const snapshotSaved=await (await send('PUT',`/hx/personal-views/${app.id}`,mika,{orgId:ORG,expectedRevision:0,views:[],layouts:{}})).json();
  expect(snapshotSaved.snapshot.app.channels).toEqual([]);
  const library = await (await get(`/apps?orgId=${ORG}`, mika)).json();
  expect(library.apps.find(item => item.id === app.id).channels).toEqual([]);
  const home = await (await get(`/harness/home?orgId=${ORG}`, mika)).json();
  expect(home.apps.find(item => item.id === app.id).channels).toEqual([]);
  const { callHarnessTool } = await import("../src/harness/mcpTools.js");
  const mcp = await callHarnessTool(env, { orgId: ORG, githubId: "9102", login: "mika" }, "list_apps", {});
  expect(mcp.structuredContent.apps.find(item => item.id === app.id).rooms).toEqual([]);
  expect((await (await get(`/apps/${app.id}?orgId=${ORG}`, toru)).json()).app.channels).toEqual(["b:confidential"]);

  const deniedAdd = await send("POST", `/apps/${app.id}/links`, mika, { orgId: ORG, channel: "b:public" });
  expect(deniedAdd.status).toBe(403);
  const deniedRemove = await send("DELETE", `/apps/${app.id}/links?orgId=${encodeURIComponent(ORG)}&channel=b%3Aconfidential`, mika, { orgId: ORG });
  expect(deniedRemove.status, JSON.stringify(await deniedRemove.json())).toBe(403);

  const memberOwned = await send("POST", "/apps", mika, { orgId: ORG, name: "Member-owned app", columns: [{ name: "Title", type: "text" }] });
  expect(memberOwned.status).toBe(201);
  const { app: memberApp } = await memberOwned.json();
  const { linkApp } = await import('../src/harness/apps.js');
  await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:confidential' AND login='toru'").bind(ORG).run();
  expect(await linkApp(env.DB, ORG, memberApp.id, 'b:confidential', '9101')).toMatchObject({ error: 'No such room.', status: 404 });
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_app_links WHERE org_id=?1 AND app_id=?2 AND channel='b:confidential'").bind(ORG, memberApp.id).first()).toEqual({ n: 0 });
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES (?1,'b:confidential','toru','toru',?2)").bind(ORG, at).run();
  const deniedPrivateLink = await send("POST", `/apps/${memberApp.id}/links`, mika, { orgId: ORG, channel: "b:confidential" });
  expect(deniedPrivateLink.status).toBe(404);
  const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_apps WHERE org_id=?1").bind(ORG).first();
  const deniedPrivateCreate = await send("POST", "/apps", mika, { orgId: ORG, name: "Wrong room", channel: "b:confidential", columns: [{ name: "Title", type: "text" }] });
  expect(deniedPrivateCreate.status).toBe(404);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_apps WHERE org_id=?1").bind(ORG).first()).toEqual(before);

  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,'shared','Shared',0,'9101',?2)").bind(ORG, at).run();
  const linked = await send("POST", `/apps/${memberApp.id}/links`, mika, { orgId: ORG, channel: "b:shared" });
  expect(linked.status).toBe(200);
  expect((await (await get(`/apps/${memberApp.id}?orgId=${ORG}`, mika)).json()).app.channels).toEqual(["b:shared"]);
  expect((await send("DELETE", `/apps/${memberApp.id}/links?orgId=${encodeURIComponent(ORG)}&channel=b%3Ashared`, mika, { orgId: ORG })).status).toBe(200);

  // A private room filter must be denied to nonmembers, even if the app itself
  // is workspace-visible; a room member sees only resources linked to that room.
  const deniedRoomList = await get(`/apps?orgId=${ORG}&channel=b:confidential`, mika);
  expect(deniedRoomList.status).toBe(404);
  const confidentialRoomList = await (await get(`/apps?orgId=${ORG}&channel=b:confidential`, toru)).json();
  const confidentialAppIds = confidentialRoomList.apps.map(item => item.id);
  expect(confidentialAppIds).toEqual(expect.arrayContaining([app.id, directApp.id, templateApp.id]));
  expect(confidentialAppIds).not.toContain(memberApp.id);
  expect(confidentialRoomList.apps.every(item => item.channels.includes("b:confidential"))).toBe(true);
});

test('workspace admins can manage links on a private app without reading the app or hidden rooms', async () => {
  const at = new Date().toISOString();
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,'shared-links','Shared links',0,'9101',?2)").bind(ORG, at).run();
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,'hidden-links','Hidden links',1,'9102',?2)").bind(ORG, at).run();
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES (?1,'b:hidden-links','mika','mika',?2)").bind(ORG, at).run();

  const created = await send('POST', '/apps', mika, { orgId: ORG, name: 'Private app', columns: [{ name: 'Secret', type: 'text' }] });
  expect(created.status).toBe(201);
  const { app } = await created.json();
  await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?1,?2,'private',1)").bind(ORG, app.id).run();
  // A no-access person grant must not revoke the explicitly narrow workspace
  // admin capability to manage navigation links on a private app.
  await env.DB.prepare("INSERT INTO hx_app_person_access(org_id,app_id,user_github_id,permission,updated_at) VALUES (?1,?2,'9101','none',?3)").bind(ORG, app.id, at).run();
  await env.DB.prepare("INSERT INTO hx_app_links(app_id,org_id,channel,created_by,created_at) VALUES (?1,?2,'b:hidden-links','9102',?3)").bind(app.id, ORG, at).run();

  expect((await get(`/apps/${app.id}?orgId=${ORG}`, toru)).status).toBe(404);
  const linked = await send('POST', `/apps/${app.id}/links`, toru, { orgId: ORG, channel: 'b:shared-links' });
  expect(linked.status).toBe(200);
  expect(await linked.json()).toEqual({ linked: true });
  expect((await get(`/apps/${app.id}?orgId=${ORG}`, toru)).status).toBe(404);

  const removed = await send('DELETE', `/apps/${app.id}/links?orgId=${ORG}&channel=b%3Ashared-links`, toru, { orgId: ORG });
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ unlinked: true });
  const hiddenRemove = await send('DELETE', `/apps/${app.id}/links?orgId=${ORG}&channel=b%3Ahidden-links`, toru, { orgId: ORG });
  expect(hiddenRemove.status).toBe(404);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_app_links WHERE app_id=?1 AND org_id=?2 AND channel='b:hidden-links'").bind(app.id, ORG).first()).toEqual({ n: 1 });
});

test('App room moves are atomic, revision checked, and revalidate both room grants at commit',async()=>{
 const at=new Date().toISOString();
 for(const [slug,name,privateRoom] of [['move-source','Move source',0],['move-target','Move target',0],['move-private','Move private',1]]){
  await env.DB.prepare('INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,?2,?3,?4,\'9101\',?5)').bind(ORG,slug,name,privateRoom,at).run();
 }
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES (?1,'b:move-private','toru','toru',?2)").bind(ORG,at).run();
 const created=await send('POST','/apps',toru,{orgId:ORG,name:'Move-safe app',columns:[{name:'Title',type:'text'}]});
 expect(created.status).toBe(201);const {app}=await created.json();
 expect((await send('POST',`/apps/${app.id}/links`,toru,{orgId:ORG,channel:'b:move-source'})).status).toBe(200);
 const initial=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 const sourceVersion=initial.app.channelLinkVersions['b:move-source'];expect(sourceVersion).toEqual(expect.any(String));
 const moved=await send('POST',`/apps/${app.id}/links`,toru,{orgId:ORG,action:'move',fromChannel:'b:move-source',toChannel:'b:move-target',expectedSourceCreatedAt:sourceVersion});
 expect(moved.status).toBe(200);expect(await moved.json()).toMatchObject({moved:true,channel:'b:move-target'});
 let current=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 expect(current.app.channels).toEqual(['b:move-target']);expect(current.app.channelLinkVersions['b:move-source']).toBeUndefined();
 const stale=await send('POST',`/apps/${app.id}/links`,toru,{orgId:ORG,action:'move',fromChannel:'b:move-source',toChannel:'b:move-target',expectedSourceCreatedAt:sourceVersion});
 expect(stale.status).toBe(409);

 expect((await send('POST',`/apps/${app.id}/links`,toru,{orgId:ORG,channel:'b:move-source'})).status).toBe(200);
 current=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 const raceVersion=current.app.channelLinkVersions['b:move-source'];
 const realDb=env.DB;let revoked=false;
 const racedDb={prepare(sql){
  const statement=realDb.prepare(sql);
  if(!sql.includes('UPDATE hx_app_links SET channel'))return statement;
  return {bind(...values){const bound=statement.bind(...values);return {run:async()=>{if(!revoked){revoked=true;await realDb.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:move-private' AND login='toru'").bind(ORG).run();}return bound.run();}};}};
 }};
 egressTestEnv={...env,DB:racedDb};
 let denied;
 try{denied=await send('POST',`/apps/${app.id}/links`,toru,{orgId:ORG,action:'move',fromChannel:'b:move-source',toChannel:'b:move-private',expectedSourceCreatedAt:raceVersion});}
 finally{egressTestEnv=env;}
 expect(revoked).toBe(true);expect(denied.status).toBe(409);
 current=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 expect(current.app.channels).toContain('b:move-source');expect(current.app.channels).not.toContain('b:move-private');
});

test('a room link never grants visibility to a private app in the room-filtered listing', async () => {
  const at = new Date().toISOString();
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,'linked-room','Linked room',0,'9101',?2)").bind(ORG, at).run();
  const made = await send('POST', '/apps', toru, {
    orgId: ORG, name: 'Private linked app', privateByDefault: true,
    columns: [{ name: 'Title', type: 'text' }],
  });
  expect(made.status).toBe(201);
  const { app } = await made.json();
  await env.DB.prepare("INSERT INTO hx_app_links(app_id,org_id,channel,created_by,created_at) VALUES (?1,?2,'b:linked-room','9101',?3)").bind(app.id, ORG, at).run();

  // Mika can open the linked room, but the app's private ACL still governs visibility.
  const roomListing = await get(`/apps?orgId=${encodeURIComponent(ORG)}&channel=b%3Alinked-room`, mika);
  expect(roomListing.status).toBe(200);
  expect((await roomListing.json()).apps).toEqual([]);
  expect((await get(`/apps/${app.id}?orgId=${encodeURIComponent(ORG)}`, mika)).status).toBe(404);
});

test('shared app templates are pinned, sanitized, expiring and revocable bearer links', async () => {
  const made = await send('POST', '/apps', mika, {
    orgId: ORG, name: 'Partner pipeline', tableName: 'Deals', description: 'Sales overview', icon: '💼',
    columns: [{ name: 'Company', type: 'text' }, { name: 'Stage', type: 'select', options: ['Lead', 'Won'] }],
    definition: { views: [{ type: 'board', name: 'Pipeline', groupBy: 'Stage' }] },
    sample: [{ Company: 'Acme customer', Stage: 'Lead' }],
  });
  const { app } = await made.json();
  const historical = await env.DB.prepare('SELECT definition FROM hx_app_versions WHERE app_id=?1 AND org_id=?2 AND version=1').bind(app.id, ORG).first();
  const historicalDefinition = JSON.parse(historical.definition);
  historicalDefinition.description = 'private description text';
  historicalDefinition.custom = { published: 'custom-secret-code' };
  historicalDefinition.views[0].name = 'private view label';
  historicalDefinition.views[0].filters = [{ column: 'company', op: 'eq', value: 'private filter value' }];
  historicalDefinition.views[0].where = { company: ['private where value'] };
  await env.DB.prepare('UPDATE hx_app_versions SET definition=?1 WHERE app_id=?2 AND org_id=?3 AND version=1').bind(JSON.stringify(historicalDefinition), app.id, ORG).run();
  await send('PUT', `/apps/${app.id}`, mika, { orgId: ORG, name: 'Pipeline v2', note: 'new version' });

  const created = await send('POST', `/apps/${app.id}/template-shares`, mika, { orgId: ORG, version: 1, expiresInDays: 7 });
  expect(created.status).toBe(201);
  const { share, token } = await created.json();
  expect(token).toMatch(/^tpl_[a-f0-9]{64}$/);
  expect(share).toMatchObject({ appVersion: 1, revokedAt: null });
  const stored = await env.DB.prepare('SELECT token_hash,snapshot,expires_at FROM hx_template_shares WHERE id=?1').bind(share.id).first();
  expect(stored.token_hash).not.toBe(token);
  expect(stored.snapshot).not.toContain(token);
  expect(stored.snapshot).not.toContain('Acme customer');
  expect(stored.snapshot).not.toContain('private description text');
  expect(stored.snapshot).not.toContain('custom-secret-code');
  expect(stored.snapshot).not.toContain('private filter value');
  expect(stored.snapshot).not.toContain('private where value');
  expect(stored.snapshot).toContain('private view label');
  expect(JSON.parse(stored.snapshot).app.name).toBe('Partner pipeline');
  expect(JSON.parse(stored.snapshot).version).toBe(1);

  const publicRead = await call(`/template-shares/${token}`, { method: 'GET' });
  expect(publicRead.status).toBe(200);
  expect(await publicRead.json()).toMatchObject({ snapshot: { app: { name: 'Partner pipeline' }, version: 1 } });
  expect((await call(`/template-shares/${'tpl_' + '0'.repeat(64)}`, { method: 'GET' })).status).toBe(404);

  const imported = await send('POST', `/template-shares/${token}/import`, outsider, { orgId: 'personal:elsewhere' });
  expect(imported.status).toBe(201);
  const { app: copy } = await imported.json();
  expect(copy).toMatchObject({ orgId: 'personal:elsewhere', name: 'Partner pipeline', template: 'shared' });
  const details = await (await get(`/apps/${copy.id}?orgId=personal:elsewhere`, outsider)).json();
  expect(details.table.columns.map(column => column.name)).toEqual(['Company', 'Stage']);
  expect(details.rows).toEqual([]);
  expect(details.views.find(view => view.type === 'board').groupBy).toBe('stage');

  const listed = await (await get(`/apps/${app.id}/template-shares?orgId=${ORG}`, mika)).json();
  expect(listed.shares).toEqual([expect.objectContaining({ id: share.id, appVersion: 1, revokedAt: null })]);
  expect(JSON.stringify(listed)).not.toContain(token);
  const revoked = await send('POST', `/apps/${app.id}/template-shares/${share.id}/revoke`, mika, { orgId: ORG });
  expect(revoked.status).toBe(200);
  expect((await call(`/template-shares/${token}`, { method: 'GET' })).status).toBe(404);
  expect((await send('POST', `/template-shares/${token}/import`, outsider, { orgId: 'personal:elsewhere' })).status).toBe(404);
});

test('template links require an app editor and bounded expiry choices', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Private template', sample: false, columns: [{ name: 'Task', type: 'text' }] })).json();
  expect((await send('POST', `/apps/${app.id}/template-shares`, guest, { orgId: ORG, version: 1 })).status).toBe(403);
  expect((await send('POST', `/apps/${app.id}/template-shares`, mika, { orgId: ORG, version: 1, expiresInDays: 365 })).status).toBe(400);
  const issued = await send('POST', `/apps/${app.id}/template-shares`, mika, { orgId: ORG, version: 1, expiresInDays: 1 });
  expect(issued.status).toBe(201);
  const { token, share } = await issued.json();
  await env.DB.prepare("UPDATE hx_template_shares SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?1").bind(share.id).run();
  expect((await call(`/template-shares/${token}`, { method: 'GET' })).status).toBe(404);
});

test("an app title and its primary table label stay separate through version restore", async () => {
  const made = await send("POST", "/apps", mika, {
    orgId: ORG, name: "UI確認用タスク", tableName: "タスク", sample: false,
    columns: [{ name: "タスク名", type: "text" }],
  });
  expect(made.status).toBe(201);
  const { app } = await made.json();
  expect(app.name).toBe("UI確認用タスク");
  const detail = await (await get(`/apps/${app.id}?orgId=${ORG}`, mika)).json();
  expect(detail.table.name).toBe("タスク");

  const renamed = await send("PUT", `/tables/${app.tableId}`, mika, { orgId: ORG, name: "作業項目" });
  expect((await renamed.json()).table.name).toBe("作業項目");
  const restored = await send("POST", `/apps/${app.id}/versions`, mika, { orgId: ORG, version: 1 });
  expect(restored.status).toBe(200);
  expect((await (await get(`/apps/${app.id}?orgId=${ORG}`, mika)).json()).table.name).toBe("タスク");
});

test("an app is versioned, and an old version comes back as a new one", async () => {
  const { app } = await (await send("POST", "/apps", mika, { orgId: ORG, template: "tracker", sample: false })).json();
  const v2 = await (await send("PUT", `/apps/${app.id}`, mika, { orgId: ORG, name: "Launch checklist", note: "Renamed" })).json();
  expect(v2.app).toMatchObject({ name: "Launch checklist", version: 2 });
  const versions = await (await get(`/apps/${app.id}/versions?orgId=${ORG}`, mika)).json();
  expect(versions.versions.map((v) => v.version)).toEqual([2, 1]);
  const back = await (await send("POST", `/apps/${app.id}/versions`, mika, { orgId: ORG, version: 1 })).json();
  expect(back.app).toMatchObject({ name: "Tracker", version: 3 });
});

test("only its maker or an admin removes an app, while app data stays hidden", async () => {
  const { app } = await (await send("POST", "/apps", toru, { orgId: ORG, template: "invoices" })).json();
  expect((await call(`/apps/${app.id}?orgId=${ORG}`, { method: "DELETE", headers: headers(mika) })).status).toBe(403);
  expect((await call(`/tables/${app.tableId}?orgId=${ORG}`, { method: "DELETE", headers: headers(toru) })).status).toBe(409);
  expect((await call(`/apps/${app.id}?orgId=${ORG}`, { method: "DELETE", headers: headers(toru) })).status).toBe(200);
  expect((await get(`/tables/${app.tableId}?orgId=${ORG}`, toru)).status).toBe(404);
  const log = await env.DB.prepare("SELECT action FROM audit_log WHERE org_id = ?1 ORDER BY created_at").bind(ORG).all().catch(() => ({ results: [] }));
  if (log.results.length) expect(log.results.map((r) => r.action)).toEqual(expect.arrayContaining(["app.created", "app.deleted"]));
});

test('the app owner can restore an archived app with a current archive token; members cannot enumerate or restore it',async()=>{
 const made=await send('POST','/apps',toru,{orgId:ORG,name:'Restorable tracker',columns:[{name:'Task',type:'text'}],sample:[{Task:'Keep this row'}]});
 expect(made.status).toBe(201);const {app}=await made.json();
 const archived=await send('DELETE',`/apps/${app.id}?orgId=${encodeURIComponent(ORG)}`,toru,{orgId:ORG});expect(archived.status,await archived.clone().text()).toBe(200);
 const hidden=await(await get(`/apps/archived?orgId=${encodeURIComponent(ORG)}`,mika)).json();
 expect(hidden.apps).toEqual([]);
 const archive=await(await get(`/apps/archived?orgId=${encodeURIComponent(ORG)}`,toru)).json();
 expect(archive.apps).toEqual([expect.objectContaining({id:app.id,name:'Restorable tracker',version:1,archivedAt:expect.any(String)})]);
 expect(archive.apps[0]).not.toHaveProperty('rows');
 expect((await send('POST',`/apps/${app.id}/restore?orgId=${encodeURIComponent(ORG)}`,mika,{orgId:ORG,archivedAt:archive.apps[0].archivedAt})).status).toBe(404);
 expect((await send('POST',`/apps/${app.id}/restore?orgId=${encodeURIComponent(ORG)}`,toru,{orgId:ORG,archivedAt:'stale'})).status).toBe(409);
 const restored=await send('POST',`/apps/${app.id}/restore?orgId=${encodeURIComponent(ORG)}`,toru,{orgId:ORG,archivedAt:archive.apps[0].archivedAt});
 expect(restored.status).toBe(200);expect(await restored.json()).toMatchObject({restored:true,app:{id:app.id,name:'Restorable tracker'}});
 const current=await(await get(`/apps/${app.id}?orgId=${encodeURIComponent(ORG)}`,toru)).json();
 expect(current.rows).toEqual([expect.objectContaining({values:{task:'Keep this row'}})]);
 expect((await(await get(`/apps/archived?orgId=${encodeURIComponent(ORG)}`,toru)).json()).apps).toEqual([]);
 expect((await send('POST',`/apps/${app.id}/restore?orgId=${encodeURIComponent(ORG)}`,toru,{orgId:ORG,archivedAt:archive.apps[0].archivedAt})).status).toBe(404);
});

test("a sentence becomes an app without a model, through the closest template", async () => {
  const res = await send("POST", "/apps/generate", mika, { orgId: ORG, prompt: "請求書を追いかけるトラッカーを #ops に" });
  expect(res.status).toBe(201);
  const body = await res.json();
  expect(body).toMatchObject({ source: "template", room: "ops" });
  expect(body.app.template).toBe("invoices");
  const rendered = await (await get(`/apps/${body.app.id}?orgId=${ORG}`, mika)).json();
  expect(rendered.table.name).toBe("Invoices");
  expect(rendered.rows).toEqual([]);

  const withExamples = await send("POST", "/apps/generate", mika, { orgId: ORG, prompt: "請求書を管理する", sampleCount: 2, useModel: false });
  const exampleApp = (await withExamples.json()).app;
  const examples = await (await get(`/apps/${exampleApp.id}?orgId=${ORG}`, mika)).json();
  expect(examples.rows).toHaveLength(2);
  expect(examples.views[0].rows).toHaveLength(2);

  expect((await specFromPrompt("a hiring pipeline for designers")).spec.template).toBe("hiring");
  expect((await specFromPrompt("track our office plants")).spec.template).toBe("tracker");
});

test("a model's design is used when it holds up, and ignored when it does not", async () => {
  const good = await specFromPrompt("warehouse counts", {
    complete: async () => JSON.stringify({ name: "Warehouse counts", tableName: "Inventory", icon: "📦", columns: [{ name: "SKU", type: "text" }, { name: "Count", type: "number" }], views: [{ type: "table", name: "All" }] }),
  });
  expect(good).toMatchObject({ source: "model", spec: { name: "Warehouse counts", tableName: "Inventory" } });
  const sameName = await specFromPrompt("warehouse counts", { complete: async () => JSON.stringify({ name: "Warehouse counts", columns: [{ name: "SKU", type: "text" }] }) });
  expect(sameName.spec.tableName).toBe("Warehouse counts");
  const bad = await specFromPrompt("warehouse counts", { complete: async () => "not json" });
  expect(bad.source).toBe("template");
});

test("app generation rejects invalid sample limits before creating an app", async () => {
  for (const sampleCount of [-1, 21, 1.5, "1"]) {
    const response = await send("POST", "/apps/generate", mika, {orgId:ORG,prompt:"Invoice tracker",sampleCount,useModel:false});
    expect(response.status).toBe(400);
  }
  expect((await send("POST", "/apps/generate", mika, {orgId:ORG,prompt:"請求書とサンプルデータを追加",useModel:false})).status).toBe(400);
  expect((await send("POST", "/apps/generate", mika, {orgId:ORG,prompt:"請求書とサンプルデータを追加",sampleCount:0,useModel:false})).status).toBe(400);
  expect((await send("POST", "/apps/generate", mika, {orgId:ORG,prompt:"請求書を管理。サンプルデータは不要",sampleCount:2,useModel:false})).status).toBe(400);
  for (const instruction of ["サンプルデータは作る前に相談して", "サンプルデータは追加前に確認", "サンプルデータは承認後に作成", "サンプルデータの追加は相談してから決める", "Create sample data only after approval"]) {
    expect((await send("POST", "/apps/generate", mika, {orgId:ORG,prompt:`請求書を管理。${instruction}`,sampleCount:5,useModel:false})).status).toBe(400);
  }
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_apps WHERE org_id=?").bind(ORG).first()).n).toBe(0);
});

test("generated app views retain explicit board, ordering, and multiple-view requests", async () => {
  const columns = [{ name: "Status", type: "select", options: ["Open", "Done"] }, { name: "Due", type: "date" }];
  const views = [{ type: "table", name: "期限順", sort: "Due" }, { type: "board", name: "状態別", groupBy: "Status" }, { type: "board", name: "担当別", groupBy: "Status" }];
  const standard = await specFromPrompt("担当者と期限を管理するタスクアプリ", {
    complete: async () => JSON.stringify({ name: "Tasks", columns, viewPolicy: "default", views }),
  });
  expect(standard.spec.definition.views).toEqual([{type:"table",name:"すべて"}]);
  const made = await specFromPrompt("期限順の一覧と状態別・担当別のボードビューを2つ作り、カレンダーは不要", {
    complete: async () => JSON.stringify({ name: "Tasks", columns, viewPolicy: "requested", views }),
  });
  expect(made.spec.definition.views).toEqual(views);
  const mistakenPolicy = await specFromPrompt("期限順とボードで表示", {complete: async () => JSON.stringify({name:"Tasks",columns,viewPolicy:"default",views})});
  expect(mistakenPolicy.spec.definition.views).toEqual(views);
  const calendarViews=[{type:"table",name:"All"},{type:"calendar",name:"Calendar",dateColumn:"Due"}];
  const noCalendarModel=await specFromPrompt("タスク管理。カレンダーは不要",{complete:async()=>JSON.stringify({name:"Tasks",columns,viewPolicy:"default",views:calendarViews})});
  expect(noCalendarModel.spec.definition.views.map(view=>view.type)).toEqual(["table"]);
  const corrected=await specFromPrompt("カレンダーは不要、やはりカレンダーを作って",{complete:async()=>JSON.stringify({name:"Tasks",columns,views:calendarViews})});
  expect(corrected.spec.definition.views.map(view=>view.type)).toEqual(["table","calendar"]);
  const calendarWithNoSamples=await specFromPrompt("カレンダーを表示してサンプルデータは追加しない",{complete:async()=>JSON.stringify({name:"Tasks",columns,views:calendarViews})});
  expect(calendarWithNoSamples.spec.definition.views.map(view=>view.type)).toEqual(["table","calendar"]);
  const boardWithNoRows=await specFromPrompt("ボードを作って新規行を追加しない",{complete:async()=>JSON.stringify({name:"Tasks",columns,views:[{type:"board",name:"Board",groupBy:"Status"}]})});
  expect(boardWithNoRows.spec.definition.views.map(view=>view.type)).toEqual(["board"]);
  const board = await specFromPrompt("タスクをボードで表示", { complete: async () => JSON.stringify({ name: "Tasks", columns, views: [{type:"board", name:"Board", groupBy:"Status"}] }) });
  expect(board.spec.definition.views.map(view => view.type)).toEqual(["board"]);
  const ids = await specFromPrompt("2つのビュー", {complete: async () => JSON.stringify({name:"Tasks",columns,views:[{id:"personal_same",type:"table",name:"A"},{id:"personal_same",type:"table",name:"B"}]})});
  const normalized = normalizeDefinition(ids.spec.definition, normalizeColumns(columns).columns).views;
  expect(new Set(normalized.map(view=>view.id)).size).toBe(2);
  expect(normalized.every(view=>!view.id.startsWith('personal_'))).toBe(true);
  const noViews = await specFromPrompt("タスク管理", { complete: async () => JSON.stringify({ name: "Tasks", columns }) });
  expect(noViews.spec.definition.views).toEqual([{type:"table",name:"すべて"}]);
  const invalidBoard = await specFromPrompt("タスクをボードで表示", {complete:async()=>JSON.stringify({name:"Tasks",columns:[{name:"Task",type:"text"}],views:[{type:"board",name:"Board"}]})});
  expect(invalidBoard.error).toContain("選択肢フィールド");
  const invalidCalendar = await specFromPrompt("カレンダーで表示", {complete:async()=>JSON.stringify({name:"Tasks",columns:[{name:"Task",type:"text"}],views:[{type:"calendar",name:"Calendar",dateColumn:"Task"}]})});
  expect(invalidCalendar.error).toContain("日付フィールド");
  const fallback = await specFromPrompt("a team work tracker", { complete: null });
  expect(fallback.spec.definition.views).toEqual([{ type: "table", name: "All" }]);
  const boardFallback = await specFromPrompt("a kanban task board", { complete: null });
  expect(boardFallback.spec.definition.views.map(view => view.type)).toEqual(["table", "board"]);
  const noCalendar = await specFromPrompt("タスクをボードで表示。カレンダーは不要", { complete: null });
  expect(noCalendar.spec.definition.views.map(view => view.type)).toEqual(["table", "board"]);
  const noCalendarEnglish = await specFromPrompt("a tracker; do not add a calendar", { complete: null });
  expect(noCalendarEnglish.spec.definition.views.map(view => view.type)).toEqual(["table"]);
  for (const prompt of ["カレンダーのないタスク管理", "カレンダーを省いたタスク管理", "カレンダーを外してボードで表示"]) {
    const result = await specFromPrompt(prompt, {complete:null});
    expect(result.spec.definition.views.some(view=>view.type==='calendar')).toBe(false);
  }
  const dueOrder = await specFromPrompt("タスクを期限順に表示", { complete: null });
  expect(dueOrder.spec.definition.views[0]).toEqual({type:"table",name:"すべて",sort:"Due"});
});

test("generated samples require an explicit count and never invent people references", async () => {
  const spec = {name:"Tasks",columns:[{name:"Task",type:"text"},{name:"Assignee",type:"person"}],sample:[{Assignee:"made-up-user"},{Task:"Example",Assignee:"made-up-user",assignee:"another-made-up-user"},{Task:"Second"},{Task:"Third"}]};
  const complete = async () => JSON.stringify(spec);
  for(const prompt of ["タスク管理。サンプルデータは不要", "サンプルデータを追加しない", "サンプルデータを追加せず開始", "サンプルデータの追加は禁止", "サンプルデータは作成禁止", "サンプルデータを入れるのをやめて", "サンプルデータは後日追加", "サンプルデータを後で追加", "サンプルデータは零件で追加", "サンプルデータを追加するか相談", "サンプルデータを追加。ただし0件", "サンプルデータを追加してください。ただし、まだ追加しないで", "Task tracker; don't include sample data", "include sample data but no rows", "include sample data with zero rows", "Add sample data, but do not insert any rows yet", "タスク管理のサンプルアプリを作成", "create a sample app", "サンプルデータを追加、1件だけ"]) {
    expect((await specFromPrompt(prompt,{complete})).spec.sample, prompt).toEqual([]);
  }
  expect((await specFromPrompt("タスク管理",{complete,sampleCount:3})).spec.sample).toEqual([{Task:"Example"},{Task:"Second"},{Task:"Third"}]);
  expect((await specFromPrompt("タスク管理",{complete,sampleCount:1})).spec.sample).toEqual([{Task:"Example"}]);
  expect((await specFromPrompt("請求書を管理し初期データは0件",{complete:null})).spec.sample).toEqual([]);
});

test("natural-language assignee fields become workspace-member references", async () => {
  const raw = JSON.stringify({ name: "Task board", icon: "📋", columns: [
    { name: "タスク名", type: "text" }, { name: "担当者", type: "text" },
    { name: "期限", type: "date" }, { name: "状態", type: "select", options: ["未着手", "完了"] },
  ], views: [{ type: "table", name: "すべて" }] });
  const result = await specFromPrompt("担当者はワークスペースのメンバーから選択するタスク管理アプリ", { complete: async () => raw });
  expect(result.spec.columns.map(({ name, type }) => [name, type])).toEqual([
    ["タスク名", "text"], ["担当者", "person"], ["期限", "date"], ["状態", "select"],
  ]);
  const freeForm = await specFromPrompt("担当者を自由記述で入力する管理アプリ", { complete: async () => raw });
  expect(freeForm.spec.columns.find(column => column.name === "担当者").type).toBe("text");
  const separateFreeForm = await specFromPrompt("担当者はワークスペースのメンバーから選択し、メモ欄は自由記述で管理", { complete: async () => raw });
  expect(separateFreeForm.spec.columns.find(column => column.name === "担当者").type).toBe("person");
  const guidedFreeForm = await specFromPrompt("担当者を記録するタスクアプリ", { complete: async () => raw, guidelines: "担当者は自由記述で入力する" });
  expect(guidedFreeForm.spec.columns.find(column => column.name === "担当者").type).toBe("text");
  const explicitMember = await specFromPrompt("担当者はワークスペースのメンバーから選択", { complete: async () => raw, guidelines: "担当者は自由記述で入力する" });
  expect(explicitMember.spec.columns.find(column => column.name === "担当者").type).toBe("person");
  const negatedFreeForm = await specFromPrompt("担当者を記録する", { complete: async () => raw, guidelines: "担当者は自由記述ではなくワークスペースのメンバーを選択" });
  expect(negatedFreeForm.spec.columns.find(column => column.name === "担当者").type).toBe("person");
  const noFreeForm = await specFromPrompt("担当者の自由記述は不要", {complete:async()=>raw});
  expect(noFreeForm.spec.columns.find(column=>column.name==='担当者').type).toBe('person');
  for(const prompt of ["担当者はワークスペースのメンバーから選ばない", "担当者はメンバーから選ばず、自由記述にする"]) {
    const result = await specFromPrompt(prompt,{complete:async()=>raw,guidelines:"担当者は自由記述"});
    expect(result.spec.columns.find(column=>column.name==='担当者').type,prompt).toBe('text');
  }
  const english = await specFromPrompt("a task tracker with an assignee", { complete: async () => JSON.stringify({ name: "Tasks", columns: [{ name: "Assignee", type: "text" }] }) });
  expect(english.spec.columns[0].type).toBe("person");
});

test("views drop what the table no longer has, and count what is overdue", () => {
  const { columns } = normalizeColumns([{ name: "Status", type: "select", options: ["Open", "Done"] }, { name: "Due", type: "date" }, { name: "Amount", type: "number" }]);
  const def = normalizeDefinition({ views: [
    { type: "board", groupBy: "missing" },
    { type: "metrics", metrics: [{ op: "sum", column: "gone" }, { label: "Late", op: "count", overdue: "Due", where: { Status: "Open" } }, { label: "Total", op: "sum", column: "Amount" }] },
    { type: "pie" },
  ] }, columns);
  expect(def.views.map((v) => v.type)).toEqual(["board", "metrics"]);
  expect(def.views[0].groupBy).toBe("status");
  const rows = [
    { values: { status: "Open", due: "2026-01-01", amount: 10 } },
    { values: { status: "Open", due: "2099-01-01", amount: 5 } },
    { values: { status: "Done", due: "2026-01-01", amount: 1 } },
  ];
  const m = computeView(def.views[1], { columns }, rows, "2026-10-15");
  expect(m.values.map((v) => [v.label, v.value])).toEqual([["Late", 1], ["Total", 16]]);
  expect(coerce({ type: "email" }, "not an email")).toBeNull();
});

test('calendar views validate date columns and retain undated records without timezone conversion', async () => {
  const { normalizeDefinition, computeView } = await import('../src/harness/apps.js');
  const columns = [{ id: 'name', name: 'Name', type: 'text' }, { id: 'due', name: 'Due', type: 'date' }];
  const { views } = normalizeDefinition({ views: [{ type: 'calendar', dateColumn: 'Due', name: 'Calendar' }] }, columns);
  expect(views[0]).toMatchObject({ type: 'calendar', dateColumn: 'due' });
  const rows = [
    { id: 'leap', values: { due: '2028-02-29' } },
    { id: 'newyear', values: { due: '2029-01-01' } },
    { id: 'empty', values: {} },
    { id: 'invalid', values: { due: '2027-02-29' } },
  ];
  const computed = computeView(views[0], { columns }, rows);
  expect(computed.days.map(d => d.date)).toEqual(['2028-02-29', '2029-01-01']);
  expect(computed.undated.map(r => r.id)).toEqual(['empty', 'invalid']);
  expect(normalizeDefinition({ views: [{ type: 'calendar', dateColumn: 'Name' }] }, columns).views[0].type).toBe('table');
});

test('datetime calendars group instants by the configured IANA timezone and keep date-only values all-day', () => {
  const columns=[{id:'due',name:'Due',type:'datetime'}];
  const view=normalizeDefinition({views:[{type:'calendar',dateColumn:'due',timeZone:'America/Los_Angeles',name:'Calendar'}]},columns).views[0];
  const rows=[
    {id:'cross-midnight',values:{due:'2028-03-01T00:30:00Z'}},
    {id:'fold-a',values:{due:'2026-11-01T08:30:00Z'}},
    {id:'fold-b',values:{due:'2026-11-01T09:30:00Z'}},
    {id:'spring-before',values:{due:'2026-03-08T09:59:00Z'}},
    {id:'spring-after',values:{due:'2026-03-08T10:00:00Z'}},
    {id:'invalid',values:{due:'2028-02-30T09:00:00Z'}},
    {id:'empty',values:{due:null}},
  ];
  const result=computeView(view,{columns},rows);
  expect(result.days.find(day=>day.date==='2028-02-29')?.rows.map(row=>row.id)).toEqual(['cross-midnight']);
  expect(result.days.find(day=>day.date==='2026-11-01')?.rows.map(row=>row.id)).toEqual(['fold-a','fold-b']);
  expect(result.days.find(day=>day.date==='2026-03-08')?.rows.map(row=>row.id)).toEqual(['spring-before','spring-after']);
  expect(result.undated.map(row=>row.id)).toEqual(['invalid','empty']);
  const dateColumns=[{id:'day',name:'Day',type:'date'}];
  expect(computeView(normalizeDefinition({views:[{type:'calendar',dateColumn:'day',timeZone:'America/Los_Angeles'}]},dateColumns).views[0],{columns:dateColumns},[{id:'all-day',values:{day:'2028-03-01'}}]).days[0].date).toBe('2028-03-01');
});

test('private apps protect their table, versions, home and MCP even from workspace admins and in Simple', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, template: 'crm' })).json();
  const accessPath = `/apps/${app.id}/access`;
  expect((await send('PUT', accessPath, toru, { orgId: ORG, visibility: 'private', version: 0 })).status).toBe(403);
  expect((await send('PUT', accessPath, mika, { orgId: ORG, visibility: 'private', version: 0 })).status).toBe(200);
  for (const mode of ['simple', 'harness']) {
    await send('PUT', '/orgs/mode', toru, { orgId: ORG, mode });
    for (const path of [`/apps/${app.id}`, `/apps/${app.id}/versions`, accessPath, `/tables/${app.tableId}`]) {
      expect((await get(`${path}?orgId=${ORG}`, toru)).status).toBe(404);
    }
    expect((await (await get(`/apps?orgId=${ORG}`, toru)).json()).apps).toEqual([]);
    expect((await (await get(`/tables?orgId=${ORG}`, toru)).json()).tables).toEqual([]);
    expect((await (await get(`/harness/home?orgId=${ORG}`, toru)).json()).apps).toEqual([]);
    expect((await send('POST', `/tables/${app.tableId}/rows`, toru, { orgId: ORG, values: {} })).status).toBe(404);
    expect((await send('PUT', `/apps/${app.id}`, toru, { orgId: ORG, name: 'Stolen' })).status).toBe(404);
    const { callHarnessTool } = await import('../src/harness/mcpTools.js');
    const principal = { orgId: ORG, githubId: '9101' };
    expect((await callHarnessTool(env, principal, 'list_apps', {})).structuredContent.apps).toEqual([]);
    expect((await callHarnessTool(env, principal, 'read_app', { appId: app.id })).isError).toBe(true);
    expect((await callHarnessTool(env, principal, 'query_rows', { tableId: app.tableId })).isError).toBe(true);
    expect((await callHarnessTool(env, principal, 'add_row', { tableId: app.tableId, values: {} })).isError).toBe(true);
  }
  expect((await get(`/apps/${app.id}?orgId=${ORG}`, mika)).status).toBe(200);
  expect((await send('PUT', accessPath, mika, { orgId: ORG, visibility: 'workspace', version: 0 })).status).toBe(409);
  expect((await send('PUT', accessPath, mika, { orgId: ORG, visibility: 'workspace', version: 1 })).status).toBe(200);
  expect((await get(`/tables/${app.tableId}?orgId=${ORG}`, toru)).status).toBe(200);
});

test('app creators cannot spoof ownership and private grants require live membership', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, by: '9101', name: 'Owned', columns: [{ name: 'Name', type: 'text' }] })).json();
  expect(app.createdBy).toBe('9102');
  const { setAppAccess, mayUseApp } = await import('../src/harness/resourceAccess.js');
  expect((await setAppAccess(env.DB, ORG, app.id, '9102', { visibility: 'public', version: 0 })).error).toBeTruthy();
  await setAppAccess(env.DB, ORG, app.id, '9102', { visibility: 'private', version: 0 });
  await env.DB.prepare('DELETE FROM memberships WHERE org_id = ?1 AND user_github_id = ?2').bind(ORG, '9102').run();
  expect(await mayUseApp(env.DB, ORG, app.id, '9102')).toBe(false);
});

test('personal app grants inherit defaults, enforce deny precedence, and make view grants read-only', async () => {
  const { app } = await (await send('POST','/apps',mika,{orgId:ORG,template:'crm'})).json();
  await env.DB.prepare("UPDATE memberships SET role='member' WHERE org_id=?1 AND user_github_id='9103'").bind(ORG).run();
  const accessPath=`/apps/${app.id}/access`;
  const saved=await send('PUT',accessPath,mika,{orgId:ORG,visibility:'private',version:0,people:[{userId:'9103',permission:'view'}]});
  expect(saved.status).toBe(200);
  expect((await saved.json()).people.find(person=>person.userId==='9103')).toMatchObject({permission:'view',explicit:true,canOverride:true});
  expect((await get(`/apps/${app.id}?orgId=${ORG}`,guest)).status).toBe(200);
  expect((await send('POST',`/tables/${app.tableId}/rows`,guest,{orgId:ORG,values:{company:'Blocked'}})).status).toBe(404);
  const { callHarnessTool } = await import('../src/harness/mcpTools.js');
  expect((await callHarnessTool(env,{orgId:ORG,githubId:'9103'},'add_row',{tableId:app.tableId,values:{company:'Blocked'}})).isError).toBe(true);
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB,ORG,{name:'View-only write',trigger:{type:'manual'},steps:[{type:'add_row',tableId:app.tableId,values:{company:'Blocked'}}]},'9103');
  expect(await startRun(env,{orgId:ORG,workflow,trigger:'manual'})).toMatchObject({status:'failed',log:[expect.objectContaining({error:'Table access required.'})]});
  const { workflow: ownerWorkflow } = await createWorkflow(env.DB,ORG,{name:'Owner write',trigger:{type:'manual'},steps:[{type:'add_row',tableId:app.tableId,values:{company:'Owner action'}}]},'9102');
  expect((await send('POST',`/workflows/${ownerWorkflow.id}/run`,guest,{orgId:ORG})).status).toBe(403);

  const edit=await send('PUT',accessPath,mika,{orgId:ORG,visibility:'private',version:1,people:[{userId:'9103',permission:'edit'}]});
  expect(edit.status).toBe(200);
  expect((await send('POST',`/tables/${app.tableId}/rows`,guest,{orgId:ORG,values:{company:'Allowed'}})).status).toBe(201);
  expect((await send('PUT',`/apps/${app.id}`,guest,{orgId:ORG,name:'Edited by collaborator'})).status).toBe(200);
  expect((await callHarnessTool(env,{orgId:ORG,githubId:'9103'},'add_row',{tableId:app.tableId,values:{company:'Allowed by MCP'}})).isError).not.toBe(true);
  expect((await startRun(env,{orgId:ORG,workflow,trigger:'manual'})).status).toBe('done');
  expect((await send('POST',`/workflows/${ownerWorkflow.id}/run`,guest,{orgId:ORG})).status).toBe(201);

  const deny=await send('PUT',accessPath,mika,{orgId:ORG,visibility:'workspace',version:2,people:[{userId:'9103',permission:'none'}]});
  expect(deny.status).toBe(200);
  expect((await get(`/apps/${app.id}?orgId=${ORG}`,guest)).status).toBe(404);
  expect((await get(`/tables/${app.tableId}?orgId=${ORG}`,guest)).status).toBe(404);
  expect((await get(`/apps/${app.id}?orgId=${ORG}`,toru)).status).toBe(200);

  await env.DB.prepare('DELETE FROM memberships WHERE org_id=?1 AND user_github_id=?2').bind(ORG,'9103').run();
  expect(await env.DB.prepare('SELECT 1 FROM hx_app_person_access WHERE org_id=?1 AND app_id=?2 AND user_github_id=?3').bind(ORG,app.id,'9103').first()).toBeNull();
  await env.DB.prepare("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES(?1,'9103','member',datetime('now'))").bind(ORG).run();
  expect((await get(`/apps/${app.id}?orgId=${ORG}`,guest)).status).toBe(200);
});

test('workspace-view app members cannot edit shared table rows without an explicit edit grant', async () => {
  const { app } = await (await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
  const accessPath=`/apps/${app.id}/access`;
  const workspace=await send('PUT',accessPath,toru,{orgId:ORG,visibility:'workspace',version:0});
  expect(workspace.status).toBe(200);
  expect((await get(`/apps/${app.id}?orgId=${ORG}`,mika)).status).toBe(200);
  expect((await get(`/tables/${app.tableId}?orgId=${ORG}`,mika)).status).toBe(200);

  const viewOnly=await send('POST',`/tables/${app.tableId}/rows`,mika,{orgId:ORG,values:{company:'Must not be writable by a viewer'}});
  expect(viewOnly.status).toBe(404);
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_rows WHERE org_id=?1 AND table_id=?2').bind(ORG,app.tableId).first()).n).toBe(0);
  const { callHarnessTool } = await import('../src/harness/mcpTools.js');
  expect((await callHarnessTool(env,{orgId:ORG,githubId:'9102'},'add_row',{tableId:app.tableId,values:{company:'MCP viewer'}})).isError).toBe(true);
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB,ORG,{name:'Workspace view cannot write',trigger:{type:'manual'},steps:[{type:'add_row',tableId:app.tableId,values:{company:'Workflow viewer'}}]},'9102');
  expect(await startRun(env,{orgId:ORG,workflow,trigger:'manual'})).toMatchObject({status:'failed',log:[expect.objectContaining({error:'Table access required.'})]});

  const edit=await send('PUT',accessPath,toru,{orgId:ORG,visibility:'workspace',version:1,people:[{userId:'9102',permission:'edit'}]});
  expect(edit.status).toBe(200);
  expect((await send('POST',`/tables/${app.tableId}/rows`,mika,{orgId:ORG,values:{company:'Explicit editor'}})).status).toBe(201);
  expect((await callHarnessTool(env,{orgId:ORG,githubId:'9102'},'add_row',{tableId:app.tableId,values:{company:'MCP editor'}})).isError).toBeFalsy();
  expect((await startRun(env,{orgId:ORG,workflow,trigger:'manual'})).status).toBe('done');

  const downgrade=await send('PUT',accessPath,toru,{orgId:ORG,visibility:'workspace',version:2,people:[{userId:'9102',permission:'view'}]});
  expect(downgrade.status).toBe(200);
  expect((await send('POST',`/tables/${app.tableId}/rows`,mika,{orgId:ORG,values:{company:'Revoked edit'}})).status).toBe(404);
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_rows WHERE org_id=?1 AND table_id=?2').bind(ORG,app.tableId).first()).n).toBe(3);
});

test('sharing saves keep the prior app policy when a target member leaves after preflight', async () => {
  const { app } = await (await send('POST','/apps',mika,{orgId:ORG,template:'crm'})).json();
  await env.DB.prepare("UPDATE memberships SET role='member' WHERE org_id=?1 AND user_github_id='9103'").bind(ORG).run();
  const accessPath=`/apps/${app.id}/access`;
  const created=await send('PUT',accessPath,mika,{orgId:ORG,visibility:'private',version:0,people:[{userId:'9103',permission:'view'}]});
  expect(created.status).toBe(200);
  const racingDb=new Proxy(env.DB,{get(db,key){
    if(key==='batch')return async statements=>{
      await env.DB.prepare('DELETE FROM memberships WHERE org_id=?1 AND user_github_id=?2').bind(ORG,'9103').run();
      return db.batch(statements);
    };
    return typeof db[key]==='function'?db[key].bind(db):db[key];
  }});
  const {setAppAccess,appAccess}=await import('../src/harness/resourceAccess.js');
  const denied=await setAppAccess(racingDb,ORG,app.id,'9102',{visibility:'workspace',version:1,people:[{userId:'9103',permission:'edit'}]});
  expect(denied).toMatchObject({status:409});
  expect(await appAccess(env.DB,ORG,app.id)).toMatchObject({visibility:'private',version:1});
  expect(await env.DB.prepare('SELECT change_token FROM hx_app_access WHERE org_id=?1 AND app_id=?2').bind(ORG,app.id).first()).toMatchObject({change_token:null});
});

test('app person permissions and inventory are not truncated at 500 people', { timeout: 30_000 }, async () => {
  const { app } = await (await send('POST','/apps',mika,{orgId:ORG,template:'crm'})).json();
  const {upsertUser,upsertMembership}=await import('../src/db.js');
  const people=[];
  for(let index=0;index<501;index++){
    const userId=`app-person-${index}`;
    await upsertUser(env.DB,{githubId:userId,login:userId,name:`Person ${index}`,avatarUrl:null,locale:'en'});
    await upsertMembership(env.DB,ORG,userId,'member');
    people.push({userId,permission:index===500?'edit':'view'});
  }
  const {setAppAccess}=await import('../src/harness/resourceAccess.js');
  const saved=await setAppAccess(env.DB,ORG,app.id,'9102',{visibility:'workspace',version:0,people});
  expect(saved.error).toBeUndefined();
  expect(saved.people).toHaveLength(503);
  expect(saved.people.find(person=>person.userId==='app-person-500')).toMatchObject({permission:'edit',explicit:true});
});

test('row write statements recheck app edit access after preflight authorization', async () => {
  const { app } = await (await send('POST','/apps',mika,{orgId:ORG,template:'crm',sample:false})).json();
  const { setAppAccess, mayEditTable } = await import('../src/harness/resourceAccess.js');
  await env.DB.prepare("UPDATE memberships SET role='member' WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).run();
  const sharing=await setAppAccess(env.DB,ORG,app.id,'9102',{visibility:'private',version:0,people:[{userId:'9101',permission:'edit'}]});
  expect(sharing.error).toBeUndefined();
  const seeded=await addRow(env.DB,ORG,app.tableId,{company:'Seed'},'9102',undefined,'9102');
  expect(seeded.error).toBeUndefined();

  expect(await mayEditTable(env.DB,ORG,app.tableId,'9101')).toBe(true);
  await env.DB.prepare("UPDATE hx_app_person_access SET permission='view' WHERE org_id=?1 AND app_id=?2 AND user_github_id='9101'").bind(ORG,app.id).run();
  const inserted=await addRow(env.DB,ORG,app.tableId,{company:'Denied insert'},'9101',undefined,'9101');
  expect(inserted).toMatchObject({status:409});
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_rows WHERE table_id=?1').bind(app.tableId).first()).n).toBe(1);

  await env.DB.prepare("UPDATE hx_app_person_access SET permission='edit' WHERE org_id=?1 AND app_id=?2 AND user_github_id='9101'").bind(ORG,app.id).run();
  expect(await mayEditTable(env.DB,ORG,app.tableId,'9101')).toBe(true);
  await env.DB.prepare("UPDATE hx_app_person_access SET permission='view' WHERE org_id=?1 AND app_id=?2 AND user_github_id='9101'").bind(ORG,app.id).run();
  const updated=await updateRow(env.DB,ORG,app.tableId,seeded.row.id,{company:'Denied update'},'9101',seeded.row.updatedAt,undefined,'9101');
  expect(updated).toMatchObject({status:409});
  expect((await env.DB.prepare('SELECT data FROM hx_rows WHERE id=?1').bind(seeded.row.id).first()).data).toContain('Seed');

  await env.DB.prepare("UPDATE hx_app_person_access SET permission='edit' WHERE org_id=?1 AND app_id=?2 AND user_github_id='9101'").bind(ORG,app.id).run();
  expect(await mayEditTable(env.DB,ORG,app.tableId,'9101')).toBe(true);
  await env.DB.prepare("UPDATE hx_app_person_access SET permission='view' WHERE org_id=?1 AND app_id=?2 AND user_github_id='9101'").bind(ORG,app.id).run();
  const deleted=await deleteRow(env.DB,ORG,app.tableId,seeded.row.id,seeded.row.updatedAt,'9101');
  expect(deleted).toMatchObject({status:409});
  expect(await env.DB.prepare('SELECT 1 FROM hx_rows WHERE id=?1').bind(seeded.row.id).first()).toBeTruthy();
});

test('table workflows lose access when an app becomes private, including historical runs', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, template: 'crm', sample: false })).json();
  const { createWorkflow, startRun, getRun, getWorkflow } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, { name: 'Write CRM', trigger: { type: 'manual' }, steps: [{ type: 'add_row', tableId: app.tableId, values: { company: 'Before' } }] }, '9101');
  const before = await startRun(env, { orgId: ORG, workflow, trigger: 'manual' });
  expect(before.status).toBe('done');
  await send('PUT', `/apps/${app.id}/access`, mika, { orgId: ORG, visibility: 'private', version: 0 });
  expect(await getWorkflow(env.DB, ORG, workflow.id, { viewerId: '9101' })).toBeNull();
  expect(await getRun(env.DB, ORG, before.id, { viewerId: '9101' })).toBeNull();
  const after = await startRun(env, { orgId: ORG, workflow, trigger: 'manual' });
  expect(after).toMatchObject({ status: 'failed', log: [expect.objectContaining({ error: 'Table access required.' })] });
});

test('MCP can summarize a calendar view', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Calendar', columns: [{ name: 'Due', type: 'date' }], definition: { views: [{ type: 'calendar', dateColumn: 'Due' }] } })).json();
  const { callHarnessTool } = await import('../src/harness/mcpTools.js');
  const result = await callHarnessTool(env, { orgId: ORG, githubId: '9102' }, 'read_app', { appId: app.id });
  expect(result.structuredContent.views[0]).toMatchObject({ days: [], undated: 0 });
});

test('record edits and deletes reject stale snapshots without losing newer values', async () => {
  const { table } = await (await send('POST', '/tables', mika, { orgId: ORG, name: 'Concurrent', columns: [{ name: 'Name', type: 'text' }] })).json();
  const path = `/tables/${table.id}/rows`;
  const { row } = await (await send('POST', path, mika, { orgId: ORG, values: { name: 'Initial' } })).json();
  expect((await send('PATCH', `${path}/${row.id}`, mika, { orgId: ORG, validation: 'strict', values: { name: 'No version' } })).status).toBe(400);
  const updated = await send('PATCH', `${path}/${row.id}`, mika, { orgId: ORG, values: { name: 'Newer' }, expectedUpdatedAt: row.updatedAt });
  expect(updated.status).toBe(200);
  const next = (await updated.json()).row;
  expect(next.updatedAt > row.updatedAt).toBe(true);
  expect((await send('PATCH', `${path}/${row.id}`, toru, { orgId: ORG, values: { name: 'Stale' }, expectedUpdatedAt: row.updatedAt })).status).toBe(409);
  expect((await call(`${path}/${row.id}?orgId=${ORG}&expectedUpdatedAt=${encodeURIComponent(row.updatedAt)}`, { method: 'DELETE', headers: headers(toru) })).status).toBe(409);
  const rows = (await (await get(`/tables/${table.id}?orgId=${ORG}`, mika)).json()).rows;
  expect(rows[0].values.name).toBe('Newer');
  const { callHarnessTool } = await import('../src/harness/mcpTools.js');
  const queried = await callHarnessTool(env, { orgId: ORG, githubId: '9102' }, 'query_rows', { tableId: table.id });
  expect(queried.structuredContent.rowVersions[row.id]).toBe(next.updatedAt);
  const staleMcp = await callHarnessTool(env, { orgId: ORG, githubId: '9102' }, 'update_row', { tableId: table.id, rowId: row.id, values: { name: 'MCP stale' }, expectedUpdatedAt: row.updatedAt });
  expect(staleMcp.isError).toBe(true);
  const missingMcp = await callHarnessTool(env, { orgId: ORG, githubId: '9102' }, 'update_row', { tableId: table.id, rowId: row.id, values: { name: 'MCP no version' } });
  expect(missingMcp.isError).toBe(true);
  expect((await call(`${path}/${row.id}?orgId=${ORG}&expectedUpdatedAt=${encodeURIComponent(next.updatedAt)}`, { method: 'DELETE', headers: headers(mika) })).status).toBe(200);
});

test('strict record contract rejects invalid fields atomically while legacy coercion stays available', async () => {
  const { table } = await (await send('POST', '/tables', mika, { orgId: ORG, name: 'Contract', columns: [
    { name: 'Amount', type: 'number' }, { name: 'Day', type: 'date' }, { name: 'Link', type: 'url' }, { name: 'Done', type: 'checkbox' }, { name: 'Stage', type: 'select', options: ['Open'] },
  ] })).json();
  const contract = await get(`/tables/${table.id}/contract?orgId=${ORG}`, mika);
  expect(contract.status).toBe(200);
  const spec = await contract.json();
  expect(spec.openapi).toBe('3.1.0');
  expect(spec.components.schemas.Values.additionalProperties).toBe(false);
  expect(spec.components.schemas.Values.properties.amount.type).toEqual(['number', 'null']);
  expect(spec.components.schemas.RowPage.properties.nextOffset.type).toEqual(['integer', 'null']);
  expect(spec.paths[`/tables/${table.id}`].get.operationId).toBe('listTableRows');
  expect(spec.paths[`/tables/${table.id}`].get.parameters.map(parameter => parameter.name)).toEqual(['orgId', 'limit', 'offset', 'q', 'sort', 'where']);
  expect(spec.paths[`/tables/${table.id}`].get.parameters.find(parameter => parameter.name === 'sort').schema.enum).toEqual(['amount', '-amount', 'day', '-day', 'link', '-link', 'done', '-done', 'stage', '-stage']);
  expect(spec.paths[`/tables/${table.id}`].get.responses[200].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/RowPage' });
  expect(spec.paths[`/tables/${table.id}/rows/{rowId}`].patch.requestBody.content['application/json'].schema.properties.expectedUpdatedAt.format).toBe('date-time');
  expect(spec.paths[`/tables/${table.id}/rows/{rowId}`].delete.responses[200].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/DeleteResult' });
  expect((await get(`/tables/${table.id}/contract?orgId=${ORG}`, outsider)).status).toBe(403);
  for (const values of [{ amount: '120' }, { day: '2026-02-30' }, { link: 'https://' }, { done: 'yes' }, { stage: 'Closed' }, { unknown: 1 }, { constructor: 'bad' }, [], null]) {
    const invalid = await send('POST', `/tables/${table.id}/rows`, mika, { orgId: ORG, values, validation: 'strict' });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).fields.length).toBeGreaterThan(0);
  }
  expect((await (await get(`/tables/${table.id}?orgId=${ORG}`, mika)).json()).rows).toHaveLength(0);
  const valid = await send('POST', `/tables/${table.id}/rows`, mika, { orgId: ORG, validation: 'strict', values: { amount: 120, day: '2028-02-29', link: null, done: false, stage: 'Open' } });
  expect(valid.status).toBe(201);
  const { row } = await valid.json();
  const rejected = await send('PATCH', `/tables/${table.id}/rows/${row.id}`, mika, { orgId: ORG, validation: 'strict', expectedUpdatedAt: row.updatedAt, values: { amount: 42, day: 'invalid' } });
  expect(rejected.status).toBe(400);
  expect((await (await get(`/tables/${table.id}?orgId=${ORG}`, mika)).json()).rows[0]).toMatchObject({ values: { amount: 120 }, updatedAt: row.updatedAt });
  expect((await send('POST', `/tables/${table.id}/rows`, mika, { orgId: ORG, values: { amount: '$1,200' } })).status).toBe(201);
});

test('table contracts publish immutable hash-pinned versions and fail closed on stale or tampered snapshots', async () => {
  const created = await (await send('POST', '/tables', mika, { orgId: ORG, name: 'Versioned contract', columns: [{ name: 'Status', type: 'select', options: ['Open'] }] })).json();
  const first = await send('POST', '/tables/' + created.table.id + '/contracts', mika, { orgId: ORG, expectedUpdatedAt: created.table.updatedAt });
  expect(first.status).toBe(201);
  const firstVersion = await first.json();
  expect(firstVersion.contractVersion).toMatch(/^[a-f0-9]{64}$/);
  expect(firstVersion.created).toBe(true);

  const pinnedPath = `/tables/${created.table.id}/contracts/${firstVersion.contractVersion}?orgId=${ORG}`;
  const pinned = await get(pinnedPath, mika);
  expect(pinned.status).toBe(200);
  const pinnedBody = await pinned.json();
  expect(pinnedBody.contractVersion).toBe(firstVersion.contractVersion);
  expect(pinnedBody.contract.info.title).toBe('Versioned contract record API');
  expect(pinnedBody.createdBy).toBeTruthy();
  expect(pinnedBody.createdBy).not.toBe('9102');

  const replay = await send('POST', `/tables/${created.table.id}/contracts`, mika, { orgId: ORG, expectedUpdatedAt: created.table.updatedAt });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual({ contractVersion: firstVersion.contractVersion, created: false });

  await new Promise(resolve => setTimeout(resolve, 2));
  const changed = await send('PUT', `/tables/${created.table.id}`, mika, { orgId: ORG, name: 'Renamed contract', columns: [{ id: 'status', name: 'Status', type: 'select', options: ['Open', 'Closed'] }] });
  expect(changed.status).toBe(200);
  const changedTable = (await changed.json()).table;
  const stale = await send('POST', `/tables/${created.table.id}/contracts`, mika, { orgId: ORG, expectedUpdatedAt: created.table.updatedAt });
  expect(stale.status).toBe(409);
  const second = await send('POST', `/tables/${created.table.id}/contracts`, mika, { orgId: ORG, expectedUpdatedAt: changedTable.updatedAt });
  expect(second.status).toBe(201);
  const secondVersion = await second.json();
  expect(secondVersion.contractVersion).not.toBe(firstVersion.contractVersion);
  expect((await (await get(pinnedPath, mika)).json()).contract.components.schemas.Values.properties.status.enum).toEqual(['Open', null]);
  const listing = await (await get(`/tables/${created.table.id}/contracts?orgId=${ORG}`, mika)).json();
  expect(listing.versions.map(version => version.contractVersion).sort()).toEqual([firstVersion.contractVersion, secondVersion.contractVersion].sort());
  expect((await get(pinnedPath, outsider)).status).toBe(403);
  expect((await get(`/tables/${created.table.id}/contracts/${firstVersion.contractVersion}?orgId=other-workspace`, mika)).status).toBe(403);
  expect((await get(`/tables/${created.table.id}/contracts/not-a-hash?orgId=${ORG}`, mika)).status).toBe(400);
  expect((await get(`/tables/${created.table.id}/contracts/${'a'.repeat(64)}?orgId=${ORG}`, mika)).status).toBe(404);

  await env.DB.prepare('UPDATE hx_table_contract_versions SET contract_json=?1 WHERE org_id=?2 AND table_id=?3 AND contract_hash=?4')
    .bind('{"openapi":"tampered"}', ORG, created.table.id, firstVersion.contractVersion).run();
  expect((await get(pinnedPath, mika)).status).toBe(503);

  const capped = await (await send('POST', '/tables', mika, { orgId: ORG, name: 'Capped contract', columns: [{ name: 'Name', type: 'text' }] })).json();
  await env.DB.batch(Array.from({ length: 100 }, (_, index) => env.DB.prepare(`INSERT INTO hx_table_contract_versions
    (org_id,table_id,contract_hash,contract_json,created_by,created_at) VALUES (?1,?2,?3,'{}',?4,?5)`)
    .bind(ORG, capped.table.id, index.toString(16).padStart(64, '0'), '9102', new Date(index).toISOString())));
  expect((await send('POST', `/tables/${capped.table.id}/contracts`, mika, { orgId: ORG, expectedUpdatedAt: capped.table.updatedAt })).status).toBe(409);
  expect((await (await get(`/tables/${capped.table.id}/contracts?orgId=${ORG}`, mika)).json()).versions).toHaveLength(100);
});

 test('two writers using the same snapshot cannot both commit', async () => {
  const { createTable, addRow, updateRow, getRow } = await import('../src/harness/tables.js');
  const { table } = await createTable(env.DB, { orgId: ORG, name: 'Race', columns: [{ name: 'Name', type: 'text' }], by: '9102' });
  const { row } = await addRow(env.DB, ORG, table.id, { name: 'Before' }, '9102');
  const results = await Promise.all(['One', 'Two'].map(name => updateRow(env.DB, ORG, table.id, row.id, { name }, '9102', row.updatedAt)));
  expect(results.filter(r => r.status === 409)).toHaveLength(1);
  const winner = results.find(r => r.row);
  expect(await getRow(env.DB, ORG, table.id, row.id)).toEqual(winner.row);
 });

test('row pages filter before slicing and reject malformed queries', async () => {
  const { createTable, addRow } = await import('../src/harness/tables.js');
  const { table } = await createTable(env.DB, { orgId: ORG, name: 'Pages', columns: [{ name: 'Name', type: 'text' }], by: '9102' });
  for (const name of ['Keep A', 'Skip', 'Keep B', 'Keep C']) await addRow(env.DB, ORG, table.id, { name }, '9102');
  const path = `/tables/${table.id}?orgId=${ORG}`;
  const first = await (await get(`${path}&q=Keep&limit=2`, mika)).json();
  expect(first).toMatchObject({ total: 3, nextOffset: 2, offset: 0 });
  expect(first.rows.map(r => r.values.name)).toEqual(['Keep A', 'Keep B']);
  const last = await (await get(`${path}&q=Keep&limit=2&offset=${first.nextOffset}`, mika)).json();
  expect(last).toMatchObject({ total: 3, nextOffset: null });
  expect(last.rows.map(r => r.values.name)).toEqual(['Keep C']);
  for (const query of ['where=%7B', 'where=null', 'where=[]', 'where=%7B%22unknown%22:1%7D', 'limit=-1', 'limit=0', 'limit=1.5', 'offset=-1', 'offset=oops', 'sort=unknown']) {
    expect((await get(`${path}&${query}`, mika)).status).toBe(400);
  }
  const { callHarnessTool } = await import('../src/harness/mcpTools.js');
  const page = await callHarnessTool(env, { orgId: ORG, githubId: '9102' }, 'query_rows', { tableId: table.id, q: 'Keep', limit: 2, offset: 2 });
  expect(page.structuredContent).toMatchObject({ total: 3, nextOffset: null, rows: [{ name: 'Keep C' }] });
});

test('app views include records beyond the default API page size', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, template: 'crm' })).json();
  const before = await (await get(`/apps/${app.id}?orgId=${ORG}`, mika)).json();
  await env.DB.batch(Array.from({ length: 501 }, (_, i) => env.DB.prepare(
    'INSERT INTO hx_rows (id, table_id, org_id, data, position, created_by, updated_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?7)'
  ).bind(`page_test_${i}`, app.tableId, ORG, JSON.stringify({ company: `Added ${i}`, stage: 'Lead', value: 1 }), i + 10, '9102', '2026-10-16T00:00:00.000Z')));
  const after = await (await get(`/apps/${app.id}?orgId=${ORG}`, mika)).json();
  expect(after.rows.length).toBe(before.rows.length + 501);
  const pipeline = data => data.views.find(v => v.type === 'metrics').values.find(m => m.label === 'Open pipeline').value;
  expect(pipeline(after)).toBe(pipeline(before) + 501);
});

test('custom releases require owner permission, separate drafts and reject stale writes', async () => {
  const { app } = await (await send('POST', '/apps', toru, { orgId: ORG, template: 'tracker', sample: false })).json();
  const path = `/apps/${app.id}/custom`;
  const draft = { orgId: ORG, action: 'draft', version: 1, html: '<h1>Custom dashboard</h1>' };
  expect((await send('POST', path, mika, draft)).status).toBe(403);
  expect((await send('POST', path, outsider, draft)).status).not.toBe(200);
  expect((await send('POST', path, toru, draft)).status).toBe(200);
  expect((await send('POST', path, toru, draft)).status).toBe(409);
  let current = await (await get(`/apps/${app.id}?orgId=${ORG}`, toru)).json();
  expect(current.app.definition.custom.draft).toBe(draft.html);
  expect(current.app.definition.custom.published).toBeUndefined();
  let candidateId=await ensureCustomPreview(path,2,toru);
  expect((await send('POST', path, toru, { orgId: ORG, action: 'publish', version: 2,candidateId })).status).toBe(200);
  await send('PUT', `/apps/${app.id}`, mika, { orgId: ORG, definition: { custom: { published: 'injected' } } });
  current = await (await get(`/apps/${app.id}?orgId=${ORG}`, toru)).json();
  expect(current.app.definition.custom.published).toBe(draft.html);
  expect((await send('POST', path, toru, { orgId: ORG, action: 'unpublish', version: current.app.version })).status).toBe(200);
  current = await (await get(`/apps/${app.id}?orgId=${ORG}`, toru)).json();
  expect(current.app.definition.custom.published).toBeUndefined();
  expect(current.app.definition.custom.draft).toBe(draft.html);
});

test('custom preview data is shared by draft reviewers and isolated across saved draft versions',async()=>{
 const {app,path}=await customApprovalFixture();
 const legacyUrl=`/apps/${app.id}/database`;
 const legacy=await send('POST',legacyUrl,mika,{orgId:ORG,action:'fork'});
 expect(legacy.status).toBe(200);
 const legacyFork=(await legacy.json()).fork;
 const legacyDataBefore=await env.DB.prepare('SELECT data,revision FROM hx_app_forks WHERE org_id=?1 AND app_id=?2 AND created_by=?3').bind(ORG,app.id,'9102').first();

 const {database,data}=await customDraftPreview(path,app.version,mika);
 expect(data.fork).toMatchObject({id:expect.any(String),revision:1});
 const table=data.fork.entities.find(entity=>entity.key==='primary').table;
 const textColumn=table.columns.find(column=>column.type==='text');
 expect(textColumn).toBeTruthy();
 const write=await send('POST',database,mika,{orgId:ORG,action:'custom_preview_write',version:app.version,forkId:data.fork.id,revision:data.fork.revision,entity:'primary',operation:'create',values:{[textColumn.id]:'draft-a-only'}});
 expect(write.status,await write.clone().text()).toBe(200);
 const afterWrite=await(await get(`${database}?orgId=${ORG}&customPreview=1&version=${app.version}`,mika)).json();
 expect(afterWrite.fork.entities[0].rows.some(row=>row.values[textColumn.id]==='draft-a-only')).toBe(true);
 const reviewerView=await(await get(`${database}?orgId=${ORG}&customPreview=1&version=${app.version}`,toru)).json();
 expect(reviewerView.fork.id).toBe(data.fork.id);
 expect(reviewerView.fork.entities[0].rows.some(row=>row.values[textColumn.id]==='draft-a-only')).toBe(true);

 const candidateId=await ensureCustomPreview(path,app.version,mika);
 expect((await(await get(`${path}?orgId=${ORG}`,toru)).json()).publishGate.candidate).toMatchObject({id:candidateId,current:true,forkId:data.fork.id});
 const nextDraft=await(await send('POST',path,mika,{orgId:ORG,action:'draft',version:app.version,html:'<h1>Draft B</h1>'})).json();
 const next=await customDraftPreview(path,nextDraft.version,mika);
 expect(next.data.fork.id).not.toBe(data.fork.id);
 expect(next.data.fork.entities[0].rows.some(row=>row.values[textColumn.id]==='draft-a-only')).toBe(false);
 expect((await(await get(`${path}?orgId=${ORG}`,toru)).json()).publishGate.candidate).toMatchObject({id:candidateId,current:false});
 expect(await env.DB.prepare('SELECT data,revision FROM hx_app_forks WHERE org_id=?1 AND app_id=?2 AND created_by=?3').bind(ORG,app.id,'9102').first()).toEqual(legacyDataBefore);
 expect(legacyFork).toMatchObject({id:expect.any(String)});
});

test('app version history distinguishes release, inherited release, replacement and unpublish events', async () => {
  const { upsertUser } = await import('../src/db.js');
  await upsertUser(env.DB, { githubId: '9101', login: 'toru', name: 'Toru Tanaka' });
  const { app } = await (await send('POST', '/apps', toru, { orgId: ORG, template: 'tracker', sample: false })).json();
  const path = `/apps/${app.id}/custom`;
  await send('POST', path, toru, { orgId: ORG, action: 'draft', version: 1, html: '<h1>release one</h1>' });
  let candidateId=await ensureCustomPreview(path,2,toru);
  await send('POST', path, toru, { orgId: ORG, action: 'publish', version: 2,candidateId });
  let history = (await (await get(`/apps/${app.id}/versions?orgId=${ORG}`, toru)).json()).versions;
  expect(history[0]).toMatchObject({ version: 3, release: { source: 'inline', current: true, status: 'current', version: 3, isReleaseVersion: true, publishedBy: '9101', publishedByName: 'Toru Tanaka' } });
  expect(history[0].release.publishedAt).toEqual(expect.any(String));
  expect(history[0]).not.toHaveProperty('definition');
  expect(history[1]).toMatchObject({ version: 2, release: null });

  await send('POST', path, toru, { orgId: ORG, action: 'draft', version: 3, html: '<h1>next draft</h1>' });
  history = (await (await get(`/apps/${app.id}/versions?orgId=${ORG}`, toru)).json()).versions;
  expect(history.find(version => version.version === 3).release.current).toBe(true);
  expect(history.find(version => version.version === 4)).toMatchObject({ release: { current: true, status: 'current', version: 3, isReleaseVersion: false } });

  await send('POST', path, toru, { orgId: ORG, action: 'draft', version: 4, html: '<h1>release two</h1>' });
  candidateId=await ensureCustomPreview(path,5,toru);
  await send('POST', path, toru, { orgId: ORG, action: 'publish', version: 5,candidateId });
  history = (await (await get(`/apps/${app.id}/versions?orgId=${ORG}`, toru)).json()).versions;
  expect(history.find(version => version.version === 3).release).toMatchObject({ source: 'inline', current: false, status: 'replaced' });
  expect(history.find(version => version.version === 6).release).toMatchObject({ current: true, status: 'current', version: 6, isReleaseVersion: true });

  await send('POST', path, toru, { orgId: ORG, action: 'unpublish', version: 6 });
  history = (await (await get(`/apps/${app.id}/versions?orgId=${ORG}`, toru)).json()).versions;
  expect(history.find(version => version.version === 3).release).toMatchObject({ source: 'inline', current: false, status: 'replaced' });
  expect(history.find(version => version.version === 6).release).toMatchObject({ current: false, status: 'stopped' });
  expect(history[0]).toMatchObject({ version: 7, release: null, releaseEvent: { type: 'unpublished', by: '9101' } });
  let currentVersion=7;
  for(let i=0;i<50;i++){
    const saved=await send('POST',path,toru,{orgId:ORG,action:'draft',version:currentVersion,html:`<h1>Older history page ${i}</h1>`});
    expect(saved.status).toBe(200);currentVersion++;
  }
  const firstPage=(await(await get(`/apps/${app.id}/versions?orgId=${ORG}`,toru)).json());
  expect(firstPage.versions).toHaveLength(50);expect(firstPage.nextCursor).toBe('8');
  const olderPage=await(await get(`/apps/${app.id}/versions?orgId=${ORG}&before=${firstPage.nextCursor}`,toru)).json();
  expect(olderPage.versions.find(version=>version.version===6).release).toMatchObject({current:false,status:'stopped'});
  expect(olderPage.versions.find(version=>version.version===3).release).toMatchObject({current:false,status:'replaced'});
});

test('custom generation validates source and fails without an existing AI allowance', async () => {
  const { generateCustomSource } = await import('../src/harness/customApps.js');
  expect((await generateCustomSource('dashboard', { columns: [] }, null)).status).toBe(503);
  expect((await generateCustomSource('dashboard', { columns: [] }, async () => '{bad')).status).toBe(502);
  expect((await generateCustomSource('dashboard', { columns: [] }, async () => JSON.stringify({ html: '<button>計算</button>' }))).html).toContain('計算');
});

test('custom runner has no external capabilities or authentication data', async () => {
  const response = await call('/custom-app-runner');
  expect(response.status).toBe(200);
  const policy = response.headers.get('content-security-policy');
  expect(policy).toContain("connect-src 'none'");
  expect(policy).toContain("frame-src 'none'");
  expect(policy).toContain('sandbox allow-scripts');
  expect(policy).not.toContain('allow-same-origin');
  expect(await response.text()).toContain('e.source===child.contentWindow');
});

test('pins synchronize across sessions and remain per-user', async () => {
  const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
  const {createSession}=await import('../src/db.js');
  const second=await createSession(env.DB,'9101','gho_second');
  expect((await send('PUT','/hx/app-pins',toru,{orgId:ORG,appId:app.id,pinned:true})).status).toBe(200);
  expect(await (await get(`/hx/app-pins?orgId=${ORG}`,second)).json()).toEqual({pins:[app.id]});
  expect(await (await get(`/hx/app-pins?orgId=${ORG}`,mika)).json()).toEqual({pins:[]});
  await send('PUT','/hx/app-pins',second,{orgId:ORG,appId:app.id,pinned:false});
  expect(await (await get(`/hx/app-pins?orgId=${ORG}`,toru)).json()).toEqual({pins:[]});
  expect((await send('PUT','/hx/app-pins',outsider,{orgId:ORG,appId:app.id,pinned:true})).status).toBe(403);
  expect((await send('PUT','/hx/app-pins',guest,{orgId:ORG,appId:app.id,pinned:true})).status).toBe(403);
  expect((await send('PUT','/hx/app-pins',toru,{orgId:ORG,appId:'missing',pinned:true})).status).toBe(404);
  expect((await send('PUT','/hx/app-pins',toru,{orgId:ORG,appId:app.id,pinned:'yes'})).status).toBe(400);
});

test('view filters and arbitrary-column groups compute the same rows for all clients', () => {
  const columns=[{id:'name',name:'Name',type:'text'},{id:'n',name:'Number',type:'number'}];
  const view=normalizeDefinition({views:[{id:'v',type:'table',groupBy:'Name',filters:[{column:'Number',op:'gt',value:'2'},{column:'name',op:'contains',value:'al'}]}]},columns).views[0];
  const rows=[{id:'a',values:{name:'Alpha',n:10}},{id:'b',values:{name:'Alpha',n:1}},{id:'c',values:{name:'Beta',n:20}}];
  const result=computeView(view,{columns},rows);
  expect(result.rows.map(r=>r.id)).toEqual(['a']);
  expect(result.lanes).toEqual([{key:'Alpha',rows:[rows[0]]}]);
  expect(computeView({type:'table',filters:[{column:'n',op:'empty',value:''}]},{columns},[{id:'z',values:{n:0}},{id:'e',values:{}}]).rows.map(r=>r.id)).toEqual(['e']);
});

test('relation filters compare linked record IDs and treat empty multi-relations as empty',()=>{
 const columns=[{id:'company',name:'Company',type:'relation'},{id:'watchers',name:'Watchers',type:'relation',multiple:true}];
 const rows=[
  {id:'a',values:{company:'acme',watchers:['acme','north']}},
  {id:'b',values:{company:'north',watchers:['north']}},
  {id:'c',values:{company:null,watchers:[]}},
  {id:'d',values:{}},
 ];
 const select=(column,op,value)=>computeView({type:'table',filters:[{column,op,value}]},{columns},rows).rows.map(row=>row.id);
 expect(select('company','eq','acme')).toEqual(['a']);
 expect(select('company','neq','acme')).toEqual(['b','c','d']);
 expect(select('watchers','eq','north')).toEqual(['a','b']);
 expect(select('watchers','contains','acme')).toEqual(['a']);
 expect(select('watchers','empty','')).toEqual(['c','d']);
 expect(select('watchers','not_empty','')).toEqual(['a','b']);
});

test('stale view edits do not replace newer definitions', async () => {
  const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
  expect((await send('PUT',`/apps/${app.id}`,toru,{orgId:ORG,expectedVersion:app.version,name:'New name'})).status).toBe(200);
  expect((await send('PUT',`/apps/${app.id}`,toru,{orgId:ORG,expectedVersion:app.version,name:'Stale name'})).status).toBe(409);
  expect((await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json()).app.name).toBe('New name');
});

test('revoked app access removes pins from the response without leaking app names', async () => {
  const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
  expect((await send('PUT','/hx/app-pins',mika,{orgId:ORG,appId:app.id,pinned:true})).status).toBe(200);
  await env.DB.prepare("INSERT OR REPLACE INTO hx_app_access (org_id,app_id,visibility,version) VALUES (?1,?2,'private',1)").bind(ORG,app.id).run();
  expect(await (await get(`/hx/app-pins?orgId=${ORG}`,mika)).json()).toEqual({pins:[]});
});

test('saved filters and grouping persist when a view is read again', async () => {
  const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
  const data=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
  const column=data.table.columns[0].id;
  const definition={views:[{id:'filtered',type:'table',name:'Filtered',groupBy:column,filters:[{column,op:'contains',value:'Example'}]}]};
  expect((await send('PUT',`/apps/${app.id}`,toru,{orgId:ORG,expectedVersion:app.version,definition})).status).toBe(200);
  const reread=await (await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json();
  expect(reread.app.definition.views[0]).toMatchObject(definition.views[0]);
  expect(reread.views[0].groupBy).toBe(column);
});

test('personal views and column layouts persist across sessions without changing shared views', async () => {
  const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
  const original=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
  const ids=original.table.columns.map(c=>c.id);
  const path=`/hx/personal-views/${app.id}`;
  const body={orgId:ORG,expectedRevision:0,views:[{id:'personal_test',type:'table',name:'自分用',filters:[{column:ids[0],op:'contains',value:'Acme'}]}],layouts:{personal_test:{wrapText:true,order:[ids[1],ids[1],'deleted',ids[0]],hidden:[ids[0],ids[1],ids[1],'deleted'],widths:{[ids[0]]:320,[ids[1]]:9999,deleted:100}}}};
  const saved=await send('PUT',path,mika,body); expect(saved.status).toBe(200);
  const result=await saved.json(); expect(result.revision).toBe(1);expect(result.layouts.personal_test.order).toEqual([ids[1],ids[0],...ids.slice(2),'$row.id','$row.createdAt','$row.updatedAt']);expect(result.layouts.personal_test.widths).toEqual({[ids[0]]:320,[ids[1]]:600});
  expect(result.layouts.personal_test.wrapText).toBe(true);
  expect(result.layouts.personal_test.hidden).toEqual([ids[1],'$row.id','$row.createdAt','$row.updatedAt']);
  const {createSession}=await import('../src/db.js'); const second=await createSession(env.DB,'9102','second');
  expect(await (await get(`${path}?orgId=${ORG}`,second)).json()).toEqual(result);
  expect((await (await get(`${path}?orgId=${ORG}&userId=9102`,toru)).json()).views).toEqual([]);
  expect((await send('PUT',path,second,body)).status).toBe(409);
  expect((await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json()).app).toEqual(original.app);
  expect((await get(`${path}?orgId=${ORG}`,guest)).status).toBe(403);
  expect((await get(`${path}?orgId=${ORG}`,outsider)).status).toBe(403);
  expect((await send('PUT',path,mika,{...body,expectedRevision:1,views:[{id:'shared',type:'table',name:'bad'}]})).status).toBe(400);
  const revealed=await (await send('PUT',path,second,{...body,expectedRevision:1,layouts:{personal_test:{...result.layouts.personal_test,hidden:[]}}})).json();
  expect(revealed.revision).toBe(2);
  expect(revealed.layouts.personal_test).toEqual({...result.layouts.personal_test,hidden:[]});
  expect((await (await get(`${path}?orgId=${ORG}`,mika)).json()).layouts).toEqual(revealed.layouts);
});

test('personal view changes notify every open device for that user only', async () => {
  const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
  const {createSession}=await import('../src/db.js');
  const secondDevice=await createSession(env.DB,'9102','personal-views-second-device');
  const {ws:firstSocket,messages:firstMessages}=await joined(ORG,mika);
  const {ws:secondSocket,messages:secondMessages}=await joined(ORG,secondDevice);
  const {ws:otherSocket,messages:otherMessages}=await joined(ORG,toru);

  const path=`/hx/personal-views/${app.id}`;
  const saved=await send('PUT',path,mika,{orgId:ORG,expectedRevision:0,views:[],layouts:{}});
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({revision:1});
  const matches=event=>event.name==='personal_views_changed'&&event.value?.appId===app.id;
  expect(await message(firstMessages,matches)).toMatchObject({value:{orgId:ORG,appId:app.id,revision:1}});
  expect(await message(secondMessages,matches)).toMatchObject({value:{orgId:ORG,appId:app.id,revision:1}});
  expect(otherMessages.some(matches)).toBe(false);

  firstSocket.close();secondSocket.close();otherSocket.close();
});

test('personal view access follows app visibility and current columns', async () => {
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const rendered=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();const id=rendered.table.columns[0].id;
 const path=`/hx/personal-views/${app.id}`;
 expect((await send('PUT',path,mika,{orgId:ORG,expectedRevision:0,activeView:'personal_mine',views:[{id:'personal_mine',type:'table',name:'Mine'}],layouts:{personal_mine:{order:[id],widths:{[id]:250}}}})).status).toBe(200);
 expect((await (await get(`${path}?orgId=${ORG}`,mika)).json()).activeView).toBe('personal_mine');
 await env.DB.prepare("INSERT OR REPLACE INTO hx_app_access (org_id,app_id,visibility,version) VALUES (?,?,'private',1)").bind(ORG,app.id).run();
 expect((await get(`${path}?orgId=${ORG}`,mika)).status).toBe(404);
 expect((await send('PUT',path,mika,{orgId:ORG,expectedRevision:1,views:[],layouts:{}})).status).toBe(404);
});

test('deleting a personal view falls back to the shared view and synchronizes without changing records', async () => {
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const original=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 const path=`/hx/personal-views/${app.id}`;
 const view={id:'personal_mine',type:'table',name:'Mine'};
 const input={orgId:ORG,expectedRevision:0,activeView:view.id,views:[view],layouts:{[view.id]:{order:original.table.columns.map(c=>c.id),widths:{}}}};
 expect((await send('PUT',path,mika,input)).status).toBe(200);
 const {createSession}=await import('../src/db.js');const otherDevice=await createSession(env.DB,'9102','delete-view-device');
 const removed=await send('PUT',path,otherDevice,{orgId:ORG,expectedRevision:1,views:[],layouts:{}});
 expect(removed.status).toBe(200);
 const settings=await removed.json();
 expect(settings.activeView).toBe(original.app.definition.views[0].id);
 expect(settings.views).toEqual([]);expect(settings.layouts).toEqual({});
 expect(await (await get(`${path}?orgId=${ORG}`,mika)).json()).toEqual(settings);
 expect((await send('PUT',path,mika,{...input,expectedRevision:1})).status).toBe(409);
 const after=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 expect(after.app.definition).toEqual(original.app.definition);
 expect(after.rows).toEqual(original.rows);
 expect((await (await get(`${path}?orgId=${ORG}`,toru)).json()).views).toEqual([]);
});

test('new personal and shared view ID collisions are rejected without changing app or table', async () => {
 const shared={id:'personal_legacy',type:'table',name:'Shared'};
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Legacy shared',columns:[{name:'Name',type:'text'}],definition:{views:[shared]}})).json();
 const path=`/hx/personal-views/${app.id}`;
 expect((await send('PUT',path,mika,{orgId:ORG,expectedRevision:0,views:[{...shared,name:'Mine'}],layouts:{}})).status).toBe(409);
 const mine={id:'personal_new',type:'table',name:'Mine'};
 expect((await send('PUT',path,mika,{orgId:ORG,expectedRevision:0,views:[mine],layouts:{}})).status).toBe(200);
 const before=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 const result=await send('PUT',`/apps/${app.id}`,toru,{orgId:ORG,expectedVersion:app.version,tableName:'Must not be saved',definition:{views:[shared,{...mine,name:'Shared collision'}]}});
 expect(result.status).toBe(409);
 const after=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 expect(after.app).toEqual(before.app);
 expect(after.table).toEqual(before.table);
 expect((await (await get(`${path}?orgId=${ORG}`,mika)).json()).views).toEqual([mine]);
});

test('discarded view definitions do not block an otherwise valid table edit',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Normalized',columns:[{name:'Name',type:'text'}]})).json();
 const original=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 const shared=original.app.definition.views[0],mine={id:'personal_mine',type:'table',name:'Mine'};
 expect((await send('PUT',`/hx/personal-views/${app.id}`,mika,{orgId:ORG,expectedRevision:0,views:[mine],layouts:{}})).status).toBe(200);
 const cases=[
  [shared,{...mine,type:'invalid'}],
  [shared,{...mine,type:'board'}],
  [shared,{...mine,type:'calendar'}],
  [shared,...Array.from({length:11},(_,i)=>({id:`view_${i}`,type:'table',name:`View ${i}`})),mine],
 ];
 let version=app.version;
 for(const [index,views] of cases.entries()){
  const response=await send('PUT',`/apps/${app.id}`,toru,{orgId:ORG,expectedVersion:version,tableName:`Updated ${index}`,definition:{views}});
  expect(response.status).toBe(200);
  const body=await response.json();version=body.app.version;
  expect(body.app.definition.views.some(view=>view.id===mine.id)).toBe(false);
  expect((await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json()).table.name).toBe(`Updated ${index}`);
 }
});

test('a view made valid by the planned schema still fences a personal ID collision',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Planned schema',columns:[{name:'Name',type:'text'}]})).json();
 const before=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 const mine={id:'personal_mine',type:'table',name:'Mine'};
 expect((await send('PUT',`/hx/personal-views/${app.id}`,mika,{orgId:ORG,expectedRevision:0,views:[mine],layouts:{}})).status).toBe(200);
 const response=await send('PUT',`/apps/${app.id}`,toru,{orgId:ORG,expectedVersion:app.version,
  columns:[...before.table.columns,{name:'Status',type:'select',options:['Open']}],
  definition:{views:[...before.app.definition.views,{id:mine.id,type:'board',name:'Board',groupBy:'Status'}]}});
 expect(response.status).toBe(409);
 const after=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 expect(after.app).toEqual(before.app);expect(after.table).toEqual(before.table);
});

test('legacy collisions remain readable and removable without deleting a shared layout', async () => {
 const shared={id:'personal_legacy',type:'table',name:'Shared'};
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Legacy shared',columns:[{name:'Name',type:'text'}],definition:{views:[shared]}})).json();
 const original=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 const id=original.table.columns[0].id,path=`/hx/personal-views/${app.id}`;
 const old={views:[{...shared,name:'Mine'}],activeView:shared.id,layouts:{[shared.id]:{order:[id],widths:{[id]:220}}}};
 await env.DB.prepare('INSERT INTO hx_personal_views(org_id,user_id,app_id,revision,settings) VALUES (?,?,?,?,?)').bind(ORG,'9102',app.id,1,JSON.stringify(old)).run();
 const before=await (await get(`${path}?orgId=${ORG}`,mika)).json();expect(before.views).toHaveLength(1);
 const removed=await send('PUT',path,mika,{orgId:ORG,expectedRevision:1,activeView:shared.id,views:[],layouts:before.layouts});
 expect(removed.status).toBe(200);
 const settings=await removed.json();
 expect(settings.views).toEqual([]);expect(settings.activeView).toBe(shared.id);
 expect(settings.layouts[shared.id].widths[id]).toBe(220);
 expect((await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json()).app.definition).toEqual(original.app.definition);
});

test('concurrent personal and shared view creation cannot introduce a collision',async()=>{
 const {updateApp}=await import('../src/harness/apps.js');
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Race',columns:[{name:'Name',type:'text'}]})).json();
 const before=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 const mine={id:'personal_race',type:'table',name:'Mine'};
 const draft={expectedRevision:0,views:[mine],activeView:mine.id,layouts:{}};
 let injected=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{
   const statement=db.prepare(sql);
   if(!sql.startsWith('INSERT OR IGNORE INTO hx_personal_views'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async run(){
    if(!injected){injected=true;const result=await updateApp(env.DB,ORG,app.id,{definition:{views:[...before.app.definition.views,{...mine,name:'Shared'}]}},'9101');expect(result.error).toBeUndefined()}
    return bound.run();
   }}}};
  };
 }});
 const result=await personalViews(racing,ORG,'9102',app.id,draft);
 expect(result.status).toBe(409);
 expect((await (await get(`/hx/personal-views/${app.id}?orgId=${ORG}`,mika)).json()).views).toEqual([]);
});

test('a concurrent personal view fences a shared view and its table edit in the same batch',async()=>{
 const {updateApp}=await import('../src/harness/apps.js');
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Race',columns:[{name:'Name',type:'text'}]})).json();
 const before=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 const mine={id:'personal_race',type:'table',name:'Mine'};
 let injected=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key==='batch')return async statements=>{
   if(!injected){injected=true;const result=await personalViews(env.DB,ORG,'9102',app.id,{expectedRevision:0,views:[mine],activeView:mine.id,layouts:{}});expect(result.error).toBeUndefined()}
   return db.batch(statements);
  };
  return typeof db[key]==='function'?db[key].bind(db):db[key];
 }});
 const result=await updateApp(racing,ORG,app.id,{tableName:'Must not be saved',definition:{views:[...before.app.definition.views,{...mine,name:'Shared'}]}},'9101');
 expect(result.status).toBe(409);
 const after=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 expect(after.app).toEqual(before.app);expect(after.table).toEqual(before.table);
 expect((await (await get(`/hx/personal-views/${app.id}?orgId=${ORG}`,mika)).json()).views).toEqual([mine]);
});

test('personal view saves fail closed when app access is revoked before the write',async()=>{
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 let revoked=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{
   const statement=db.prepare(sql);
   if(!sql.startsWith('INSERT OR IGNORE INTO hx_personal_views'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async run(){
    if(!revoked){revoked=true;await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?,?,'private',1)").bind(ORG,app.id).run()}
    return bound.run();
   }}}};
  };
 }});
 const result=await personalViews(racing,ORG,'9102',app.id,{expectedRevision:0,views:[{id:'personal_mine',type:'table',name:'Mine'}],layouts:{}});
 expect(result.status).toBe(404);
 expect(await env.DB.prepare('SELECT 1 FROM hx_personal_views WHERE org_id=? AND user_id=? AND app_id=?').bind(ORG,'9102',app.id).first()).toBeNull();
});

test('personal view saves fail closed when membership becomes a mixed-case guest before the write',async()=>{
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 let demoted=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{
   const statement=db.prepare(sql);
   if(!sql.startsWith('INSERT OR IGNORE INTO hx_personal_views'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async run(){
    if(!demoted){demoted=true;await env.DB.prepare("UPDATE memberships SET role='Guest' WHERE org_id=? AND user_github_id=?").bind(ORG,'9102').run()}
    return bound.run();
   }}}};
  };
 }});
 const result=await personalViews(racing,ORG,'9102',app.id,{expectedRevision:0,views:[{id:'personal_mine',type:'table',name:'Mine'}],layouts:{}});
 expect(result.status).toBe(404);
 expect(await env.DB.prepare('SELECT 1 FROM hx_personal_views WHERE org_id=? AND user_id=? AND app_id=?').bind(ORG,'9102',app.id).first()).toBeNull();
});

test('personal view reads do not return computed rows after app access is revoked',async()=>{
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 expect((await personalViews(env.DB,ORG,'9102',app.id,{expectedRevision:0,views:[{id:'personal_mine',type:'table',name:'Mine'}],layouts:{}})).error).toBeUndefined();
 let revoked=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{
   const statement=db.prepare(sql);
   if(!sql.startsWith('SELECT 1 AS allowed WHERE EXISTS(SELECT 1 FROM hx_apps a'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async first(){
    if(!revoked){revoked=true;await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?,?,'private',1)").bind(ORG,app.id).run()}
    return bound.first();
   }}}};
  };
 }});
 const result=await personalViews(racing,ORG,'9102',app.id);
 expect(result.status).toBe(404);
 expect(result.computed).toBeUndefined();
});

test('personal view reads reject an app version change before returning computed rows',async()=>{
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {updateApp}=await import('../src/harness/apps.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 let changed=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{
   const statement=db.prepare(sql);
   if(!sql.startsWith('SELECT 1 AS allowed WHERE EXISTS(SELECT 1 FROM hx_apps a'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async first(){
    if(!changed){changed=true;const result=await updateApp(env.DB,ORG,app.id,{name:'Changed'},'9101');expect(result.error).toBeUndefined()}
    return bound.first();
   }}}};
  };
 }});
 const result=await personalViews(racing,ORG,'9102',app.id);
 expect(result.status).toBe(409);expect(result.computed).toBeUndefined();
});

test('metadata query columns normalize without becoming editable/group/calendar fields',()=>{
 const columns=[{id:'id',name:'ID',type:'text'}];
 const view=normalizeDefinition({views:[{id:'v',type:'table',groupBy:'$row.id',sort:'-$row.updatedAt',filters:[{column:'$row.id',op:'contains',value:'row_'},{column:'$row.createdAt',op:'gt',value:'2026-01-01T00:00:00Z'}]}]},columns).views[0];
 expect(view.sort).toBe('-$row.updatedAt');expect(view.filters).toHaveLength(2);expect(view.groupBy).toBeUndefined();
 expect(normalizeDefinition({views:[{type:'table',sort:'ID'}]},columns).views[0].sort).toBe('id');
});
test('metadata sort/filter use real IDs and chronological instants, with missing dates last',()=>{
 const table={columns:[{id:'id',type:'text'}]};
 const rows=[{id:'row_b',createdAt:'2026-10-18T10:00:00.900+09:00',updatedAt:'2026-10-18T03:00:00Z',values:{id:'A','$row.id':'spoof'}},{id:'row_a',createdAt:'2026-10-18T02:00:00Z',updatedAt:'2026-10-18T02:00:00Z',values:{id:'B'}},{id:'row_c',values:{}}];
 const result=patch=>computeView({type:'table',...patch},table,rows).rows.map(r=>r.id);
 expect(result({sort:'$row.id'})).toEqual(['row_a','row_b','row_c']);
 expect(result({sort:'-$row.id'})).toEqual(['row_c','row_b','row_a']);
 expect(result({sort:'$row.createdAt'})).toEqual(['row_b','row_a','row_c']);
 expect(result({sort:'-$row.createdAt'})).toEqual(['row_a','row_b','row_c']);
 expect(result({sort:'-$row.updatedAt'})).toEqual(['row_b','row_a','row_c']);
 const filter=(column,op,value)=>({filters:[{column,op,value}]});
 expect(result(filter('$row.id','eq','spoof'))).toEqual([]);
 expect(result(filter('$row.id','contains','ROW_A'))).toEqual(['row_a']);
 expect(result(filter('$row.createdAt','eq','2026-10-18T01:00:00Z'))).toEqual(['row_b']);
 expect(result(filter('$row.createdAt','gt','2026-10-18T01:30:00Z'))).toEqual(['row_a']);
 expect(result(filter('$row.updatedAt','lt','2026-10-18T03:00:00Z'))).toEqual(['row_a']);
 expect(result(filter('$row.updatedAt','empty',''))).toEqual(['row_c']);
 expect(result(filter('$row.createdAt','gt','invalid'))).toEqual([]);
 expect(result({sort:'$row.id',filters:[{column:'$row.id',op:'neq',value:'row_c'},{column:'$row.updatedAt',op:'not_empty',value:''}]})).toEqual(['row_a','row_b']);
});
test('shared and personal metadata queries persist with independent layouts and server computed rows',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const definition={views:[{id:'metadata',type:'table',name:'Metadata',sort:'-$row.createdAt',filters:[{column:'$row.id',op:'contains',value:'row_'}]}]};
 expect((await send('PUT',`/apps/${app.id}`,toru,{orgId:ORG,expectedVersion:app.version,definition})).status).toBe(200);
 const shared=await (await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json();expect(shared.app.definition.views[0]).toMatchObject(definition.views[0]);
 const path=`/hx/personal-views/${app.id}`;
 const views=[{...definition.views[0],id:'personal_meta',sort:'$row.updatedAt'}];
 const saved=await send('PUT',path,mika,{orgId:ORG,expectedRevision:0,activeView:'personal_meta',views,layouts:{}});expect(saved.status).toBe(200);
 const result=await saved.json();expect(result.views).toEqual(views);expect(result.computed[0].sort).toBe('$row.updatedAt');
 const {createSession}=await import('../src/db.js');const second=await createSession(env.DB,'9102','metadata-second');
 expect(await (await get(`${path}?orgId=${ORG}`,second)).json()).toEqual(result);
 expect((await (await get(`${path}?orgId=${ORG}`,toru)).json()).views).toEqual([]);
 expect((await (await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json()).app.definition.views).toEqual(shared.app.definition.views);
});

test("a shared app's definition is changed or restored only by its maker or an admin", async () => {
  const { app } = await (await send("POST", "/apps", toru, { orgId: ORG, template: "tracker", sample: false })).json();
  await send("PUT", `/apps/${app.id}`, toru, { orgId: ORG, name: "Launch checklist", expectedVersion: 1 });
  const before = await (await get(`/apps/${app.id}?orgId=${ORG}`, mika)).json();
  expect(before.canCustomize).toBe(false);
  const views = before.app.definition.views.map((v, i) => (i === 0 ? { ...v, name: "Hidden by Mika" } : v));

  const edit = await send("PUT", `/apps/${app.id}`, mika, { orgId: ORG, expectedVersion: before.app.version, definition: { ...before.app.definition, views }, columns: [...before.table.columns, { name: "Extra", type: "text" }] });
  expect(edit.status).toBe(403);
  expect((await send("POST", `/apps/${app.id}/versions`, mika, { orgId: ORG, version: 1 })).status).toBe(403);
  const after = await (await get(`/apps/${app.id}?orgId=${ORG}`, toru)).json();
  expect(after.app).toEqual(before.app);
  expect(after.table.columns).toEqual(before.table.columns);
  expect((await (await get(`/apps/${app.id}/versions?orgId=${ORG}`, toru)).json()).versions.map((v) => v.version)).toEqual([2, 1]);

  // Its maker still can, and the app stays usable by everyone.
  expect((await send("PUT", `/apps/${app.id}`, toru, { orgId: ORG, expectedVersion: 2, definition: { ...before.app.definition, views } })).status).toBe(200);
  expect((await (await send("POST", `/apps/${app.id}/versions`, toru, { orgId: ORG, version: 1 })).json()).app).toMatchObject({ name: "Tracker", version: 4 });
  expect((await get(`/apps/${app.id}?orgId=${ORG}`, mika)).status).toBe(200);
});

test("a save that loses to another leaves the app's table, definition and history as the winner left them", async () => {
  const { updateApp, getApp, listVersions } = await import("../src/harness/apps.js");
  const { getTable } = await import("../src/harness/tables.js");
  const { app } = await (await send("POST", "/apps", toru, { orgId: ORG, template: "tracker", sample: false })).json();
  const columns = (await getTable(env.DB, ORG, app.tableId)).columns;
  // Save B commits just before save A writes the app: A has already read it
  // and planned its new column, as two editors on one revision would.
  let competitor = null;
  const beat = () => (competitor ||= updateApp(env.DB, ORG, app.id, { name: "B wins" }, "9101"));
  const real = new WeakMap();
  const racing = new Proxy(env.DB, {
    get(db, key) {
      if (key === "batch") return async (statements) => { await beat(); return db.batch(statements.map((s) => real.get(s) || s)); };
      if (key !== "prepare") return typeof db[key] === "function" ? db[key].bind(db) : db[key];
      return (sql) => {
        const prepared = db.prepare(sql);
        if (!sql.startsWith("UPDATE hx_apps SET name")) return prepared;
        return { bind: (...args) => { const bound = prepared.bind(...args); const late = { run: async () => { await beat(); return bound.run(); } }; real.set(late, bound); return late; } };
      };
    },
  });
  const extra = [...columns, { name: "Extra", type: "text" }];
  expect(await updateApp(racing, ORG, app.id, { expectedVersion: 1, columns: extra }, "9102")).toMatchObject({ status: 409 });
  expect((await getTable(env.DB, ORG, app.tableId)).columns).toEqual(columns);
  expect(await getApp(env.DB, ORG, app.id)).toMatchObject({ name: "B wins", version: 2 });
  expect((await listVersions(env.DB, ORG, app.id)).versions.map((v) => v.version)).toEqual([2, 1]);

  // Uncontested, the same save writes the column and the version together.
  const won = await updateApp(env.DB, ORG, app.id, { expectedVersion: 2, columns: extra }, "9102");
  expect(won.app.version).toBe(3);
  expect((await getTable(env.DB, ORG, app.tableId)).columns.map((c) => c.name)).toContain("Extra");
});

test('app version history uses a stable 50 version cursor and returns no empty trailing page',async()=>{
 const {app}=await(await send('POST','/apps',toru,{orgId:ORG,template:'tracker',sample:false})).json();
 const {updateApp,listVersions}=await import('../src/harness/apps.js');
 let version=app.version;
 for(let i=0;i<54;i++){
   const saved=await updateApp(env.DB,ORG,app.id,{name:`Version ${i+2}`,expectedVersion:version},'9101');
   expect(saved.app).toBeDefined();version=saved.app.version;
 }
 const first=await listVersions(env.DB,ORG,app.id);
 expect(first.versions).toHaveLength(50);expect(first.versions[0].version).toBe(version);expect(first.versions.at(-1).version).toBe(version-49);
 expect(first.nextCursor).toBe(String(version-49));
 const second=await listVersions(env.DB,ORG,app.id,first.nextCursor);
 expect(second.versions.map(row=>row.version)).toEqual([version-50,version-51,version-52,version-53,1]);
 expect(second.nextCursor).toBeUndefined();
 expect(await listVersions(env.DB,ORG,app.id,'not-a-version')).toMatchObject({status:400});
});

test('app automation drafts are private to editors, inert and protected against concurrent saves',async()=>{
 const {app}=await(await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
 const path=`/apps/${app.id}/automations`;
 const first=await(await get(`${path}?orgId=${ORG}`,toru)).json();expect(first).toMatchObject({revision:0,version:app.version,draft:{version:1,items:[]},published:null});
 const automations={version:1,items:[{key:'review',name:'Review',enabled:true,trigger:{type:'manual'},steps:[{type:'post',channel:'b:general',text:'draft-private-note'}]}]};
 const appTrigger={type:'app_record_change',appId:app.id,entityId:'missing-entity',events:['update']};
 expect((await send('PUT',path,toru,{orgId:ORG,version:app.version,revision:0,automations:{version:1,items:[{...automations.items[0],trigger:appTrigger}]}})).status).toBe(400);
 expect((await send('PUT',path,toru,{orgId:ORG,version:app.version,revision:0,automations:{version:1,items:[{...automations.items[0],trigger:{...appTrigger,appId:'other_app',entityId:'primary'}}]}})).status).toBe(400);
 expect((await send('PUT',path,toru,{orgId:ORG,version:app.version,revision:0,automations:{version:1,items:[{...automations.items[0],trigger:{type:'app_record_change',appId:app.id,entityId:'primary',events:['update'],when:{where:{no_such_field:'x'}}}}]}})).status).toBe(400);
 expect((await get(`${path}?orgId=${ORG}`,mika)).status).toBe(403);
 expect((await send('PUT',path,mika,{orgId:ORG,version:app.version,revision:0,automations})).status).toBe(403);
 const results=await Promise.all([send('PUT',path,toru,{orgId:ORG,version:app.version,revision:0,automations}),send('PUT',path,toru,{orgId:ORG,version:app.version,revision:0,automations})]);
 expect(results.map(r=>r.status).sort()).toEqual([200,409]);
 const saved=await(await get(`${path}?orgId=${ORG}`,toru)).json();expect(saved).toMatchObject({revision:1,draft:automations,published:null});
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).toEqual({n:0});
 expect(JSON.stringify(await(await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json())).not.toContain('draft-private-note');
 const edit=await send('PUT',`/apps/${app.id}`,toru,{orgId:ORG,name:'Changed app',expectedVersion:app.version});expect(edit.status).toBe(200);
 expect((await send('PUT',path,toru,{orgId:ORG,version:app.version,revision:1,automations})).status).toBe(409);
 const invalid=await send('PUT',path,toru,{orgId:ORG,version:app.version+1,revision:1,automations:{version:1,items:[...automations.items,...automations.items]}});expect(invalid.status).toBe(400);
 expect((await(await get(`${path}?orgId=${ORG}`,toru)).json()).revision).toBe(1);
});

test('automation plan reports live drift but hides newly inaccessible workflow definitions',async()=>{
 const {app}=await(await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
 const path=`/apps/${app.id}/automations`;
 const declaration={key:'review',name:'Review',enabled:false,trigger:{type:'manual'},steps:[{type:'add_row',tableId:app.tableId,values:{}}]};
 const automations={version:1,items:[declaration]};
 expect((await send('PUT',path,toru,{orgId:ORG,version:app.version,revision:0,automations})).status).toBe(200);
 const initial=await(await get(`${path}?orgId=${ORG}`,toru)).json();expect(initial.plan[0].status).toBe('added');
 const {workflow}=await(await send('POST','/workflows',toru,{orgId:ORG,...declaration})).json();
 await env.DB.prepare('UPDATE hx_app_automation_state SET published=draft,release_id=?1 WHERE org_id=?2 AND app_id=?3').bind('release',ORG,app.id).run();
 await env.DB.prepare('INSERT INTO hx_app_automation_bindings(org_id,app_id,declaration_key,workflow_id,applied,release_id) VALUES (?1,?2,?3,?4,?5,?6)').bind(ORG,app.id,'review',workflow.id,JSON.stringify(declaration),'release').run();
 const unchanged=await(await get(`${path}?orgId=${ORG}`,toru)).json();expect(unchanged.plan[0].status).toBe('unchanged');
 await env.DB.prepare('UPDATE hx_workflows SET name=?1,hook_secret=?2 WHERE org_id=?3 AND id=?4').bind('Live changed','never-show-this-secret',ORG,workflow.id).run();
 const changed=await(await get(`${path}?orgId=${ORG}`,toru)).json();expect(changed.plan[0]).toMatchObject({status:'drifted',live:{name:'Live changed'},declared:{name:'Review'}});expect(JSON.stringify(changed)).not.toContain('never-show-this-secret');
 await env.DB.prepare('UPDATE hx_workflows SET trigger=?1 WHERE org_id=?2 AND id=?3').bind(JSON.stringify({type:'row',tableId:'foreign-table',on:'any'}),ORG,workflow.id).run();
 const denied=await get(`${path}?orgId=${ORG}`,toru);expect(denied.status).toBe(403);expect(JSON.stringify(await denied.json())).not.toContain('Live changed');
});

async function automationReleaseFixture() {
 const {app}=await(await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
 const declaration={key:'review',name:'Review',enabled:true,trigger:{type:'manual'},steps:[{type:'add_row',tableId:app.tableId,values:{}}]};
 const automations={version:1,items:[declaration]};
 await send('PUT',`/apps/${app.id}/automations`,toru,{orgId:ORG,version:app.version,revision:0,automations});
 const {releaseAppAutomations}=await import('../src/harness/appAutomationRelease.js');
 const {getApp}=await import('../src/harness/apps.js');
 const release=async (input,db=env.DB)=>releaseAppAutomations(db,ORG,await getApp(env.DB,ORG,app.id),input,'9101');
 return {app,automations,release};
}
async function directCustomPreview(app,by='9101') {
 const {createCustomDraftPreviewFork,createCustomPreviewCandidate}=await import('../src/harness/customAppPreview.js');
 const result=await createCustomDraftPreviewFork(env.DB,ORG,app,String(by),{version:app.version});
 if(result.error)throw new Error(result.error);
 const candidate=await createCustomPreviewCandidate(env.DB,ORG,app,String(by),{version:app.version,forkId:result.fork.id,revision:result.fork.revision});
 if(candidate.error)throw new Error(candidate.error);
 return candidate.candidate.id;
}

test('automation release is atomic, replayable and stops managed work without deleting history',async()=>{
 const f=await automationReleaseFixture();
 const request={action:'publish',requestId:'publish_request_0001',version:f.app.version,revision:1};
 const published=await f.release(request);expect(published).toMatchObject({saved:true,revision:2,version:f.app.version+1});
 const {results:workflows}=await env.DB.prepare('SELECT id,enabled FROM hx_workflows WHERE org_id=?1').bind(ORG).all();expect(workflows).toHaveLength(1);expect(workflows[0].enabled).toBe(1);
 expect(await f.release(request)).toMatchObject({...published,replay:true});
 expect((await f.release({...request,action:'unpublish'})).status).toBe(409);
 const stopped=await f.release({action:'unpublish',requestId:'unpublish_request_01',version:published.version,revision:published.revision});expect(stopped.saved).toBe(true);
 expect(await env.DB.prepare('SELECT id,enabled FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).toEqual({id:workflows[0].id,enabled:0});
 const state=await(await get(`/apps/${f.app.id}/automations?orgId=${ORG}`,toru)).json();expect(state.published).toBeNull();expect(state.draft).toEqual(f.automations);
 const again=await f.release({action:'publish',requestId:'publish_request_0002',version:stopped.version,revision:stopped.revision});expect(again.saved).toBe(true);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).toEqual({n:1});
});

test('a webhook automation release returns its new secret once, and stores only its digest',async()=>{
 const {app}=await(await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
 const automations={version:1,items:[{key:'inbound',name:'Inbound',enabled:true,trigger:{type:'webhook'},steps:[{type:'add_row',tableId:app.tableId,values:{}}]}]};
 expect((await send('PUT',`/apps/${app.id}/automations`,toru,{orgId:ORG,version:app.version,revision:0,automations})).status).toBe(200);
 const request={orgId:ORG,action:'publish',requestId:'publish_webhook_0001',version:app.version,revision:1};
 const response=await send('POST',`/apps/${app.id}/automations`,toru,request);
 expect(response.status).toBe(200);
 const published=await response.json();
 expect(published.webhookSecrets).toEqual([{key:'inbound',workflowId:expect.stringMatching(/^wf_/),secret:expect.stringMatching(/^[0-9a-f]{48}$/)}]);
 const [{workflowId,secret}]=published.webhookSecrets;
 const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(secret)))].map(b=>b.toString(16).padStart(2,'0')).join('');
 expect(await env.DB.prepare('SELECT hook_secret FROM hx_workflows WHERE org_id=?1 AND id=?2').bind(ORG,workflowId).first('hook_secret')).toBe(`sha256:${digest}`);
 const replay=await(await send('POST',`/apps/${app.id}/automations`,toru,request)).json();
 expect(replay.replay).toBe(true);
 expect(JSON.stringify(replay)).not.toContain(secret);
 const audit=await env.DB.prepare("SELECT body FROM audit_events WHERE org_id=?1 AND action='app.automations_publish'").bind(ORG).first('body');
 expect(String(audit)).not.toContain(secret);
});

test('failed workflow insertion rolls the entire automation publication back',async()=>{
 const f=await automationReleaseFixture();
 await env.DB.exec("CREATE TRIGGER fail_app_workflow BEFORE INSERT ON hx_workflows BEGIN SELECT RAISE(ABORT,'forced'); END;");
 await expect(f.release({action:'publish',requestId:'publish_request_0001',version:f.app.version,revision:1})).rejects.toThrow();
 await env.DB.exec('DROP TRIGGER fail_app_workflow;');
 const state=await(await get(`/apps/${f.app.id}/automations?orgId=${ORG}`,toru)).json();expect(state).toMatchObject({revision:1,version:f.app.version,published:null});
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_automation_releases WHERE org_id=?1').bind(ORG).first()).toEqual({n:0});
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).toEqual({n:0});
});

test('a drifted live definition rejects publication without changing the app or other workflows',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_request_0001',version:f.app.version,revision:1});expect(first.saved).toBe(true);
 await env.DB.prepare('UPDATE hx_workflows SET name=?1 WHERE org_id=?2').bind('Independent edit',ORG).run();
 const next=await f.release({action:'publish',requestId:'publish_request_0002',version:first.version,revision:first.revision});expect(next.status).toBe(409);
 expect((await(await get(`/apps/${f.app.id}/automations?orgId=${ORG}`,toru)).json()).revision).toBe(first.revision);
 expect(await env.DB.prepare('SELECT name FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).toEqual({name:'Independent edit'});
});

test('live edits between review and commit reject the entire automation release',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_request_0001',version:f.app.version,revision:1});
 const db={prepare:env.DB.prepare.bind(env.DB),batch:async statements=>{
  await env.DB.prepare('UPDATE hx_workflows SET name=?1 WHERE org_id=?2').bind('Concurrent edit',ORG).run();
  return env.DB.batch(statements);
 }};
 expect((await f.release({action:'publish',requestId:'publish_request_0002',version:first.version,revision:first.revision},db)).status).toBe(409);
 const current=await(await get(`/apps/${f.app.id}/automations?orgId=${ORG}`,toru)).json();expect(current).toMatchObject({revision:first.revision,version:first.version});
 expect(await env.DB.prepare('SELECT name FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).toEqual({name:'Concurrent edit'});
});

test('membership revocation before commit cannot enable app automations',async()=>{
 const f=await automationReleaseFixture();
 const db={prepare:env.DB.prepare.bind(env.DB),batch:async statements=>{
  await env.DB.prepare('DELETE FROM memberships WHERE org_id=?1 AND user_github_id=?2').bind(ORG,'9101').run();
  return env.DB.batch(statements);
 }};
 expect((await f.release({action:'publish',requestId:'publish_request_0001',version:f.app.version,revision:1},db)).status).toBe(409);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).toEqual({n:0});
});


test('managed automation claims reject stopped releases and old runs cannot resume after republication',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_guard_000001',version:f.app.version,revision:1});
 const {getWorkflow,startRun,continueRun}=await import('../src/harness/workflows.js');
 const {managedAutomationMayRun}=await import('../src/harness/appAutomationGuard.js');
 const binding=await env.DB.prepare('SELECT workflow_id,release_id FROM hx_app_automation_bindings WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first();
 const workflow=await getWorkflow(env.DB,ORG,binding.workflow_id);
 expect(await managedAutomationMayRun(env.DB,ORG,workflow.id,binding.release_id)).toBe(true);
 const stopped=await f.release({action:'unpublish',requestId:'unpublish_guard_001',version:first.version,revision:first.revision});
 expect(await startRun(env,{orgId:ORG,workflow,trigger:'manual',startedBy:'9101'})).toBeNull();
 expect(await managedAutomationMayRun(env.DB,ORG,workflow.id,binding.release_id)).toBe(false);
 const again=await f.release({action:'publish',requestId:'republish_guard_001',version:stopped.version,revision:stopped.revision});expect(again.saved).toBe(true);
 expect(await managedAutomationMayRun(env.DB,ORG,workflow.id,binding.release_id)).toBe(false);
 const active=await startRun(env,{orgId:ORG,workflow:await getWorkflow(env.DB,ORG,workflow.id),trigger:'manual',startedBy:'9101'});expect(active.status).toBe('done');
 await env.DB.prepare("UPDATE hx_workflow_runs SET status='running',next_step=0 WHERE id=?1").bind(active.id).run();
 await f.release({action:'unpublish',requestId:'unpublish_guard_002',version:again.version,revision:again.revision});
 const resumed=await continueRun(env,{orgId:ORG,runId:active.id});expect(resumed.status).toBe('failed');expect(JSON.stringify(resumed.log)).toContain('stopped');
});

test('deleting an app disables its managed workflow while retaining the ownership tombstone',async()=>{
 const f=await automationReleaseFixture();
 await f.release({action:'publish',requestId:'publish_delete_00001',version:f.app.version,revision:1});
 const {getWorkflow,startRun}=await import('../src/harness/workflows.js');
 const {deleteApp}=await import('../src/harness/apps.js');
 const {addRow}=await import('../src/harness/tables.js');
 await addRow(env.DB,ORG,f.app.tableId,{Company:'Retained customer'},'9101');
 const beforeRows=await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_rows WHERE org_id=?1 AND table_id=?2').bind(ORG,f.app.tableId).first();
 const beforeVersions=await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_versions WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first();
 const binding=await env.DB.prepare('SELECT workflow_id FROM hx_app_automation_bindings WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first();
 const workflow=await getWorkflow(env.DB,ORG,binding.workflow_id);
 expect(await deleteApp(env.DB,ORG,f.app.id)).toEqual({deleted:true,retained:true});
 expect(await env.DB.prepare('SELECT deleted_at FROM hx_apps WHERE org_id=?1 AND id=?2').bind(ORG,f.app.id).first()).toMatchObject({deleted_at:expect.any(String)});
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_rows WHERE org_id=?1 AND table_id=?2').bind(ORG,f.app.tableId).first()).toEqual(beforeRows);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_versions WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first()).toEqual(beforeVersions);
 const {getApp,listApps}=await import('../src/harness/apps.js');
 expect(await getApp(env.DB,ORG,f.app.id)).toBeNull();
 expect((await listApps(env.DB,ORG)).some(app=>app.id===f.app.id)).toBe(false);
 expect(await getWorkflow(env.DB,ORG,workflow.id)).toMatchObject({enabled:false});
 expect(await env.DB.prepare('SELECT workflow_id FROM hx_app_automation_bindings WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first()).toEqual(binding);
 expect(await startRun(env,{orgId:ORG,workflow,trigger:'manual',startedBy:'9101'})).toBeNull();
});

test('a stale workflow definition cannot be claimed under a newer app release',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_stale_000001',version:f.app.version,revision:1});
 const {getWorkflow,startRun}=await import('../src/harness/workflows.js');
 const binding=await env.DB.prepare('SELECT workflow_id FROM hx_app_automation_bindings WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first();
 const old=await getWorkflow(env.DB,ORG,binding.workflow_id);
 const automations={...f.automations,items:f.automations.items.map(item=>({...item,name:'New release'}))};
 const saved=await(await send('PUT',`/apps/${f.app.id}/automations`,toru,{orgId:ORG,version:first.version,revision:first.revision,automations})).json();
 expect((await f.release({action:'publish',requestId:'publish_stale_000002',version:first.version,revision:saved.revision})).saved).toBe(true);
 expect(await startRun(env,{orgId:ORG,workflow:old,trigger:'manual',startedBy:'9101'})).toBeNull();
 const current=await getWorkflow(env.DB,ORG,binding.workflow_id);
 expect((await startRun(env,{orgId:ORG,workflow:current,trigger:'manual',startedBy:'9101'})).status).toBe('done');
});

test('custom source unpublish stops automation atomically and source republish alone does not restart it',async()=>{
 const f=await automationReleaseFixture();
 await f.release({action:'publish',requestId:'publish_custom_00001',version:f.app.version,revision:1});
 const {getApp}=await import('../src/harness/apps.js');
 const {saveCustomRelease}=await import('../src/harness/customApps.js');
 const edit=async input=>{const app=await getApp(env.DB,ORG,f.app.id);return saveCustomRelease(env.DB,ORG,app,{...input,version:app.version},'9101');};
 expect((await edit({action:'draft',html:'<html><body>App</body></html>'})).saved).toBe(true);
 let current=await getApp(env.DB,ORG,f.app.id);let candidateId=await directCustomPreview(current);
 expect((await edit({action:'publish',candidateId})).saved).toBe(true);
 const stale=await getApp(env.DB,ORG,f.app.id);
 expect((await edit({action:'draft',html:'<html>New</html>'})).saved).toBe(true);
 expect((await saveCustomRelease(env.DB,ORG,stale,{action:'unpublish',version:stale.version},'9101')).status).toBe(409);
 expect((await env.DB.prepare('SELECT enabled FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).enabled).toBe(1);
 expect((await edit({action:'unpublish'})).saved).toBe(true);
 const state=await(await get(`/apps/${f.app.id}/automations?orgId=${ORG}`,toru)).json();
 expect(state.published).toBeNull();expect(state.draft).toEqual(f.automations);expect(state.plan[0].status).toBe('added');
 expect((await env.DB.prepare('SELECT enabled,next_run_at FROM hx_workflows WHERE org_id=?1').bind(ORG).first())).toEqual({enabled:0,next_run_at:null});
 current=await getApp(env.DB,ORG,f.app.id);candidateId=await directCustomPreview(current);
 expect((await edit({action:'publish',candidateId})).saved).toBe(true);
 expect((await env.DB.prepare('SELECT enabled FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).enabled).toBe(0);
});

test('combined source and automation publication commits one version and replays the same receipt',async()=>{
 const f=await automationReleaseFixture();
 const {getApp}=await import('../src/harness/apps.js');
 const {saveCustomRelease}=await import('../src/harness/customApps.js');
 const source='<html><body>Combined release</body></html>';
 const draft=await saveCustomRelease(env.DB,ORG,f.app,{action:'draft',version:f.app.version,html:source},'9101');
 const candidateId=await directCustomPreview(await getApp(env.DB,ORG,f.app.id));
 const request={action:'publish',requestId:'publish_combined_001',version:draft.version,revision:1,includeSource:true,candidateId};
 expect((await f.release({...request,includeSource:false})).status).toBe(409);
 const released=await f.release(request);expect(released).toMatchObject({saved:true,version:draft.version+1});
 expect((await getApp(env.DB,ORG,f.app.id)).definition.custom.published).toBe(source);
 expect(await f.release(request)).toMatchObject({...released,replay:true});
 expect((await f.release({...request,includeSource:false})).status).toBe(409);
 const stopped=await f.release({action:'unpublish',requestId:'unpublish_combined01',version:released.version,revision:released.revision,includeSource:true});expect(stopped.saved).toBe(true);
 expect((await getApp(env.DB,ORG,f.app.id)).definition.custom.published).toBeUndefined();
 expect((await env.DB.prepare('SELECT enabled FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).enabled).toBe(0);
});

test('combined source publication cannot bypass an enabled independent approval policy',async()=>{
 const f=await automationReleaseFixture();
 const {getApp}=await import('../src/harness/apps.js');
 const {saveCustomRelease}=await import('../src/harness/customApps.js');
 const firstSource='<html><body>Previously approved source</body></html>';
 let draft=await saveCustomRelease(env.DB,ORG,f.app,{action:'draft',version:f.app.version,html:firstSource},'9101');
 let candidateId=await directCustomPreview(await getApp(env.DB,ORG,f.app.id));
 expect((await saveCustomRelease(env.DB,ORG,await getApp(env.DB,ORG,f.app.id),{action:'publish',version:draft.version,candidateId},'9101')).saved).toBe(true);
 draft=await saveCustomRelease(env.DB,ORG,await getApp(env.DB,ORG,f.app.id),{action:'draft',version:(await getApp(env.DB,ORG,f.app.id)).version,html:'<html><body>Approval gated</body></html>'},'9101');
 await env.DB.prepare('INSERT INTO hx_app_publish_policies(org_id,app_id,enabled,updated_by,updated_at) VALUES(?1,?2,1,?3,?4)')
   .bind(ORG,f.app.id,'9101',new Date().toISOString()).run();
 candidateId=await directCustomPreview(await getApp(env.DB,ORG,f.app.id));
 const denied=await f.release({action:'publish',requestId:'publish_gate_combined01',version:draft.version,revision:1,includeSource:true,candidateId});
 expect(denied).toMatchObject({status:409});
 let current=await getApp(env.DB,ORG,f.app.id);
 expect(current.version).toBe(draft.version);
 expect(current.definition.custom.published).toBe(firstSource);
 expect(await env.DB.prepare('SELECT published,revision FROM hx_app_automation_state WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first()).toEqual({published:null,revision:1});
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_automation_releases WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first()).toEqual({n:0});
 const automationOnly=await f.release({action:'publish',requestId:'publish_automation_only1',version:draft.version,revision:1,includeSource:false});
 expect(automationOnly.saved).toBe(true);
 current=await getApp(env.DB,ORG,f.app.id);
 expect(current.definition.custom.published).toBe(firstSource);
 expect(current.definition.custom.draft).toBe('<html><body>Approval gated</body></html>');
});

test('combined source publication cannot bypass the independent approval for a pinned GitHub commit',async()=>{
 const f=await automationReleaseFixture();
 const {getApp}=await import('../src/harness/apps.js');
 const {saveCustomRelease}=await import('../src/harness/customApps.js');
 const draft=await saveCustomRelease(env.DB,ORG,f.app,{action:'draft',version:f.app.version,html:'<html><body>Pinned source</body></html>'},'9101');
 const app=await getApp(env.DB,ORG,f.app.id);
 const definition={...app.definition,custom:{...app.definition.custom,draftCommit:{owner:'example',repo:'pinned-app',sha:'a'.repeat(40),sourceHash:'b'.repeat(64),appVersion:app.version}}};
 await env.DB.prepare('UPDATE hx_apps SET definition=?1 WHERE org_id=?2 AND id=?3').bind(JSON.stringify(definition),ORG,f.app.id).run();
 const candidateId=await directCustomPreview(await getApp(env.DB,ORG,f.app.id));
 const denied=await f.release({action:'publish',requestId:'publish_pinned_source01',version:draft.version,revision:1,includeSource:true,candidateId});
 expect(denied).toMatchObject({status:409});
 const current=await getApp(env.DB,ORG,f.app.id);
 expect(current.version).toBe(draft.version);
 expect(current.definition.custom.published).toBeUndefined();
 expect(current.definition.custom.draftCommit.sha).toBe('a'.repeat(40));
 expect(await env.DB.prepare('SELECT published,revision FROM hx_app_automation_state WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first()).toEqual({published:null,revision:1});
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_automation_releases WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first()).toEqual({n:0});
});

test('combined publication rolls source and automation state back when a workflow write fails',async()=>{
 const f=await automationReleaseFixture();
 const {getApp}=await import('../src/harness/apps.js');
 const {saveCustomRelease}=await import('../src/harness/customApps.js');
 const draft=await saveCustomRelease(env.DB,ORG,f.app,{action:'draft',version:f.app.version,html:'<html>Draft only</html>'},'9101');
 const candidateId=await directCustomPreview(await getApp(env.DB,ORG,f.app.id));
 await env.DB.exec("CREATE TRIGGER fail_combined BEFORE INSERT ON hx_workflows BEGIN SELECT RAISE(ABORT,'forced'); END;");
 await expect(f.release({action:'publish',requestId:'rollback_combined_01',version:draft.version,revision:1,includeSource:true,candidateId})).rejects.toThrow();
 await env.DB.exec('DROP TRIGGER fail_combined;');
 const app=await getApp(env.DB,ORG,f.app.id);expect(app.version).toBe(draft.version);expect(app.definition.custom.published).toBeUndefined();
 expect((await env.DB.prepare('SELECT published,revision FROM hx_app_automation_state WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first())).toEqual({published:null,revision:1});
});

test('stopping a managed release works despite inaccessible live drift without disclosing or overwriting it',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_stop_drift01',version:f.app.version,revision:1});
 await env.DB.prepare('UPDATE hx_workflows SET name=?1,trigger=?2 WHERE org_id=?3').bind('Private independent edit',JSON.stringify({type:'row',tableId:'foreign-table',on:'any'}),ORG).run();
 expect((await get(`/apps/${f.app.id}/automations?orgId=${ORG}`,toru)).status).toBe(403);
 const result=await f.release({action:'unpublish',requestId:'unpublish_drift_0001',version:first.version,revision:first.revision});expect(result.saved).toBe(true);
 expect(JSON.stringify(result)).not.toContain('Private independent edit');
 const live=await env.DB.prepare('SELECT name,trigger,enabled FROM hx_workflows WHERE org_id=?1').bind(ORG).first();expect(live).toMatchObject({name:'Private independent edit',enabled:0});expect(JSON.parse(live.trigger).tableId).toBe('foreign-table');
});

test('stopping still succeeds when a managed workflow has been independently deleted',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_stop_missing1',version:f.app.version,revision:1});
 await env.DB.prepare('DELETE FROM hx_workflows WHERE org_id=?1').bind(ORG).run();
 const result=await f.release({action:'unpublish',requestId:'unpublish_missing01',version:first.version,revision:first.revision});expect(result.saved).toBe(true);
 const state=await(await get(`/apps/${f.app.id}/automations?orgId=${ORG}`,toru)).json();expect(state.published).toBeNull();expect(state.plan[0].status).toBe('missing');
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).toEqual({n:0});
});

test('reviewed live drift can be replaced, but stale or unrelated reviews cannot authorize publication',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_review_00001',version:f.app.version,revision:1});
 await env.DB.prepare('UPDATE hx_workflows SET name=?1 WHERE org_id=?2').bind('Independent edit',ORG).run();
 const plan=await(await get(`/apps/${f.app.id}/automations?orgId=${ORG}`,toru)).json();const item=plan.plan[0];
 const reviewed=[{key:item.key,workflowId:item.workflowId,action:'replace',live:item.live}];
 const request={action:'publish',requestId:'publish_review_00002',version:first.version,revision:first.revision,reviewed};
 expect((await f.release({...request,reviewed:[{...reviewed[0],live:{...item.live,name:'Wrong reviewed name'}}]})).status).toBe(409);
 expect((await f.release({...request,reviewed:[{...reviewed[0],key:'unrelated'}]})).status).toBe(409);
 const result=await f.release(request);expect(result.saved).toBe(true);
 expect((await env.DB.prepare('SELECT name FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).name).toBe('Review');
 expect(await f.release(request)).toMatchObject({...result,replay:true});
});

test('a live edit after explicit review still rejects the entire publication',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_race_review1',version:f.app.version,revision:1});
 await env.DB.prepare('UPDATE hx_workflows SET name=?1 WHERE org_id=?2').bind('Reviewed edit',ORG).run();
 const plan=await(await get(`/apps/${f.app.id}/automations?orgId=${ORG}`,toru)).json();const item=plan.plan[0];
 const db={prepare:env.DB.prepare.bind(env.DB),batch:async statements=>{
  await env.DB.prepare('UPDATE hx_workflows SET name=?1 WHERE org_id=?2').bind('Newer unreviewed edit',ORG).run();return env.DB.batch(statements);
 }};
 const result=await f.release({action:'publish',requestId:'publish_race_review2',version:first.version,revision:first.revision,reviewed:[{key:item.key,workflowId:item.workflowId,action:'replace',live:item.live}]},db);
 expect(result.status).toBe(409);expect((await env.DB.prepare('SELECT name FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).name).toBe('Newer unreviewed edit');
});

test('replacing a reviewed schedule drift clears the live schedule for a manual declaration',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_schedule_001',version:f.app.version,revision:1});
 await env.DB.prepare('UPDATE hx_workflows SET trigger=?1,next_run_at=?2 WHERE org_id=?3').bind(JSON.stringify({type:'schedule',cadence:'daily',hour:9,minute:0,timezone:'Asia/Tokyo'}),'2099-01-01T00:00:00.000Z',ORG).run();
 const plan=await(await get(`/apps/${f.app.id}/automations?orgId=${ORG}`,toru)).json();const item=plan.plan[0];
 expect((await f.release({action:'publish',requestId:'publish_schedule_002',version:first.version,revision:first.revision,reviewed:[{key:item.key,workflowId:item.workflowId,action:'replace',live:item.live}]})).saved).toBe(true);
 expect((await env.DB.prepare('SELECT next_run_at FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).next_run_at).toBeNull();
});

test('a missing automation is recreated only after an explicit review, retaining its stable identity',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_recreate_001',version:f.app.version,revision:1});
 const old=await env.DB.prepare('SELECT id FROM hx_workflows WHERE org_id=?1').bind(ORG).first();
 await env.DB.prepare('DELETE FROM hx_workflows WHERE org_id=?1').bind(ORG).run();
 const request={action:'publish',requestId:'publish_recreate_002',version:first.version,revision:first.revision};
 expect((await f.release(request)).status).toBe(409);
 const reviewed=[{key:'review',workflowId:old.id,action:'recreate',live:null}];
 const result=await f.release({...request,reviewed});expect(result.saved).toBe(true);
 expect(await env.DB.prepare('SELECT id,name,enabled FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).toEqual({id:old.id,name:'Review',enabled:1});
 expect(await f.release({...request,reviewed})).toMatchObject({...result,replay:true});
});

test('recreation refuses to overwrite a workflow that reappears after the missing-state review',async()=>{
 const f=await automationReleaseFixture();
 const first=await f.release({action:'publish',requestId:'publish_reappear_001',version:f.app.version,revision:1});
 const old=await env.DB.prepare('SELECT * FROM hx_workflows WHERE org_id=?1').bind(ORG).first();
 await env.DB.prepare('DELETE FROM hx_workflows WHERE org_id=?1').bind(ORG).run();
 const db={prepare:env.DB.prepare.bind(env.DB),batch:async statements=>{
  await env.DB.prepare('INSERT INTO hx_workflows(id,org_id,name,enabled,trigger,steps,created_by,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)').bind(old.id,ORG,'Restored elsewhere',0,old.trigger,old.steps,old.created_by,old.created_at,old.updated_at).run();
  return env.DB.batch(statements);
 }};
 const result=await f.release({action:'publish',requestId:'publish_reappear_002',version:first.version,revision:first.revision,reviewed:[{key:'review',workflowId:old.id,action:'recreate',live:null}]},db);
 expect(result.status).toBe(409);expect((await env.DB.prepare('SELECT name,enabled FROM hx_workflows WHERE org_id=?1').bind(ORG).first())).toEqual({name:'Restored elsewhere',enabled:0});
});

test('automation lifecycle API is editor-only and state remains available for stop when live visibility fails',async()=>{
 const f=await automationReleaseFixture();const path=`/apps/${f.app.id}/automations`;
 const input={orgId:ORG,action:'publish',requestId:'publish_api_0000001',version:f.app.version,revision:1};
 expect((await send('POST',path,mika,input)).status).toBe(403);
 const response=await send('POST',path,toru,input);expect(response.status).toBe(200);const first=await response.json();expect(first.saved).toBe(true);
 expect((await(await send('POST',path,toru,input)).json()).replay).toBe(true);
 await env.DB.prepare('UPDATE hx_workflows SET trigger=?1 WHERE org_id=?2').bind(JSON.stringify({type:'row',tableId:'foreign-table',on:'any'}),ORG).run();
 expect((await get(`${path}?orgId=${ORG}`,toru)).status).toBe(403);
 expect((await get(`${path}?orgId=${ORG}&stateOnly=1`,mika)).status).toBe(403);
 const state=await(await get(`${path}?orgId=${ORG}&stateOnly=1`,toru)).json();expect(state.revision).toBe(first.revision);expect(JSON.stringify(state)).not.toContain('foreign-table');
 const stopped=await send('POST',path,toru,{orgId:ORG,action:'unpublish',requestId:'unpublish_api_000001',version:state.version,revision:state.revision});expect(stopped.status).toBe(200);
});

test('app automation generation produces a disabled proposal without writing workflows or app drafts',async()=>{
 const {app}=await(await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
 const {appAutomationFromPrompt}=await import('../src/harness/appAutomationGeneration.js');
 const result=await appAutomationFromPrompt(env.DB,ORG,'9101',{prompt:'Create a row',complete:async()=>JSON.stringify({name:'Create row',trigger:{type:'manual'},steps:[{type:'add_row',tableId:app.tableId,values:{}}]})});
 expect(result.automation).toMatchObject({name:'Create row',enabled:false,trigger:{type:'manual'}});
 expect(result.automation.key).toMatch(/^auto_/);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflows WHERE org_id=?1').bind(ORG).first()).toEqual({n:0});
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_automation_state WHERE org_id=?1').bind(ORG).first()).toEqual({n:0});
 expect((await send('POST',`/apps/${app.id}/automations`,mika,{orgId:ORG,action:'generate',prompt:'Create row',useModel:false})).status).toBe(403);
 expect((await send('POST',`/apps/${app.id}/automations`,toru,{orgId:ORG,action:'generate',prompt:'Create row',useModel:false})).status).toBe(503);
});

test('managed follow-ups retain their published origin and cannot run after stop and republication',async()=>{
 const f=await automationReleaseFixture();
 const {upsertBusiness}=await import('../src/db.js');
 await upsertBusiness(env.DB,ORG,{name:'Ops',createdBy:'9101'});
 const automations={version:1,items:[{...f.automations.items[0],steps:[{type:'followup',channel:'b:ops',minutes:1,text:'Managed reminder'}]}]};
 const saved=await(await send('PUT',`/apps/${f.app.id}/automations`,toru,{orgId:ORG,version:f.app.version,revision:1,automations})).json();
 const first=await f.release({action:'publish',requestId:'publish_followup_001',version:f.app.version,revision:saved.revision});expect(first.saved).toBe(true);
 const {getWorkflow,startRun}=await import('../src/harness/workflows.js');
 const {runDueFollowups,scheduleFollowup}=await import('../src/harness/followups.js');
 const binding=await env.DB.prepare('SELECT workflow_id,release_id FROM hx_app_automation_bindings WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first();
 const workflow=await getWorkflow(env.DB,ORG,binding.workflow_id);
 expect((await startRun(env,{orgId:ORG,workflow,trigger:'manual',startedBy:'9101'})).status).toBe('done');
 const followup=await env.DB.prepare('SELECT * FROM hx_followups WHERE org_id=?1').bind(ORG).first();
 expect(followup).toMatchObject({origin_workflow_id:workflow.id,origin_release_id:binding.release_id,status:'scheduled'});
 const stopped=await f.release({action:'unpublish',requestId:'unpublish_followup01',version:first.version,revision:first.revision});
 expect((await scheduleFollowup(env.DB,{orgId:ORG,channel:'b:ops',instruction:'Stale reminder',dueAt:new Date(Date.now()+60000).toISOString(),by:'9101',originWorkflowId:workflow.id,originReleaseId:binding.release_id})).status).toBe(409);
 expect((await f.release({action:'publish',requestId:'republish_followup01',version:stopped.version,revision:stopped.revision})).saved).toBe(true);
 expect(await runDueFollowups({...env,OPENAI_API_KEY:undefined},{now:new Date(Date.now()+120000)})).toBe(0);
 expect(await env.DB.prepare('SELECT status FROM hx_followups WHERE id=?1').bind(followup.id).first()).toEqual({status:'failed'});
});

test('personal view saves reject a direct table schema change before the write',async()=>{
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {updateTable}=await import('../src/harness/tables.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Schema race',columns:[{name:'Name',type:'text'}]})).json();
 let changed=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{
   const statement=db.prepare(sql);
   if(!sql.startsWith('INSERT OR IGNORE INTO hx_personal_views'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async run(){
    if(!changed){changed=true;const result=await updateTable(env.DB,ORG,app.tableId,{columns:[{name:'Changed',type:'text'}]});expect(result.error).toBeUndefined()}
    return bound.run();
   }}}};
  };
 }});
 const result=await personalViews(racing,ORG,'9102',app.id,{expectedRevision:0,views:[{id:'personal_mine',type:'table',name:'Mine'}],layouts:{}});
 expect(result.status).toBe(409);
 expect(await env.DB.prepare('SELECT 1 FROM hx_personal_views WHERE org_id=? AND user_id=? AND app_id=?').bind(ORG,'9102',app.id).first()).toBeNull();
});

test('personal views return rows and computed views from one captured row set even when rows change during save',async()=>{
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Row snapshot',columns:[{name:'Name',type:'text'}]})).json();
 const created=await (await send('POST',`/tables/${app.tableId}/rows`,toru,{orgId:ORG,values:{Name:'Before'}})).json();
 const before=await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json();
 let changed=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{const statement=db.prepare(sql);if(!sql.startsWith('INSERT OR IGNORE INTO hx_personal_views'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async run(){
    if(!changed){changed=true;const response=await send('PATCH',`/tables/${app.tableId}/rows/${created.row.id}`,toru,{orgId:ORG,values:{Name:'After'},expectedUpdatedAt:created.row.updatedAt});expect(response.status).toBe(200)}
    return bound.run();
   }}}};
  };
 }});
 const result=await personalViews(racing,ORG,'9102',app.id,{expectedRevision:0,views:[{id:'personal_mine',type:'table',name:'Mine'}],layouts:{}});
 expect(result.error).toBeUndefined();
 const key=before.table.columns[0].id;
 expect(result.snapshot.rows[0].values[key]).toBe('Before');
 expect(result.computed[0].rows[0].values[key]).toBe('Before');
 const latest=await personalViews(env.DB,ORG,'9102',app.id);
 expect(latest.snapshot.rows[0].values[key]).toBe('After');
 expect(latest.computed[0].rows[0].values[key]).toBe('After');
});

test.each(['primary','entity'])('personal view snapshot denies a table shared with an inaccessible private app through %s',async relation=>{
 const {app:publicApp}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Public',columns:[{name:'Name',type:'text'}]})).json();
 const {app:privateApp}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Private',columns:[{name:'Name',type:'text'}]})).json();
 await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?,?,'private',1)").bind(ORG,privateApp.id).run();
 if(relation==='primary')await env.DB.prepare('UPDATE hx_apps SET table_id=? WHERE org_id=? AND id=?').bind(publicApp.tableId,ORG,privateApp.id).run();
 else {
  await env.DB.prepare('DELETE FROM hx_app_entities WHERE org_id=? AND table_id=?').bind(ORG,publicApp.tableId).run();
  await env.DB.prepare("INSERT INTO hx_app_entities(org_id,app_id,table_id,entity_key) VALUES (?,?,?,'linked')").bind(ORG,privateApp.id,publicApp.tableId).run();
 }
 const path=`/hx/personal-views/${publicApp.id}`;
 expect((await get(`${path}?orgId=${ORG}`,mika)).status).toBe(404);
 expect((await send('PUT',path,mika,{orgId:ORG,expectedRevision:0,views:[],layouts:{}})).status).toBe(404);
 expect((await get(`${path}?orgId=${ORG}`,toru)).status).toBe(200);
});

test('personal view saves fail when another table-sharing app becomes private before the write',async()=>{
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {app:publicApp}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Public',columns:[{name:'Name',type:'text'}]})).json();
 const {app:otherApp}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Other',columns:[{name:'Name',type:'text'}]})).json();
 await env.DB.prepare('UPDATE hx_apps SET table_id=? WHERE org_id=? AND id=?').bind(publicApp.tableId,ORG,otherApp.id).run();
 let revoked=false;
 const racing=new Proxy(env.DB,{get(db,key){if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];return sql=>{
  const statement=db.prepare(sql);if(!sql.startsWith('INSERT OR IGNORE INTO hx_personal_views'))return statement;
  return {bind(...args){const bound=statement.bind(...args);return {async run(){if(!revoked){revoked=true;await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?,?,'private',1)").bind(ORG,otherApp.id).run()}return bound.run()}}}};
 }}});
 const result=await personalViews(racing,ORG,'9102',publicApp.id,{expectedRevision:0,views:[],layouts:{}});
 expect(result.status).toBe(404);
 expect(await env.DB.prepare('SELECT 1 FROM hx_personal_views WHERE org_id=? AND user_id=? AND app_id=?').bind(ORG,'9102',publicApp.id).first()).toBeNull();
});

test('personal view reads do not return rows if another table-sharing app becomes private before response',async()=>{
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {app:publicApp}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Public',columns:[{name:'Name',type:'text'}]})).json();
 const {app:otherApp}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Other',columns:[{name:'Name',type:'text'}]})).json();
 await env.DB.prepare('UPDATE hx_apps SET table_id=? WHERE org_id=? AND id=?').bind(publicApp.tableId,ORG,otherApp.id).run();
 let revoked=false;
 const racing=new Proxy(env.DB,{get(db,key){if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];return sql=>{
  const statement=db.prepare(sql);if(!sql.startsWith('SELECT 1 AS allowed WHERE EXISTS(SELECT 1 FROM hx_apps a'))return statement;
  return {bind(...args){const bound=statement.bind(...args);return {async first(){if(!revoked){revoked=true;await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?,?,'private',1)").bind(ORG,otherApp.id).run()}return bound.first()}}}};
 }}});
 const result=await personalViews(racing,ORG,'9102',publicApp.id);
 expect(result.status).toBe(404);expect(result.snapshot).toBeUndefined();expect(result.computed).toBeUndefined();
});

test.each(['read','write'])('personal view %s rejects a table replacement with the same schema and timestamp',async operation=>{
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Original',columns:[{name:'Name',type:'text'}]})).json();
 const {app:replacement}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Replacement',columns:[{name:'Name',type:'text'}]})).json();
 await env.DB.prepare('UPDATE hx_tables SET columns=(SELECT columns FROM hx_tables WHERE org_id=? AND id=?),updated_at=(SELECT updated_at FROM hx_tables WHERE org_id=? AND id=?) WHERE org_id=? AND id=?').bind(ORG,app.tableId,ORG,app.tableId,ORG,replacement.tableId).run();
 let swapped=false;
 const racing=new Proxy(env.DB,{get(db,key){if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];return sql=>{
  const statement=db.prepare(sql);const target=operation==='write'?sql.startsWith('INSERT OR IGNORE INTO hx_personal_views'):sql.startsWith('SELECT 1 AS allowed WHERE EXISTS(SELECT 1 FROM hx_apps a');if(!target)return statement;
  return {bind(...args){const bound=statement.bind(...args);const swap=async()=>{if(!swapped){swapped=true;await env.DB.prepare('UPDATE hx_apps SET table_id=? WHERE org_id=? AND id=?').bind(replacement.tableId,ORG,app.id).run()}};return operation==='write'?{async run(){await swap();return bound.run()}}:{async first(){await swap();return bound.first()}}}};
 }}});
 const result=await personalViews(racing,ORG,'9102',app.id,operation==='write'?{expectedRevision:0,views:[],layouts:{}}:undefined);
 expect(result.status).toBe(409);expect(result.snapshot).toBeUndefined();expect(result.computed).toBeUndefined();
 if(operation==='write')expect(await env.DB.prepare('SELECT 1 FROM hx_personal_views WHERE org_id=? AND user_id=? AND app_id=?').bind(ORG,'9102',app.id).first()).toBeNull();
});

test('personal view denies a newly orphaned table entity reference before writing',async()=>{
 const {personalViews}=await import('../src/harness/personalViews.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,name:'Orphan reference',columns:[{name:'Name',type:'text'}]})).json();
 await env.DB.prepare("INSERT INTO hx_apps(id,org_id,name,description,icon,table_id,template,version,definition,created_by,created_at,updated_at) SELECT 'other_org_app','other-org',name,description,icon,table_id,template,version,definition,created_by,created_at,updated_at FROM hx_apps WHERE org_id=? AND id=?").bind(ORG,app.id).run();
 let inserted=false;
 const racing=new Proxy(env.DB,{get(db,key){if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];return sql=>{
  const statement=db.prepare(sql);if(!sql.startsWith('INSERT OR IGNORE INTO hx_personal_views'))return statement;
  return {bind(...args){const bound=statement.bind(...args);return {async run(){if(!inserted){inserted=true;await env.DB.prepare("INSERT INTO hx_app_entities(org_id,app_id,entity_key,table_id) VALUES (?,'other_org_app','orphan',?)").bind(ORG,app.tableId).run()}return bound.run()}}}};
 }}});
 const result=await personalViews(racing,ORG,'9102',app.id,{expectedRevision:0,views:[],layouts:{}});
 expect(result.status).toBe(404);
 expect(await env.DB.prepare('SELECT 1 FROM hx_personal_views WHERE org_id=? AND user_id=? AND app_id=?').bind(ORG,'9102',app.id).first()).toBeNull();
});

test.each(['primary', 'entity'])('app row reads and home summaries enforce private shared %s table access', async relation => {
  const { app } = await (await send('POST', '/apps', toru, { orgId: ORG, template: 'crm' })).json();
  const { app: linked } = await (await send('POST', '/apps', mika, { orgId: ORG, template: 'crm' })).json();
  const added = await send('POST', `/tables/${app.tableId}/rows`, toru, { orgId: ORG, values: { Company: 'Secret row' } });
  expect(added.status).toBe(201);
  if (relation === 'primary') await env.DB.prepare('UPDATE hx_apps SET table_id=? WHERE org_id=? AND id=?').bind(app.tableId, ORG, linked.id).run();
  else await env.DB.prepare("INSERT INTO hx_app_entities (org_id,app_id,entity_key,table_id) VALUES (?,?,'shared',?)").bind(ORG, linked.id, app.tableId).run();
  expect((await send('PUT', `/apps/${linked.id}/access`, mika, { orgId: ORG, visibility: 'private', version: 0 })).status).toBe(200);
  const { callHarnessTool } = await import('../src/harness/mcpTools.js');
  expect((await get(`/apps/${app.id}?orgId=${ORG}`, toru)).status).toBe(404);
  expect((await callHarnessTool(env, {orgId:ORG, githubId:'9101'}, 'read_app', {appId:app.id})).isError).toBe(true);
  expect((await (await get(`/harness/home?orgId=${ORG}`, toru)).json()).apps.some(a=>a.id===app.id)).toBe(false);
  expect((await get(`/apps/${app.id}?orgId=${ORG}`, mika)).status).toBe(200);
  expect((await callHarnessTool(env, {orgId:ORG, githubId:'9102'}, 'read_app', {appId:app.id})).isError).not.toBe(true);
});

test.each(['http', 'mcp', 'home'])('app row read checks linked visibility again at response boundary for %s', async mode => {
  const { app } = await (await send('POST', '/apps', toru, { orgId: ORG, template: 'crm' })).json();
  const { app: linked } = await (await send('POST', '/apps', mika, { orgId: ORG, template: 'crm' })).json();
  await env.DB.prepare("INSERT INTO hx_app_entities (org_id,app_id,entity_key,table_id) VALUES (?,?,'shared',?)").bind(ORG, linked.id, app.tableId).run();
  let changed = false;
  const racing = new Proxy(env.DB, {get(db,key) {
    if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
    return sql => { const statement=db.prepare(sql); if(!sql.startsWith('SELECT 1 AS allowed FROM hx_apps target'))return statement;
      return {bind(...args) {const bound=statement.bind(...args);return {async first() {
        if(!changed && args[1]===app.id) {changed=true;await db.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?,?,'private',1)").bind(ORG,linked.id).run();}
        return bound.first();
      }}}};
    };
  }});
  if(mode==='mcp') {
    const {callHarnessTool}=await import('../src/harness/mcpTools.js');
    expect((await callHarnessTool({...env,DB:racing},{orgId:ORG,githubId:'9101'},'read_app',{appId:app.id})).isError).toBe(true);
  } else {
    const path = mode==='home'?'/harness/home':`/apps/${app.id}`;
    const response=await worker.fetch(new Request(`https://example.com${path}?orgId=${ORG}`,{headers:headers(toru)}),{...env,DB:racing});
    if(mode==='home')expect((await response.json()).apps.some(a=>a.id===app.id)).toBe(false);
    else expect(response.status).toBe(404);
  }
  expect(changed).toBe(true);
});

test('a changed primary table cannot authorize rows read from the previous table',async()=>{
  const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
  const {app:replacement}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
  let changed=false;
  const racing=new Proxy(env.DB,{get(db,key){
    if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
    return sql=>{const statement=db.prepare(sql);if(!sql.startsWith('SELECT 1 AS allowed FROM hx_apps target'))return statement;
      return {bind(...args){const bound=statement.bind(...args);return {async first(){
        if(!changed){changed=true;await db.prepare('UPDATE hx_apps SET table_id=? WHERE org_id=? AND id=?').bind(replacement.tableId,ORG,app.id).run()}
        return bound.first();
      }}}};
    };
  }});
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}?orgId=${ORG}`,{headers:headers(toru)}),{...env,DB:racing});
  expect(changed).toBe(true);
  expect(response.status).toBe(404);
});

test('app row reads fail closed when a table entity has no app in this workspace',async()=>{
  const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
  const {app:other}=await (await send('POST','/apps',outsider,{orgId:'personal:elsewhere',template:'crm'})).json();
  // The foreign key is on app_id alone, so this inconsistent org reference is
  // possible without disabling foreign keys; mayUseTable denies it.
  await env.DB.prepare("INSERT INTO hx_app_entities (org_id,app_id,entity_key,table_id) VALUES (?,?,'invalid',?)").bind(ORG,other.id,app.tableId).run();
  expect((await get(`/tables/${app.tableId}?orgId=${ORG}`,toru)).status).toBe(404);
  expect((await get(`/apps/${app.id}?orgId=${ORG}`,toru)).status).toBe(404);
  const {callHarnessTool}=await import('../src/harness/mcpTools.js');
  expect((await callHarnessTool(env,{orgId:ORG,githubId:'9101'},'read_app',{appId:app.id})).isError).toBe(true);
  expect((await (await get(`/harness/home?orgId=${ORG}`,toru)).json()).apps.some(a=>a.id===app.id)).toBe(false);
});

test.each(['automations','custom'])('app %s generation does not send a private linked table schema to the model',async kind=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const {app:privateApp}=await (await send('POST','/apps',mika,{orgId:ORG,template:'crm'})).json();
 await env.DB.prepare("INSERT INTO hx_app_entities (org_id,app_id,entity_key,table_id) VALUES (?,?,'shared',?)").bind(ORG,privateApp.id,app.tableId).run();
 expect((await send('PUT',`/apps/${privateApp.id}/access`,mika,{orgId:ORG,visibility:'private',version:0})).status).toBe(200);
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/${kind}`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Create a tracker'})}),{...env,OPENAI_API_KEY:'sk-test'});
  expect(response.status).toBe(404);expect(fetch).not.toHaveBeenCalled();
 } finally {vi.unstubAllGlobals()}
});

test.each(['automations','custom'])('app %s generation checks the table ACL again immediately before model dispatch',async kind=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const {app:linked}=await (await send('POST','/apps',mika,{orgId:ORG,template:'crm'})).json();
 await env.DB.prepare("INSERT INTO hx_app_entities (org_id,app_id,entity_key,table_id) VALUES (?,?,'shared',?)").bind(ORG,linked.id,app.tableId).run();
 let checks=0,revoked=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{const statement=db.prepare(sql);if(!sql.startsWith('SELECT 1 AS allowed FROM memberships m'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async first(){
    if(++checks===(kind==='automations'?3:2)){revoked=true;await db.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?,?,'private',1)").bind(ORG,linked.id).run()}
    return bound.first();
   }}}};
  };
 }});
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/${kind}`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Create a tracker'})}),{...env,DB:racing,OPENAI_API_KEY:'sk-test'});
  expect(revoked).toBe(true);expect(response.status).toBe(404);expect(fetch).not.toHaveBeenCalled();
 } finally {vi.unstubAllGlobals()}
});

test.each(['automations','custom'])('app %s generation succeeds with an authorized schema and a mocked model',async kind=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const content=kind==='custom'?{html:'<p>Tracker</p>'}:{name:'Follow up',trigger:{type:'manual'},steps:[{type:'add_row',tableId:app.tableId,values:{}}]};
 const fetch=vi.fn(async()=>new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(content)}}],usage:{prompt_tokens:1,completion_tokens:1}}),{headers:{'content-type':'application/json'}}));
 vi.stubGlobal('fetch',fetch);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/${kind}`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Create a tracker'})}),{...env,OPENAI_API_KEY:'sk-test'});
  expect(response.status,JSON.stringify(await response.clone().json())).toBe(200);expect(fetch).toHaveBeenCalledTimes(1);
 } finally {vi.unstubAllGlobals()}
});

test.each(['automations','custom'])('app %s generation discards the response if access is revoked during the model request',async kind=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const {app:linked}=await (await send('POST','/apps',mika,{orgId:ORG,template:'crm'})).json();
 await env.DB.prepare("INSERT INTO hx_app_entities (org_id,app_id,entity_key,table_id) VALUES (?,?,'shared',?)").bind(ORG,linked.id,app.tableId).run();
 const content=kind==='custom'?{html:'<p>Private result</p>'}:{name:'Private result',trigger:{type:'manual'},steps:[{type:'add_row',tableId:app.tableId,values:{}}]};
 const fetch=vi.fn(async()=>{
  await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?,?,'private',1)").bind(ORG,linked.id).run();
  return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(content)}}],usage:{prompt_tokens:1,completion_tokens:1}}),{headers:{'content-type':'application/json'}});
 });
 vi.stubGlobal('fetch',fetch);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/${kind}`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Create a tracker'})}),{...env,OPENAI_API_KEY:'sk-test'});
  expect(fetch).toHaveBeenCalledTimes(1);expect(response.status).toBe(404);expect(JSON.stringify(await response.json())).not.toContain('Private result');
 } finally {vi.unstubAllGlobals()}
});

test('model schema authorization rejects table replacement, invalid linked apps and workspace deletion',async()=>{
 const {mayGenerateFromSchema}=await import('../src/harness/generationAccess.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const {app:replacement}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const {getTable}=await import('../src/harness/tables.js');
 const entities=[{key:'primary',table:await getTable(env.DB,ORG,app.tableId)}];
 expect(await mayGenerateFromSchema(env.DB,ORG,app.id,'9101',entities)).toBe(true);
 await env.DB.prepare('UPDATE hx_apps SET table_id=? WHERE org_id=? AND id=?').bind(replacement.tableId,ORG,app.id).run();
 expect(await mayGenerateFromSchema(env.DB,ORG,app.id,'9101',entities)).toBe(false);
 await env.DB.prepare('UPDATE hx_apps SET table_id=? WHERE org_id=? AND id=?').bind(app.tableId,ORG,app.id).run();
 const {app:foreign}=await (await send('POST','/apps',outsider,{orgId:'personal:elsewhere',template:'crm'})).json();
 await env.DB.prepare("INSERT INTO hx_app_entities(org_id,app_id,entity_key,table_id) VALUES (?,?,'invalid',?)").bind(ORG,foreign.id,app.tableId).run();
 expect(await mayGenerateFromSchema(env.DB,ORG,app.id,'9101',entities)).toBe(false);
 await env.DB.prepare('DELETE FROM hx_app_entities WHERE org_id=? AND app_id=?').bind(ORG,foreign.id).run();
 await env.DB.prepare('INSERT INTO workspace_tombstones(org_id,deleted_at) VALUES (?,?)').bind(ORG,'now').run();
 expect(await mayGenerateFromSchema(env.DB,ORG,app.id,'9101',entities)).toBe(false);
});

test('combined generation snapshot matches current agent visibility and fails closed on revocation',async()=>{
 const {mayGenerateFromSchema}=await import('../src/harness/generationAccess.js');
 const {prepareAppGuidelines}=await import('../src/harness/appGuidelinesFence.js');
 const {getTable}=await import('../src/harness/tables.js');
 const {mayAccessAgent}=await import('../src/harness/agents.js');
 const {listAgents}=await import('../src/customAgents.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const entities=[{key:'primary',table:await getTable(env.DB,ORG,app.tableId)}];
 const guided=await prepareAppGuidelines(env.DB,ORG,{github_id:'9101',login:'toru'},app.id,'Do work');
 expect(guided.generationGuard.source).toBeNull();
 const at='2026-01-01T00:00:00Z';
 await env.DB.prepare("INSERT INTO custom_agents(org_id,id,handle,name,instructions,scope,owner_login,created_at,updated_at) VALUES(?,'agent1','agent1','Agent One','','team','mika',?,?)").bind(ORG,at,at).run();
 const captured=[{id:'agent1',name:'Agent One'}];
 const check=()=>mayGenerateFromSchema(env.DB,ORG,app.id,'9101',entities,[],guided.generationGuard,captured);
 const compare=async(expected)=>{
  const visible=await listAgents(env.DB,ORG,'toru');
  const found=visible.find(a=>a.id==='agent1'&&a.name==='Agent One');
  expect(Boolean(found && await mayAccessAgent(env.DB,ORG,found,'toru'))).toBe(expected);
  expect(await check()).toBe(expected);
 };
 await compare(true); // team default
 await env.DB.prepare("INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,updated_at) VALUES(?,'agent1','private','[]',?)").bind(ORG,at).run();
 await compare(false);
 await env.DB.prepare("UPDATE hx_agent_profiles SET access='people',people='[\"toru\"]' WHERE org_id=? AND agent_id='agent1'").bind(ORG).run();
 await compare(true);
 await env.DB.prepare("UPDATE hx_agent_profiles SET access='private' WHERE org_id=? AND agent_id='agent1'").bind(ORG).run();
 await env.DB.prepare("INSERT INTO hx_agent_members(org_id,agent_id,user_id,role,member_since,updated_by,updated_at) SELECT ?,'agent1','9101','member',created_at,'9102',? FROM memberships WHERE org_id=? AND user_github_id='9101'").bind(ORG,at,ORG).run();
 await compare(true); // explicit team role
 await env.DB.prepare("UPDATE custom_agents SET scope='personal' WHERE org_id=? AND id='agent1'").bind(ORG).run();
 await compare(false); // team roles cannot expose another person's personal agent
 await env.DB.prepare("UPDATE custom_agents SET owner_login='toru' WHERE org_id=? AND id='agent1'").bind(ORG).run();
 await compare(true); // personal owner
 await env.DB.prepare("UPDATE custom_agents SET name='Renamed' WHERE org_id=? AND id='agent1'").bind(ORG).run();
 await compare(false);
 await env.DB.prepare("UPDATE custom_agents SET name='Agent One',deleted_at=? WHERE org_id=? AND id='agent1'").bind(at,ORG).run();
 await compare(false);
 await env.DB.prepare("UPDATE custom_agents SET deleted_at=NULL WHERE org_id=? AND id='agent1'").bind(ORG).run();
 await env.DB.prepare('INSERT INTO workspace_tombstones(org_id,deleted_at) VALUES (?,?)').bind(ORG,at).run();
 expect(await check()).toBe(false);
});

test('combined schema check enforces database management and every linked app ACL',async()=>{
 const {mayGenerateFromSchema}=await import('../src/harness/generationAccess.js');
 const {mayUseDatabase}=await import('../src/harness/databaseAccess.js');
 const {getTable}=await import('../src/harness/tables.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const {app:linked}=await (await send('POST','/apps',mika,{orgId:ORG,template:'crm'})).json();
 const entities=[{key:'primary',table:await getTable(env.DB,ORG,app.tableId)}];
 const check=async(user,expected)=>{
  expect(await mayUseDatabase(env.DB,ORG,app.id,user,[app.tableId],true)).toBe(expected);
  expect(await mayGenerateFromSchema(env.DB,ORG,app.id,user,entities)).toBe(expected);
 };
 await check('9101',true);await check('9102',false);await check('9103',false);
 await env.DB.prepare("UPDATE memberships SET role='admin' WHERE org_id=? AND user_github_id='9102'").bind(ORG).run();
 await check('9102',true);
 await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES(?,?,'private',1)").bind(ORG,app.id).run();
 await check('9102',false);await check('9101',true);
 await env.DB.prepare("DELETE FROM hx_app_access WHERE org_id=? AND app_id=?").bind(ORG,app.id).run();
 await env.DB.prepare("INSERT INTO hx_app_entities(org_id,app_id,entity_key,table_id) VALUES(?,?,'shared',?)").bind(ORG,linked.id,app.tableId).run();
 await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES(?,?,'workspace',1)").bind(ORG,linked.id).run();
 await env.DB.prepare("INSERT INTO hx_app_person_access(org_id,app_id,user_github_id,permission,updated_at) VALUES(?,?,'9102','none',?)").bind(ORG,linked.id,new Date().toISOString()).run();
 expect(await mayUseDatabase(env.DB,ORG,app.id,'9102',[app.tableId],true)).toBe(true);
 await env.DB.prepare("INSERT INTO hx_app_person_access(org_id,app_id,user_github_id,permission,updated_at) VALUES(?,?,'9101','none',?)").bind(ORG,linked.id,new Date().toISOString()).run();
 expect(await mayUseDatabase(env.DB,ORG,app.id,'9101',[app.tableId],true)).toBe(false);
 expect(await mayUseDatabase(env.DB,ORG,app.id,'9102',[app.tableId],true)).toBe(true);
 await env.DB.prepare("DELETE FROM hx_app_entities WHERE org_id=? AND app_id=?").bind(ORG,linked.id).run();
 await env.DB.prepare("UPDATE hx_tables SET name='Changed' WHERE org_id=? AND id=?").bind(ORG,app.tableId).run();
 expect(await mayUseDatabase(env.DB,ORG,app.id,'9101',[app.tableId],true)).toBe(true);
 expect(await mayGenerateFromSchema(env.DB,ORG,app.id,'9101',entities)).toBe(false);
});

test('App database reads follow effective person and Room grants while writes require edit',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
 const accessPath=`/apps/${app.id}/access`;
 await env.DB.prepare("UPDATE memberships SET role='member' WHERE org_id=?1 AND user_github_id='9103'").bind(ORG).run();
 expect((await send('PUT',accessPath,toru,{orgId:ORG,visibility:'workspace',version:0,people:[
  {userId:'9102',permission:'view'},{userId:'9103',permission:'none'},
 ]})).status).toBe(200);

 const databasePath=`/apps/${app.id}/database?orgId=${ORG}`;
 expect((await get(databasePath,mika)).status).toBe(200);
 expect((await get(databasePath,guest)).status).toBe(404);
 const {mayUseDatabase}=await import('../src/harness/databaseAccess.js');
 expect(await mayUseDatabase(env.DB,ORG,app.id,'9102',[app.tableId],false)).toBe(true);
 expect(await mayUseDatabase(env.DB,ORG,app.id,'9102',[app.tableId],true)).toBe(false);
 expect(await mayUseDatabase(env.DB,ORG,app.id,'9103',[app.tableId],false)).toBe(false);
 expect((await send('POST',`/apps/${app.id}/database`,mika,{orgId:ORG,action:'migrate',id:'view-cannot-migrate',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'Denied',type:'text'}]}]})).status).toBe(403);
 expect((await send('PUT',accessPath,toru,{orgId:ORG,visibility:'workspace',version:1,people:[
  {userId:'9102',permission:'edit'},{userId:'9103',permission:'none'},
 ]})).status).toBe(200);
 expect(await mayUseDatabase(env.DB,ORG,app.id,'9102',[app.tableId],true)).toBe(true);
 const editorPlan={id:'editor_can_migrate',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'AccessFenceColumn',type:'text'}]}]};
 const editorPreview=await send('POST',`/apps/${app.id}/database`,mika,{orgId:ORG,action:'preview',...editorPlan});
 expect(editorPreview.status,await editorPreview.clone().text()).toBe(200);
 const editorChecksum=(await editorPreview.json()).previewChecksum;
 expect((await send('POST',`/apps/${app.id}/database`,mika,{orgId:ORG,action:'migrate',...editorPlan,previewChecksum:editorChecksum})).status).toBe(200);

 const at=new Date().toISOString();
 await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES (?1,'db_acl_room','DB ACL room',1,'9101',?2)").bind(ORG,at).run();
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES (?1,'b:db_acl_room','mika','toru',?2),(?1,'b:db_acl_room','toru','toru',?2)").bind(ORG,at).run();
 const {app:roomApp}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
 await env.DB.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,room_channel,version) VALUES(?1,?2,'private','b:db_acl_room',1)").bind(ORG,roomApp.id).run();
 expect(await mayUseDatabase(env.DB,ORG,roomApp.id,'9102',[roomApp.tableId],false)).toBe(true);
 expect(await mayUseDatabase(env.DB,ORG,roomApp.id,'9102',[roomApp.tableId],true)).toBe(false);
 expect(await mayUseDatabase(env.DB,ORG,roomApp.id,'9103',[roomApp.tableId],false)).toBe(false);
 await env.DB.prepare("UPDATE hx_app_access SET room_channel='dm:mika|toru' WHERE org_id=?1 AND app_id=?2").bind(ORG,roomApp.id).run();
 expect(await mayUseDatabase(env.DB,ORG,roomApp.id,'9102',[roomApp.tableId],false)).toBe(true);
 await env.DB.prepare("UPDATE hx_app_access SET room_channel='dm:nobody|mika' WHERE org_id=?1 AND app_id=?2").bind(ORG,roomApp.id).run();
 expect(await mayUseDatabase(env.DB,ORG,roomApp.id,'9102',[roomApp.tableId],false)).toBe(true);
 await env.DB.prepare("UPDATE hx_app_access SET room_channel='g:0123456789abcdef' WHERE org_id=?1 AND app_id=?2").bind(ORG,roomApp.id).run();
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES (?1,'g:0123456789abcdef','mika','toru',?2)").bind(ORG,at).run();
 expect(await mayUseDatabase(env.DB,ORG,roomApp.id,'9102',[roomApp.tableId],false)).toBe(true);
 await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='g:0123456789abcdef' AND login='mika'").bind(ORG).run();
 expect(await mayUseDatabase(env.DB,ORG,roomApp.id,'9102',[roomApp.tableId],false)).toBe(false);
 await env.DB.prepare("UPDATE hx_app_access SET room_channel='b:db_acl_room' WHERE org_id=?1 AND app_id=?2").bind(ORG,roomApp.id).run();
 await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:db_acl_room' AND login='mika'").bind(ORG).run();
 expect(await mayUseDatabase(env.DB,ORG,roomApp.id,'9102',[roomApp.tableId],false)).toBe(false);
 await env.DB.prepare("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?1,'b:db_acl_room',1,?)").bind(ORG,at).run();
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES (?1,'b:db_acl_room','mika','toru',?2)").bind(ORG,at).run();
 expect(await mayUseDatabase(env.DB,ORG,roomApp.id,'9102',[roomApp.tableId],false)).toBe(false);
});

test('database migration transaction rechecks a per-person edit grant after preflight',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
 expect((await send('PUT',`/apps/${app.id}/access`,toru,{orgId:ORG,visibility:'private',version:0,people:[{userId:'9102',permission:'edit'}]})).status).toBe(200);
 const {mayUseDatabase}=await import('../src/harness/databaseAccess.js');
 expect(await mayUseDatabase(env.DB,ORG,app.id,'9102',[app.tableId],true)).toBe(true);
 const {applyMigration}=await import('../src/harness/appDatabase.js');
 let revoked=false;
 const racingDb=new Proxy(env.DB,{get(db,key){
  if(key==='batch')return async statements=>{
   if(!revoked){revoked=true;await env.DB.prepare("UPDATE hx_app_person_access SET permission='view' WHERE org_id=?1 AND app_id=?2 AND user_github_id='9102'").bind(ORG,app.id).run()}
   return db.batch(statements);
  };
  return typeof db[key]==='function'?db[key].bind(db):db[key];
 }});
 const result=await applyMigration(racingDb,ORG,app,{id:'race_after_acl_preflight',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'AccessFenceBlocked',type:'text'}]}]},'9102');
 expect(result).toMatchObject({status:409});
 expect(await env.DB.prepare('SELECT version FROM hx_app_database_state WHERE org_id=?1 AND app_id=?2').bind(ORG,app.id).first()).toBeNull();
 expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_migrations WHERE org_id=?1 AND app_id=?2').bind(ORG,app.id).first()).n).toBe(0);
 expect((await (await get(`/tables/${app.tableId}?orgId=${ORG}`,mika)).json()).table.columns.map(column=>column.name)).not.toContain('AccessFenceBlocked');
});

const runCustomGenerationRace=async(kind,phase)=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const at='2026-01-01T00:00:00Z';
 await env.DB.prepare("INSERT INTO hx_app_actions(org_id,app_id,name,version,draft,published,published_version,updated_at) VALUES(?,?,'calculate',1,'return 1;','return 1;',1,?)").bind(ORG,app.id,at).run();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,enabled) VALUES(?,?,'9101','lookup',1,'https://api.github.com/repos/org/secret/issues','GET',1)").bind(ORG,app.id).run();
 await env.DB.prepare("INSERT INTO hx_gateways(id,org_id,name,token_hash,created_by,created_at) VALUES('gateway-1',?,'Sensitive node','hash-1','9101',1)").bind(ORG).run();
 let changed=false;
 const change=async db=>{
  if(kind==='action')await db.prepare("UPDATE hx_app_actions SET published=NULL WHERE org_id=? AND app_id=? AND name='calculate'").bind(ORG,app.id).run();
  if(kind==='connection')await db.prepare("DELETE FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='lookup'").bind(ORG,app.id).run();
  if(kind==='gateway')await db.prepare("UPDATE hx_gateways SET revoked_at=10 WHERE org_id=? AND id='gateway-1'").bind(ORG).run();
  changed=true;
 };
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{const stmt=db.prepare(sql);
   if(phase==='during cleanup' && sql==='DELETE FROM ai_reservations WHERE id = ?1')return {bind(...args){const bound=stmt.bind(...args);return {async run(){const result=await bound.run();if(!changed)await change(db);return result}}}};
   if(!sql.startsWith('SELECT 1 AS allowed FROM memberships m'))return stmt;
   return {bind(...args){const bound=stmt.bind(...args);return {async first(){if(phase==='before dispatch'&&!changed)await change(db);return bound.first()}}}};
  };
 }});
 const fetch=vi.fn(async()=>{
  if(phase==='during model')await change(env.DB);
  return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({html:'<p>Sensitive generated result</p>'})}}],usage:{prompt_tokens:1,completion_tokens:1}}),{headers:{'content-type':'application/json'}});
 });
 vi.stubGlobal('fetch',fetch);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/custom`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Create a tracker'})}),{...env,DB:racing,OPENAI_API_KEY:'sk-test'});
  expect(changed).toBe(true);
  if(phase==='before dispatch')expect(fetch).not.toHaveBeenCalled();
  else expect(fetch).toHaveBeenCalledTimes(1);
  expect(response.status).toBe(404);
  expect(JSON.stringify(await response.json())).not.toContain('Sensitive generated result');
 } finally {vi.unstubAllGlobals()}
};

test.each([
 ['action','before dispatch'],['connection','before dispatch'],['gateway','before dispatch'],
['connection','during model'],['gateway','during model'],
 ['action','during cleanup'],['connection','during cleanup'],['gateway','during cleanup'],
])('custom generation rejects a %s changed %s',runCustomGenerationRace);
test('custom generation rejects an action changed during model',()=>runCustomGenerationRace('action','during model'),15000);

test('custom capability snapshot checks exact visible values and ignores unrelated records',async()=>{
 const {mayGenerateFromSchema}=await import('../src/harness/generationAccess.js');
 const {getTable}=await import('../src/harness/tables.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const at='2026-01-01T00:00:00Z';
 await env.DB.prepare("INSERT INTO hx_app_actions(org_id,app_id,name,version,draft,published,published_version,updated_at) VALUES(?,?,'calc',1,'return 1;','return 1;',1,?)").bind(ORG,app.id,at).run();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9101','api',1,'https://api.github.com/repos/a/b/issues','GET','do-not-send',1)").bind(ORG,app.id).run();
 await env.DB.prepare("INSERT INTO hx_gateways(id,org_id,name,token_hash,created_by,created_at) VALUES('g1',?,'Node','hash-g1','9101',1)").bind(ORG).run();
 const table=await getTable(env.DB,ORG,app.tableId),entities=[{key:'primary',table}];
 const capabilities={actions:[{name:'calc',code:'return 1;',version:1,publishedVersion:1,updatedAt:at}],connections:[{name:'api',endpoint:'https://api.github.com/repos/a/b/issues',method:'GET',enabled:1,version:1}],gateways:[{id:'g1',name:'Node',createdAt:1}]};
 const check=()=>mayGenerateFromSchema(env.DB,ORG,app.id,'9101',entities,[table],null,[],capabilities);
 expect(await check()).toBe(true);
 await env.DB.prepare("INSERT INTO hx_app_actions(org_id,app_id,name,version,draft,published,updated_at) VALUES(?,?,'draft_only',1,'return 2;',NULL,?)").bind(ORG,app.id,at).run();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,enabled) VALUES(?,?,'9102','other',1,'https://api.github.com/repos/a/b/issues','GET',1)").bind(ORG,app.id).run();
 await env.DB.prepare("INSERT INTO hx_gateways(id,org_id,name,token_hash,created_by,created_at,revoked_at) VALUES('g2',?,'Old node','hash-g2','9101',1,2)").bind(ORG).run();
 expect(await check()).toBe(true);
 const changes=[
  ["UPDATE hx_app_actions SET published='return 3;' WHERE org_id=? AND app_id=? AND name='calc'","UPDATE hx_app_actions SET published='return 1;' WHERE org_id=? AND app_id=? AND name='calc'"],
  ["UPDATE hx_app_connections SET endpoint='https://api.github.com/repos/a/changed/issues' WHERE org_id=? AND app_id=? AND name='api'","UPDATE hx_app_connections SET endpoint='https://api.github.com/repos/a/b/issues' WHERE org_id=? AND app_id=? AND name='api'"],
  ["UPDATE hx_app_connections SET method='POST' WHERE org_id=? AND app_id=? AND name='api'","UPDATE hx_app_connections SET method='GET' WHERE org_id=? AND app_id=? AND name='api'"],
  ["UPDATE hx_app_connections SET enabled=0 WHERE org_id=? AND app_id=? AND name='api'","UPDATE hx_app_connections SET enabled=1 WHERE org_id=? AND app_id=? AND name='api'"],
  ["UPDATE hx_app_actions SET version=3,published_version=3 WHERE org_id=? AND app_id=? AND name='calc'","UPDATE hx_app_actions SET version=1,published_version=1 WHERE org_id=? AND app_id=? AND name='calc'"],
  ["UPDATE hx_app_connections SET version=3 WHERE org_id=? AND app_id=? AND name='api'","UPDATE hx_app_connections SET version=1 WHERE org_id=? AND app_id=? AND name='api'"],
  ["UPDATE hx_gateways SET name='Changed' WHERE org_id=? AND id=?","UPDATE hx_gateways SET name='Node' WHERE org_id=? AND id=?"],
 ];
 for(let i=0;i<changes.length;i++){
  const id=i===changes.length-1?'g1':app.id;
  await env.DB.prepare(changes[i][0]).bind(ORG,id).run();expect(await check()).toBe(false);
  await env.DB.prepare(changes[i][1]).bind(ORG,id).run();expect(await check()).toBe(true);
 }
 await env.DB.prepare("UPDATE hx_app_actions SET published='return 2;' WHERE org_id=? AND app_id=? AND name='draft_only'").bind(ORG,app.id).run();
 expect(await check()).toBe(false);
});

test('custom generation with authorized capabilities does not send connection tokens to the model',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9101','api',1,'https://api.github.com/repos/a/b/issues','GET','do-not-send-this-token',1)").bind(ORG,app.id).run();
 let sent='';const fetch=vi.fn(async(_url,init)=>{sent=init.body;return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({html:'<p>Tracker</p>'})}}],usage:{prompt_tokens:1,completion_tokens:1}}),{headers:{'content-type':'application/json'}})});
 vi.stubGlobal('fetch',fetch);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/custom`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Create a tracker'})}),{...env,OPENAI_API_KEY:'sk-test'});
  expect(response.status).toBe(200);expect(fetch).toHaveBeenCalledTimes(1);expect(sent).toContain('https://api.github.com/repos/a/b/issues');expect(sent).not.toContain('do-not-send-this-token');
 } finally {vi.unstubAllGlobals()}
});

test('custom generation rejects replacement of its primary table after reading the old schema',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const {app:replacement}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 let replaced=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{const statement=db.prepare(sql);if(!sql.startsWith('SELECT version FROM hx_app_database_state'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async first(){
    if(!replaced){replaced=true;await db.prepare('UPDATE hx_apps SET table_id=? WHERE org_id=? AND id=?').bind(replacement.tableId,ORG,app.id).run()}
    return bound.first();
   }}}};
  };
 }});
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/custom`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Make a tracker'})}),{...env,DB:racing,OPENAI_API_KEY:'sk-test'});
  expect(replaced).toBe(true);expect(response.status).toBe(404);expect(fetch).not.toHaveBeenCalled();
 } finally {vi.unstubAllGlobals()}
});

test.each(['automations','custom'])('app %s generation refuses a schema changed before dispatch',async kind=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const {app:candidate}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 let checks=0,changed=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{const statement=db.prepare(sql);if(!sql.startsWith('SELECT 1 AS allowed FROM memberships m'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async first(){
    if(++checks===(kind==='automations'?3:2)){changed=true;const id=kind==='automations'?candidate.tableId:app.tableId;await db.prepare("UPDATE hx_tables SET columns='[{\"id\":\"name\",\"name\":\"Changed\",\"type\":\"text\"}]',updated_at='2030-01-01T00:00:00.000Z' WHERE org_id=? AND id=?").bind(ORG,id).run()}
    return bound.first();
   }}}};
  };
 }});
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/${kind}`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Make a tracker'})}),{...env,DB:racing,OPENAI_API_KEY:'sk-test'});
  expect(changed).toBe(true);expect(response.status).toBe(404);expect(fetch).not.toHaveBeenCalled();
 } finally {vi.unstubAllGlobals()}
});

test('automation generation rechecks table access after awaiting agent lookups',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const {app:linked}=await (await send('POST','/apps',mika,{orgId:ORG,template:'crm'})).json();
 await env.DB.prepare("INSERT INTO hx_app_entities (org_id,app_id,entity_key,table_id) VALUES (?,?,'shared',?)").bind(ORG,linked.id,app.tableId).run();
 const made=await send('POST','/channels/agents',toru,{orgId:ORG,name:'Helper',handle:'helper',instructions:'Help',scope:'team'});
 expect(made.status).toBe(201);
 const agent=(await made.json()).agent;
 expect((await send('PUT','/channels/agents',toru,{orgId:ORG,id:agent.id,scope:'team'})).status).toBe(200);
 let lists=0,revoked=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{const statement=db.prepare(sql);if(!sql.includes('SELECT * FROM custom_agents WHERE org_id'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async all(){
    const value=await bound.all();
    if(++lists===2){revoked=true;await db.prepare("INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?,?,'private',1)").bind(ORG,linked.id).run()}
    return value;
   }}}};
  };
 }});
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/automations`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Make a tracker'})}),{...env,DB:racing,OPENAI_API_KEY:'sk-test'});
  expect(revoked).toBe(true);expect(response.status).toBe(404);expect(fetch).not.toHaveBeenCalled();
 } finally {vi.unstubAllGlobals()}
});

test('schema generation rechecks authorization after the model reservation is released',async()=>{
 const {finishSchemaGeneration}=await import('../src/harness/generationAccess.js');
 let allowed=true,disposed=0;
 const complete=async()=>{};complete.dispose=async()=>{disposed++;allowed=false};
 const result=await finishSchemaGeneration(complete,async()=>allowed,async()=>({html:'private generated result'}));
 expect(disposed).toBe(1);expect(result).toEqual({error:'No such app.',status:404});
 expect(JSON.stringify(result)).not.toContain('private generated result');
});

test('database generation refuses captured columns changed before model dispatch',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 let checks=0,changed=false;
 const racing=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{const statement=db.prepare(sql);if(!sql.startsWith('SELECT 1 AS allowed FROM memberships m'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async first(){
    if(++checks===2){changed=true;await db.prepare("UPDATE hx_tables SET columns='[{\"id\":\"name\",\"name\":\"Changed\",\"type\":\"text\"}]',updated_at='2030-01-01T00:00:00.000Z' WHERE org_id=? AND id=?").bind(ORG,app.tableId).run()}
    return bound.first();
   }}}};
  };
 }});
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/database`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Add a new column'})}),{...env,DB:racing,OPENAI_API_KEY:'sk-test'});
  expect(changed).toBe(true);expect(response.status).toBe(404);expect(fetch).not.toHaveBeenCalled();
 } finally {vi.unstubAllGlobals()}
});

test('custom generation sends only published capability fields owned by the caller',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const at='2026-01-01T00:00:00Z';
 await env.DB.prepare("INSERT INTO hx_app_actions(org_id,app_id,name,version,draft,published,published_version,updated_at) VALUES(?,?,'calculate',2,'DRAFT_SYNTHETIC_SECRET','return 123;',1,?)").bind(ORG,app.id,at).run();
 await env.DB.prepare("INSERT INTO hx_app_actions(org_id,app_id,name,version,draft,published,updated_at) VALUES(?,?,'draft_only',1,'DRAFT_ONLY_SYNTHETIC_SECRET',NULL,?)").bind(ORG,app.id,at).run();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9101','mine',1,'https://api.github.com/repos/allowed/project/issues','GET','OWN_SYNTHETIC_TOKEN',0)").bind(ORG,app.id).run();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9102','other',1,'https://api.github.com/repos/other/PRIVATE_ENDPOINT/issues','GET','OTHER_SYNTHETIC_TOKEN',1)").bind(ORG,app.id).run();
 await env.DB.prepare("INSERT INTO hx_gateways(id,org_id,name,token_hash,created_by,created_at) VALUES('test_gateway',?,'Test node','GATEWAY_SYNTHETIC_HASH','9101',1)").bind(ORG).run();
 let prompt='';const mocked=vi.fn(async(_url,init)=>{prompt=init.body;return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({html:'<p>Tracker</p>'})}}],usage:{prompt_tokens:1,completion_tokens:1}}),{headers:{'content-type':'application/json'}})});
 vi.stubGlobal('fetch',mocked);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/custom`,{method:'POST',headers:headers(toru),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Create a tracker'})}),{...env,OPENAI_API_KEY:'sk-test'});
  expect(response.status).toBe(200);expect(mocked).toHaveBeenCalledTimes(1);
  expect(prompt).toContain('return 123;');expect(prompt).toContain('repos/allowed/project/issues');expect(prompt).toContain('Test node');
  for(const secret of ['DRAFT_SYNTHETIC_SECRET','DRAFT_ONLY_SYNTHETIC_SECRET','OWN_SYNTHETIC_TOKEN','OTHER_SYNTHETIC_TOKEN','PRIVATE_ENDPOINT','GATEWAY_SYNTHETIC_HASH'])expect(prompt).not.toContain(secret);
 } finally {vi.unstubAllGlobals()}
});

test('a non-admin app owner can generate custom code with their own capabilities',async()=>{
 const {app}=await (await send('POST','/apps',mika,{orgId:ORG,template:'crm'})).json();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9102','mine',1,'https://api.github.com/repos/mika/allowed/issues','GET','MIKA_SECRET',1)").bind(ORG,app.id).run();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9101','other',1,'https://api.github.com/repos/toru/PRIVATE_OWNER/issues','GET','TORU_SECRET',1)").bind(ORG,app.id).run();
 let prompt='';const mocked=vi.fn(async(_url,init)=>{prompt=init.body;return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({html:'<p>Tracker</p>'})}}],usage:{prompt_tokens:1,completion_tokens:1}}),{headers:{'content-type':'application/json'}})});
 vi.stubGlobal('fetch',mocked);
 try {
  const response=await worker.fetch(new Request(`https://example.com/apps/${app.id}/custom`,{method:'POST',headers:headers(mika),body:JSON.stringify({orgId:ORG,action:'generate',prompt:'Create a tracker'})}),{...env,OPENAI_API_KEY:'sk-test'});
  expect(response.status).toBe(200);expect(mocked).toHaveBeenCalledTimes(1);
  expect(prompt).toContain('repos/mika/allowed/issues');
  for(const secret of ['MIKA_SECRET','TORU_SECRET','PRIVATE_OWNER'])expect(prompt).not.toContain(secret);
 } finally {vi.unstubAllGlobals()}
});

test('capability fence detects changed action and gateway timestamps but not identical recreated values',async()=>{
 const {mayGenerateFromSchema}=await import('../src/harness/generationAccess.js');
 const {getTable}=await import('../src/harness/tables.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 const at='2026-01-01T00:00:00Z';
 const insertAction=(updatedAt=at)=>env.DB.prepare("INSERT INTO hx_app_actions(org_id,app_id,name,version,draft,published,published_version,updated_at) VALUES(?,?,'calc',1,'return 1;','return 1;',1,?)").bind(ORG,app.id,updatedAt).run();
 const insertConnection=token=>env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9101','api',1,'https://api.github.com/repos/a/b/issues','GET',?,1)").bind(ORG,app.id,token).run();
 const insertGateway=at=>env.DB.prepare("INSERT INTO hx_gateways(id,org_id,name,token_hash,created_by,created_at) VALUES('g1',?,'Node',?,'9101',?)").bind(ORG,`hash-${at}`,at).run();
 await insertAction();await insertConnection('secret-one');await insertGateway(1);
 const table=await getTable(env.DB,ORG,app.tableId),entities=[{key:'primary',table}];
 const capabilities={actions:[{name:'calc',code:'return 1;',version:1,publishedVersion:1,updatedAt:at}],connections:[{name:'api',endpoint:'https://api.github.com/repos/a/b/issues',method:'GET',enabled:1,version:1}],gateways:[{id:'g1',name:'Node',createdAt:1}]};
 const check=()=>mayGenerateFromSchema(env.DB,ORG,app.id,'9101',entities,[table],null,[],capabilities);
 expect(await check()).toBe(true);
 await env.DB.prepare("DELETE FROM hx_app_actions WHERE org_id=? AND app_id=? AND name='calc'").bind(ORG,app.id).run();await insertAction('2026-02-01T00:00:00Z');
 expect(await check()).toBe(false);
 await env.DB.prepare("DELETE FROM hx_app_actions WHERE org_id=? AND app_id=? AND name='calc'").bind(ORG,app.id).run();await insertAction();
 expect(await check()).toBe(true);
 await env.DB.prepare("DELETE FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='api'").bind(ORG,app.id).run();await insertConnection('secret-two');
 expect(await check()).toBe(true);
 await env.DB.prepare("DELETE FROM hx_gateways WHERE id='g1' AND org_id=?").bind(ORG).run();await insertGateway(2);
 expect(await check()).toBe(false);
 await env.DB.prepare("DELETE FROM hx_gateways WHERE id='g1' AND org_id=?").bind(ORG).run();await insertGateway(1);
 expect(await check()).toBe(true);
});

test('custom publish refuses a saved source that the preview cannot render',async()=>{
 const {MAX_PREVIEW_SOURCE}=await import('../src/harness/customApps.js');
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'tracker',sample:false})).json();
 const path=`/apps/${app.id}/custom`,oversized='x'.repeat(MAX_PREVIEW_SOURCE+1);
 expect((await send('POST',path,toru,{orgId:ORG,action:'draft',version:app.version,html:'<p>Live</p>'})).status).toBe(200);
 let current=(await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json()).app;
  const candidateId=await ensureCustomPreview(path,current.version,toru);
  expect((await send('POST',path,toru,{orgId:ORG,action:'publish',version:current.version,candidateId})).status).toBe(200);
 current=(await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json()).app;
 expect((await send('POST',path,toru,{orgId:ORG,action:'draft',version:current.version,html:oversized})).status).toBe(200);
 current=(await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json()).app;
 expect((await send('POST',path,toru,{orgId:ORG,action:'publish',version:current.version})).status).toBe(400);
 current=(await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json()).app;
 expect(current.definition.custom.draft).toBe(oversized);expect(current.definition.custom.published).toBe('<p>Live</p>');
 expect((await send('POST',path,toru,{orgId:ORG,action:'draft',version:current.version,html:'x'.repeat(MAX_PREVIEW_SOURCE)})).status).toBe(200);
 current=(await (await get(`/apps/${app.id}?orgId=${ORG}`,toru)).json()).app;
  const boundaryCandidate=await ensureCustomPreview(path,current.version,toru);
  expect((await send('POST',path,toru,{orgId:ORG,action:'publish',version:current.version,candidateId:boundaryCandidate})).status).toBe(200);
});

test('combined automation release rejects an oversized draft without changing the live release',async()=>{
 const f=await automationReleaseFixture();const {getApp}=await import('../src/harness/apps.js');const {saveCustomRelease,MAX_PREVIEW_SOURCE}=await import('../src/harness/customApps.js');
 let draft=await saveCustomRelease(env.DB,ORG,f.app,{action:'draft',version:f.app.version,html:'<p>Live</p>'},'9101');
 let current=await getApp(env.DB,ORG,f.app.id);let candidateId=await directCustomPreview(current);let published=await saveCustomRelease(env.DB,ORG,current,{action:'publish',version:current.version,candidateId},'9101');
 current=await getApp(env.DB,ORG,f.app.id);draft=await saveCustomRelease(env.DB,ORG,current,{action:'draft',version:current.version,html:'x'.repeat(MAX_PREVIEW_SOURCE+1)},'9101');
 let result=await f.release({action:'publish',requestId:'guard_long_source_01',version:draft.version,revision:1,includeSource:true});expect(result.status).toBe(400);
 current=await getApp(env.DB,ORG,f.app.id);expect(current.version).toBe(draft.version);expect(current.definition.custom.published).toBe('<p>Live</p>');expect(current.definition.custom.draft.length).toBe(MAX_PREVIEW_SOURCE+1);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_automation_releases WHERE org_id=?1 AND app_id=?2').bind(ORG,f.app.id).first()).toEqual({n:0});
 const alone=await f.release({action:'publish',requestId:'guard_autom_only_01',version:current.version,revision:1,includeSource:false});expect(alone.saved).toBe(true);
 current=await getApp(env.DB,ORG,f.app.id);expect(current.definition.custom.published).toBe('<p>Live</p>');
 draft=await saveCustomRelease(env.DB,ORG,current,{action:'draft',version:current.version,html:'x'.repeat(MAX_PREVIEW_SOURCE)},'9101');
 candidateId=await directCustomPreview(await getApp(env.DB,ORG,f.app.id));
 result=await f.release({action:'publish',requestId:'guard_boundary_src01',version:draft.version,revision:alone.revision,includeSource:true,candidateId});expect(result.saved).toBe(true);
 current=await getApp(env.DB,ORG,f.app.id);expect(current.definition.custom.published.length).toBe(MAX_PREVIEW_SOURCE);
});

test('anyone links publish only inline Custom Apps and exact revocation hides a read-only snapshot', async () => {
  const {app}=await (await send('POST','/apps',mika,{orgId:ORG,template:'tracker',sample:false})).json();
  const draftRes=await send('POST',`/apps/${app.id}/custom`,mika,{orgId:ORG,action:'draft',version:app.version,html:'<h1>Public read-only</h1>'});
  expect(draftRes.status).toBe(200);
  const draft=await draftRes.json();
  const candidateId=await ensureCustomPreview(`/apps/${app.id}/custom`,draft.version,mika);
  const publishRes=await send('POST',`/apps/${app.id}/custom`,mika,{orgId:ORG,action:'publish',version:draft.version,candidateId});
  expect(publishRes.status).toBe(200);
  const published=await publishRes.json();
  const create=await send('POST',`/apps/${app.id}/public-shares`,mika,{
    orgId:ORG,version:published.version,accessVersion:0,confirmDataExposure:true,expiresInDays:7
  });
  expect(create.status).toBe(201);
  const issued=await create.json();
  expect(issued.token).toMatch(/^app_[a-f0-9]{64}$/);
  const inventory=await (await get(`/apps/${app.id}/public-shares?orgId=${ORG}`,mika)).json();
  expect(inventory.shares[0]).not.toHaveProperty('token');
  const publicRead=await call(`/app-shares/${issued.token}`);
  expect(publicRead.status).toBe(200);
  expect(publicRead.headers.get('cache-control')).toContain('no-store');
  expect(await publicRead.json()).toMatchObject({app:{id:app.id,version:published.version},html:'<h1>Public read-only</h1>'});
  expect((await call(`/app-shares/${issued.token}`,{method:'POST'})).status).toBe(404);
  const revoked=await send('POST',`/apps/${app.id}/public-shares/${issued.share.id}/revoke`,mika,{orgId:ORG});
  expect(revoked.status).toBe(200);
  expect((await call(`/app-shares/${issued.token}`)).status).toBe(404);
});

test('Database Apps cannot receive an anyone link even with exposure confirmation', async () => {
  const {app}=await (await send('POST','/apps',mika,{orgId:ORG,template:'crm',sample:false})).json();
  const result=await send('POST',`/apps/${app.id}/public-shares`,mika,{
    orgId:ORG,version:app.version,accessVersion:0,confirmDataExposure:true,expiresInDays:7
  });
  expect(result.status).toBe(409);
  expect((await result.json()).message).toContain('published inline Custom App');
});

async function makeDirectAgentApp(agentProfile=null,agentOwnerLogin='toru') {
 const at=new Date().toISOString(),agentId='agent_conn_source',threadId='app-source-agent-thread',channel=`ag:${agentId}|toru`;
 await env.DB.prepare("INSERT INTO custom_agents(org_id,id,handle,name,instructions,scope,owner_login,created_at,updated_at) VALUES(?,?,'agent-conn','Connection Agent','','team',?,?,?)").bind(ORG,agentId,agentOwnerLogin,at,at).run();
 if(agentProfile)await env.DB.prepare("INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,updated_by,updated_at) VALUES(?,?,?,?,'9101',?)").bind(ORG,agentId,agentProfile.access,JSON.stringify(agentProfile.people),at).run();
 await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at,parent_id) VALUES(?,?,?,'toru','message','Build an app from this Agent thread',?,NULL)").bind(threadId,ORG,channel,at).run();
 const response=await send('POST','/apps',toru,{orgId:ORG,name:'Agent sourced app',tableName:'Agent sourced app',sourceThreadId:threadId,columns:[{name:'Title',type:'text'}]});
 expect(response.status,JSON.stringify(await response.clone().json())).toBe(201);
 const {app}=await response.json();
 await env.DB.prepare("UPDATE hx_app_access SET visibility='workspace',version=version+1 WHERE org_id=? AND app_id=?").bind(ORG,app.id).run();
 return {app,agentId};
}

test('App connection grant lists only metadata, decrypts as its owner, and revocation stops later calls',async()=>{
 const {app}=await makeDirectAgentApp();
 const {useSecretKey,isSealed}=await import('../src/secrets.js');
 const keyEnv={...env,DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const keyed=(method,path,token,body)=>worker.fetch(new Request(`https://example.com${path}`,{method,headers:headers(token),...(body?{body:JSON.stringify(body)}:{})}),keyEnv);
 useSecretKey(keyEnv);
 const fetch=vi.fn(async(_url,init)=>new Response(JSON.stringify({viewer:'authorized'}),{headers:{'content-type':'application/json'}}));
 vi.stubGlobal('fetch',fetch);
 try {
  const saved=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'repo_api',version:0,endpoint:'https://api.github.com/user',method:'GET',token:'OWNER_ONLY_SYNTHETIC_TOKEN'});
  expect(saved.status,JSON.stringify(await saved.clone().json())).toBe(200);
  const stored=await env.DB.prepare('SELECT token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by=\'9101\' AND name=\'repo_api\'').bind(ORG,app.id).first();
  expect(isSealed(stored.token)).toBe(true);
  const grant=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'grant',name:'repo_api'});
  expect(grant.status,JSON.stringify(await grant.clone().json())).toBe(200);
  const reauthorized=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'repo_api',version:1,endpoint:'https://api.github.com/user',method:'GET',token:'OWNER_ROTATED_SYNTHETIC_TOKEN'});
  expect(reauthorized.status,JSON.stringify(await reauthorized.clone().json())).toBe(200);
  const collision=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'save',name:'repo_api',version:0,endpoint:'https://api.github.com/user/repos',method:'GET'});
  expect(collision.status).toBe(409);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_app_connections WHERE org_id=? AND app_id=? AND name='repo_api'").bind(ORG,app.id).first()).toEqual({n:1});
  const listing=await keyed('GET',`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,mika);
  const listed=await listing.json();expect(listing.status).toBe(200);
  expect(listed.connections).toContainEqual(expect.objectContaining({name:'repo_api',version:2,owned:false,shared:true,ownerId:'9101',ownerName:'Toru',hasToken:1}));
  expect(JSON.stringify(listed)).not.toContain('OWNER_ONLY_SYNTHETIC_TOKEN');expect(JSON.stringify(listed)).not.toContain('OWNER_ROTATED_SYNTHETIC_TOKEN');
  const invoked=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'request',name:'repo_api',version:2});
  expect(invoked.status,JSON.stringify(await invoked.clone().json())).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][1].headers.authorization).toBe('Bearer OWNER_ROTATED_SYNTHETIC_TOKEN');
  expect(JSON.stringify(await invoked.json())).toContain('authorized');
  const revoked=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'revoke',name:'repo_api'});
  expect(revoked.status).toBe(200);
  const blocked=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'request',name:'repo_api',version:1});
  expect(blocked.status).toBe(404);expect(fetch).toHaveBeenCalledTimes(1);
 } finally {vi.unstubAllGlobals();useSecretKey({});}
});

test('workspace admins can review sanitized App connection grants and revoke only the exact grant',async()=>{
 const {app}=await makeDirectAgentApp();
 await env.DB.prepare("UPDATE hx_apps SET created_by='9102' WHERE org_id=? AND id=?").bind(ORG,app.id).run();
 await env.DB.prepare("UPDATE hx_app_access SET visibility='private' WHERE org_id=? AND app_id=?").bind(ORG,app.id).run();
 const {useSecretKey,isSealed}=await import('../src/secrets.js');
 const keyEnv={...env,DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const keyed=(method,path,token,body)=>worker.fetch(new Request(`https://example.com${path}`,{method,headers:headers(token),...(body?{body:JSON.stringify(body)}:{})}),keyEnv);
 useSecretKey(keyEnv);
 try {
 const saved=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'save',name:'mika_service',version:0,endpoint:'https://api.github.com/private-secret-path',method:'GET',token:'OWNER_TOKEN_MUST_NOT_APPEAR'});
 expect(saved.status,JSON.stringify(await saved.clone().json())).toBe(200);
 const granted=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'grant',name:'mika_service'});
 expect(granted.status,JSON.stringify(await granted.clone().json())).toBe(200);
 const {appConnectionGrantReview}=await import('../src/harness/appConnectionGrants.js');
 expect(await appConnectionGrantReview(env.DB,ORG,app.id,'9102')).toEqual({denied:true});
 const changedAt=new Date().toISOString();
 await env.DB.prepare(`INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,updated_by,updated_at)
   VALUES(?,?,'private','[]','9101',?) ON CONFLICT(org_id,agent_id) DO UPDATE SET access='private',people='[]',updated_by='9101',updated_at=excluded.updated_at`)
   .bind(ORG,'agent_conn_source',changedAt).run();
 const ordinary=await keyed('GET',`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}&review=1`,mika);
 expect(ordinary.status).toBe(403);
 const review=await keyed('GET',`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}&review=1`,toru);
 expect(review.status).toBe(200);
 const inventory=await review.json();
 expect(inventory.grants).toHaveLength(1);
 expect(inventory.grants[0]).toMatchObject({ownerId:'9102',name:'mika_service',grantedVersion:1,connectionActive:1,ownerHasSourceAccess:false});
 const privateAppData=await keyed('GET',`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,toru);
 expect(privateAppData.status).toBe(404);
 expect(JSON.stringify(inventory)).not.toContain('api.github.com');
 expect(JSON.stringify(inventory)).not.toContain('private-secret-path');
 expect(JSON.stringify(inventory)).not.toContain('OWNER_TOKEN_MUST_NOT_APPEAR');
 const stale=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'review_revoke',...inventory.grants[0],grantedAt:'stale'});
 expect(stale.status).toBe(409);
 expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_connection_grants WHERE org_id=? AND app_id=?').bind(ORG,app.id).first()).n).toBe(1);
 const revoked=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'review_revoke',...inventory.grants[0]});
 expect(revoked.status).toBe(200);
 expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_connection_grants WHERE org_id=? AND app_id=?').bind(ORG,app.id).first()).n).toBe(0);
 const stillOwnerConnection=await env.DB.prepare("SELECT enabled,token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9102' AND name='mika_service'").bind(ORG,app.id).first();
 expect(stillOwnerConnection.enabled).toBe(1);
 expect(isSealed(stillOwnerConnection.token)).toBe(true);
 const blocked=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'request',name:'mika_service'});
 expect(blocked.status).toBe(409);
 } finally {useSecretKey({});}
});

test('App Google OAuth refresh is single-flight, rotates tokens atomically, and never exposes credentials',async()=>{
 const {app}=await makeDirectAgentApp();
 const {useSecretKey,openField,sealField,aad}=await import('../src/secrets.js');
 const keyEnv={...env,DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const keyed=(method,path,token,body)=>worker.fetch(new Request(`https://example.com${path}`,{method,headers:headers(token),...(body?{body:JSON.stringify(body)}:{})}),keyEnv);
 useSecretKey(keyEnv);
 let releaseRefresh;const refreshStarted=new Promise(resolve=>{releaseRefresh=resolve;});
 const fetch=vi.fn(async(url,init)=>{
  if(String(url)==='https://oauth2.googleapis.com/token'){
   await refreshStarted;
   return new Response(JSON.stringify({access_token:'ROTATED_ACCESS_SECRET',refresh_token:'ROTATED_REFRESH_SECRET',expires_in:3600}),{headers:{'content-type':'application/json'}});
  }
  return new Response(JSON.stringify({ok:true}),{headers:{'content-type':'application/json'}});
 });
 vi.stubGlobal('fetch',fetch);
 try {
  const saved=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'google_api',version:0,endpoint:'https://www.googleapis.com/drive/v3/files',method:'GET',authMode:'oauth',clientId:'1234567890-abcdefgh.apps.googleusercontent.com',clientSecret:'CLIENT_SECRET_NEVER_EXPOSE',scope:'https://www.googleapis.com/auth/drive.readonly'});
  expect(saved.status,JSON.stringify(await saved.clone().json())).toBe(200);
  const row=await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='google_api'").bind(ORG,app.id).first();
  const ctx=aad.appConnectionOAuthClient(ORG,app.id,'9101','google_api');
  const config=JSON.parse(await openField(row.token,ctx));
  const expired=await sealField(JSON.stringify({...config,accessToken:'OLD_ACCESS_SECRET',refreshToken:'OLD_REFRESH_SECRET',expiresAt:Date.now()-1000}),ctx,ORG);
  await env.DB.prepare("UPDATE hx_app_connections SET token=? WHERE org_id=? AND app_id=? AND created_by='9101' AND name='google_api'").bind(expired,ORG,app.id).run();
  const pending=[1,2].map(()=>keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'request',name:'google_api',version:1}));
  await new Promise(resolve=>setTimeout(resolve,80));releaseRefresh();
  const responses=await Promise.all(pending);
  for(const response of responses)expect(response.status,JSON.stringify(await response.clone().json())).toBe(200);
  expect(fetch.mock.calls.filter(([url])=>String(url)==='https://oauth2.googleapis.com/token')).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url])=>String(url)==='https://www.googleapis.com/drive/v3/files')).toHaveLength(2);
  expect(fetch.mock.calls.filter(([url])=>String(url)==='https://www.googleapis.com/drive/v3/files').every(([,init])=>init.headers.authorization==='Bearer ROTATED_ACCESS_SECRET')).toBe(true);
  const rotated=await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='google_api'").bind(ORG,app.id).first();
  const after=JSON.parse(await openField(rotated.token,ctx));
  expect(after.refreshToken).toBe('ROTATED_REFRESH_SECRET');expect(after.accessToken).toBe('ROTATED_ACCESS_SECRET');
  const listed=await keyed('GET',`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,toru);
  const serialized=JSON.stringify(await listed.json());
  for(const secret of ['CLIENT_SECRET_NEVER_EXPOSE','OLD_ACCESS_SECRET','OLD_REFRESH_SECRET','ROTATED_ACCESS_SECRET','ROTATED_REFRESH_SECRET'])expect(serialized).not.toContain(secret);
 } finally {vi.unstubAllGlobals();useSecretKey({});}
});

test('Google OAuth authorization uses fixed endpoints and stores callback tokens only in encrypted connection state',async()=>{
 const {app}=await makeDirectAgentApp();
 const {useSecretKey,openField,aad,isSealed}=await import('../src/secrets.js');
 const keyEnv={...env,APP_WEB_URL:'https://example.com',DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const keyed=(method,path,token,body)=>worker.fetch(new Request(`https://example.com${path}`,{method,headers:headers(token),...(body?{body:JSON.stringify(body)}:{})}),keyEnv);
 useSecretKey(keyEnv);
 const fetch=vi.fn(async(url,init)=>new Response(JSON.stringify({access_token:'AUTH_CALLBACK_ACCESS',refresh_token:'AUTH_CALLBACK_REFRESH',expires_in:3600}),{headers:{'content-type':'application/json'}}));vi.stubGlobal('fetch',fetch);
 try{
  const saved=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'google_api',version:0,endpoint:'https://www.googleapis.com/drive/v3/files',method:'GET',authMode:'oauth',clientId:'1234567890-abcdefgh.apps.googleusercontent.com',clientSecret:'CALLBACK_CLIENT_SECRET',scope:'https://www.googleapis.com/auth/drive.readonly'});expect(saved.status).toBe(200);
  const start=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'oauth_start',name:'google_api'});expect(start.status).toBe(200);
  const {authorizeUrl}=await start.json();const auth=new URL(authorizeUrl);
  expect(auth.origin).toBe('https://accounts.google.com');expect(auth.searchParams.get('redirect_uri')).toBe('https://example.com/apps/oauth/callback');
  expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
  const callback=await worker.fetch(new Request(`https://example.com/apps/oauth/callback?state=${encodeURIComponent(auth.searchParams.get('state'))}&code=callback-code`),keyEnv);
  expect(callback.status).toBe(200);expect(callback.headers.get('cache-control')).toBe('no-store');
  expect(fetch).toHaveBeenCalledTimes(1);expect(String(fetch.mock.calls[0][0])).toBe('https://oauth2.googleapis.com/token');expect(fetch.mock.calls[0][1].redirect).toBe('manual');
  const row=await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='google_api'").bind(ORG,app.id).first();expect(isSealed(row.token)).toBe(true);
  const config=JSON.parse(await openField(row.token,aad.appConnectionOAuthClient(ORG,app.id,'9101','google_api')));
  expect(config.accessToken).toBe('AUTH_CALLBACK_ACCESS');expect(config.refreshToken).toBe('AUTH_CALLBACK_REFRESH');
  const listing=await keyed('GET',`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,toru);const serialized=JSON.stringify(await listing.json());
  for(const secret of ['CALLBACK_CLIENT_SECRET','AUTH_CALLBACK_ACCESS','AUTH_CALLBACK_REFRESH'])expect(serialized).not.toContain(secret);
 }finally{vi.unstubAllGlobals();useSecretKey({});}
});

test('Google OAuth callback refuses to persist tokens after App edit permission is revoked',async()=>{
 const {app}=await (await send('POST','/apps',mika,{orgId:ORG,template:'crm',sample:false})).json();
 await env.DB.prepare("UPDATE memberships SET role='member' WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).run();
 const shared=await send('PUT',`/apps/${app.id}/access`,mika,{orgId:ORG,visibility:'workspace',version:0,people:[{userId:'9101',permission:'edit'}]});
 expect(shared.status,JSON.stringify(await shared.clone().json())).toBe(200);
 const {useSecretKey,isSealed}=await import('../src/secrets.js');
 const keyEnv={...env,APP_WEB_URL:'https://example.com',DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const keyed=(method,path,token,body)=>worker.fetch(new Request(`https://example.com${path}`,{method,headers:headers(token),...(body?{body:JSON.stringify(body)}:{})}),keyEnv);
 useSecretKey(keyEnv);
 const fetch=vi.fn(async()=>new Response(JSON.stringify({access_token:'MUST_NOT_BE_STORED',refresh_token:'MUST_NOT_BE_STORED_REFRESH',expires_in:3600}),{headers:{'content-type':'application/json'}}));vi.stubGlobal('fetch',fetch);
 try{
  const saved=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'google_api',version:0,endpoint:'https://www.googleapis.com/drive/v3/files',method:'GET',authMode:'oauth',clientId:'1234567890-abcdefgh.apps.googleusercontent.com',clientSecret:'REVOKED_EDITOR_SECRET',scope:'https://www.googleapis.com/auth/drive.readonly'});
  expect(saved.status).toBe(200);
  const start=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'oauth_start',name:'google_api'});expect(start.status).toBe(200);
  const {authorizeUrl}=await start.json();const auth=new URL(authorizeUrl);
  const before=await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='google_api'").bind(ORG,app.id).first();
  const revoked=await send('PUT',`/apps/${app.id}/access`,mika,{orgId:ORG,visibility:'workspace',version:1,people:[{userId:'9101',permission:'view'}]});expect(revoked.status).toBe(200);
  const callback=await worker.fetch(new Request(`https://example.com/apps/oauth/callback?state=${encodeURIComponent(auth.searchParams.get('state'))}&code=callback-code`),keyEnv);
  expect(callback.status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  const after=await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='google_api'").bind(ORG,app.id).first();
  expect(isSealed(after.token)).toBe(true);expect(after.token).toBe(before.token);
 }finally{vi.unstubAllGlobals();useSecretKey({});}
});

test('Google OAuth state is fenced to the membership that started it and cleared on departure',async()=>{
 const {app}=await makeDirectAgentApp(null,'mika');
 const {useSecretKey}=await import('../src/secrets.js');
 const {upsertMembership}=await import('../src/db.js');
 const {memberRef,removeMember}=await import('../src/team.js');
 const keyEnv={...env,APP_WEB_URL:'https://example.com',DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const keyed=(method,path,token,body)=>worker.fetch(new Request(`https://example.com${path}`,{method,headers:headers(token),...(body?{body:JSON.stringify(body)}:{})}),keyEnv);
 useSecretKey(keyEnv);
 const fetch=vi.fn(async()=>new Response(JSON.stringify({access_token:'STALE_OAUTH_ACCESS',refresh_token:'STALE_OAUTH_REFRESH',expires_in:3600}),{headers:{'content-type':'application/json'}}));
 vi.stubGlobal('fetch',fetch);
 try{
  const saved=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'google_api',version:0,endpoint:'https://www.googleapis.com/drive/v3/files',method:'GET',authMode:'oauth',clientId:'1234567890-abcdefgh.apps.googleusercontent.com',clientSecret:'MEMBERSHIP_CLIENT_SECRET',scope:'https://www.googleapis.com/auth/drive.readonly'});
  expect(saved.status).toBe(200);
  const start=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'oauth_start',name:'google_api'});expect(start.status).toBe(200);
  const {authorizeUrl}=await start.json(),auth=new URL(authorizeUrl);
  const old=await env.DB.prepare("SELECT created_at FROM memberships WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).first();
  await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).run();
  await upsertMembership(env.DB,ORG,'9101','admin');
  const fresh=await env.DB.prepare("SELECT created_at FROM memberships WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).first();
  expect(fresh.created_at).not.toBe(old.created_at);
  const before=await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=?1 AND app_id=?2 AND created_by='9101' AND name='google_api'").bind(ORG,app.id).first();
  const callback=await worker.fetch(new Request(`https://example.com/apps/oauth/callback?state=${encodeURIComponent(auth.searchParams.get('state'))}&code=callback-code`),keyEnv);
  expect(callback.status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  expect((await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=?1 AND app_id=?2 AND created_by='9101' AND name='google_api'").bind(ORG,app.id).first()).token).toBe(before.token);

  const second=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'oauth_start',name:'google_api'});expect(second.status).toBe(200);
  const {authorizeUrl:secondUrl}=await second.json(),secondAuth=new URL(secondUrl);
  await env.DB.prepare("UPDATE memberships SET role='owner' WHERE org_id=?1 AND user_github_id='9102'").bind(ORG).run();
  await env.DB.prepare("UPDATE memberships SET role='admin' WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).run();
  const removed=await removeMember(keyEnv,{orgId:ORG,actorId:'9102',ref:await memberRef(ORG,'9101')});
  expect(removed).toMatchObject({ok:true,removed:'9101'});
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_app_connection_oauth_states WHERE org_id=?1 AND owner_id='9101'").bind(ORG).first()).toEqual({n:0});
  await upsertMembership(env.DB,ORG,'9101','admin');
  const departedCallback=await worker.fetch(new Request(`https://example.com/apps/oauth/callback?state=${encodeURIComponent(secondAuth.searchParams.get('state'))}&code=callback-code`),keyEnv);
  expect(departedCallback.status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
 }finally{vi.unstubAllGlobals();useSecretKey({});}
});

test('failed Google OAuth refresh marks reauthorization required and never starts an external write',async()=>{
 const {app}=await makeDirectAgentApp();
 const {useSecretKey,openField,sealField,aad}=await import('../src/secrets.js');
 const keyEnv={...env,DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const keyed=(method,path,token,body)=>worker.fetch(new Request(`https://example.com${path}`,{method,headers:headers(token),...(body?{body:JSON.stringify(body)}:{})}),keyEnv);
 useSecretKey(keyEnv);
 const fetch=vi.fn(async()=>new Response(JSON.stringify({error:'invalid_grant'}),{status:400,headers:{'content-type':'application/json'}}));vi.stubGlobal('fetch',fetch);
 try{
  const saved=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'google_api',version:0,endpoint:'https://www.googleapis.com/drive/v3/files',method:'POST',authMode:'oauth',clientId:'1234567890-abcdefgh.apps.googleusercontent.com',clientSecret:'FAILURE_SECRET',scope:'https://www.googleapis.com/auth/drive.file'});
  expect(saved.status).toBe(200);
  const ctx=aad.appConnectionOAuthClient(ORG,app.id,'9101','google_api');
  const old=(await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='google_api'").bind(ORG,app.id).first()).token;
  const credential=JSON.parse(await openField(old,ctx));
  const expired=await sealField(JSON.stringify({...credential,accessToken:'EXPIRED_ACCESS',refreshToken:'OLD_REFRESH',expiresAt:Date.now()-1}),ctx,ORG);
  await env.DB.prepare("UPDATE hx_app_connections SET token=? WHERE org_id=? AND app_id=? AND created_by='9101' AND name='google_api'").bind(expired,ORG,app.id).run();
  const response=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'request',name:'google_api',version:1,body:{name:'no-write'},requestId:'oauth-failed-write'});
  expect(response.status).toBe(409);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_app_connection_requests WHERE org_id=? AND app_id=? AND request_id='oauth-failed-write'").bind(ORG,app.id).first()).n).toBe(0);
  const latest=(await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='google_api'").bind(ORG,app.id).first()).token;
  expect(JSON.parse(await openField(latest,ctx)).requiresReauthorization).toBe(true);
 }finally{vi.unstubAllGlobals();useSecretKey({});}
});

test('revoking an App connection grant during OAuth refresh discards the token result before API invocation',async()=>{
 const {app}=await makeDirectAgentApp();
 const {useSecretKey,openField,sealField,aad}=await import('../src/secrets.js');
 const keyEnv={...env,DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const keyed=(method,path,token,body)=>worker.fetch(new Request(`https://example.com${path}`,{method,headers:headers(token),...(body?{body:JSON.stringify(body)}:{})}),keyEnv);
 useSecretKey(keyEnv);
 let continueRefresh,started;const startedPromise=new Promise(resolve=>{started=resolve;}),continuePromise=new Promise(resolve=>{continueRefresh=resolve;});
 const fetch=vi.fn(async url=>{if(String(url)==='https://oauth2.googleapis.com/token'){started();await continuePromise;return new Response(JSON.stringify({access_token:'SHOULD_BE_DISCARDED',refresh_token:'SHOULD_BE_DISCARDED_REFRESH',expires_in:3600}),{headers:{'content-type':'application/json'}});}return new Response('{}',{headers:{'content-type':'application/json'}});});vi.stubGlobal('fetch',fetch);
 try{
  const saved=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'shared_google',version:0,endpoint:'https://www.googleapis.com/drive/v3/files',method:'GET',authMode:'oauth',clientId:'1234567890-abcdefgh.apps.googleusercontent.com',clientSecret:'SHARED_FAILURE_SECRET',scope:'https://www.googleapis.com/auth/drive.readonly'});expect(saved.status).toBe(200);
  const ctx=aad.appConnectionOAuthClient(ORG,app.id,'9101','shared_google');
  const token=(await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='shared_google'").bind(ORG,app.id).first()).token;
  const config=JSON.parse(await openField(token,ctx));const expired=await sealField(JSON.stringify({...config,accessToken:'OLD_ACCESS',refreshToken:'OLD_REFRESH',expiresAt:Date.now()-1}),ctx,ORG);
  await env.DB.prepare("UPDATE hx_app_connections SET token=? WHERE org_id=? AND app_id=? AND created_by='9101' AND name='shared_google'").bind(expired,ORG,app.id).run();
  const grant=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'grant',name:'shared_google'});expect(grant.status).toBe(200);
  const pending=keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'request',name:'shared_google',version:1});
  await startedPromise;
  const revoked=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'revoke',name:'shared_google'});expect(revoked.status).toBe(200);
  continueRefresh();const response=await pending;
  expect(response.status).toBe(409);
  expect(fetch.mock.calls.filter(([url])=>String(url)==='https://www.googleapis.com/drive/v3/files')).toHaveLength(0);
  const current=(await env.DB.prepare("SELECT token FROM hx_app_connections WHERE org_id=? AND app_id=? AND created_by='9101' AND name='shared_google'").bind(ORG,app.id).first()).token;
  expect(JSON.parse(await openField(current,ctx)).accessToken).not.toBe('SHOULD_BE_DISCARDED');
 }finally{vi.unstubAllGlobals();useSecretKey({});}
});

test('a different current Agent member can explicitly grant their own App connection',async()=>{
 const {app}=await makeDirectAgentApp({access:'people',people:['toru','mika']});
 const {useSecretKey}=await import('../src/secrets.js');
 const keyEnv={...env,DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const keyed=(method,path,token,body)=>worker.fetch(new Request(`https://example.com${path}`,{method,headers:headers(token),...(body?{body:JSON.stringify(body)}:{})}),keyEnv);
 useSecretKey(keyEnv);
 const fetch=vi.fn(async()=>new Response(JSON.stringify({viewer:'authorized'}),{headers:{'content-type':'application/json'}}));
 vi.stubGlobal('fetch',fetch);
 try {
  const save=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'save',name:'mika_api',version:0,endpoint:'https://api.github.com/user',method:'GET',token:'MIKA_OWNED_SYNTHETIC_TOKEN'});
  expect(save.status,JSON.stringify(await save.clone().json())).toBe(200);
  const listed=await(await keyed('GET',`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,mika)).json();
  expect(listed.connections).toContainEqual(expect.objectContaining({name:'mika_api',owned:true,canShare:true,sourceAgentName:'Connection Agent'}));
  const grant=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'grant',name:'mika_api'});
  expect(grant.status,JSON.stringify(await grant.clone().json())).toBe(200);
  const invoke=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'request',name:'mika_api',version:1});
  expect(invoke.status,JSON.stringify(await invoke.clone().json())).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][1].headers.authorization).toBe('Bearer MIKA_OWNED_SYNTHETIC_TOKEN');
  expect(JSON.stringify(listed)).not.toContain('MIKA_OWNED_SYNTHETIC_TOKEN');
 } finally {vi.unstubAllGlobals();useSecretKey({});}
});

test('an App can explicitly share and invoke only a source Agent read-only Remote MCP tool', async()=>{
 const {app,agentId}=await makeDirectAgentApp({access:'people',people:['toru','mika']});
 await env.DB.prepare("UPDATE hx_agent_profiles SET access='private',people='[]' WHERE org_id=?1 AND agent_id=?2").bind(ORG,agentId).run();
 egressTestEnv={...env,DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const gatewayResponse=await send('POST','/gateways',toru,{orgId:ORG,name:'App MCP test Gateway'});
 const registeredGateway=await gatewayResponse.json();
 egressGatewayToken=registeredGateway.token;
 await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${egressGatewayToken}`,'content-type':'application/json'},body:'{}'}),egressTestEnv);
 const serverId='app_remote_mcp_readonly';
 const at=new Date().toISOString();
 await env.DB.prepare(`INSERT INTO hx_remote_mcp_servers
   (id,org_id,name,endpoint,auth_mode,tools_json,allowed_tools,created_by,created_at,updated_at,egress_gateway_id)
   VALUES(?1,?2,'Knowledge MCP','https://mcp.example.com/mcp','headers',?3,'["lookup"]','9101',?4,?4,?5)`)
   .bind(serverId,ORG,JSON.stringify([{name:'lookup',title:'Look up knowledge',description:'Search approved company knowledge.',inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query']},annotations:{readOnlyHint:true,destructiveHint:false}}]),at,registeredGateway.gateway.id).run();
 const listed=await get(`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,toru);
 expect(listed.status).toBe(200);
 const payload=await listed.json();
 expect(payload.remoteMcp.tools).toContainEqual(expect.objectContaining({serverId,toolName:'lookup',granted:false,canGrant:true}));
 expect(JSON.stringify(payload)).not.toContain('https://mcp.example.com');
 expect(JSON.stringify(payload)).not.toContain('auth_headers');
 const grant=await send('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'remote_mcp_grant',serverId,toolName:'lookup'});
 expect(grant.status,JSON.stringify(await grant.clone().json())).toBe(200);
 const approved=await get(`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,toru);
 expect((await approved.json()).remoteMcp.tools).toContainEqual(expect.objectContaining({serverId,toolName:'lookup',granted:true,grantedByYou:true}));
 const mikaBeforeGrant=await get(`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,mika);
 expect((await mikaBeforeGrant.json()).remoteMcp.tools).toContainEqual(expect.objectContaining({serverId,toolName:'lookup',granted:false,canGrant:true}));
 const mikaGrant=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'remote_mcp_grant',serverId,toolName:'lookup'});
 expect(mikaGrant.status,JSON.stringify(await mikaGrant.clone().json())).toBe(200);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_remote_mcp_viewer_grants WHERE org_id=?1 AND app_id=?2 AND server_id=?3 AND tool_name=?4').bind(ORG,app.id,serverId,'lookup').first()).toEqual({n:2});
 let replaceGrantDuringCall=false;
 const fetch=vi.fn(async(_url,init)=>{
   const rpc=JSON.parse(init.body);
   if(rpc.method==='notifications/initialized')return new Response(null,{status:202});
   if(rpc.method==='tools/call'&&replaceGrantDuringCall){
     replaceGrantDuringCall=false;
     await env.DB.prepare(`UPDATE hx_app_remote_mcp_viewer_grants SET grant_id='regranted-during-call'
       WHERE org_id=?1 AND app_id=?2 AND user_github_id='9102' AND server_id=?3 AND tool_name=?4`).bind(ORG,app.id,serverId,'lookup').run();
   }
   const result=rpc.method==='initialize'?{protocolVersion:'2025-06-18'}:{content:[{type:'text',text:'approved knowledge result'}]};
   return new Response(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result}),{headers:{'content-type':'application/json','mcp-session-id':'app-session'}});
 });
 vi.stubGlobal('fetch',fetch);
 startRemoteMcpGateway();
 try {
   const invoked=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'remote_mcp_request',serverId,toolName:'lookup',args:{query:'release policy'}});
   expect(invoked.status,JSON.stringify(await invoked.clone().json())).toBe(200);
   expect(await invoked.json()).toMatchObject({data:{content:[{text:'approved knowledge result'}]}});
   expect(fetch).toHaveBeenCalledTimes(3);
   replaceGrantDuringCall=true;
   const replaced=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'remote_mcp_request',serverId,toolName:'lookup',args:{query:'access changed during call'}});
   expect(replaced.status).toBe(403);
   expect(JSON.stringify(await replaced.json())).toContain('access changed during execution');
   expect(fetch).toHaveBeenCalledTimes(6);
   const revoke=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'remote_mcp_revoke',serverId,toolName:'lookup'});
   expect(revoke.status).toBe(200);
   const blocked=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'remote_mcp_request',serverId,toolName:'lookup',args:{query:'secret'}});
   expect(blocked.status).toBe(403);
   expect(fetch).toHaveBeenCalledTimes(6);
 } finally {stopRemoteMcpGateway();vi.unstubAllGlobals();}
});

test('a member without current source-Agent access cannot grant their own App connection',async()=>{
 const {app,agentId}=await makeDirectAgentApp({access:'people',people:['toru']});
 const save=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'save',name:'mika_api',version:0,endpoint:'https://api.github.com/user',method:'GET'});
 expect(save.status).toBe(200);
 const listed=await(await get(`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,mika)).json();
 expect(listed.connections).toContainEqual(expect.objectContaining({name:'mika_api',owned:true,canShare:false}));
 const grant=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'grant',name:'mika_api'});
 expect(grant.status).toBe(403);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_connection_grants WHERE org_id=? AND app_id=?').bind(ORG,app.id).first()).toEqual({n:0});
 await env.DB.prepare("UPDATE hx_agent_profiles SET people='[\"mika\"]' WHERE org_id=? AND agent_id=?").bind(ORG,agentId).run();
 const stillPrivate=(await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'grant',name:'mika_api'}));
 expect(stillPrivate.status).toBe(200);
});

test('shared connection rechecks App and both source-Agent ACLs and discards a revoked in-flight result',async()=>{
 const {app,agentId}=await makeDirectAgentApp({access:'people',people:['toru','mika']},'mika');
 const {useSecretKey}=await import('../src/secrets.js');
 const keyEnv={...env,DATA_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const keyed=(method,path,token,body)=>worker.fetch(new Request(`https://example.com${path}`,{method,headers:headers(token),...(body?{body:JSON.stringify(body)}:{})}),keyEnv);
 useSecretKey(keyEnv);
 const save=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'repo_api',version:0,endpoint:'https://api.github.com/user',method:'GET',token:'IN_FLIGHT_OWNER_TOKEN'});
 expect(save.status).toBe(200);
 const grant=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'grant',name:'repo_api'});
 expect(grant.status).toBe(200);
 const reauthorized=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'repo_api',version:1,endpoint:'https://api.github.com/user',method:'GET',token:'IN_FLIGHT_ROTATED_TOKEN'});
 expect(reauthorized.status).toBe(200);
 let fetchCalls=0;
 const fetch=vi.fn(async()=>{fetchCalls++;await env.DB.prepare("UPDATE hx_agent_profiles SET people='[\"mika\"]' WHERE org_id=? AND agent_id=?").bind(ORG,agentId).run();return new Response(JSON.stringify({private:'should be discarded'}),{headers:{'content-type':'application/json'}})});
 vi.stubGlobal('fetch',fetch);
 try {
  const invoked=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'request',name:'repo_api',version:2});
  expect(fetchCalls).toBe(1);expect(invoked.status).toBe(403);
  expect(JSON.stringify(await invoked.json())).not.toContain('should be discarded');
  await env.DB.prepare("UPDATE hx_agent_profiles SET people='[\"toru\",\"mika\"]' WHERE org_id=? AND agent_id=?").bind(ORG,agentId).run();
  await env.DB.prepare("UPDATE hx_app_access SET visibility='private',version=version+1 WHERE org_id=? AND app_id=?").bind(ORG,app.id).run();
  const appDenied=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'request',name:'repo_api',version:2});
  expect(appDenied.status).toBe(404);expect(fetchCalls).toBe(1);
  await env.DB.prepare("UPDATE hx_app_access SET visibility='workspace',version=version+1 WHERE org_id=? AND app_id=?").bind(ORG,app.id).run();
  const changedEndpoint=await keyed('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'save',name:'repo_api',version:2,endpoint:'https://api.github.com/user/repos',method:'GET',token:'AFTER_ENDPOINT_CHANGE_TOKEN'});
  expect(changedEndpoint.status).toBe(200);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_connection_grants WHERE org_id=? AND app_id=?').bind(ORG,app.id).first()).toEqual({n:0});
  const blocked=await keyed('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'request',name:'repo_api',version:3});
  expect(blocked.status).toBe(404);expect(fetchCalls).toBe(1);
 } finally {vi.unstubAllGlobals();useSecretKey({});}
});

test('an App write whose grant is revoked and regranted in flight is unknown and cannot be replayed',async()=>{
 const {app}=await makeDirectAgentApp();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9101','repo_api',1,'https://api.github.com/repos/owner/repo/issues','POST',NULL,1)").bind(ORG,app.id).run();
 expect((await send('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'grant',name:'repo_api'})).status).toBe(200);
 const {invokeAppConnection,changeAppConnectionGrant}=await import('../src/harness/appConnectionGrants.js');
 let externalCalls=0;
 vi.stubGlobal('fetch',vi.fn(async()=>{
  externalCalls++;
  expect(await changeAppConnectionGrant(env.DB,ORG,app.id,'9101',{action:'revoke',name:'repo_api'})).toMatchObject({revoked:true});
  expect(await changeAppConnectionGrant(env.DB,ORG,app.id,'9101',{action:'grant',name:'repo_api'})).toMatchObject({granted:true});
  return new Response(JSON.stringify({private:'provider error after revocation'}),{status:502,headers:{'content-type':'application/json'}});
 }));
 const request={name:'repo_api',version:1,requestId:'revoked-write-1',body:{title:'Release'}};
 try {
  const result=await invokeAppConnection({DB:env.DB},ORG,app.id,'9102',request);
  expect(result).toMatchObject({status:403});
  expect(result.error).toMatch(/check the external service before retrying/i);
  expect(result.error).not.toContain('provider error after revocation');
  expect((await env.DB.prepare("SELECT status FROM hx_app_connection_requests WHERE request_id='revoked-write-1'").first()).status).toBe('unknown');
  const replay=await invokeAppConnection({DB:env.DB},ORG,app.id,'9102',request);
  expect(replay.status).toBe(409);
  expect(replay.error).toMatch(/already attempted/i);
  expect(externalCalls).toBe(1);
 } finally {vi.unstubAllGlobals()}
});

test('a connection changed between grant read and insert cannot leave a dormant old-scope grant',async()=>{
 const {app}=await makeDirectAgentApp();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9101','repo_api',1,'https://api.github.com/user','GET',NULL,1)").bind(ORG,app.id).run();
 let raced=false;
 const racingDb=new Proxy(env.DB,{get(db,key){
  if(key!=='prepare')return typeof db[key]==='function'?db[key].bind(db):db[key];
  return sql=>{const statement=db.prepare(sql);if(!sql.startsWith('INSERT INTO hx_app_connection_grants'))return statement;
   return {bind(...args){const bound=statement.bind(...args);return {async run(){
    if(!raced){raced=true;await db.prepare("UPDATE hx_app_connections SET version=version+1,endpoint='https://api.github.com/user/repos' WHERE org_id=? AND app_id=? AND created_by='9101' AND name='repo_api'").bind(ORG,app.id).run()}
    return bound.run();
   }}}};
  };
 }});
 const {changeAppConnectionGrant}=await import('../src/harness/appConnectionGrants.js');
 const result=await changeAppConnectionGrant(racingDb,ORG,app.id,'9101',{action:'grant',name:'repo_api'});
 expect(raced).toBe(true);expect(result).toMatchObject({error:'Connection changed while sharing. Reload and try again.',status:409});
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_connection_grants WHERE org_id=? AND app_id=?').bind(ORG,app.id).first()).toEqual({n:0});
 await env.DB.prepare("UPDATE hx_app_connections SET version=version+1,endpoint='https://api.github.com/user' WHERE org_id=? AND app_id=? AND created_by='9101' AND name='repo_api'").bind(ORG,app.id).run();
 const {invokeAppConnection}=await import('../src/harness/appConnectionGrants.js');
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try {
  const denied=await invokeAppConnection({DB:env.DB},ORG,app.id,'9102',{name:'repo_api',version:3});
  expect(denied.status).toBe(404);expect(fetch).not.toHaveBeenCalled();
 } finally {vi.unstubAllGlobals()}
});

test('apps without a direct source Agent cannot grant an owner connection to visitors',async()=>{
 const {app}=await (await send('POST','/apps',toru,{orgId:ORG,template:'crm'})).json();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9101','repo_api',1,'https://api.github.com/user','GET',NULL,1)").bind(ORG,app.id).run();
 const denied=await send('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'grant',name:'repo_api'});
 expect(denied.status).toBe(403);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_connection_grants WHERE org_id=? AND app_id=?').bind(ORG,app.id).first()).toEqual({n:0});
});

test('a shared connection stops working after its owner leaves and rejoins the workspace',async()=>{
 const {app}=await makeDirectAgentApp();
 await env.DB.prepare("INSERT INTO hx_app_connections(org_id,app_id,created_by,name,version,endpoint,method,token,enabled) VALUES(?,?,'9101','repo_api',1,'https://api.github.com/user','GET',NULL,1)").bind(ORG,app.id).run();
 expect((await send('POST',`/apps/${app.id}/connections`,toru,{orgId:ORG,action:'grant',name:'repo_api'})).status).toBe(200);
 await env.DB.prepare("UPDATE memberships SET created_at='2030-01-01T00:00:00.000Z' WHERE org_id=? AND user_github_id='9101'").bind(ORG).run();
 const listed=await (await get(`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,mika)).json();
 expect(listed.connections).toEqual([]);
 const {invokeAppConnection}=await import('../src/harness/appConnectionGrants.js');
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try {
  const denied=await invokeAppConnection({DB:env.DB},ORG,app.id,'9102',{name:'repo_api',version:1});
  expect(denied.status).toBe(404);expect(fetch).not.toHaveBeenCalled();
 } finally {vi.unstubAllGlobals()}
});


async function customApprovalFixture() {
  const { app } = await (await send('POST','/apps',mika,{orgId:ORG,template:'tracker',sample:false})).json();
  const path=`/apps/${app.id}/custom`;
  const draft=await (await send('POST',path,mika,{orgId:ORG,action:'draft',version:app.version,html:'<h1>Release candidate</h1>'})).json();
  await send('POST',path,toru,{orgId:ORG,action:'policy',enabled:true});
  return {app:{...app,version:draft.version},path};
}
async function customDraftPreview(path, version, actor=mika, query={}) {
  const appId=path.split('/')[2], database=`/apps/${appId}/database`;
  const qs=new URLSearchParams({orgId:ORG,customPreview:'1',version:String(version),...query});
  let data=await(await get(`${database}?${qs}`,actor)).json();
  if(!data.fork){
    await send('POST',database,actor,{orgId:ORG,action:'custom_preview_fork',version});
    data=await(await get(`${database}?${qs}`,actor)).json();
  }
  return {database,data};
}
async function ensureCustomPreview(path, version, actor=mika) {
  const {data}=await customDraftPreview(path,version,actor);
  if(!data.fork)return undefined;
  const candidate=await(await send('POST',path,actor,{orgId:ORG,action:'preview_candidate',version,forkId:data.fork.id,revision:data.fork.revision})).json();
  return candidate.candidate?.id;
}
async function requestCustomApproval(path, version) {
  const candidateId=await ensureCustomPreview(path,version);
  return send('POST',path,mika,{orgId:ORG,action:'request_approval',version,candidateId});
}
async function approveCustomRelease(path, state, reviewer=toru, token=reviewer) {
  return send('POST',path,token,{orgId:ORG,action:'review',decision:'approve',approvalId:state.approval.id,version:state.draftVersion,sourceHash:state.sourceHash,candidateId:state.candidate?.id});
}

test('custom app version history exposes publish approval state and reviewer without leaking approval hashes', async()=>{
  const {app,path}=await customApprovalFixture();
  expect((await requestCustomApproval(path,app.version)).status).toBe(200);
  let history=(await(await get(`/apps/${app.id}/versions?orgId=${ORG}`,mika)).json()).versions;
  const pending=history.find(version=>version.version===app.version);
  expect(pending.approvals).toMatchObject([{kind:'inline',status:'pending',requestedBy:'9102',requestedByName:'Mika'}]);
  expect(JSON.stringify(pending)).not.toMatch(/sourceHash|candidateId/);
  let gate=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
  expect((await approveCustomRelease(path,gate)).status).toBe(200);
  history=(await(await get(`/apps/${app.id}/versions?orgId=${ORG}`,mika)).json()).versions;
  expect(history.find(version=>version.version===app.version).approvals).toMatchObject([
    {kind:'inline',status:'approved',requestedBy:'9102',reviewerId:'9101',reviewerName:'Toru'},
  ]);
  gate=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
  expect((await send('POST',path,mika,{orgId:ORG,action:'publish',version:app.version,candidateId:gate.candidate?.id})).status).toBe(200);
  history=(await(await get(`/apps/${app.id}/versions?orgId=${ORG}`,mika)).json()).versions;
  expect(history.find(version=>version.version===app.version).approvals).toMatchObject([{kind:'inline',status:'published'}]);
  expect(history[0]).toMatchObject({release:{status:'current',isReleaseVersion:true}});
});

test('restoring an older published custom app release creates a gated draft and preserves release history', async()=>{
  const {app,path}=await customApprovalFixture();
  const publishDraft=async version=>{
    expect((await requestCustomApproval(path,version)).status).toBe(200);
    let state=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
    expect((await approveCustomRelease(path,state)).status).toBe(200);
    state=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
    const response=await send('POST',path,mika,{orgId:ORG,action:'publish',version,candidateId:state.candidate?.id});
    expect(response.status,await response.clone().text()).toBe(200);
    return response.json();
  };
  const first=await publishDraft(app.version);
  const firstReleaseVersion=first.version;
  const secondDraft=await send('POST',path,mika,{orgId:ORG,action:'draft',version:first.version,html:'<h1>New release</h1>'});
  const second=await publishDraft((await secondDraft.json()).version);
  const currentRelease=(await(await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json()).app.definition.custom.published;
  expect(currentRelease).toBe('<h1>New release</h1>');
  const beforeRestore=(await(await get(`/apps/${app.id}/versions?orgId=${ORG}`,mika)).json()).versions;
  const restore=await send('POST',path,mika,{orgId:ORG,action:'restore_release',version:second.version,restoreVersion:firstReleaseVersion});
  expect(restore.status,await restore.clone().text()).toBe(200);
  const restored=await restore.json();
  const appAfterRestore=(await(await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json()).app;
  expect(appAfterRestore.version).toBe(restored.version);
  expect(appAfterRestore.definition.custom.draft).toBe('<h1>Release candidate</h1>');
  expect(appAfterRestore.definition.custom.published).toBe('<h1>New release</h1>');
  const gate=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
  expect(gate.approval?.status).not.toBe('approved');
  expect((await send('POST',path,mika,{orgId:ORG,action:'publish',version:restored.version,candidateId:gate.candidate?.id})).status).toBe(409);
  const afterRestore=(await(await get(`/apps/${app.id}/versions?orgId=${ORG}`,mika)).json()).versions;
  expect(afterRestore.map(v=>v.version)).toEqual([restored.version,...beforeRestore.map(v=>v.version)]);
  expect(afterRestore.find(v=>v.version===firstReleaseVersion).release.current).toBe(false);
});

test('custom app approval requires a distinct Owner or Admin and can only publish once', async()=>{
  const {app,path}=await customApprovalFixture();
  await env.DB.prepare("UPDATE memberships SET role='admin' WHERE org_id=?1 AND user_github_id='9102'").bind(ORG).run();
  const requested=await requestCustomApproval(path,app.version);
  expect(requested.status).toBe(200);
  const state=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
  expect((await send('POST',path,mika,{orgId:ORG,action:'review',decision:'approve',approvalId:state.approval.id,version:state.draftVersion,sourceHash:state.sourceHash,candidateId:state.candidate?.id})).status).toBe(403);
  expect((await approveCustomRelease(path,state)).status).toBe(200);
  expect((await approveCustomRelease(path,state)).status).toBe(409);
  expect((await requestCustomApproval(path,app.version)).status).toBe(409);
  const candidateId=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate.candidate?.id;
  expect((await send('POST',path,toru,{orgId:ORG,action:'publish',version:app.version,candidateId})).status).toBe(409);
  const makerPublish=await send('POST',path,mika,{orgId:ORG,action:'publish',version:app.version,candidateId});
  expect(makerPublish.status,await makerPublish.clone().text()).toBe(200);
  expect((await send('POST',path,mika,{orgId:ORG,action:'publish',version:app.version,candidateId})).status).toBe(409);
});

test('custom app approval is revoked when the draft version or source hash changes',async()=>{
  const {app,path}=await customApprovalFixture();
  expect((await requestCustomApproval(path,app.version)).status).toBe(200);
  let state=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
  expect((await approveCustomRelease(path,state)).status).toBe(200);
  const changedResponse=await send('POST',path,mika,{orgId:ORG,action:'draft',version:app.version,html:'<h1>Edited after approval</h1>'});
  expect(changedResponse.status).toBe(200);
  const changed=await changedResponse.json();
  expect((await send('POST',path,mika,{orgId:ORG,action:'publish',version:changed.version,candidateId:(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate.candidate?.id})).status).toBe(409);
  const current=await(await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json();
  expect(current.app.definition.custom.published).toBeUndefined();
  const stale=await requestCustomApproval(path,app.version);
  expect(stale.status).toBe(409);
  const fresh=await requestCustomApproval(path,changed.version);
  expect(fresh.status,await fresh.clone().text()).toBe(200);
  state=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
  await approveCustomRelease(path,state);
  const row=await env.DB.prepare("SELECT definition FROM hx_apps WHERE org_id=?1 AND id=?2").bind(ORG,app.id).first();
  const definition=JSON.parse(row.definition);definition.custom.draft='<h1>DB tampered</h1>';
  await env.DB.prepare("UPDATE hx_apps SET definition=?1 WHERE org_id=?2 AND id=?3").bind(JSON.stringify(definition),ORG,app.id).run();
  expect((await send('POST',path,mika,{orgId:ORG,action:'publish',version:changed.version,candidateId:state.candidate?.id})).status).toBe(409);
});

test('publish is blocked and approval revoked when reviewer loses admin access',async()=>{
  const {app,path}=await customApprovalFixture();
  await requestCustomApproval(path,app.version);
  const state=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
  expect((await approveCustomRelease(path,state)).status).toBe(200);
  await env.DB.prepare("UPDATE memberships SET role='member' WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).run();
  await env.DB.prepare("UPDATE memberships SET role='admin' WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).run();
  const denied=await send('POST',path,mika,{orgId:ORG,action:'publish',version:app.version,candidateId:state.candidate?.id});
  expect(denied.status).toBe(409);
  expect((await get(`${path}?orgId=${ORG}`,mika)).status).toBe(200);
  const current=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
  expect(current.approval.status).toBe('revoked');
});

test('policy off preserves legacy direct custom app publication',async()=>{
  const {app,path}=await customApprovalFixture();
  await send('POST',path,toru,{orgId:ORG,action:'policy',enabled:false});
  const candidateId=await ensureCustomPreview(path,app.version,mika);
  expect((await send('POST',path,mika,{orgId:ORG,action:'publish',version:app.version,candidateId})).status).toBe(200);
  const current=await(await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json();
  expect(current.app.definition.custom.published).toBe('<h1>Release candidate</h1>');
});

test('approval write rechecks reviewer role after route authorization preflight',async()=>{
  const {app,path}=await customApprovalFixture();
  expect((await requestCustomApproval(path,app.version)).status).toBe(200);
  const state=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
  const current=(await(await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json()).app;
  await env.DB.prepare("UPDATE memberships SET role='member' WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).run();
  const {reviewCustomPublishApproval}=await import('../src/harness/customAppPublishApproval.js');
  const result=await reviewCustomPublishApproval(env.DB,ORG,current,{approvalId:state.approval.id,version:state.draftVersion,sourceHash:state.sourceHash,decision:'approve'},'9101',true);
  expect(result.status).toBe(409);
  await env.DB.prepare("UPDATE memberships SET role='admin' WHERE org_id=?1 AND user_github_id='9101'").bind(ORG).run();
  const fresh=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
  expect(fresh.approval.status).toBe('pending');
});

test('requester membership removal permanently revokes an approval',async()=>{
 const {app,path}=await customApprovalFixture();
 await requestCustomApproval(path,app.version);
 const state=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
 expect((await approveCustomRelease(path,state)).status).toBe(200);
 await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9102'").bind(ORG).run();
 const revoked=await env.DB.prepare("SELECT status FROM hx_app_publish_approvals WHERE id=?1").bind(state.approval.id).first();
 expect(revoked.status).toBe('revoked');
 await env.DB.prepare("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES(?1,'9102','member',?2)").bind(ORG,new Date().toISOString()).run();
  expect((await send('POST',path,mika,{orgId:ORG,action:'publish',version:app.version,candidateId:state.candidate?.id})).status).toBe(409);
});

test('custom app publication and approval require the exact current preview database revision',async()=>{
 const {app,path}=await customApprovalFixture();
 const candidateId=await ensureCustomPreview(path,app.version,mika);
 await env.DB.prepare('UPDATE hx_app_release_preview_forks SET revision=revision+1 WHERE org_id=?1 AND app_id=?2 AND id=(SELECT fork_id FROM hx_app_preview_candidates WHERE org_id=?1 AND app_id=?2 AND id=?3)').bind(ORG,app.id,candidateId).run();
 const stale=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
 expect(stale.candidate.current).toBe(false);
 expect((await send('POST',path,mika,{orgId:ORG,action:'request_approval',version:app.version,candidateId})).status).toBe(409);
 expect((await send('POST',path,mika,{orgId:ORG,action:'publish',version:app.version,candidateId})).status).toBe(409);
 const currentCandidate=await ensureCustomPreview(path,app.version,mika);
 expect(currentCandidate).not.toBe(candidateId);
 expect((await requestCustomApproval(path,app.version)).status).toBe(200);
});

test('custom release preview becomes stale after the live App database schema advances',async()=>{
 const {app,path}=await customApprovalFixture();
 const candidateId=await ensureCustomPreview(path,app.version,mika);
 const before=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
 expect(before.candidate).toMatchObject({id:candidateId,current:true});
 const currentTable=await env.DB.prepare('SELECT columns FROM hx_tables WHERE org_id=?1 AND id=?2').bind(ORG,app.tableId).first();
 const changedColumns=JSON.parse(currentTable.columns);changedColumns.push({id:'lifecycle_added',name:'Lifecycle added',type:'text'});
 await env.DB.batch([
  env.DB.prepare('UPDATE hx_tables SET columns=?1 WHERE org_id=?2 AND id=?3').bind(JSON.stringify(changedColumns),ORG,app.tableId),
  env.DB.prepare('UPDATE hx_app_database_state SET version=version+1 WHERE org_id=?1 AND app_id=?2').bind(ORG,app.id),
 ]);
 const stale=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
 expect(stale.candidate).toMatchObject({id:candidateId,current:false,staleReason:'database_schema_changed'});
 const {previewCandidateExistsSql}=await import('../src/harness/customAppPreview.js');
 const publicationGuard=previewCandidateExistsSql('?1','?2','?3','?4','?5');
 const guarded=await env.DB.prepare(`SELECT ${publicationGuard} AS current`).bind(candidateId,app.id,ORG,app.version,stale.sourceHash).first();
 expect(guarded.current).toBe(0);
 expect((await send('POST',path,mika,{orgId:ORG,action:'request_approval',version:app.version,candidateId})).status).toBe(409);
 expect((await send('POST',path,mika,{orgId:ORG,action:'publish',version:app.version,candidateId})).status).toBe(409);
});

test('requester access loss between approval preflight and insert cannot leave a pending request',async()=>{
 const {app}=await customApprovalFixture();
 const current=(await(await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json()).app;
 const raceDb={prepare(sql){
   const statement=env.DB.prepare(sql);
   if(!sql.startsWith('INSERT OR IGNORE INTO hx_app_publish_approvals'))return statement;
   return {bind(...values){const bound=statement.bind(...values);return {run:async()=>{await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9102'").bind(ORG).run();return bound.run()}}}}
 }};
 const {requestCustomPublishApproval}=await import('../src/harness/customAppPublishApproval.js');
 const candidateId=await ensureCustomPreview(`/apps/${app.id}/custom`,app.version,mika);
 const result=await requestCustomPublishApproval(raceDb,ORG,current,'9102',candidateId);
 expect(result.status).toBe(409);
 const count=await env.DB.prepare("SELECT COUNT(*) AS count FROM hx_app_publish_approvals WHERE org_id=?1 AND app_id=?2").bind(ORG,app.id).first();
 expect(count.count).toBe(0);
});

test('publisher access loss between publish preflight and D1 batch blocks release',async()=>{
 const {app,path}=await customApprovalFixture();
 await requestCustomApproval(path,app.version);
 const state=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
 expect((await approveCustomRelease(path,state)).status).toBe(200);
 await env.DB.prepare("INSERT INTO users(github_id,login,locale,created_at) VALUES('9105','publisher','en',?1)").bind(new Date().toISOString()).run();
 await env.DB.prepare("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES(?1,'9105','admin',?2)").bind(ORG,new Date().toISOString()).run();
 const current=(await(await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json()).app;
 const raceDb={prepare:(...args)=>env.DB.prepare(...args),batch:async statements=>{
   await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9105'").bind(ORG).run();
   return env.DB.batch(statements);
 }};
 const {saveCustomRelease}=await import('../src/harness/customApps.js');
 const result=await saveCustomRelease(raceDb,ORG,current,{action:'publish',version:app.version,candidateId:state.candidate?.id},'9105',{actorId:'9105'});
 expect(result.status).toBe(409);
 const fresh=(await(await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json()).app;
 expect(fresh.definition.custom.published).toBeUndefined();
});

test('draft save revokes only old approvals atomically before a new-version request can arrive',async()=>{
 const {app}=await customApprovalFixture();
 const oldRequest=await requestCustomApproval(`/apps/${app.id}/custom`,app.version);
 expect(oldRequest.status).toBe(200);
 const before=(await(await get(`/apps/${app.id}?orgId=${ORG}`,mika)).json()).app;
 const {saveCustomRelease}=await import('../src/harness/customApps.js');
 const {getApp}=await import('../src/harness/apps.js');
 const {requestCustomPublishApproval}=await import('../src/harness/customAppPublishApproval.js');
 let newRequest;
 const raceDb={prepare:(...args)=>env.DB.prepare(...args),batch:async statements=>{
   const result=await env.DB.batch(statements);
   const current=await getApp(env.DB,ORG,app.id);
   const candidateId=await ensureCustomPreview(`/apps/${app.id}/custom`,current.version,mika);
   newRequest=await requestCustomPublishApproval(env.DB,ORG,current,'9102',candidateId);
   return result;
 }};
 const saved=await saveCustomRelease(raceDb,ORG,before,{action:'draft',version:before.version,html:'<h1>Next draft</h1>'},'9102');
 expect(saved.saved).toBe(true);
 expect(newRequest.saved).toBe(true);
 const approvals=await env.DB.prepare("SELECT draft_version AS version,status FROM hx_app_publish_approvals WHERE org_id=?1 AND app_id=?2 ORDER BY draft_version").bind(ORG,app.id).all();
 expect(approvals.results).toEqual([{version:app.version,status:'revoked'},{version:saved.version,status:'pending'}]);
});

test('open approval uniqueness is scoped to app version, hash, and publish scope',async()=>{
 const {app}=await customApprovalFixture();
 const path=`/apps/${app.id}/custom`;
 await requestCustomApproval(path,app.version);
 const current=(await(await get(`${path}?orgId=${ORG}`,mika)).json()).publishGate;
 const duplicate=await env.DB.prepare("INSERT OR IGNORE INTO hx_app_publish_approvals(id,org_id,app_id,draft_version,source_hash,scope,requested_by,status,created_at) VALUES(?1,?2,?3,?4,?5,?6,'9101','pending',?7)").bind(crypto.randomUUID(),ORG,app.id,current.draftVersion,current.sourceHash,current.scope,new Date().toISOString()).run();
 expect(duplicate.meta.changes).toBe(0);
});

async function makeAssignedAgentAppForConnection(agentIds = ['agent_room_connection'], {group=false} = {}) {
 const at=new Date().toISOString(),channel=group?'g:aaaaaaaaaaaaaaaa':'b:agent-connection-room',threadId=group?'app-source-group-agent-thread':'app-source-room-agent-thread';
 if(group){
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?,?,'toru','toru',?)").bind(ORG,channel,at).run();
 }else{
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES(?,'agent-connection-room','Agent connection room',0,'9101',?)").bind(ORG,at).run();
 }
 await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at,parent_id) VALUES(?,?,?,'toru','message','Build an app from this room conversation',?,NULL)").bind(threadId,ORG,channel,at).run();
 for(const agentId of agentIds){
  await env.DB.prepare("INSERT INTO custom_agents(org_id,id,handle,name,instructions,scope,owner_login,created_at,updated_at) VALUES(?,?,'room-connection-agent','Room Connection Agent','','team','toru',?,?)").bind(ORG,agentId,at,at).run();
  await env.DB.prepare("INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,updated_by,updated_at) VALUES(?,?,'people','[\"toru\",\"mika\"]','9101',?)").bind(ORG,agentId,at).run();
  await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES(?,?,?,'toru',?)").bind(ORG,channel,agentId,at).run();
  await env.DB.prepare(`INSERT INTO hx_agent_assignments
    (id,org_id,source_message_id,initial_agent_id,current_agent_id,channel,thread_id,actor_id,actor_membership,session_key,source_hash,status,visited,hop_limit,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,NULL,'session-room-source','source-hash','finished',?,8,?,?)`)
    .bind(`assignment-${agentId}`,ORG,threadId,agentId,agentId,channel,threadId,'9101',JSON.stringify([agentId]),at,at).run();
 }
 const response=await send('POST','/apps',toru,{orgId:ORG,name:'Room sourced app',tableName:'Room sourced app',sourceThreadId:threadId,columns:[{name:'Title',type:'text'}]});
 expect(response.status,JSON.stringify(await response.clone().json())).toBe(201);
 const {app}=await response.json();
 await env.DB.prepare("UPDATE hx_app_access SET visibility='workspace',version=version+1 WHERE org_id=? AND app_id=?").bind(ORG,app.id).run();
 return {app,channel,agentIds};
}

test('room and group App connections inherit only a unique assigned source Agent and stop when placement is revoked',async()=>{
 const {app,channel,agentIds}=await makeAssignedAgentAppForConnection();
 const saved=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'save',name:'room_api',version:0,endpoint:'https://api.github.com/user',method:'GET'});
 expect(saved.status,JSON.stringify(await saved.clone().json())).toBe(200);
 const grant=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'grant',name:'room_api'});
 expect(grant.status,JSON.stringify(await grant.clone().json())).toBe(200);
 const listed=await(await get(`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,toru)).json();
 expect(listed.connections).toContainEqual(expect.objectContaining({name:'room_api',owned:false,shared:true}));
 await env.DB.prepare('DELETE FROM channel_agents WHERE org_id=? AND channel=? AND agent_id=?').bind(ORG,channel,agentIds[0]).run();
 const {invokeAppConnection}=await import('../src/harness/appConnectionGrants.js');
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try {
  const denied=await invokeAppConnection({DB:env.DB},ORG,app.id,'9101',{name:'room_api',version:1});
  expect(denied.status).toBe(404);expect(fetch).not.toHaveBeenCalled();
 } finally {vi.unstubAllGlobals()}
});

test('group Apps can use a unique currently placed source Agent for App connection grants',async()=>{
 const {app}=await makeAssignedAgentAppForConnection(['agent_group_connection'],{group:true});
 const saved=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'save',name:'group_api',version:0,endpoint:'https://api.github.com/user',method:'GET'});
 expect(saved.status).toBe(200);
 const grant=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'grant',name:'group_api'});
 expect(grant.status,JSON.stringify(await grant.clone().json())).toBe(200);
 const listed=await(await get(`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,toru)).json();
 expect(listed.connections).toContainEqual(expect.objectContaining({name:'group_api',owned:false,shared:true}));
});

test('room Apps with multiple source Agent assignments cannot choose an implicit connection principal',async()=>{
 const {app}=await makeAssignedAgentAppForConnection(['agent_room_connection_a','agent_room_connection_b']);
 const saved=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'save',name:'ambiguous_api',version:0,endpoint:'https://api.github.com/user',method:'GET'});
 expect(saved.status).toBe(200);
 const listed=await(await get(`/apps/${app.id}/connections?orgId=${encodeURIComponent(ORG)}`,mika)).json();
 expect(listed.connections).toContainEqual(expect.objectContaining({name:'ambiguous_api',owned:true,canShare:false}));
 const grant=await send('POST',`/apps/${app.id}/connections`,mika,{orgId:ORG,action:'grant',name:'ambiguous_api'});
 expect(grant.status).toBe(403);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_app_connection_grants WHERE org_id=? AND app_id=?').bind(ORG,app.id).first()).toEqual({n:0});
});




test('workspace record opt-in grants row writes without App or schema management', async () => {
  const { app } = await (await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
  const { setAppAccess, mayWriteAppRecords, mayWriteTableRecords } = await import('../src/harness/resourceAccess.js');
  const shared = await setAppAccess(env.DB, ORG, app.id, '9101', { visibility:'workspace', workspaceRecordWrite:true, version:0 });
  expect(shared.access).toMatchObject({ visibility:'workspace', workspaceRecordWrite:true });
  expect(await mayWriteAppRecords(env.DB,ORG,app.id,'9102')).toBe(true);
  expect(await mayWriteTableRecords(env.DB,ORG,app.tableId,'9102')).toBe(true);

  const created = await send('POST',`/tables/${app.tableId}/rows`,mika,{orgId:ORG,values:{company:'Workspace writer'}});
  expect(created.status).toBe(201);
  const { callHarnessTool } = await import('../src/harness/mcpTools.js');
  expect((await callHarnessTool(env,{orgId:ORG,githubId:'9102'},'add_row',{tableId:app.tableId,values:{company:'MCP writer'}})).isError).not.toBe(true);
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB,ORG,{name:'Workspace row writer',trigger:{type:'manual'},steps:[{type:'add_row',tableId:app.tableId,values:{company:'Workflow writer'}}]},'9102');
  expect((await startRun(env,{orgId:ORG,workflow,trigger:'manual'})).status).toBe('done');

  expect((await send('PUT',`/apps/${app.id}`,mika,{orgId:ORG,name:'Not an editor'})).status).toBe(403);
  expect((await send('PUT',`/tables/${app.tableId}`,mika,{orgId:ORG,name:'Not a schema editor'})).status).toBe(404);
  const disabled = await setAppAccess(env.DB,ORG,app.id,'9101',{visibility:'workspace',workspaceRecordWrite:false,version:1});
  expect(disabled.access.workspaceRecordWrite).toBe(false);
  expect(await mayWriteTableRecords(env.DB,ORG,app.tableId,'9102')).toBe(false);
  expect((await send('POST',`/tables/${app.tableId}/rows`,mika,{orgId:ORG,values:{company:'Denied after revoke'}})).status).toBe(404);
  expect((await callHarnessTool(env,{orgId:ORG,githubId:'9102'},'add_row',{tableId:app.tableId,values:{company:'Denied after revoke'}})).isError).toBe(true);
  expect((await startRun(env,{orgId:ORG,workflow,trigger:'manual'})).status).toBe('failed');

  // The row mutation itself rechecks the persisted policy, even if a caller
  // skips the route-level preflight or loses access between preflight and D1.
  const direct = await addRow(env.DB,ORG,app.tableId,{company:'Denied in SQL'},'9102',undefined,'9102');
  expect(direct.error).toBeTruthy();

  const { workflow: queuedWorkflow } = await createWorkflow(env.DB,ORG,{name:'Writer revoked while approval waits',trigger:{type:'manual'},steps:[
    {type:'approval',to:'toru',title:'Continue the record update?'},
    {type:'add_row',tableId:app.tableId,values:{company:'Must not survive a revoke'}},
  ]},'9102');
  const pending = await startRun(env,{orgId:ORG,workflow:queuedWorkflow,trigger:'manual'});
  expect(pending.status).toBe('waiting');
  const savedCard = await env.DB.prepare('SELECT data FROM cards WHERE org_id=?1 AND card_id=?2').bind(ORG,pending.cardId).first();
  const card = JSON.parse(savedCard.data);
  card.decision = {action:'approve',actorUserID:card.recipientUserID};
  const { settleWorkflowApproval } = await import('../src/harness/workflows.js');
  expect((await settleWorkflowApproval(env,ORG,card)).status).toBe('failed');
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM hx_rows WHERE org_id=?1 AND table_id=?2').bind(ORG,app.tableId).first()).n).toBe(3);
});

test('a linked read-only App blocks workspace record writes to the shared table', async () => {
  const { app: writer } = await (await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
  const { app: viewer } = await (await send('POST','/apps',toru,{orgId:ORG,template:'crm',sample:false})).json();
  await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(writer.tableId,ORG,viewer.id).run();
  const { setAppAccess, mayWriteTableRecords } = await import('../src/harness/resourceAccess.js');
  await setAppAccess(env.DB,ORG,writer.id,'9101',{visibility:'workspace',workspaceRecordWrite:true,version:0});
  await setAppAccess(env.DB,ORG,viewer.id,'9101',{visibility:'workspace',workspaceRecordWrite:false,version:0});
  expect(await mayWriteTableRecords(env.DB,ORG,writer.tableId,'9102')).toBe(false);
  expect((await send('POST',`/tables/${writer.tableId}/rows`,mika,{orgId:ORG,values:{company:'Blocked by linked app'}})).status).toBe(404);
  await setAppAccess(env.DB,ORG,viewer.id,'9101',{visibility:'workspace',workspaceRecordWrite:true,version:1});
  expect(await mayWriteTableRecords(env.DB,ORG,writer.tableId,'9102')).toBe(true);
  expect((await send('POST',`/tables/${writer.tableId}/rows`,mika,{orgId:ORG,values:{company:'Allowed by both apps'}})).status).toBe(201);
  await env.DB.prepare("INSERT INTO hx_app_person_access(org_id,app_id,user_github_id,permission,updated_at) VALUES(?1,?2,'9102','view',?3)").bind(ORG,viewer.id,new Date().toISOString()).run();
  expect(await mayWriteTableRecords(env.DB,ORG,writer.tableId,'9102')).toBe(false);
  expect((await env.DB.prepare('SELECT COUNT(*) n FROM hx_rows WHERE org_id=?1 AND table_id=?2').bind(ORG,writer.tableId).first()).n).toBe(1);
});
