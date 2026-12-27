import { env } from "cloudflare:test";
import { fetchMock } from "./helpers/fetch-mock.js";
import { beforeEach, expect, test, vi } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { joined, message, until } from "./helpers.js";
import { render, runDueWorkflows, normalizeSteps, normalizeTrigger, onRowChange, onRowDelete, startRun, settleWorkflowApproval } from "../src/harness/workflows.js";
import { signWorkflowWebhook } from "../src/harness/workflowWebhookSignature.js";
import { runDueFollowups, followupRequest } from "../src/harness/followups.js";
import { saveWorkspaceAIBudget } from "../src/workspaceAIBudget.js";

// Workflows, follow-ups and approvals (docs/kylon-gap-plan.md): a trigger,
// steps, every run kept; an approval is a card whose swipe carries the run
// on; a follow-up is an agent coming back to a thread at a set time.

const ORG = "personal:hxflows";
let toru, mika;
let mcpGateway;
let mcpGatewayToken;
let remoteGatewayPoller = null;
let remoteGatewayBusy = false;
const testDataKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const settle = async () => { while (pending.length) await pending.shift(); };
const call = async (path, init, over = {}) => {
  const res = await worker.fetch(new Request("https://example.com" + path, init), { ...env, OPENAI_API_KEY: undefined, DATA_KEY: testDataKey, ...over }, ctx);
  await settle();
  return res;
};
const headers = (token) => ({ "content-type": "application/json", "x-session-token": token });
const send = async (method, path, token, body) => {
  const payload = body && { ...body };
  const rowPath = path.match(/^\/tables\/([^/?]+)\/rows\/([^/?]+)/);
  if (rowPath && ['PATCH', 'PUT', 'DELETE'].includes(method)) {
    const [, tableId, rowId] = rowPath;
    const row = await env.DB.prepare('SELECT updated_at FROM hx_rows WHERE org_id=?1 AND table_id=?2 AND id=?3')
      .bind(ORG, tableId, rowId).first();
    if (row && method === 'DELETE' && !new URL(`https://example.com${path}`).searchParams.has('expectedUpdatedAt')) {
      const separator = path.includes('?') ? '&' : '?';
      path += `${separator}expectedUpdatedAt=${encodeURIComponent(row.updated_at)}`;
    } else if (row && method !== 'DELETE' && payload?.expectedUpdatedAt === undefined) {
      payload.expectedUpdatedAt = row.updated_at;
    }
  }
  return call(path, { method, headers: headers(token), ...(payload ? { body: JSON.stringify(payload) } : {}) });
};
const get = (path, token) => call(path, { headers: headers(token) });
const q = (o) => new URLSearchParams(o).toString();
const messages = async (token) => (await (await get(`/channels/messages?${q({ orgId: ORG, channel: "b:ops" })}`, token)).json()).messages || [];
function activateWorkflowFetchMock() {
  fetchMock.activate();
  if (remoteGatewayPoller || !mcpGatewayToken) return;
  remoteGatewayPoller = setInterval(async () => {
    if (remoteGatewayBusy) return;
    remoteGatewayBusy = true;
    try {
      const nodeRequest = (path, body = {}) => worker.fetch(new Request(`https://example.com/gateways/${path}`, {
        method: "POST", headers: { authorization: `Bearer ${mcpGatewayToken}`, "content-type": "application/json" }, body: JSON.stringify(body),
      }), { ...env, DATA_KEY: testDataKey }, ctx);
      const claimed = await (await nodeRequest("remote-mcp/claim")).json();
      if (!claimed.job) return;
      const job = claimed.job;
      let result;
      try {
        const response = await fetch(job.request.url, {
          method: job.request.method, headers: Object.fromEntries(job.request.headers.map(({ name, value }) => [name, value])),
          ...(job.request.body == null ? {} : { body: job.request.body }), redirect: "manual",
        });
        const responseHeaders = {};
        for (const name of ["content-type", "mcp-session-id", "www-authenticate"]) {
          const value = response.headers.get(name);
          if (value) responseHeaders[name] = value;
        }
        result = { status: response.status, headers: responseHeaders, body: Buffer.from(await response.arrayBuffer()).toString("utf8") };
      } catch { result = { error: "Gateway could not complete the Remote MCP HTTPS request." }; }
      await nodeRequest(`remote-mcp/jobs/${job.id}/finish`, { lease: job.lease, result });
    } catch { /* assertions surface uncompleted relay requests */ }
    finally { remoteGatewayBusy = false; }
  }, 250);
}
function deactivateWorkflowFetchMock() {
  if (remoteGatewayPoller) clearInterval(remoteGatewayPoller);
  remoteGatewayPoller = null;
  remoteGatewayBusy = false;
  fetchMock.deactivate();
}

function revokeSourceBeforeWrite(db, appId, targetSql) {
  let revoked = false;
  let pendingTargetWrite = false;
  const revoke = async () => {
    if (revoked) return;
    revoked = true;
    await db.prepare(`INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES(?1,?2,'private',1)
      ON CONFLICT(org_id,app_id) DO UPDATE SET visibility='private',version=version+1`).bind(ORG, appId).run();
  };
  const guarded = new Proxy(db, {
    get(target, property) {
      if (property === 'batch') return async statements => {
        if (pendingTargetWrite) await revoke();
        return target.batch.call(target, statements);
      };
      if (property !== 'prepare') {
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return sql => {
        const statement = target.prepare(sql);
        if (revoked || !targetSql.test(String(sql))) return statement;
        pendingTargetWrite = true;
        return new Proxy(statement, {
          get(prepared, method) {
            if (method === 'bind') return (...values) => {
              const bound = prepared.bind(...values);
              return new Proxy(bound, {
                get(boundStatement, boundMethod) {
                  if (boundMethod === 'run') return async (...args) => {
                    pendingTargetWrite = false;
                    await revoke();
                    return boundStatement.run(...args);
                  };
                  const value = Reflect.get(boundStatement, boundMethod, boundStatement);
                  return typeof value === 'function' ? value.bind(boundStatement) : value;
                },
              });
            };
            const value = Reflect.get(prepared, method, prepared);
            return typeof value === 'function' ? value.bind(prepared) : value;
          },
        });
      };
    },
  });
  return { db: guarded, wasRevoked: () => revoked };
}
let webhookNumber = 0;
const signedWebhook = async (hookUrl, secret, body = '{}', eventId = `evt-${++webhookNumber}`, { timestamp = String(Math.floor(Date.now() / 1000)), signature } = {}) => {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const url = new URL(hookUrl);
  const signed = signature ?? await signWorkflowWebhook(secret, timestamp, eventId, text);
  return call(url.pathname + url.search, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hook-secret': secret, 'x-webhook-timestamp': timestamp, 'x-webhook-event-id': eventId, 'x-webhook-signature': signed },
    body: text,
  });
};

async function addWorkflowRemoteMcpServer(tools, allowedTools, writeTools = []) {
  const response = await send('POST', '/remote-mcp', toru, {
    orgId: ORG, name: 'Workflow knowledge', endpoint: 'https://workflow-mcp.example.com/mcp', headers: [],
    egressGatewayId: mcpGateway.id, confirmGatewayTrust: true,
  });
  expect(response.status).toBe(201);
  const { server } = await response.json();
  await env.DB.prepare(`UPDATE hx_remote_mcp_servers SET tools_json=?1, allowed_tools=?2, write_tools=?3, connected_at=?4
    WHERE org_id=?5 AND id=?6`)
    .bind(JSON.stringify(tools), JSON.stringify(allowedTools), JSON.stringify(writeTools), new Date().toISOString(), ORG, server.id).run();
  return server;
}

async function grantWorkflowRemoteMcp(agentId, serverId, enabled = true) {
  const { setAgentRemoteMcpConnection } = await import('../src/harness/agentRemoteMcp.js');
  const result = await setAgentRemoteMcpConnection(env, { orgId: ORG, agentId, session: { github_id: '9302' }, serverId, enabled });
  expect(result.error).toBeUndefined();
  return result;
}

function interceptWorkflowRemoteMcp(onCall = null) {
  const endpoint = fetchMock.get('https://workflow-mcp.example.com');
  const message = opts => JSON.parse(opts.body);
  endpoint.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'initialize' })
    .reply(opts => ({
      statusCode: 200,
      data: { jsonrpc: '2.0', id: message(opts).id, result: { protocolVersion: '2025-06-18' } },
      responseOptions: { headers: { 'mcp-session-id': 'workflow-session' } },
    }));
  endpoint.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'notifications/initialized' })
    .reply(202, null);
  endpoint.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'tools/call' })
    .reply(async opts => {
      await onCall?.(message(opts));
      return {
        statusCode: 200,
        data: { jsonrpc: '2.0', id: message(opts).id, result: { content: [{ type: 'text', text: 'Workspace policy: keep all keys private.' }] } },
      };
    });
}

let invoices, invoicesAppId;
beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const { createSession, upsertUser, upsertMembership, upsertBusiness } = await import("../src/db.js");
  for (const [id, login, name, role] of [["9301", "toru", "Toru", "admin"], ["9302", "mika", "Mika", "member"]]) {
    await upsertUser(env.DB, { githubId: id, login, name, avatarUrl: null, locale: "en" });
    await upsertMembership(env.DB, ORG, id, role);
  }
  await upsertBusiness(env.DB, ORG, { name: "Ops", createdBy: "9301" });
  toru = await createSession(env.DB, "9301", "gho_t");
  mika = await createSession(env.DB, "9302", "gho_m");
  const gatewayResponse = await send("POST", "/gateways", toru, { orgId: ORG, name: "Workflow MCP test Gateway" });
  const registeredGateway = await gatewayResponse.json();
  mcpGateway = registeredGateway.gateway;
  mcpGatewayToken = registeredGateway.token;
  await worker.fetch(new Request("https://example.com/gateways/claim", {
    method: "POST", headers: { authorization: `Bearer ${registeredGateway.token}`, "content-type": "application/json" }, body: "{}",
  }), { ...env, DATA_KEY: testDataKey }, ctx);
  await send("PUT", "/orgs/mode", toru, { orgId: ORG, mode: "harness" });
  const app = (await (await send("POST", "/apps", mika, { orgId: ORG, template: "invoices", sample: false })).json()).app;
  invoices = app.tableId; invoicesAppId = app.id;
  // Workflows execute as their maker. Make the fixture App workspace-visible
  // so Toru's admin permission is explicit in the App ACL, rather than relying
  // on the former implicit table-write bypass for a private App.
  await env.DB.prepare(`INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES(?1,?2,'workspace',1)
    ON CONFLICT(org_id,app_id) DO UPDATE SET visibility='workspace',version=hx_app_access.version+1`)
    .bind(ORG, app.id).run();
  const { mayEditApp, mayEditTable } = await import('../src/harness/resourceAccess.js');
  expect(await mayEditApp(env.DB, ORG, app.id, '9301')).toBe(true);
  expect(await mayEditTable(env.DB, ORG, app.tableId, '9301')).toBe(true);
});

const overdueFlow = () => ({
  orgId: ORG, name: "Chase overdue invoices",
  trigger: { type: "row", tableId: invoices, on: "changed", where: { Status: "Overdue" } },
  steps: [
    { type: "post", channel: "b:ops", text: "{{row.Client}} is overdue on {{row.Invoice #}} ({{row.Amount}})." },
    { type: "approval", to: "toru", title: "Send {{row.Client}} a reminder?", summary: "{{row.Amount}} overdue" },
    { type: "post", channel: "b:ops", text: "Reminder to {{row.Client}} approved: {{steps.2.output}}" },
  ],
});

test('Workflow Connection definitions allow only bounded native read-only searches', () => {
  expect(normalizeSteps([{ type: 'connection', agentId: 'agent-1', source: 'github', action: 'search', query: 'release {{input.version}}' }]).steps).toEqual([
    { type: 'connection', agentId: 'agent-1', source: 'github', action: 'search', query: 'release {{input.version}}' },
  ]);
  expect(normalizeSteps([{ type: 'connection', agentId: 'agent-1', source: 'github', action: 'create_issue', query: 'release' }]).error).toContain('search query');
  expect(normalizeSteps([{ type: 'connection', agentId: 'agent-1', source: 'arbitrary', action: 'search', query: 'release' }]).error).toContain('search query');
});

test('Workflow Remote MCP definitions pin one tool and reject credential-shaped or oversized arguments', () => {
  expect(normalizeSteps([{ type: 'connection', agentId: 'agent-1', source: 'remote_mcp', serverId: 'server-1', toolName: 'search', args: { query: '{{input.query}}' } }]).steps).toEqual([
    { type: 'connection', agentId: 'agent-1', source: 'remote_mcp', serverId: 'server-1', toolName: 'search', args: { query: '{{input.query}}' } },
  ]);
  expect(normalizeSteps([{ type: 'connection', agentId: 'agent-1', source: 'remote_mcp', serverId: 'server-1', toolName: 'search', args: { access_token: 'secret' } }]).error).toContain('bounded JSON arguments');
  expect(normalizeSteps([{ type: 'connection', agentId: 'agent-1', source: 'remote_mcp', serverId: 'server-1', toolName: 'search', args: 'not-json' }]).error).toContain('bounded JSON arguments');
});

test('Simple mode does not expose or save Workflow Connection steps', async () => {
  expect((await send('PUT', '/orgs/mode', toru, { orgId: ORG, mode: 'simple' })).status).toBe(200);
  const listed = await (await get(`/workflows?${q({ orgId: ORG })}`, mika)).json();
  expect(listed.steps).not.toContain('connection');
  const response = await send('POST', '/workflows', mika, {
    orgId: ORG, name: 'Hidden connection', trigger: { type: 'manual' },
    steps: [{ type: 'connection', agentId: 'agent-1', source: 'notion', action: 'search', query: 'policy' }],
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ message: 'Workflow Connection steps are available only in Harness mode.' });
});

test('workflow run history resolves actors to workspace names and omits raw user IDs', async () => {
  const made = await send('POST', '/workflows', mika, { orgId: ORG, name: 'Actor history', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Run for actor test.' }] });
  const { workflow } = await made.json();
  const started = await (await send('POST', `/workflows/${workflow.id}/run`, mika, { orgId: ORG })).json();
  expect(started.run.startedByName).toBe('Mika');
  expect(started.run.log[0].effectReceipt).toEqual({ operation: 'post', effect: 'local', target: 'conversation', outcome: 'completed' });
  expect(started.run).not.toHaveProperty('startedBy');
  expect(started.run.log[0].authorization[0]).toMatchObject({ actorName: 'Mika' });
  expect(started.run.log[0].authorization[0]).not.toHaveProperty('actorId');
  const startedAt = new Date().toISOString();
  const log = JSON.stringify([{ step: 1, type: 'post', status: 'ok', at: startedAt, authorization: [
    { actorId: '9302', resourceType: 'conversation', resourceId: 'b:ops', outcome: 'allowed', checkedAt: startedAt },
    { actorId: 'missing-user', resourceType: 'member', resourceId: '9301', outcome: 'denied', checkedAt: startedAt },
  ] }]);
  await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,log,started_by,started_at,finished_at)
    VALUES('run-actor-known',?1,?2,'manual','done',?4,'9302',?3,?3),('run-actor-unknown',?1,?2,'manual','done','[]','missing-user',?3,?3)`)
    .bind(ORG, workflow.id, startedAt, log).run();

  const listed = await (await get(`/workflows/${workflow.id}/runs?${q({ orgId: ORG })}`, mika)).json();
  const known = listed.runs.find(run => run.id === 'run-actor-known');
  const unknown = listed.runs.find(run => run.id === 'run-actor-unknown');
  expect(known).toMatchObject({ startedByName: 'Mika' });
  expect(known).not.toHaveProperty('startedBy');
  expect(known.log[0].authorization[0]).toMatchObject({ actorName: 'Mika', resourceId: 'b:ops' });
  expect(known.log[0].authorization[0]).not.toHaveProperty('actorId');
  expect(known.log[0].authorization[1]).toMatchObject({ resourceId: '9301' });
  expect(known.log[0].authorization[1]).not.toHaveProperty('actorName');
  expect(known.log[0].authorization[1]).not.toHaveProperty('actorId');
  expect(unknown).not.toHaveProperty('startedByName');
  expect(unknown).not.toHaveProperty('startedBy');

  const detail = await (await get(`/workflows/${workflow.id}/runs/run-actor-known?${q({ orgId: ORG })}`, mika)).json();
  expect(detail.run).toMatchObject({ startedByName: 'Mika' });
  expect(detail.run).not.toHaveProperty('startedBy');
});

test('run history uses stable keyset pages, filters status on the server, and omits ACL-hidden rows', async () => {
  const made = await send('POST', '/workflows', mika, { orgId: ORG, name: 'Paged history', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'History fixture.' }] });
  const { workflow } = await made.json();
  const startedAt = '2026-11-01T12:00:00.000Z';
  const rows = [
    ['run-a', 'done', {}], ['run-b', 'failed', {}], ['run-c', 'failed', {}],
    ['run-hidden', 'failed', { tableId: 'missing-private-table' }],
  ];
  for (const [id, status, input] of rows) {
    await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,started_at,finished_at)
      VALUES(?1,?2,?3,'manual',?4,?5,'[]',?6,?6)`).bind(id, ORG, workflow.id, status, JSON.stringify(input), startedAt).run();
  }

  const firstResponse = await get(`/workflows/${workflow.id}/runs?${q({ orgId: ORG, limit: 2 })}`, mika);
  expect(firstResponse.status).toBe(200);
  const first = await firstResponse.json();
  expect(first.runs.map(run => run.id)).toEqual(['run-c', 'run-b']);
  expect(first).toMatchObject({ hasMore: true });
  expect(first.nextCursor).toBeTruthy();
  expect(first.nextCursor).not.toContain('run-hidden');

  const second = await (await get(`/workflows/${workflow.id}/runs?${q({ orgId: ORG, limit: 2, cursor: first.nextCursor })}`, mika)).json();
  expect(second.runs.map(run => run.id)).toEqual(['run-a']);
  expect(second).toMatchObject({ hasMore: false, nextCursor: null });
  expect(JSON.stringify([first, second])).not.toContain('missing-private-table');

  const failed = await (await get(`/workflows/${workflow.id}/runs?${q({ orgId: ORG, limit: 1, status: 'failed' })}`, mika)).json();
  expect(failed.runs.map(run => run.id)).toEqual(['run-c']);
  expect(failed.hasMore).toBe(true);
  expect((await get(`/workflows/${workflow.id}/runs?${q({ orgId: ORG, cursor: 'not-a-cursor' })}`, mika)).status).toBe(400);
  expect((await get(`/workflows/${workflow.id}/runs?${q({ orgId: ORG, status: 'private' })}`, mika)).status).toBe(400);
});

test("a row turning overdue runs the workflow: it posts, waits on a person's approval, and goes on when approved", async () => {
  const made = await send("POST", "/workflows", mika, overdueFlow());
  expect(made.status).toBe(201);
  const { workflow } = await made.json();

  const row = (await (await send("POST", `/tables/${invoices}/rows`, mika, { orgId: ORG, values: { Client: "Acme", "Invoice #": "INV-7", Amount: 4800, Status: "Sent" } })).json()).row;
  // Added as "Sent": not overdue, nothing runs.
  expect((await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs).toEqual([]);

  await send("PATCH", `/tables/${invoices}/rows/${row.id}`, mika, { orgId: ORG, values: { Status: "Overdue" } });
  const { runs } = await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json();
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ trigger: "row", status: "waiting", nextStep: 2 });
  expect(runs[0].log.map((l) => [l.type, l.status])).toEqual([["post", "ok"], ["approval", "waiting"]]);
  expect((await messages(mika)).map((m) => m.body)).toContain("Acme is overdue on INV-7 (4800).");

  // Toru sees it among what agents and workflows wait on him for.
  const approvals = await (await get(`/approvals?${q({ orgId: ORG })}`, toru)).json();
  expect(approvals.toDecide).toEqual([expect.objectContaining({ title: "Send Acme a reminder?", kind: "workflow" })]);
  expect((await (await get(`/approvals?${q({ orgId: ORG })}`, mika)).json()).waitingOnOthers).toHaveLength(1);

  // A further change while it already reads "Overdue" is not news.
  await send("PATCH", `/tables/${invoices}/rows/${row.id}`, mika, { orgId: ORG, values: { Amount: 4900 } });
  expect((await (await get(`/workflows/${workflow.id}/runs?${q({ orgId: ORG })}`, mika)).json()).runs).toHaveLength(1);

  const { ws } = await joined(ORG, toru);
  ws.send(JSON.stringify({ type: "tool_result", payload: { toolCallId: "tc-wf", content: { cardId: runs[0].cardId, action: "approve", decidedAt: new Date().toISOString() } } }));
  const done = await until(async () => {
    const r = (await (await get(`/workflows/${workflow.id}/runs/${runs[0].id}?${q({ orgId: ORG })}`, mika)).json()).run;
    return r.status === "done" ? r : null;
  });
  expect(done.log.map((l) => [l.type, l.status])).toEqual([["post", "ok"], ["approval", "ok"], ["post", "ok"]]);
  expect((await messages(mika)).map((m) => m.body)).toContain("Reminder to Acme approved: Approved by Toru");
});

test.each(['row', 'app_record_change'])('a %s event updates its actual record when a user ID column points to another row', async triggerType => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Identity collision', columns: [
    { name: 'Name', type: 'text' }, { name: 'ID', type: 'text' }, { name: 'Status', type: 'select', options: ['Ready', 'Triggered', 'Done'] },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Name: 'Other', Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { Name: 'Source', ID: other.id, Status: 'Ready' } })).json()).row;
  const trigger = triggerType === 'row' ? { type: 'row', tableId: app.tableId, on: 'changed' }
    : { type: 'app_record_change', appId: app.id, entityId: 'primary', events: ['update'] };
  const identity = triggerType === 'row' ? '{{input.recordId}}' : '{{input.records.0.recordId}}';
  const made = await send('POST', '/workflows', mika, { orgId: ORG, name: `Collision ${triggerType}`, trigger, steps: [
    { type: 'post', channel: 'b:ops', text: `Field {{row.id}}, record ${identity}` },
    { type: 'update_row', values: { Status: 'Done' } },
  ] });
  expect(made.status).toBe(201);
  const { workflow } = await made.json();
  expect((await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { Status: 'Triggered' } })).status).toBe(200);
  const runs = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs;
  expect(runs).toHaveLength(1);
  expect(runs[0].status).toBe('done');
  expect(runs[0].log[1].rowId).toBe(source.id);
  if (triggerType === 'row') expect(runs[0].input).toMatchObject({ recordId: source.id, row: { id: other.id } });
  else expect(runs[0].input.records[0].recordId).toBe(source.id);
  expect((await messages(mika)).map(message => message.body)).toContain(`Field ${other.id}, record ${source.id}`);
  const rows = (await (await get(`/tables/${app.tableId}?${q({ orgId: ORG })}`, mika)).json()).rows;
  expect(rows.find(row => row.id === source.id).values.status).toBe('Done');
  expect(rows.find(row => row.id === other.id).values.status).toBe('Ready');
}, 15_000);

test.each(['row', 'app_record_change'])('a %s event rejects an ambiguous row.id update while permitting an explicit field target', async triggerType => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Explicit target', columns: [
    { name: 'Name', type: 'text' }, { name: 'ID', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Name: 'Other', Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { Name: 'Source', ID: other.id, Status: 'Ready' } })).json()).row;
  const trigger = triggerType === 'row' ? { type: 'row', tableId: app.tableId, on: 'changed' }
    : { type: 'app_record_change', appId: app.id, entityId: 'primary', events: ['update'] };
  const field = triggerType === 'row' ? '{{input.rowFields.id}}' : '{{input.records.0.data.id}}';
  const create = async (name, rowId) => (await (await send('POST', '/workflows', mika, { orgId: ORG, name, trigger, steps: [
    { type: 'post', channel: 'b:ops', text: 'User ID {{row.id}}' },
    { type: 'update_row', rowId, values: { Status: 'Done' } },
  ] })).json()).workflow;
  const ambiguous = await create('Ambiguous', '{{ row.ID }}');
  const nested = triggerType === 'row' ? await create('Nested ambiguous', '{{ Input.Row.ID }}') : null;
  const explicit = await create('Field target', field);
  await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { Status: 'Triggered' } });
  const getRun = async workflow => (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs.find(run => (run.input.recordId || run.input.records?.[0]?.recordId) === source.id);
  const failed = await getRun(ambiguous);
  expect(failed.status).toBe('failed');
  expect(failed.log[1].error).toContain('row.id update target is ambiguous');
  if (nested) expect(await getRun(nested)).toMatchObject({ status: 'failed', log: [{ status: 'ok' }, { error: expect.stringContaining('row.id update target is ambiguous') }] });
  expect((await getRun(explicit))).toMatchObject({ status: 'done', log: [{ status: 'ok' }, { rowId: other.id }] });
  expect((await messages(mika)).map(message => message.body)).toContain(`User ID ${other.id}`);
  const rows = (await (await get(`/tables/${app.tableId}?${q({ orgId: ORG })}`, mika)).json()).rows;
  expect(rows.find(row => row.id === source.id).values.status).toBe('Triggered');
  expect(rows.find(row => row.id === other.id).values.status).toBe('Done');
});

test.each([['row', '{{row.id}}'], ['row', '{{input.row.id}}'], ['app_record_change', '{{row.id}}']])('an unambiguous %s %s update keeps working', async (triggerType, rowId) => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'No collision', columns: [
    { name: 'Name', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { Name: 'Source', Status: 'Ready' } })).json()).row;
  const trigger = triggerType === 'row' ? { type: 'row', tableId: app.tableId, on: 'changed' }
    : { type: 'app_record_change', appId: app.id, entityId: 'primary', events: ['update'] };
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Unambiguous', trigger, steps: [
    { type: 'update_row', rowId, values: { Status: 'Done' } },
  ] })).json();
  await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { Status: 'Triggered' } });
  const run = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs[0];
  expect(run).toMatchObject({ status: 'done', log: [{ rowId: source.id }] });
});

test('a column renamed to ID remains explicitly addressable by its stable column ID', async () => {
  const { table } = await (await send('POST', '/tables', mika, { orgId: ORG, name: 'Renamed ID', columns: [
    { name: 'Code', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const renamed = await send('PUT', `/tables/${table.id}`, mika, { orgId: ORG, columns: table.columns.map(c => c.id === 'code' ? { ...c, name: 'ID' } : c) });
  expect(renamed.status).toBe(200);
  const path = `/tables/${table.id}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { ID: other.id, Status: 'Ready' } })).json()).row;
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Renamed field', trigger: { type: 'row', tableId: table.id, on: 'changed' }, steps: [
    { type: 'update_row', rowId: '{{input.rowFields.code}}', values: { Status: 'Done' } },
  ] })).json();
  await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { Status: 'Triggered' } });
  const run = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs.find(item => item.input.recordId === source.id);
  expect(run).toMatchObject({ status: 'done', input: { rowFields: { code: other.id } }, log: [{ rowId: other.id }] });
});

test('manual runs retain their supplied row context', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Manual row', columns: [
    { name: 'Name', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const row = (await (await send('POST', path, mika, { orgId: ORG, values: { Name: 'Target', Status: 'Ready' } })).json()).row;
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Manual target', trigger: { type: 'manual' }, steps: [
    { type: 'update_row', values: { Status: 'Done' } },
  ] })).json();
  const response = await send('POST', `/workflows/${workflow.id}/run`, mika, { orgId: ORG, input: { tableId: app.tableId, row: { id: row.id } } });
  expect((await response.json()).run).toMatchObject({ status: 'done', log: [{ rowId: row.id }] });
  const rows = (await (await get(`/tables/${app.tableId}?${q({ orgId: ORG })}`, mika)).json()).rows;
  expect(rows.find(item => item.id === row.id).values.status).toBe('Done');
});

test.each([[false, undefined], [true, undefined], [true, '{{row.id}}'], [true, '{{input.row.id}}']])('approval resume safely handles old records (legacy: %s, rowId: %s)', async (legacy, explicitRowId) => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Legacy identity', columns: [
    { name: 'Name', type: 'text' }, { name: 'ID', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Name: 'Other', Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { Name: 'Source', ID: other.id, Status: 'Ready' } })).json()).row;
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Legacy approval', trigger: { type: 'row', tableId: app.tableId, on: 'changed' }, steps: [
    { type: 'approval', to: 'toru', title: 'Update the record?' }, { type: 'update_row', ...(explicitRowId ? { rowId: explicitRowId } : {}), values: { Status: 'Done' } },
  ] })).json();
  await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { Status: 'Triggered' } });
  const waiting = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs[0];
  expect(waiting.status).toBe('waiting');
  expect(waiting.input.recordId).toBe(source.id);
  // Old runs stored only the flattened row scope, where a field could replace id.
  if (legacy) await env.DB.prepare("UPDATE hx_workflow_runs SET input=json_remove(input,'$.recordId') WHERE id=? AND org_id=?").bind(waiting.id, ORG).run();
  const { ws } = await joined(ORG, toru);
  ws.send(JSON.stringify({ type: 'tool_result', payload: { toolCallId: 'legacy-identity', content: { cardId: waiting.cardId, action: 'approve', decidedAt: new Date().toISOString() } } }));
  const finished = await until(async () => {
    const run = (await (await get(`/workflows/${workflow.id}/runs/${waiting.id}?${q({ orgId: ORG })}`, mika)).json()).run;
    return run.status === (legacy ? 'failed' : 'done') ? run : null;
  });
  if (legacy) expect(finished.log[1].error).toContain(explicitRowId ? 'row.id update target is ambiguous' : 'source record ID was not preserved');
  else expect(finished.log[1].rowId).toBe(source.id);
  const rows = (await (await get(`/tables/${app.tableId}?${q({ orgId: ORG })}`, mika)).json()).rows;
  expect(rows.find(row => row.id === source.id).values.status).toBe(legacy ? 'Triggered' : 'Done');
  expect(rows.find(row => row.id === other.id).values.status).toBe('Ready');
});

test.each([false, true])('explicit user ID survives approval; old inputs without it fail closed (legacy: %s)', async legacy => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Explicit approval', columns: [
    { name: 'Name', type: 'text' }, { name: 'ID', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Name: 'Other', Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { Name: 'Source', ID: other.id, Status: 'Ready' } })).json()).row;
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Explicit field approval', trigger: { type: 'row', tableId: app.tableId, on: 'changed' }, steps: [
    { type: 'approval', to: 'toru', title: 'Update?' }, { type: 'update_row', rowId: '{{input.rowFields.id}}', values: { Status: 'Done' } },
  ] })).json();
  await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { Status: 'Triggered' } });
  const waiting = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs[0];
  expect(waiting.input.rowFields).toEqual({ id: other.id });
  if (legacy) await env.DB.prepare("UPDATE hx_workflow_runs SET input=json_remove(input,'$.rowFields') WHERE id=? AND org_id=?").bind(waiting.id, ORG).run();
  const { ws } = await joined(ORG, toru);
  ws.send(JSON.stringify({ type: 'tool_result', payload: { toolCallId: 'explicit-field', content: { cardId: waiting.cardId, action: 'approve', decidedAt: new Date().toISOString() } } }));
  const finished = await until(async () => {
    const run = (await (await get(`/workflows/${workflow.id}/runs/${waiting.id}?${q({ orgId: ORG })}`, mika)).json()).run;
    return run.status === (legacy ? 'failed' : 'done') ? run : null;
  });
  if (legacy) expect(finished.log[1].error).toBe('No row to change.');
  else expect(finished.log[1].rowId).toBe(other.id);
  const rows = (await (await get(`/tables/${app.tableId}?${q({ orgId: ORG })}`, mika)).json()).rows;
  expect(rows.find(row => row.id === source.id).values.status).toBe('Triggered');
  expect(rows.find(row => row.id === other.id).values.status).toBe(legacy ? 'Ready' : 'Done');
});

test("a row delete trigger runs once and carries only the deleted row id", async () => {
  const { workflow } = await (await send("POST", "/workflows", mika, {
    orgId: ORG, name: "Record removed",
    trigger: { type: "row", tableId: invoices, on: "deleted" },
    steps: [{ type: "post", channel: "b:ops", text: "Record {{row.id}} was removed." }],
  })).json();
  const added = await (await send("POST", `/tables/${invoices}/rows`, mika, {
    orgId: ORG, values: { Client: "Private Customer", "Invoice #": "INV-DEL", Amount: 1200, Status: "Draft" },
  })).json();
  const response = await send("DELETE", `/tables/${invoices}/rows/${added.row.id}?${q({ orgId: ORG, expectedUpdatedAt: added.row.updatedAt })}`, mika);
  expect(response.status).toBe(200);
  const { runs } = await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json();
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ trigger: "row", status: "done", input: { tableId: invoices, event: "deleted", row: { id: added.row.id } } });
  expect(JSON.stringify(runs[0].input)).not.toContain("Private Customer");
  expect((await messages(mika)).map(message => message.body)).toContain(`Record ${added.row.id} was removed.`);

  const deleted = { id: added.row.id, values: added.row.values, updatedAt: added.row.updatedAt };
  expect(await onRowDelete(env, { orgId: ORG, table: { id: invoices }, row: deleted, by: "9302" })).toBe(0);
  expect((await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs).toHaveLength(1);
});

test('a watched human row write cannot commit when its durable trigger cannot be queued', async () => {
  await send('POST', '/workflows', mika, {
    orgId: ORG, name: 'Durable row event',
    trigger: { type: 'row', tableId: invoices, on: 'added' },
    steps: [{ type: 'post', channel: 'b:ops', text: 'A record was added.' }],
  });
  const pending = env.DB.prepare(`INSERT INTO hx_workflow_row_event_outbox
    (id,org_id,table_id,event_hash,payload,status,attempts,next_attempt,lease_until,created_at)
    VALUES(?1,?2,?3,?4,'{}','pending',0,0,0,?5)`);
  await env.DB.batch(Array.from({length:100},(_,index)=>pending.bind(`full-${index}`,ORG,invoices,`hash-${index}`,Date.now())));
  const rowsBefore=(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_rows WHERE org_id=?1 AND table_id=?2').bind(ORG,invoices).first()).n;
  const response=await send('POST',`/tables/${invoices}/rows`,mika,{orgId:ORG,values:{Client:'Must not partially save','Invoice #':'INV-OUTBOX',Amount:10,Status:'Draft'}});
  expect(response.status).toBe(500);
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_rows WHERE org_id=?1 AND table_id=?2').bind(ORG,invoices).first()).n).toBe(rowsBefore);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_workflow_row_event_outbox WHERE org_id=?1 AND status='pending'").bind(ORG).first()).n).toBe(100);
});

test("delete events bypass field-data filters, and delete-only triggers reject them", async () => {
  expect(normalizeTrigger({ type: "row", tableId: invoices, on: "deleted", where: { Status: "Draft" } }).error).toContain("no field data");
  expect(normalizeTrigger({ type: "row", tableId: invoices, on: "deleted", column: "Status" }).error).toContain("no field data");
  const filtered = await (await send("POST", "/workflows", mika, {
    orgId: ORG, name: "Filtered any event", trigger: { type: "row", tableId: invoices, on: "any", where: { Status: "Draft" } },
    steps: [{ type: "post", channel: "b:ops", text: "This filter has no delete payload." }],
  })).json();
  const legacyAny = await (await send("POST", "/workflows", mika, {
    orgId: ORG, name: "Existing any event", trigger: { type: "row", tableId: invoices, on: "any" },
    steps: [{ type: "post", channel: "b:ops", text: "Existing any means add or change." }],
  })).json();
  const added = await (await send("POST", `/tables/${invoices}/rows`, mika, { orgId: ORG, values: { Client: "Acme", "Invoice #": "INV-FILTER", Amount: 100, Status: "Draft" } })).json();
  expect(await onRowDelete(env, { orgId: ORG, table: { id: invoices }, row: added.row, by: "9302" })).toBe(0);
  const { runs } = await (await get(`/workflows/${filtered.workflow.id}?${q({ orgId: ORG })}`, mika)).json();
  expect(runs).toHaveLength(1); // The matching add is retained; deletion did not start another run.
  expect(runs[0].input.event).toBeUndefined();
  expect((await (await get(`/workflows/${legacyAny.workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs).toHaveLength(1);
});

test('app record triggers scope to an app entity, filter insert/update data, and omit deleted fields', async () => {
  const invalid=await send('POST','/workflows',mika,{orgId:ORG,name:'Invalid app entity',trigger:{type:'app_record_change',appId:invoicesAppId,entityId:'missing-entity',events:['update']},steps:[{type:'post',channel:'b:ops',text:'No run'}]});
  expect(invalid.status).toBe(400);
  const invalidField=await send('POST','/workflows',mika,{orgId:ORG,name:'Invalid app field',trigger:{type:'app_record_change',appId:invoicesAppId,entityId:'primary',events:['update'],when:{where:{no_such_field:'x'}}},steps:[{type:'post',channel:'b:ops',text:'No run'}]});
  expect(invalidField.status).toBe(400);
  const updated = await send('POST','/workflows',mika,{orgId:ORG,name:'App status changes',trigger:{type:'app_record_change',appId:invoicesAppId,entityId:'primary',events:['update'],when:{where:{Status:'Overdue'}}},steps:[{type:'post',channel:'b:ops',text:'Overdue {{row.Client}}'}]});
  expect(updated.status).toBe(201);
  const {workflow}=await updated.json();
  const added=await (await send('POST',`/tables/${invoices}/rows`,mika,{orgId:ORG,values:{Client:'Acme',Status:'Draft'}})).json();
  expect((await (await get(`/workflows/${workflow.id}?${q({orgId:ORG})}`,mika)).json()).runs).toHaveLength(0);
  await send('PATCH',`/tables/${invoices}/rows/${added.row.id}`,mika,{orgId:ORG,values:{Status:'Overdue'}});
  const runs=(await (await get(`/workflows/${workflow.id}?${q({orgId:ORG})}`,mika)).json()).runs;
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({trigger:'app_record_change',input:{totalCount:1,truncated:false,records:[{event:'update',appId:invoicesAppId,entityId:'primary',recordId:added.row.id,data:expect.objectContaining({status:'Overdue'})}]}});
  expect((await messages(mika)).map(message=>message.body)).toContain('Overdue Acme');

  const deletion=await send('POST','/workflows',mika,{orgId:ORG,name:'App record deleted',trigger:{type:'app_record_change',appId:invoicesAppId,entityId:'primary',events:['delete']},steps:[{type:'post',channel:'b:ops',text:'Removed {{input.records.0.recordId}}'}]});
  expect(deletion.status).toBe(201);
  const {workflow:deleteFlow}=await deletion.json();
  const privateRow=(await (await send('POST',`/tables/${invoices}/rows`,mika,{orgId:ORG,values:{Client:'Private Customer',Status:'Draft'}})).json()).row;
  await send('DELETE',`/tables/${invoices}/rows/${privateRow.id}?${q({orgId:ORG,expectedUpdatedAt:privateRow.updatedAt})}`,mika);
  const deleteRuns=(await (await get(`/workflows/${deleteFlow.id}?${q({orgId:ORG})}`,mika)).json()).runs;
  expect(deleteRuns).toHaveLength(1);
  expect(deleteRuns[0].input.records[0]).toEqual({event:'delete',appId:invoicesAppId,entityId:'primary',recordId:privateRow.id});
  expect(JSON.stringify(deleteRuns[0].input)).not.toContain('Private Customer');
});

test('an app record run stops if its entity is remapped while the agent is answering', async () => {
  const agent = (await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'Record reviewer', handle: 'record-reviewer', instructions: 'Review the changed record.', scope: 'team',
  })).json()).agent;
  const replacement = (await (await send('POST', '/apps', mika, {
    orgId: ORG, name: 'Replacement entity table', columns: [{ name: 'Status', type: 'text' }],
  })).json()).app;
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Review source record',
    trigger: { type: 'app_record_change', appId: invoicesAppId, entityId: 'primary', events: ['update'] },
    steps: [{ type: 'agent', agentId: agent.id, channel: 'b:ops', prompt: 'Review this record.' }],
  }, '9302');
  let providerCalls = 0;
  fetchMock.activate();
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, async () => {
    providerCalls += 1;
    await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(replacement.tableId, ORG, invoicesAppId).run();
    return { choices: [{ message: { content: 'Sensitive result from the old table.' } }], usage: { prompt_tokens: 8, completion_tokens: 4 } };
  });
  try {
    const result = await startRun({ ...env, OPENAI_API_KEY: 'sk-test' }, {
      orgId: ORG, workflow, trigger: 'app_record_change', startedBy: '9302',
      input: { tableId: invoices, totalCount: 1, truncated: false, records: [{ event: 'update', appId: invoicesAppId, entityId: 'primary', recordId: 'record-from-old-table', data: { status: 'Overdue' } }] },
    });
    expect(result.status).toBe('failed');
    expect(result.log[0].error).toBe('The workflow, source, agent, or conversation access changed while this step was running.');
    expect(providerCalls).toBe(1);
    const posted = await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_messages WHERE org_id=?1 AND body='Sensitive result from the old table.'").bind(ORG).first();
    expect(posted.n).toBe(0);

    await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(invoices, ORG, invoicesAppId).run();
    let sourceLookups = 0;
    const racingDb = {
      prepare(sql) {
        const statement = env.DB.prepare(sql);
        if (sql !== 'SELECT table_id FROM hx_apps WHERE org_id=?1 AND id=?2') return statement;
        return { bind(...args) {
          const bound = statement.bind(...args);
          return { async first() {
            const row = await bound.first();
            if (args[1] === invoicesAppId && sourceLookups++ === 0) {
              await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(replacement.tableId, ORG, invoicesAppId).run();
              return row && { ...row, table_id: null };
            }
            return row;
          } };
        } };
      },
      batch(statements) { return env.DB.batch(statements); },
    };
    const missingSource = await startRun({ ...env, DB: racingDb, OPENAI_API_KEY: 'sk-test' }, {
      orgId: ORG, workflow, trigger: 'app_record_change', startedBy: '9302',
      input: { totalCount: 1, truncated: false, records: [{ event: 'update', appId: invoicesAppId, entityId: 'primary', recordId: 'record-without-source-table', data: { status: 'Overdue' } }] },
    });
    expect(missingSource.status).toBe('failed');
    expect(sourceLookups).toBe(2);
    expect(providerCalls).toBe(1);
  } finally { fetchMock.deactivate(); }
});

test('admin editors cannot redirect a workflow to an app they cannot access',async()=>{
  const {workflow}=await (await send('POST','/workflows',mika,{orgId:ORG,name:'Private app workflow',trigger:{type:'manual'},steps:[{type:'approval',to:'toru',title:'Review'}]})).json();
  await env.DB.prepare("UPDATE hx_app_access SET visibility='private',version=version+1 WHERE org_id=?1 AND app_id=?2").bind(ORG,invoicesAppId).run();
  const response=await send('PUT',`/workflows/${workflow.id}`,toru,{orgId:ORG,trigger:{type:'app_record_change',appId:invoicesAppId,entityId:'primary',events:['update']}});
  expect(response.status).toBe(400);
  expect((await response.json()).message).toMatch(/app and entity you can access/);
  expect((await (await get(`/workflows/${workflow.id}?${q({orgId:ORG})}`,mika)).json()).workflow.trigger.type).toBe('manual');
});

test('deleting a workflow is refused while an approval is waiting and keeps its run history',async()=>{
 const created=await send('POST','/workflows',mika,{orgId:ORG,name:'Keep pending approval',trigger:{type:'manual'},steps:[{type:'approval',to:'toru',title:'Review this'}]});
 expect(created.status).toBe(201);
 const {workflow}=await created.json();
 const started=await send('POST',`/workflows/${workflow.id}/run`,mika,{orgId:ORG});
 expect(started.status).toBe(201);
 const {run}=await started.json();
 expect(run.status).toBe('waiting');

 const deleted=await send('DELETE',`/workflows/${workflow.id}?${q({orgId:ORG})}`,mika,{});
 expect(deleted.status,await deleted.clone().text()).toBe(409);
 expect((await deleted.json()).message).toMatch(/running or approval-waiting run/);
 const current=await get(`/workflows/${workflow.id}?${q({orgId:ORG})}`,mika);
 expect(current.status).toBe(200);
 expect((await current.json()).runs).toEqual([expect.objectContaining({id:run.id,status:'waiting'})]);
});

test("row event filters use strict scalar types, treat missing separately from null, and ignore duplicate delivery", async () => {
  const make = async (name, where) => {
    const result = await send("POST", "/workflows", mika, {
      orgId: ORG, name,
      trigger: { type: "row", tableId: invoices, on: "changed", ...(where === undefined ? {} : { where }) },
      steps: [{ type: "post", channel: "b:ops", text: name }],
    });
    expect(result.status).toBe(201);
    return (await result.json()).workflow;
  };
  const numeric = await make("Numeric match", { Amount: 5 });
  const string = await make("String does not match", { Amount: "5" });
  const membership = await make("Numeric membership", { Amount: [4, 5] });
  const wrongMembership = await make("String membership does not match", { Amount: ["5"] });
  const missing = await make("Missing field does not match", { Absent: null });
  const nullMatch = await make("Explicit null match", { Amount: null });
  const any = await make("Any actual change");
  const { getTable } = await import("../src/harness/tables.js");
  const table = await getTable(env.DB, ORG, invoices);

  const before = { id: "row-filter-1", values: { amount: 1, status: "Sent" }, updatedAt: "2026-01-01T00:00:00.000Z" };
  const after = { id: before.id, values: { amount: 5, status: "Overdue" }, updatedAt: "2026-01-01T00:00:01.000Z" };
  expect(await onRowChange(env, { orgId: ORG, table, before, row: after, by: "9302" })).toBe(3);
  // Replaying the exact same source event has one durable receipt per workflow.
  expect(await onRowChange(env, { orgId: ORG, table, before, row: after, by: "9302" })).toBe(0);

  const nullBefore = { id: "row-filter-2", values: { amount: 1 }, updatedAt: "2026-01-01T00:00:02.000Z" };
  const nullAfter = { id: nullBefore.id, values: { amount: null }, updatedAt: "2026-01-01T00:00:03.000Z" };
  expect(await onRowChange(env, { orgId: ORG, table, before: nullBefore, row: nullAfter, by: "9302" })).toBe(2);

  const missingAfter = { id: "row-filter-3", values: {}, updatedAt: "2026-01-01T00:00:04.000Z" };
  const missingBefore = { id: missingAfter.id, values: { amount: 1 }, updatedAt: "2026-01-01T00:00:05.000Z" };
  expect(await onRowChange(env, { orgId: ORG, table, before: missingBefore, row: missingAfter, by: "9302" })).toBe(1);

  const noOpBefore = { id: "row-filter-4", values: { amount: 5 }, updatedAt: "2026-01-01T00:00:06.000Z" };
  const noOpAfter = { id: noOpBefore.id, values: { amount: 5 }, updatedAt: "2026-01-01T00:00:07.000Z" };
  expect(await onRowChange(env, { orgId: ORG, table, before: noOpBefore, row: noOpAfter, by: "9302" })).toBe(0);

  const runs = async (workflow) => (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs;
  expect(await runs(numeric)).toHaveLength(1);
  expect(await runs(string)).toHaveLength(0);
  expect(await runs(membership)).toHaveLength(1);
  expect(await runs(wrongMembership)).toHaveLength(0);
  expect(await runs(missing)).toHaveLength(0);
  expect(await runs(nullMatch)).toHaveLength(1);
  expect(await runs(any)).toHaveLength(3);
});

test("row filters reject nested values and non-flat filter objects", () => {
  expect(normalizeTrigger({ type: "row", tableId: invoices, where: ["Overdue"] }).error).toBeTruthy();
  expect(normalizeTrigger({ type: "row", tableId: invoices, where: { Amount: { gt: 5 } } }).error).toBeTruthy();
  expect(normalizeTrigger({ type: "row", tableId: invoices, where: { Amount: [5, { value: 6 }] } }).error).toBeTruthy();
  expect(normalizeTrigger({ type: "row", tableId: invoices, where: { Amount: [5, null, "5"] } }).trigger.where).toEqual({ Amount: [5, null, "5"] });
});

test('app record triggers validate Kylon event names and flat strict predicates',()=>{
  expect(normalizeTrigger({type:'app_record_change',appId:'app',entityId:'primary',events:['update','insert'],when:{where:{status:['open','blocked'],priority:2}}}).trigger)
    .toEqual({type:'app_record_change',appId:'app',entityId:'primary',events:['insert','update'],when:{where:{status:['open','blocked'],priority:2}}});
  for(const invalid of [
    {type:'app_record_change',appId:'app',entityId:'primary',events:[]},
    {type:'app_record_change',appId:'app',entityId:'primary',events:['remove']},
    {type:'app_record_change',appId:'app',entityId:'primary',events:['insert','insert']},
    {type:'app_record_change',appId:'app',entityId:'primary',events:['update'],when:{where:{status:{eq:'open'}}}},
    {type:'app_record_change',appId:'app',entityId:'primary',events:['update'],when:{all:[]}},
  ])expect(normalizeTrigger(invalid).error).toBeTruthy();
});

test("declined, a run ends where it stood", async () => {
  const { workflow } = await (await send("POST", "/workflows", mika, overdueFlow())).json();
  const row = (await (await send("POST", `/tables/${invoices}/rows`, mika, { orgId: ORG, values: { Client: "Globex", Status: "Sent" } })).json()).row;
  await send("PATCH", `/tables/${invoices}/rows/${row.id}`, mika, { orgId: ORG, values: { Status: "Overdue" } });
  const [run] = (await (await get(`/workflows/${workflow.id}/runs?${q({ orgId: ORG })}`, mika)).json()).runs;
  const { ws } = await joined(ORG, toru);
  ws.send(JSON.stringify({ type: "tool_result", payload: { toolCallId: "tc-wf2", content: { cardId: run.cardId, action: "decline", decidedAt: new Date().toISOString() } } }));
  const ended = await until(async () => {
    const r = (await (await get(`/workflows/${workflow.id}/runs/${run.id}?${q({ orgId: ORG })}`, mika)).json()).run;
    return r.status === "declined" ? r : null;
  });
  expect(ended.log).toHaveLength(2);
  expect((await messages(mika)).some((m) => m.body.startsWith("Reminder to Globex"))).toBe(false);
});

test("a webhook starts a run with what was posted, and only with its secret", async () => {
  const made = await (await send("POST", "/workflows", mika, {
    orgId: ORG, name: "New invoice from billing",
    trigger: { type: "webhook" },
    steps: [{ type: "add_row", tableId: invoices, values: { Client: "{{input.client}}", Amount: "{{input.amount}}", Status: "Draft" } }],
  })).json();
  expect(made.hookUrl).toMatch(/\/hooks\/workflows\/wf_[0-9a-f]+$/);
  expect(made.workflow.hookSecret).toMatch(/^[0-9a-f]{48}$/);
  expect(made.workflow.webhookSignatureRequired).toBe(true);
  expect((await signedWebhook(made.hookUrl, "wrong", { client: "X" })).status).toBe(404);
  expect((await signedWebhook(made.hookUrl, made.workflow.hookSecret, { client: "Initech", amount: "1,500" })).status).toBe(202);
  const { rows } = await (await get(`/tables/${invoices}?${q({ orgId: ORG })}`, mika)).json();
  expect(rows.map((r) => r.values)).toEqual([expect.objectContaining({ client: "Initech", amount: 1500, status: "Draft" })]);
  // Someone who may not change it never sees the secret.
  const seen = await (await get(`/workflows/${made.workflow.id}?${q({ orgId: ORG })}`, toru)).json();
  expect(seen.canEdit).toBe(true);
  const { createSession, upsertUser, upsertMembership } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "9303", login: "kai", name: "Kai", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, ORG, "9303", "member");
  const kai = await createSession(env.DB, "9303", "gho_kai");
  const kaiSees = await (await get(`/workflows/${made.workflow.id}?${q({ orgId: ORG })}`, kai)).json();
  expect(kaiSees.workflow.hookSecret).toBeUndefined();
  expect((await send("PUT", `/workflows/${made.workflow.id}`, kai, { orgId: ORG, enabled: false })).status).toBe(403);
});

test('signed webhook verifies freshness and atomically deduplicates event IDs', async () => {
  const made = await (await send('POST', '/workflows', mika, {
    orgId: ORG, name: 'Signed deliveries', trigger: { type: 'webhook' },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: '{{input.client}}', Status: 'Draft' } }],
  })).json();
  const url = new URL(made.hookUrl);
  const raw = JSON.stringify({ client: 'Once' });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const eventId = 'billing-order-123';
  const unsigned = await call(url.pathname, { method: 'POST', headers: { 'x-hook-secret': made.workflow.hookSecret }, body: raw });
  expect(unsigned.status).toBe(401);

  const staleTimestamp = String(Math.floor(Date.now() / 1000) - 301);
  expect((await signedWebhook(made.hookUrl, made.workflow.hookSecret, raw, 'stale-event', { timestamp: staleTimestamp })).status).toBe(401);
  const tamperEventId = 'tampered-body';
  const validSignature = await signWorkflowWebhook(made.workflow.hookSecret, timestamp, tamperEventId, raw);
  expect((await signedWebhook(made.hookUrl, made.workflow.hookSecret, { client: 'Tampered' }, tamperEventId, { timestamp, signature: validSignature })).status).toBe(401);

  const first = await signedWebhook(made.hookUrl, made.workflow.hookSecret, raw, eventId, { timestamp });
  expect(first.status).toBe(202);
  const firstBody = await first.json();
  const retry = await signedWebhook(made.hookUrl, made.workflow.hookSecret, raw, eventId, { timestamp });
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({ status: 'duplicate', runId: firstBody.runId });

  const changed = await signedWebhook(made.hookUrl, made.workflow.hookSecret, { client: 'Changed' }, eventId, { timestamp });
  expect(changed.status).toBe(409);
  const { rows } = await (await get(`/tables/${invoices}?${q({ orgId: ORG })}`, mika)).json();
  expect(rows.map(row => row.values.client)).toEqual(['Once']);
  expect(await env.DB.prepare('SELECT status,run_id FROM hx_workflow_webhook_receipts WHERE org_id=?1 AND workflow_id=?2 AND event_id=?3').bind(ORG,made.workflow.id,eventId).first())
    .toMatchObject({ status: 'accepted', run_id: firstBody.runId });
});

test('grandfathered unsigned webhooks continue to work until the credential is rotated', async () => {
  const made = await (await send('POST', '/workflows', mika, {
    orgId: ORG, name: 'Legacy sender', trigger: { type: 'webhook' },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: '{{input.client}}', Status: 'Draft' } }],
  })).json();
  await env.DB.prepare('UPDATE hx_workflows SET webhook_signature_required=0 WHERE org_id=?1 AND id=?2').bind(ORG,made.workflow.id).run();
  const url = new URL(made.hookUrl);
  const response = await call(url.pathname, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hook-secret': made.workflow.hookSecret }, body: JSON.stringify({ client: 'Existing integration' }) });
  expect(response.status).toBe(202);
  expect((await get(`/workflows/${made.workflow.id}?${q({ orgId: ORG })}`, mika)).status).toBe(200);
  const rotated = (await (await send('POST', `/workflows/${made.workflow.id}/webhook`, mika, { orgId: ORG, action: 'rotate', expectedSecret: made.workflow.hookSecret, expectedUpdatedAt: made.workflow.updatedAt })).json()).workflow;
  const current = await (await get(`/workflows/${made.workflow.id}?${q({ orgId: ORG })}`, mika)).json();
  expect(current.workflow.webhookSignatureRequired).toBe(true);
  const fresh = new URL(current.workflow.hookUrl);
  const unsigned = await call(fresh.pathname, { method: 'POST', headers: { 'x-hook-secret': rotated.hookSecret }, body: '{}' });
  expect(unsigned.status).toBe(401);
});

test("changing away from webhook revokes its URL permanently while pause preserves it", async () => {
  const made = await (await send("POST", "/workflows", mika, {
    orgId: ORG, name: "Webhook lifecycle", trigger: { type: "webhook" },
    steps: [{ type: "add_row", tableId: invoices, values: { Client: "Lifecycle", Status: "Draft" } }],
  })).json();
  const id = made.workflow.id;
  const edit = async patch => {
    const res = await send("PUT", `/workflows/${id}`, mika, { orgId: ORG, ...patch });
    expect(res.status).toBe(200);
    return (await res.json()).workflow;
  };
  const fire = secret => signedWebhook(made.hookUrl, secret, '{}');
  // An edit that keeps the credential never returns it again.
  const paused = await edit({ enabled: false });
  expect(paused.hookSecret).toBeUndefined();
  expect(paused.webhookActive).toBe(true);
  expect((await fire(made.workflow.hookSecret)).status).toBe(202);
  expect((await edit({ enabled: true, name: "Renamed" })).hookSecret).toBeUndefined();
  const manual = await edit({ trigger: { type: "manual" } });
  expect(manual.hookSecret).toBeUndefined();
  expect(manual.webhookActive).toBeUndefined();
  expect((await fire(made.workflow.hookSecret)).status).toBe(404);
  const restored = await edit({ trigger: { type: "webhook" } });
  expect(restored.hookSecret).toMatch(/^[0-9a-f]{48}$/);
  expect(restored.hookSecret).not.toBe(made.workflow.hookSecret);
  expect((await fire(made.workflow.hookSecret)).status).toBe(404);
  expect((await fire(restored.hookSecret)).status).toBe(202);
});

test("webhook rotation and revocation require an editor and reject stale concurrent changes", async () => {
  const made = await (await send("POST", "/workflows", toru, {
    orgId: ORG, name: "Managed webhook", trigger: { type: "webhook" },
    steps: [{ type: "add_row", tableId: invoices, values: { Client: "Managed", Status: "Draft" } }],
  })).json();
  const endpoint = `/workflows/${made.workflow.id}/webhook`;
  const mutate = (token, action, expectedSecret, expectedUpdatedAt) => send('POST', endpoint, token, { orgId: ORG, action, expectedSecret, expectedUpdatedAt });
  const fire = secret => signedWebhook(made.hookUrl, secret, '{}');
  expect((await mutate(mika, 'rotate', made.workflow.hookSecret, made.workflow.updatedAt)).status).toBe(403);
  expect((await mutate(toru, 'rotate', undefined)).status).toBe(400);
  expect((await mutate(toru, 'invalid', made.workflow.hookSecret)).status).toBe(400);
  const attempts = await Promise.all([
    mutate(toru, 'rotate', made.workflow.hookSecret, made.workflow.updatedAt),
    mutate(toru, 'rotate', made.workflow.hookSecret, made.workflow.updatedAt),
  ]);
  expect(attempts.map(r => r.status).sort()).toEqual([200, 409]);
  const rotated = (await attempts.find(r => r.status === 200).json()).workflow;
  expect(rotated.hookSecret).not.toBe(made.workflow.hookSecret);
  expect((await fire(made.workflow.hookSecret)).status).toBe(404);
  expect((await fire(rotated.hookSecret)).status).toBe(202);
  expect((await mutate(toru, 'revoke', made.workflow.hookSecret, made.workflow.updatedAt)).status).toBe(409);
  const reviseResponse = await send('PUT', `/workflows/${made.workflow.id}`, toru, { orgId: ORG, name: 'Managed webhook revised' });
  expect(reviseResponse.status).toBe(200);
  const revised = (await reviseResponse.json()).workflow;
  expect((await mutate(toru, 'rotate', rotated.hookSecret, rotated.updatedAt)).status).toBe(409);
  const afterStale = await (await get(`/workflows/${made.workflow.id}?${q({ orgId: ORG })}`, toru)).json();
  expect(afterStale.workflow.hookSecret).toBeUndefined();
  expect(afterStale.workflow.webhookActive).toBe(true);
  expect((await fire(rotated.hookSecret)).status).toBe(202);
  // A secret named alongside the revision must be the live one.
  expect((await mutate(toru, 'revoke', made.workflow.hookSecret, revised.updatedAt)).status).toBe(409);
  const revoked = await (await mutate(toru, 'revoke', rotated.hookSecret, revised.updatedAt)).json();
  expect(revoked.workflow.hookUrl).toBeUndefined();
  expect(revoked.workflow.hookSecret).toBeUndefined();
  expect(revoked.workflow.webhookActive).toBe(false);
  await send('PUT', `/workflows/${made.workflow.id}`, toru, { orgId: ORG, name: 'Still revoked', enabled: true });
  const current = await (await get(`/workflows/${made.workflow.id}?${q({ orgId: ORG })}`, toru)).json();
  expect(current.workflow.hookSecret).toBeUndefined();
  expect((await fire(rotated.hookSecret)).status).toBe(404);
  const reopenAttempts = await Promise.all([
    mutate(toru, 'rotate', null, current.workflow.updatedAt),
    mutate(toru, 'rotate', null, current.workflow.updatedAt),
  ]);
  expect(reopenAttempts.map(r => r.status).sort()).toEqual([200, 409]);
  const reopened = (await reopenAttempts.find(r => r.status === 200).json()).workflow;
  expect(reopened.hookSecret).toMatch(/^[0-9a-f]{48}$/);
  expect(Date.parse(reopened.updatedAt)).toBeGreaterThan(Date.parse(current.workflow.updatedAt));
  expect((await fire(reopened.hookSecret)).status).toBe(202);
});

test("paused webhook deliveries are held and explicit replay cannot dispatch the same event twice", async () => {
  const made = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Paused input', enabled: false, trigger: { type: 'webhook' },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: '{{input.client}}', Status: 'Draft' } }],
  })).json();
  const id = made.workflow.id;
  const detail = async () => (await get(`/workflows/${id}?${q({ orgId: ORG })}`, toru)).json();
  const fire = (client, eventId) => signedWebhook(made.hookUrl, made.workflow.hookSecret, { client }, eventId);
  const firstResponse = await fire('First', 'paused-delivery-1');
  const first = await firstResponse.json();
  const duplicate = await fire('First', 'paused-delivery-1');
  expect(duplicate.status).toBe(200);
  expect(await duplicate.json()).toMatchObject({ status: 'duplicate', eventId: first.eventId });
  expect((await fire('Changed', 'paused-delivery-1')).status).toBe(409);
  const second = await (await fire('Second', 'paused-delivery-2')).json();
  expect(first.status).toBe('held');
  expect((await detail()).runs).toHaveLength(0);
  expect((await detail()).held.count).toBe(2);
  expect((await env.DB.prepare("SELECT status FROM hx_workflow_webhook_receipts WHERE org_id=?1 AND workflow_id=?2 AND event_id='paused-delivery-1'").bind(ORG,id).first()).status).toBe('held');
  const replay = (token, ids) => send('POST', `/workflows/${id}/webhook/replay`, token, { orgId: ORG, eventIds: ids });
  expect((await replay(toru, [first.eventId])).status).toBe(409);
  expect((await replay(mika, [first.eventId])).status).toBe(403);
  await send('PUT', `/workflows/${id}`, toru, { orgId: ORG, enabled: true });
  expect((await detail()).runs).toHaveLength(0);
  const attempts = await Promise.all([replay(toru, [first.eventId]), replay(toru, [first.eventId])]);
  const results = await Promise.all(attempts.map(r => r.json()));
  expect(results.reduce((n,r) => n + r.runs.length, 0)).toBe(1);
  expect(await env.DB.prepare("SELECT status,run_id FROM hx_workflow_webhook_receipts WHERE org_id=?1 AND workflow_id=?2 AND event_id='paused-delivery-1'").bind(ORG,id).first())
    .toMatchObject({ status: 'replayed' });
  expect((await detail()).held.count).toBe(1);
  expect((await (await replay(toru, [first.eventId])).json()).runs).toHaveLength(0);
  expect((await (await replay(toru, [second.eventId])).json()).runs).toHaveLength(1);
  const { rows } = await (await get(`/tables/${invoices}?${q({ orgId: ORG })}`, toru)).json();
  expect(rows.map(r => r.values.client).sort()).toEqual(['First', 'Second']);
});

test("explicit webhook replay starts selected held events oldest first", async () => {
  const made = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Ordered held input', enabled: false, trigger: { type: 'webhook' },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: '{{input.client}}', Status: 'Draft' } }],
  })).json();
  const olderAt = new Date(Date.now() - 2000).toISOString();
  const newerAt = new Date(Date.now() - 1000).toISOString();
  const expiresAt = new Date(Date.now() + 86400000).toISOString();
  for (const [id, client, receivedAt] of [['held_older', 'Older', olderAt], ['held_newer', 'Newer', newerAt]]) {
    await env.DB.prepare('INSERT INTO hx_workflow_held_events(id,org_id,workflow_id,input,received_at,expires_at) VALUES(?1,?2,?3,?4,?5,?6)')
      .bind(id, ORG, made.workflow.id, JSON.stringify({ client }), receivedAt, expiresAt).run();
  }
  await send('PUT', `/workflows/${made.workflow.id}`, toru, { orgId: ORG, enabled: true });
  const replay = await send('POST', `/workflows/${made.workflow.id}/webhook/replay`, toru, { orgId: ORG, eventIds: ['held_newer', 'held_older'] });
  expect(replay.status).toBe(200);
  const body = await replay.json();
  expect(body.runs.map(run => run.eventId)).toEqual(['held_older', 'held_newer']);
  expect(body.skipped).toBe(0);
});
test("paused webhook queue has a hard cap and expires stored payloads", async () => {
  const made = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Bounded input', enabled: false, trigger: { type: 'webhook' },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: 'Bounded', Status: 'Draft' } }],
  })).json();
  const future = new Date(Date.now() + 86400000).toISOString();
  await env.DB.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1000)
    INSERT INTO hx_workflow_held_events(id,org_id,workflow_id,input,received_at,expires_at)
    SELECT 'test_held_'||x,?1,?2,'{}',?3,?3 FROM n`).bind(ORG, made.workflow.id, future).run();
  const fire = () => signedWebhook(made.hookUrl, made.workflow.hookSecret, '{}');
  expect((await fire()).status).toBe(429);
  await env.DB.prepare("UPDATE hx_workflow_held_events SET expires_at='2000-01-01T00:00:00.000Z'").run();
  const accepted = await fire();
  expect(accepted.status).toBe(202);
  const held = await accepted.json();
  const retained = await env.DB.prepare('SELECT received_at,expires_at FROM hx_workflow_held_events WHERE id=?1').bind(held.eventId).first();
  const retainedMs = Date.parse(retained.expires_at) - Date.parse(retained.received_at);
  expect(retainedMs).toBeGreaterThanOrEqual(604799000);
  expect(retainedMs).toBeLessThanOrEqual(604800000);
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_held_events').first()).n).toBe(1);
  await runDueWorkflows(env, { now: new Date(Date.now() + 8 * 86400000) });
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_held_events').first()).n).toBe(0);
});

test("a webhook checked before credential revocation cannot create a run afterward", async () => {
  const made = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'In flight delivery', trigger: { type: 'webhook' },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: 'Must not execute', Status: 'Draft' } }],
  })).json();
  await send('POST', `/workflows/${made.workflow.id}/webhook`, toru, { orgId: ORG, action: 'revoke', expectedSecret: made.workflow.hookSecret, expectedUpdatedAt: made.workflow.updatedAt });
  const run = await startRun(env, { orgId: ORG, workflow: made.workflow, trigger: 'webhook', input: {}, incomingHookSecret: made.workflow.hookSecret });
  expect(run).toBeNull();
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_runs WHERE workflow_id=?1').bind(made.workflow.id).first()).n).toBe(0);
});

test("held payload preview is scoped to the editor and exact workflow and never starts a run", async () => {
  const make = async name => (await (await send('POST', '/workflows', toru, {
    orgId: ORG, name, enabled: false, trigger: { type: 'webhook' },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: 'No preview effects', Status: 'Draft' } }],
  })).json());
  const a = await make('Payload preview'), b = await make('Other preview');
  const input = { note: '<script>untrusted()</script>', amount: 12, items: ['one', 'two'] };
  const held = await (await signedWebhook(a.hookUrl, a.workflow.hookSecret, input)).json();
  const path = `/workflows/${a.workflow.id}/webhook/events/${held.eventId}?${q({ orgId: ORG })}`;
  expect((await get(path, mika)).status).toBe(403);
  expect((await (await get(path, toru)).json()).event.input).toEqual(input);
  expect((await get(path.replace(a.workflow.id,b.workflow.id),toru)).status).toBe(404);
  const summary = await (await get(`/workflows/${a.workflow.id}?${q({orgId:ORG})}`,toru)).json();
  expect(summary.held.events[0].input).toBeUndefined();
  expect(summary.runs).toHaveLength(0);
  await env.DB.prepare("UPDATE hx_workflow_held_events SET expires_at='2000-01-01T00:00:00Z' WHERE id=?1 AND org_id=?2").bind(held.eventId,ORG).run();
  expect((await get(path,toru)).status).toBe(404);
});

test("held event review pages return at most 25 scoped items and reject invalid offsets", async () => {
  const made = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Paged held events', enabled: false, trigger: { type: 'webhook' }, steps: [{ type: 'add_row', tableId: invoices, values: { Client: 'Held only', Status: 'Draft' } }],
  })).json();
  const at = new Date().toISOString(), expires = new Date(Date.now()+86400000).toISOString();
  for (let i=0; i<27; i++) await env.DB.prepare('INSERT INTO hx_workflow_held_events(id,org_id,workflow_id,input,received_at,expires_at) VALUES(?1,?2,?3,?4,?5,?6)')
    .bind(`held_page_${String(i).padStart(2,'0')}`, ORG, made.workflow.id, '{}', new Date(Date.now()+i).toISOString(), expires).run();
  const detail = offset => get(`/workflows/${made.workflow.id}?${q({orgId:ORG, ...(offset == null ? {} : {heldOffset:String(offset)})})}`, toru);
  const first = await (await detail(null)).json();
  expect(first.held.count).toBe(27);
  expect(first.held.pageOffset).toBe(0);
  expect(first.held.events).toHaveLength(25);
  expect(first.held.previousOffset).toBeNull();
  expect(first.held.nextOffset).toBe(25);
  const last = await (await detail(25)).json();
  expect(last.held.events.map(event=>event.id)).toEqual(['held_page_25','held_page_26']);
  expect(last.held.previousOffset).toBe(0);
  expect(last.held.nextOffset).toBeNull();
  expect((await detail(3)).status).toBe(400);
  expect((await detail(1000)).status).toBe(400);
  expect((await get(`/workflows/${made.workflow.id}?${q({orgId:ORG,heldOffset:'25'})}`, mika)).status).toBe(200);
  const viewer = await (await get(`/workflows/${made.workflow.id}?${q({orgId:ORG,heldOffset:'25'})}`, mika)).json();
  expect(viewer.held).toBeUndefined();
});

test("scheduled expiry cleanup removes old payloads across workspaces and preserves unexpired events", async () => {
  const made = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Expiry sweep', enabled: false, trigger: { type: 'webhook' },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: 'No run', Status: 'Draft' } }],
  })).json();
  await env.DB.prepare(`INSERT INTO hx_workflows(id,org_id,name,enabled,trigger,steps,created_by,created_at,updated_at)
    SELECT 'wf_other_expiry','other:expiry',name,enabled,trigger,steps,created_by,created_at,updated_at FROM hx_workflows WHERE id=?1 AND org_id=?2`)
    .bind(made.workflow.id, ORG).run();
  const at = new Date().toISOString(), future = new Date(Date.now()+86400000).toISOString();
  for (const [id,org,wf,expires] of [['expired_here',ORG,made.workflow.id,'2000-01-01T00:00:00Z'],['expired_elsewhere','other:expiry','wf_other_expiry','2000-01-01T00:00:00Z'],['future_elsewhere','other:expiry','wf_other_expiry',future]]) {
    await env.DB.prepare('INSERT INTO hx_workflow_held_events(id,org_id,workflow_id,input,received_at,expires_at) VALUES(?1,?2,?3,?4,?5,?6)')
      .bind(id,org,wf,'{}',at,expires).run();
  }
  expect(await runDueWorkflows(env)).toBe(0);
  expect((await env.DB.prepare('SELECT id FROM hx_workflow_held_events ORDER BY id').all()).results).toEqual([{id:'future_elsewhere'}]);
});

test("discard removes only reviewed pending events in the authorized workflow", async () => {
  const make = async name => (await (await send('POST', '/workflows', toru, {
    orgId: ORG, name, enabled: false, trigger: { type: 'webhook' },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: 'Not executed', Status: 'Draft' } }],
  })).json()).workflow;
  const a = await make('Discard target'), b = await make('Other workflow');
  const at = new Date().toISOString(), expires = new Date(Date.now()+86400000).toISOString();
  for (const [id,wf,runId] of [['reviewed',a,null],['new_arrival',a,null],['already_dispatched',a,'existing_run'],['other_workflow',b,null]]) {
    await env.DB.prepare('INSERT INTO hx_workflow_held_events(id,org_id,workflow_id,input,received_at,expires_at,run_id) VALUES(?1,?2,?3,?4,?5,?6,?7)')
      .bind(id,ORG,wf.id,'{}',at,expires,runId).run();
  }
  const discard = (token, eventIds) => send('POST', `/workflows/${a.id}/webhook/discard`, token, { orgId: ORG, eventIds });
  expect((await discard(mika, ['reviewed'])).status).toBe(403);
  expect((await discard(toru, [])).status).toBe(400);
  expect((await discard(toru, ['reviewed','reviewed'])).status).toBe(400);
  expect(await (await discard(toru, ['reviewed','already_dispatched','other_workflow'])).json()).toEqual({ discarded: 1 });
  const { results } = await env.DB.prepare('SELECT id FROM hx_workflow_held_events ORDER BY id').all();
  expect(results.map(x=>x.id)).toEqual(['already_dispatched','new_arrival','other_workflow']);
  expect(await (await discard(toru, ['reviewed'])).json()).toEqual({ discarded: 0 });
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_runs').first()).n).toBe(0);
});

test("a paused workflow can run manually without resuming its schedule", async () => {
  const made = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Explicit trial while paused', enabled: false,
    trigger: { type: 'schedule', cadence: 'daily', hour: 9, timezone: 'UTC' },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: 'Manual trial', Status: 'Draft' } }],
  })).json();
  const response = await send('POST', `/workflows/${made.workflow.id}/run`, toru, { orgId: ORG, text: 'Run once' });
  expect(response.status).toBe(201);
  expect((await response.json()).run).toMatchObject({ trigger: 'manual', status: 'done' });
  const detail = await (await get(`/workflows/${made.workflow.id}?${q({ orgId: ORG })}`, toru)).json();
  expect(detail.workflow.enabled).toBe(false);
  expect(detail.workflow.nextRunAt).toBeNull();
  expect(await runDueWorkflows(env, { now: new Date(Date.now() + 86400000) })).toBe(0);
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_runs WHERE workflow_id=?1').bind(made.workflow.id).first()).n).toBe(1);
});

test("a scheduled workflow runs when its time comes, once, and a manual one when asked", async () => {
  const { workflow } = await (await send("POST", "/workflows", mika, {
    orgId: ORG, name: "Monday nudge",
    trigger: { type: "schedule", cadence: "weekly", weekday: 1, hour: 9, timezone: "UTC" },
    steps: [{ type: "post", channel: "b:ops", text: "Weekly: check the invoice tracker." }],
  })).json();
  expect(Date.parse(workflow.nextRunAt)).toBeGreaterThan(Date.now());
  const after = new Date(Date.parse(workflow.nextRunAt) + 60000);
  expect(await runDueWorkflows(env, { now: after })).toBe(1);
  expect(await runDueWorkflows(env, { now: after })).toBe(0);
  expect((await messages(mika)).filter((m) => m.body === "Weekly: check the invoice tracker.")).toHaveLength(1);

  const run = (await (await send("POST", `/workflows/${workflow.id}/run`, mika, { orgId: ORG, text: "now please" })).json()).run;
  expect(run).toMatchObject({ trigger: "manual", status: "done", input: { text: "now please" } });
});

test("a scheduled occurrence is retried after transient run admission failure", async () => {
  const { workflow } = await (await send("POST", "/workflows", mika, {
    orgId: ORG, name: "Retry a due run",
    trigger: { type: "schedule", cadence: "daily", hour: 9, timezone: "UTC" },
    steps: [{ type: "post", channel: "b:ops", text: "Retry this scheduled notice." }],
  })).json();
  const due = new Date(Date.parse(workflow.nextRunAt) + 60_000);
  const originalBatch = env.DB.batch.bind(env.DB);
  let batches = 0;
  const batch = vi.spyOn(env.DB, "batch").mockImplementation(statements => {
    batches += 1;
    if (batches === 2) return Promise.reject(new Error("temporary D1 failure"));
    return originalBatch(statements);
  });
  try {
    expect(await runDueWorkflows(env, { now: due })).toBe(0);
  } finally {
    batch.mockRestore();
  }
  const occurrence = await env.DB.prepare(`SELECT status,run_id FROM hx_workflow_schedule_occurrences
    WHERE org_id=?1 AND workflow_id=?2 AND scheduled_for=?3`).bind(ORG,workflow.id,workflow.nextRunAt).first();
  expect(occurrence).toMatchObject({ status: "pending", run_id: null });
  expect((await env.DB.prepare("SELECT next_run_at FROM hx_workflows WHERE org_id=?1 AND id=?2").bind(ORG,workflow.id).first()).next_run_at)
    .not.toBe(workflow.nextRunAt);

  expect(await runDueWorkflows(env, { now: due })).toBe(1);
  const completed = await env.DB.prepare(`SELECT status,run_id FROM hx_workflow_schedule_occurrences
    WHERE org_id=?1 AND workflow_id=?2 AND scheduled_for=?3`).bind(ORG,workflow.id,workflow.nextRunAt).first();
  expect(completed.status).toBe("started");
  expect(completed.run_id).toBeTruthy();
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_workflow_runs WHERE org_id=?1 AND workflow_id=?2 AND scheduled_for=?3")
    .bind(ORG,workflow.id,workflow.nextRunAt).first()).n).toBe(1);
  expect((await messages(mika)).filter(message => message.body === "Retry this scheduled notice.")).toHaveLength(1);
});

test("a follow-up is listed where it was made, may be cancelled, and posts when due", async () => {
  const made = await (await send("POST", "/followups", mika, { orgId: ORG, channel: "b:ops", instruction: "Check whether Acme paid", minutes: 60 })).json();
  const other = await (await send("POST", "/followups", mika, { orgId: ORG, channel: "b:ops", instruction: "Never mind this one", minutes: 60 })).json();
  expect((await (await get(`/followups?${q({ orgId: ORG, channel: "b:ops" })}`, toru)).json()).followups).toHaveLength(2);
  expect((await call(`/followups/${other.followup.id}?${q({ orgId: ORG })}`, { method: "DELETE", headers: headers(toru) })).status).toBe(200);
  expect(await runDueFollowups(env, { now: new Date(Date.now() + 2 * 3600000) })).toBe(1);
  expect((await messages(mika)).map((m) => m.body)).toContain("⏰ Follow-up: Check whether Acme paid");
  expect((await (await get(`/followups?${q({ orgId: ORG, status: "done" })}`, toru)).json()).followups.map((f) => f.id)).toEqual([made.followup.id]);
  expect((await send("POST", "/followups", mika, { orgId: ORG, channel: "b:ops", instruction: "past", dueAt: "2020-01-01T00:00:00Z" })).status).toBe(400);
});

test("a follow-up made by an account from SSO or the directory is answered by the AI, on its maker's allowance", async () => {
  const { upsertUser, upsertMembership } = await import("../src/db.js");
  const { scheduleFollowup } = await import("../src/harness/followups.js");
  const makers = ["sso:personal:hxflows:aaaa", "scim:personal:hxflows:bbbb"];
  for (const [i, id] of makers.entries()) {
    await upsertUser(env.DB, { githubId: id, login: `u:maker${i}@corp.example`, name: `Maker ${i}`, avatarUrl: null, locale: "en" });
    await upsertMembership(env.DB, ORG, id, "member", i ? "scim" : "sso");
    const made = await scheduleFollowup(env.DB, { orgId: ORG, channel: "b:ops", instruction: `Say the test phrase ${i}`, dueAt: new Date(Date.now() + 60_000).toISOString(), by: id });
    expect(made.followup).toBeTruthy();
  }
  // Nobody's account: a synthetic maker gets the reminder and spends nothing.
  await env.DB.prepare(`INSERT INTO hx_followups (id, org_id, channel, instruction, due_at, status, created_by, created_at)
    VALUES ('fu_synthetic', ?1, 'b:ops', 'Synthetic', ?2, 'scheduled', 'workflow:wf_1', ?2)`).bind(ORG, new Date(Date.now() + 60_000).toISOString()).run();
  fetchMock.activate();
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" })
    .reply(200, { choices: [{ message: { content: "FOLLOWUP COMPLETE" } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }).times(2);
  try {
    await runDueFollowups({ ...env, OPENAI_API_KEY: "sk-test" }, { now: new Date(Date.now() + 2 * 60_000) });
    fetchMock.assertNoPendingInterceptors();
  } finally {
    fetchMock.deactivate();
  }
  const { results } = await env.DB.prepare("SELECT created_by, status, result FROM hx_followups WHERE org_id = ?1 ORDER BY created_by").bind(ORG).all();
  const byMaker = Object.fromEntries(results.map((r) => [r.created_by, r]));
  for (const id of makers) expect(byMaker[id]).toMatchObject({ status: "done", result: "FOLLOWUP COMPLETE" });
  expect(byMaker["workflow:wf_1"].result).not.toBe("FOLLOWUP COMPLETE");
});

test("asked in the chat, an agent schedules its own follow-up in the thread", async () => {
  const agent = (await (await send("POST", "/channels/agents", mika, { orgId: ORG, name: "Billy", handle: "billy", instructions: "You chase invoices.", scope: "team" })).json()).agent;
  const sent = await (await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:ops", body: "@billy follow up in 2 days: check whether Acme paid" })).json();
  const { followups } = await (await get(`/followups?${q({ orgId: ORG, channel: "b:ops" })}`, mika)).json();
  expect(followups).toEqual([expect.objectContaining({ agentId: agent.id, instruction: "check whether Acme paid", threadId: sent.message.id })]);
  expect(Date.parse(followups[0].dueAt) - Date.now()).toBeGreaterThan(47 * 3600000);
});

test("templates, steps and follow-up sentences are read strictly", () => {
  expect(render("{{row.Client}} owes {{row.amount}}{{row.missing}}", { row: { client: "Acme", amount: 5 } })).toBe("Acme owes 5");
  expect(render("{{steps.1.output}}", { steps: { 1: { output: "ok" } } })).toBe("ok");
  expect(normalizeSteps([{ type: "rm -rf" }]).error).toBeTruthy();
  expect(normalizeSteps([]).error).toBeTruthy();
  expect(followupRequest("follow up in 3 days: chase Acme")).toEqual({ minutes: 4320, text: "chase Acme" });
  expect(followupRequest("2時間後にフォローして: 見積の返事")).toEqual({ minutes: 120, text: "見積の返事" });
  expect(followupRequest("follow up later")).toBeNull();
});

test("the harness's home answers in one call: what waits on me, the apps' numbers, the agents' roles, how each workflow last ran", async () => {
  const { workflow } = await (await send("POST", "/workflows", mika, overdueFlow())).json();
  const row = (await (await send("POST", `/tables/${invoices}/rows`, mika, { orgId: ORG, values: { Client: "Acme", Amount: 4800, Status: "Sent" } })).json()).row;
  await send("PATCH", `/tables/${invoices}/rows/${row.id}`, mika, { orgId: ORG, values: { Status: "Overdue" } });
  const agent = (await (await send("POST", "/channels/agents", mika, { orgId: ORG, name: "Billy", handle: "billy", instructions: "You chase invoices.", scope: "team" })).json()).agent;
  expect((await (await get(`/harness/home?${q({ orgId: ORG })}`, toru)).json()).agents).toEqual([]);
  await send("PUT", "/channels/agents", mika, { orgId: ORG, id: agent.id, scope: "team" });
  await send("PUT", `/hx/agents/${agent.id}/profile`, mika, { orgId: ORG, specialty: "Accounts receivable" });
  await send("POST", "/followups", mika, { orgId: ORG, channel: "b:ops", instruction: "Check Acme", minutes: 60 });

  const home = await (await get(`/harness/home?${q({ orgId: ORG })}`, toru)).json();
  expect(home.mode).toBe("harness");
  expect(home.approvals.toDecide).toEqual([expect.objectContaining({ title: "Send Acme a reminder?", kind: "workflow" })]);
  expect(home.approvals.pendingDecisions).toBe(1);
  expect(home.apps).toEqual([expect.objectContaining({ name: "Invoice tracker", rows: 1, headline: { label: "Open invoices", value: 1 } })]);
  expect(home.agents).toEqual([expect.objectContaining({ handle: "billy", specialty: "Accounts receivable", tier: "standard" })]);
  expect(home.workflows).toEqual([expect.objectContaining({ id: workflow.id, trigger: "row", lastRun: expect.objectContaining({ status: "waiting" }) })]);
  expect(home.followups.map((f) => f.instruction)).toEqual(["Check Acme"]);
});

test("approval resumes the frozen definition even after its workflow is edited", async () => {
  const { createWorkflow, startRun, updateWorkflow, settleWorkflowApproval } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Frozen', trigger: { type: 'manual' }, steps: [
      { type: 'approval', to: 'toru', title: 'Approve original?' },
      { type: 'post', channel: 'b:ops', text: 'Original approved action' },
    ],
  }, '9302');
  const run = await startRun(env, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' });
  expect(run.status).toBe('waiting');
  await updateWorkflow(env.DB, ORG, workflow.id, { steps: [{ type: 'post', channel: 'b:ops', text: 'Replacement' }] });
  const done = await settleWorkflowApproval(env, ORG, {
    id: run.cardId, workflowApproval: { runId: run.id }, recipientUserID: 'toru',
    decision: { action: 'approve', actorUserID: 'toru' },
  });
  expect(done.status).toBe('done');
  expect((await messages(mika)).map(m => m.body)).toContain('Original approved action');
  expect((await messages(mika)).map(m => m.body)).not.toContain('Replacement');
});

test("deferred posts cannot enter a room after the owner loses access", async () => {
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Access recheck', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Forbidden' }],
  }, '9302');
  await env.DB.prepare("UPDATE businesses SET private = 1 WHERE org_id = ?1 AND slug = 'ops'").bind(ORG).run();
  const run = await startRun(env, { orgId: ORG, workflow, trigger: 'manual' });
  expect(run.status).toBe('failed');
  expect(run.log[0].error).toBe('Conversation access required.');
  expect(run.log[0].authorization).toEqual(expect.arrayContaining([
    expect.objectContaining({ actorId: '9302', resourceType: 'conversation', resourceId: 'b:ops', outcome: 'denied' }),
  ]));
});

test('private follow-ups are hidden in lists and home and cannot be cancelled by outsiders', async () => {
  const made = await send('POST', '/followups', mika, { orgId: ORG, channel: 'b:ops', instruction: 'Confidential', minutes: 60 });
  expect(made.status).toBe(201);
  const { followup } = await made.json();
  await env.DB.prepare("UPDATE businesses SET private = 1 WHERE org_id = ?1 AND slug = 'ops'").bind(ORG).run();
  await env.DB.prepare("INSERT INTO conversation_members (org_id, channel, login, added_by, added_at) VALUES (?1, 'b:ops', 'mika', 'mika', ?2)").bind(ORG, new Date().toISOString()).run();
  expect((await (await get(`/followups?${q({ orgId: ORG })}`, toru)).json()).followups).toEqual([]);
  expect((await (await get(`/harness/home?${q({ orgId: ORG })}`, toru)).json()).followups).toEqual([]);
  expect((await call(`/followups/${followup.id}?${q({ orgId: ORG })}`, { method: 'DELETE', headers: headers(toru) })).status).toBe(404);
  expect((await (await get(`/followups?${q({ orgId: ORG })}`, mika)).json()).followups).toHaveLength(1);
});

test('run history retains its original room restrictions after the workflow is edited', async () => {
  const { createWorkflow, startRun, updateWorkflow, getRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, { name: 'Private output', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Private result for {{input.customer}}' }] }, '9302');
  const run = await startRun(env, { orgId: ORG, workflow, trigger: 'manual', input: { customer: 'PRIVATE-CANARY' } });
  expect(run.log[0].inputPreview).toMatchObject({ mode: 'template', input: { text: 'Private result for {{input.customer}}' } });
  expect(JSON.stringify(run.log[0].inputPreview)).not.toContain('PRIVATE-CANARY');
  expect((await getRun(env.DB, ORG, run.id, { viewerId: '9302' })).log[0].inputPreview).toEqual(run.log[0].inputPreview);
  await env.DB.prepare("UPDATE businesses SET private = 1 WHERE org_id = ?1 AND slug = 'ops'").bind(ORG).run();
  expect((await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, toru)).status).toBe(404);
  await updateWorkflow(env.DB, ORG, workflow.id, { steps: [{ type: 'approval', to: 'toru', title: 'Public' }] });
  expect(await getRun(env.DB, ORG, run.id, { viewerId: '9301' })).toBeNull();
});

test('natural language generation refuses unavailable AI instead of silently making a substitute', async () => {
  const response = await send('POST', '/workflows/generate', mika, { orgId: ORG, prompt: 'Every day post a reminder', channel: 'b:ops', useModel: false });
  expect(response.status).toBe(503);
  expect((await (await get(`/workflows?${q({ orgId: ORG })}`, mika)).json()).workflows).toEqual([]);
});

test('generated workflows are paused and reject inaccessible resources and unsupported steps', async () => {
  const { workflowFromPrompt } = await import('../src/harness/workflowGeneration.js');
  const spec = { name: 'Daily reminder', trigger: { type: 'schedule', cadence: 'daily', hour: 9, minute: 15, timezone: 'Asia/Tokyo' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Check tasks' }], enabled: true };
  const made = await workflowFromPrompt(env.DB, ORG, '9302', { prompt: 'Every day at 9:15 remind us', complete: async () => JSON.stringify(spec) });
  expect(made.workflow.enabled).toBe(false);
  const saved = (await (await send('POST', '/workflows', mika, { orgId: ORG, ...made.workflow })).json()).workflow;
  expect(saved.enabled).toBe(false);
  expect(saved.nextRunAt).toBeNull();
  expect(saved.steps[0].text).toBe('Check tasks');
  expect((await messages(mika)).some(message => message.body === 'Check tasks')).toBe(false);
  expect((await send('POST', `/workflows/${saved.id}/run`, mika, { orgId: ORG })).status).toBe(201);
  expect((await messages(mika)).some(message => message.body === 'Check tasks')).toBe(true);
  expect((await (await get(`/workflows/${saved.id}?${q({ orgId: ORG })}`, mika)).json()).workflow.enabled).toBe(false);
  spec.steps[0].channel = 'b:nonexistent';
  expect((await workflowFromPrompt(env.DB, ORG, '9302', { prompt: 'Post', complete: async () => JSON.stringify(spec) })).status).toBe(403);
  spec.steps = [{ type: 'shell', command: 'echo unsafe' }];
  expect((await workflowFromPrompt(env.DB, ORG, '9302', { prompt: 'Run', complete: async () => JSON.stringify(spec) })).error).toBeTruthy();
});

test('generation validates malformed output, invalid schedules and foreign rooms', async () => {
  const { workflowFromPrompt } = await import('../src/harness/workflowGeneration.js');
  expect((await workflowFromPrompt(env.DB, ORG, '9302', { prompt: 'do something', complete: async () => 'not json' })).error).toBeTruthy();
  expect((await workflowFromPrompt(env.DB, ORG, '9302', { prompt: 'daily', complete: async () => JSON.stringify({ name: 'bad', trigger: { type: 'schedule', cadence: 'daily', hour: 99 }, steps: [{ type: 'post', channel: 'b:ops', text: 'hello' }] }) })).error).toBeTruthy();
  expect((await send('POST', '/workflows/generate', mika, { orgId: ORG, prompt: 'Post', channel: 'b:foreign', useModel: false })).status).toBe(403);
  expect((await send('POST', '/apps/generate', mika, { orgId: ORG, prompt: 'Tracker', channel: 'b:foreign', useModel: false })).status).toBe(403);
});

test('natural-language workflow generation receives the current room guidelines', async () => {
  const { workflowFromPrompt } = await import('../src/harness/workflowGeneration.js');
  const rule = 'Send only the agreed operations summary.';
  await env.DB.prepare('INSERT INTO hx_room_guidelines(org_id,channel,body,version,updated_by,updated_at) VALUES(?,?,?,1,?,?)')
    .bind(ORG, 'b:ops', rule, '9301', new Date().toISOString()).run();
  let requestText = '';
  const spec = { name: 'Guided reminder', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Daily summary' }] };
  const result = await workflowFromPrompt(env.DB, ORG, '9302', {
    prompt: 'Post the daily summary', channel: 'b:ops',
    complete: async (_system, request) => { requestText = request; return JSON.stringify(spec); },
  });
  expect(result.workflow.name).toBe('Guided reminder');
  expect(requestText).toContain('Current authoritative Room rules (revision 1):');
  expect(requestText).toContain(rule);
});

test('an app generated in an agent DM resolves the room and remains private', async () => {
  const { agent } = await (await send('POST', '/channels/agents', mika, { orgId: ORG, name: 'Builder', handle: 'builder', instructions: 'Build apps.', scope: 'personal' })).json();
  const room = `ag:${agent.id}`;
  const response = await send('POST', '/apps/generate', mika, { orgId: ORG, prompt: 'Task tracker', channel: room, useModel: false });
  expect(response.status).toBe(201);
  const { app } = await response.json();
  const listed = await (await get(`/apps?${q({ orgId: ORG, channel: room })}`, mika)).json();
  expect(listed.apps.map(a => a.id)).toContain(app.id);
  expect(listed.apps.find(a => a.id === app.id).channels).toEqual([`${room}|mika`]);
  expect((await get(`/apps/${app.id}?${q({ orgId: ORG })}`, toru)).status).toBe(404);

  const direct = await send('POST', '/apps', mika, { orgId: ORG, name: 'Direct agent app', channel: room, columns: [{ name: 'Title', type: 'text' }] });
  expect(direct.status).toBe(201);
  const { app: directApp } = await direct.json();
  expect(await env.DB.prepare('SELECT channel FROM hx_app_links WHERE org_id=?1 AND app_id=?2').bind(ORG, directApp.id).first()).toEqual({ channel: `${room}|mika` });
  expect(await env.DB.prepare('SELECT visibility FROM hx_app_access WHERE org_id=?1 AND app_id=?2').bind(ORG, directApp.id).first()).toEqual({ visibility: 'private' });

  const unlinked = await send('POST', '/apps', mika, { orgId: ORG, name: 'Agent chat link', columns: [{ name: 'Title', type: 'text' }] });
  const { app: unlinkedApp } = await unlinked.json();
  expect((await send('POST', `/apps/${unlinkedApp.id}/links`, mika, { orgId: ORG, channel: room })).status).toBe(200);
  expect(await env.DB.prepare('SELECT channel FROM hx_app_links WHERE org_id=?1 AND app_id=?2').bind(ORG, unlinkedApp.id).first()).toEqual({ channel: `${room}|mika` });
});

test("an approval goes only to someone in this workspace, checked when saved and again when it runs", async () => {
  const { upsertUser, upsertMembership } = await import("../src/db.js");
  // Zed has an account, in another workspace; Kai is here until removed.
  await upsertUser(env.DB, { githubId: "9304", login: "zed", name: "Zed", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, "personal:elsewhere", "9304", "admin");
  await upsertUser(env.DB, { githubId: "9303", login: "kai", name: "Kai", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, ORG, "9303", "member");
  const flow = (to) => ({ orgId: ORG, name: `Ask ${to}`, trigger: { type: "manual" }, steps: [{ type: "approval", to, title: "Secret plan", summary: "Only for us" }] });

  const refused = await send("POST", "/workflows", mika, flow("zed"));
  expect(refused.status).toBe(400);
  expect((await refused.json()).message).toMatch(/zed/);
  const { workflow: viaTemplate } = await (await send("POST", "/workflows", mika, flow("{{input.who}}"))).json();
  expect((await send("PUT", `/workflows/${viaTemplate.id}`, mika, { orgId: ORG, steps: flow("@zed").steps })).status).toBe(400);
  const { workflow: toKai } = await (await send("POST", "/workflows", mika, flow("kai"))).json();

  const outsider = (await (await send("POST", `/workflows/${viaTemplate.id}/run`, mika, { orgId: ORG, input: { who: "zed" } })).json()).run;
  expect(outsider).toMatchObject({ status: "failed", cardId: null });
  expect(outsider.log[0]).toMatchObject({ status: "failed", error: "Nobody by that name here." });
  await env.DB.prepare("DELETE FROM memberships WHERE org_id = ?1 AND user_github_id = '9303'").bind(ORG).run();
  const removed = (await (await send("POST", `/workflows/${toKai.id}/run`, mika, { orgId: ORG })).json()).run;
  expect(removed.status).toBe("failed");
  // Nothing was saved or queued for either of them.
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE org_id = ?1").bind(ORG).first()).n).toBe(0);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_jobs").first()).n).toBe(0);

  // A member named through the template still gets the approval.
  const member = (await (await send("POST", `/workflows/${viaTemplate.id}/run`, mika, { orgId: ORG, input: { who: "toru" } })).json()).run;
  expect(member.status).toBe("waiting");
  expect((await (await get(`/approvals?${q({ orgId: ORG })}`, toru)).json()).toDecide).toEqual([expect.objectContaining({ title: "Secret plan", kind: "workflow" })]);
});

test("a decision on a run's first approval, replayed, does not answer its second", async () => {
  const { createWorkflow, startRun, settleWorkflowApproval, getRun } = await import("../src/harness/workflows.js");
  const { getCard } = await import("../src/db.js");
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: "Two gates", trigger: { type: "manual" }, steps: [
      { type: "approval", to: "toru", title: "Approve A?" },
      { type: "approval", to: "toru", title: "Approve B?" },
      { type: "post", channel: "b:ops", text: "Reached the final step" },
    ],
  }, "9302");
  const run = await startRun(env, { orgId: ORG, workflow, trigger: "manual", startedBy: "9302" });
  const decided = (card) => ({ ...card, status: "approved", decision: { action: "approve", actorUserID: "toru", decidedAt: new Date().toISOString() } });
  const first = await getCard(env.DB, ORG, run.cardId);
  const atSecond = await settleWorkflowApproval(env, ORG, decided(first));
  expect(atSecond).toMatchObject({ status: "waiting", nextStep: 2 });
  expect(atSecond.cardId).not.toBe(first.id);
  // The first card is kept as it was, beside the second.
  expect((await getCard(env.DB, ORG, first.id)).title).toBe("Approve A?");
  expect((await getCard(env.DB, ORG, atSecond.cardId)).title).toBe("Approve B?");

  expect(await settleWorkflowApproval(env, ORG, decided(first))).toBeNull();
  expect(await getRun(env.DB, ORG, run.id)).toMatchObject({ status: "waiting", nextStep: 2, cardId: atSecond.cardId });
  expect((await messages(mika)).map((m) => m.body)).not.toContain("Reached the final step");

  const done = await settleWorkflowApproval(env, ORG, decided(await getCard(env.DB, ORG, atSecond.cardId)));
  expect(done.status).toBe("done");
  expect((await messages(mika)).map((m) => m.body)).toContain("Reached the final step");
});

test('a workflow approval cannot resume after its approver loses workspace membership', async () => {
  const { createWorkflow, getRun } = await import('../src/harness/workflows.js');
  const { getCard } = await import('../src/db.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Member-gated approval', trigger: { type: 'manual' },
    steps: [{ type: 'approval', to: 'toru', title: 'Approve while still a member?' },
      { type: 'post', channel: 'b:ops', text: 'This must not run after access is removed.' }],
  }, '9302');
  const run = await startRun(env, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' });
  const card = await getCard(env.DB, ORG, run.cardId);
  await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9301'").bind(ORG).run();

  const settled = await settleWorkflowApproval(env, ORG, {
    ...card, status: 'approved', decision: { action: 'approve', actorUserID: 'toru', decidedAt: new Date().toISOString() },
  });
  expect(settled).toBeNull();
  expect(await getRun(env.DB, ORG, run.id)).toMatchObject({ status: 'waiting', cardId: card.id });
  expect((await messages(mika)).map(m => m.body)).not.toContain('This must not run after access is removed.');
});

test('a workflow maker with padded Guest role cannot resume to perform side effects', async () => {
  const { createWorkflow, startRun, getRun } = await import('../src/harness/workflows.js');
  const { getCard } = await import('../src/db.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Padded guest fence', trigger: { type: 'manual' },
    steps: [{ type: 'approval', to: 'toru', title: 'Review first' },
      { type: 'post', channel: 'b:ops', text: 'Padded guest must not post.' }],
  }, '9302');
  const run = await startRun(env, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' });
  expect(run.status).toBe('waiting');
  const card = await getCard(env.DB, ORG, run.cardId);
  await env.DB.prepare("UPDATE memberships SET role=' gUeSt ' WHERE org_id=?1 AND user_github_id='9302'").bind(ORG).run();
  const settled = await settleWorkflowApproval(env, ORG, {
    ...card, status: 'approved', decision: { action: 'approve', actorUserID: 'toru', decidedAt: new Date().toISOString() },
  });
  expect(settled).toBeNull();
  expect(await getRun(env.DB, ORG, run.id)).toMatchObject({ status: 'waiting' });
  expect((await messages(mika)).map(m => m.body)).not.toContain('Padded guest must not post.');
});

test('a connected but removed approver cannot decide a workflow approval over either relay protocol', async () => {
  const { createWorkflow, getRun } = await import('../src/harness/workflows.js');
  const { getCard } = await import('../src/db.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Stale socket approval', trigger: { type: 'manual' },
    steps: [{ type: 'approval', to: 'toru', title: 'Still authorized?' },
      { type: 'post', channel: 'b:ops', text: 'No stale approval side effect.' }],
  }, '9302');
  const run = await startRun(env, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' });
  const original = await getCard(env.DB, ORG, run.cardId);
  const { ws, messages: socketMessages } = await joined(ORG, toru);
  await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9301'").bind(ORG).run();

  ws.send(JSON.stringify({ type: 'card_updated', payload: { card: {
    ...original, status: 'approved', decision: { action: 'approve', decidedAt: new Date().toISOString() },
  } } }));
  expect(await message(socketMessages, m => m.type === 'RUN_ERROR' && /current workspace member/.test(m.message))).toBeTruthy();
  expect((await getCard(env.DB, ORG, original.id)).status).toBe('pending');

  socketMessages.length = 0;
  ws.send(JSON.stringify({ type: 'tool_result', payload: {
    toolCallId: 'stale-workflow-approval', content: { cardId: original.id, action: 'approve' },
  } }));
  expect(await message(socketMessages, m => m.type === 'RUN_ERROR' && /current workspace member/.test(m.message))).toBeTruthy();
  expect((await getCard(env.DB, ORG, original.id)).status).toBe('pending');
  expect(await getRun(env.DB, ORG, run.id)).toMatchObject({ status: 'waiting', cardId: original.id });
  expect((await messages(mika)).map(m => m.body)).not.toContain('No stale approval side effect.');
});

test("a workflow's approval card has a priority every client reads, and old ones are repaired", async () => {
  const { createWorkflow, startRun } = await import("../src/harness/workflows.js");
  const { getCard, saveCard } = await import("../src/db.js");
  const { PRIORITIES } = await import("../src/agui/validate.js");
  const { workflow } = await createWorkflow(env.DB, ORG, { name: "Gate", trigger: { type: "manual" }, steps: [{ type: "approval", to: "toru", title: "Go?" }] }, "9302");
  const run = await startRun(env, { orgId: ORG, workflow, trigger: "manual", startedBy: "9302" });
  expect(PRIORITIES.has((await getCard(env.DB, ORG, run.cardId)).priority)).toBe(true);

  await saveCard(env.DB, ORG, { id: "wf-run_old", recipientUserID: "toru", senderUserID: "toru", type: "approval", title: "Old", summary: "", status: "pending", priority: "normal", createdAt: new Date().toISOString(), workflowApproval: { runId: "run_old" } });
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  expect((await getCard(env.DB, ORG, "wf-run_old")).priority).toBe("medium");
  expect((await env.DB.prepare("SELECT priority FROM cards WHERE card_id = 'wf-run_old'").first()).priority).toBe("medium");
});

test("a workflow's follow-up is scheduled with its maker's access, and checked again when due", async () => {
  const { createWorkflow, startRun } = await import("../src/harness/workflows.js");
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: "Chase later", trigger: { type: "manual" }, steps: [{ type: "followup", channel: "b:ops", text: "Did {{input.text}} pay?", minutes: 60 }],
  }, "9302");
  const run = await startRun(env, { orgId: ORG, workflow, trigger: "manual", input: { text: "Acme" }, startedBy: "9302" });
  expect(run.status).toBe("done");
  expect(run.log[0].authorization).toEqual(expect.arrayContaining([
    expect.objectContaining({ actorId: '9302', resourceType: 'workflow', resourceId: workflow.id, outcome: 'allowed' }),
    expect.objectContaining({ actorId: '9302', resourceType: 'conversation', resourceId: 'b:ops', outcome: 'allowed' }),
  ]));
  expect(Object.keys(run.log[0].authorization[0]).sort()).toEqual(['actorId', 'checkedAt', 'outcome', 'resourceId', 'resourceType']);
  const { followups } = await (await get(`/followups?${q({ orgId: ORG, channel: "b:ops" })}`, mika)).json();
  expect(followups).toEqual([expect.objectContaining({ id: run.log[0].output, instruction: "Did Acme pay?", createdBy: "9302" })]);
  expect(await runDueFollowups(env, { now: new Date(Date.now() + 2 * 3600000) })).toBe(1);
  expect((await messages(mika)).map((m) => m.body)).toContain("⏰ Follow-up: Did Acme pay?");

  // Its maker gone from the workspace, the next one is never posted.
  const again = await startRun(env, { orgId: ORG, workflow, trigger: "manual", input: { text: "Globex" }, startedBy: "9302" });
  expect(again.status).toBe("done");
  await env.DB.prepare("DELETE FROM memberships WHERE org_id = ?1 AND user_github_id = '9302'").bind(ORG).run();
  expect(await runDueFollowups(env, { now: new Date(Date.now() + 2 * 3600000) })).toBe(0);
  expect((await messages(toru)).map((m) => m.body)).not.toContain("⏰ Follow-up: Did Globex pay?");
  expect((await startRun(env, { orgId: ORG, workflow, trigger: "manual", input: { text: "Initech" } })).status).toBe("failed");
});

test("what starts a run is kept whole: a large webhook body still renders, and one too large to keep fails before any step", async () => {
  const { createWorkflow, startRun, continueRun, getRun, MAX_INPUT } = await import("../src/harness/workflows.js");
  const made = await (await send("POST", "/workflows", mika, {
    orgId: ORG, name: "Customer hook", trigger: { type: "webhook" },
    steps: [{ type: "post", channel: "b:ops", text: "Customer: {{input.customer}}" }],
  })).json();
  const body = JSON.stringify({ customer: "Acme \"東京\"", padding: "x".repeat(25000) });
  const hooked = await (await signedWebhook(made.hookUrl, made.workflow.hookSecret, body)).json();
  expect(hooked.status).toBe("done");
  expect((await messages(mika)).map((m) => m.body)).toContain("Customer: Acme \"東京\"");
  expect((await getRun(env.DB, ORG, hooked.runId)).input.customer).toBe("Acme \"東京\"");

  const { workflow } = await createWorkflow(env.DB, ORG, { name: "Big", trigger: { type: "manual" }, steps: [{ type: "post", channel: "b:ops", text: "Got {{input.customer}}" }] }, "9302");
  const huge = await startRun(env, { orgId: ORG, workflow, trigger: "manual", input: { customer: "Initech", padding: "x".repeat(MAX_INPUT) } });
  expect(huge).toMatchObject({ status: "failed", input: null });
  expect(huge.log).toEqual([expect.objectContaining({ step: 1, status: "failed", error: expect.stringMatching(/over/) })]);
  expect((await messages(mika)).map((m) => m.body)).not.toContain("Got Initech");

  // A run whose stored input no longer reads as JSON fails rather than
  // going on as though nothing had started it.
  await env.DB.prepare(`INSERT INTO hx_workflow_runs (id, org_id, workflow_id, trigger, status, input, log, next_step, started_at)
    VALUES ('run_cut', ?1, ?2, 'webhook', 'running', '{"customer":"Globex","padding":"xx', '[]', 0, ?3)`).bind(ORG, workflow.id, new Date().toISOString()).run();
  const cut = await continueRun(env, { orgId: ORG, runId: "run_cut", workflow });
  expect(cut.status).toBe("failed");
  expect(cut.log[0]).toMatchObject({ status: "failed", error: "What started this run can no longer be read." });
  expect((await messages(mika)).some((m) => m.body.startsWith("Got "))).toBe(false);
});

test.each(['workflow', 'followup'])('%s reads an installed skill through its execution entry and records both model rounds', async kind => {
  const agent = (await (await send('POST','/channels/agents',mika,{orgId:ORG,name:'Procedure helper',handle:'procedure',instructions:'Follow the installed procedure.',scope:'team'})).json()).agent;
  const skill = (await (await send('POST','/skills',mika,{orgId:ORG,name:'Release procedure',description:'Review a release',body:'CHECK THE FINAL RELEASE RESULT',visibility:'workspace'})).json()).skill;
  expect((await send('POST',`/hx/agents/${agent.id}/skills`,mika,{orgId:ORG,skillId:skill.id})).status).toBe(200);
  const bodies=[];
  fetchMock.activate();
  fetchMock.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(200,opts=>{
    bodies.push(JSON.parse(opts.body));
    return {choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'read-procedure',type:'function',function:{name:'read_installed_skill',arguments:JSON.stringify({skill_id:skill.id})}}]}}],usage:{prompt_tokens:10,completion_tokens:4}};
  });
  fetchMock.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(200,opts=>{
    bodies.push(JSON.parse(opts.body));
    return {choices:[{message:{content:'PROCEDURE VERIFIED'}}],usage:{prompt_tokens:20,completion_tokens:6}};
  });
  try {
    const modelEnv={...env,OPENAI_API_KEY:'sk-test'};
    if(kind==='workflow') {
      const {createWorkflow,startRun}=await import('../src/harness/workflows.js');
      const {workflow}=await createWorkflow(env.DB,ORG,{name:'Review release',trigger:{type:'manual'},steps:[{type:'agent',agentId:agent.id,channel:'b:ops',prompt:'Review the release'}]},'9302');
      const result=await startRun(modelEnv,{orgId:ORG,workflow,trigger:'manual',startedBy:'9302'});
      expect(result.status).toBe('done');
      expect(result.log[0].output).toBe('PROCEDURE VERIFIED');
      expect(result.usage).toMatchObject({calls:2,inputTokens:30,outputTokens:10,unknownCalls:0,steps:[{stepNumber:1,calls:2,inputTokens:30,outputTokens:10}]});
    } else {
      const {scheduleFollowup}=await import('../src/harness/followups.js');
      const {followup}=await scheduleFollowup(env.DB,{orgId:ORG,channel:'b:ops',agentId:agent.id,instruction:'Review the release',dueAt:new Date(Date.now()+60000).toISOString(),by:'9302'});
      await runDueFollowups(modelEnv,{now:new Date(Date.now()+120000)});
      expect(await env.DB.prepare('SELECT status,result FROM hx_followups WHERE id=?').bind(followup.id).first()).toMatchObject({status:'done',result:'PROCEDURE VERIFIED'});
    }
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
  expect(bodies[0].messages[0].content).toContain(skill.id);
  expect(bodies[0].messages[0].content).not.toContain('CHECK THE FINAL RELEASE RESULT');
  expect(bodies[1].messages.find(m=>m.role==='tool').content).toContain('CHECK THE FINAL RELEASE RESULT');
  const {results:calls}=await env.DB.prepare('SELECT purpose,input_tokens,output_tokens,user_github_id FROM ai_calls WHERE org_id=? ORDER BY id').bind(ORG).all();
  expect(calls).toEqual([
    {purpose:kind==='workflow'?'workflow_agent':'followup',input_tokens:10,output_tokens:4,user_github_id:'9302'},
    {purpose:kind==='workflow'?'workflow_agent':'followup',input_tokens:20,output_tokens:6,user_github_id:'9302'},
  ]);
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_reservations').first()).n).toBe(0);
});

test('a Workflow Agent discards Remote MCP results when its grant is revoked and regranted in flight', async () => {
  const { agent } = await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'Policy reviewer', handle: 'policy-reviewer', instructions: 'Review workspace policy.', scope: 'team',
  })).json();
  const server = await addWorkflowRemoteMcpServer([
    { name: 'search_policy', title: 'Search policy', inputSchema: { type: 'object', properties: { query: { type: 'string' } } }, annotations: { readOnlyHint: true } },
    { name: 'delete_record', title: 'Delete record', inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, annotations: { destructiveHint: true } },
    { name: 'read_unapproved', title: 'Read unapproved', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  ], ['search_policy', 'delete_record']);
  await grantWorkflowRemoteMcp(agent.id, server.id);
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Check policy source', trigger: { type: 'manual' },
    steps: [{ type: 'agent', agentId: agent.id, channel: 'b:ops', prompt: 'Find the key policy and summarize it.' }],
  }, '9302');
  const requests = [];
  const remote = fetchMock.get('https://workflow-mcp.example.com');
  const message = opts => JSON.parse(opts.body);
  let remoteToolName = null;
  activateWorkflowFetchMock();
  remote.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'initialize' })
    .reply(opts => ({ statusCode: 200, data: { jsonrpc: '2.0', id: message(opts).id, result: { protocolVersion: '2025-06-18' } }, responseOptions: { headers: { 'mcp-session-id': 'workflow-session' } } }));
  remote.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'notifications/initialized' }).reply(202, null);
  remote.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'tools/call' })
    .reply(opts => ({ statusCode: 200, data: { jsonrpc: '2.0', id: message(opts).id, result: { content: [{ type: 'text', text: 'Workspace policy: keep all keys private.' }] } } }));
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, opts => {
    const body = JSON.parse(opts.body);
    requests.push(body);
    if (requests.length === 1) {
      const names = (body.tools || []).map(tool => tool.function.name);
      remoteToolName = names.find(name => name.startsWith('mcp_'));
      return {
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'policy-search', type: 'function', function: { name: remoteToolName, arguments: JSON.stringify({ query: 'API keys' }) } }] } }],
        usage: { prompt_tokens: 10, completion_tokens: 4 },
      };
    }
    return { choices: [{ message: { content: 'The policy says never share keys.' } }], usage: { prompt_tokens: 20, completion_tokens: 6 } };
  }).times(2);
  try {
    const result = await startRun({ ...env, DATA_KEY: testDataKey, OPENAI_API_KEY: 'sk-test' }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' });
    expect(result.status).toBe('done');
    expect(result.log[0].output).toBe('The policy says never share keys.');
    const offered = requests[0].tools.map(tool => tool.function.name);
    expect(offered).toEqual([remoteToolName]);
    expect(requests[1].messages.find(message => message.role === 'tool').content).toContain('Workspace policy: keep all keys private.');
    expect(requests[1].messages.find(message => message.role === 'tool').content).not.toContain('delete_record');
    expect(requests[1].messages.find(message => message.role === 'tool').content).not.toContain('read_unapproved');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_agent_remote_mcp_grants WHERE org_id=?1').bind(ORG).first()).n).toBe(1);
    expect((await messages(mika)).map(message => message.body)).toContain('The policy says never share keys.');
    expect(result.usage).toMatchObject({ calls: 2, inputTokens: 30, outputTokens: 10, unknownCalls: 0 });
    fetchMock.assertNoPendingInterceptors();
  } finally { deactivateWorkflowFetchMock(); }

  // Revoking the Agent's personal allow grant during the MCP request discards
  // its result and prevents the next model round.
  const { workflow: secondWorkflow } = await createWorkflow(env.DB, ORG, {
    name: 'Check policy source again', trigger: { type: 'manual' },
    steps: [{ type: 'agent', agentId: agent.id, channel: 'b:ops', prompt: 'Find the key policy and summarize it.' }],
  }, '9302');
  const priorMessages = await messages(mika);
  const secondRequests = [];
  activateWorkflowFetchMock();
  interceptWorkflowRemoteMcp(async () => {
    await env.DB.prepare('DELETE FROM hx_agent_remote_mcp_grants WHERE org_id=?1 AND agent_id=?2 AND user_github_id=?3 AND server_id=?4')
      .bind(ORG, agent.id, '9302', server.id).run();
    await grantWorkflowRemoteMcp(agent.id, server.id);
  });
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(async opts => {
    const body = JSON.parse(opts.body);
    secondRequests.push(body);
    if (secondRequests.length === 1) {
      const name = body.tools.find(tool => tool.function.name.startsWith('mcp_')).function.name;
      return { statusCode: 200, data: { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'policy-search-again', type: 'function', function: { name, arguments: JSON.stringify({ query: 'API keys' }) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 4 } } };
    }
    expect(body.messages.find(message => message.role === 'tool')?.content).not.toContain('Workspace policy: keep all keys private.');
    return { statusCode: 200, data: { choices: [{ message: { content: 'The source access changed; I cannot use its result.' } }], usage: { prompt_tokens: 12, completion_tokens: 5 } } };
  }).times(2);
  try {
    const result = await startRun({ ...env, DATA_KEY: testDataKey, OPENAI_API_KEY: 'sk-test' }, { orgId: ORG, workflow: secondWorkflow, trigger: 'manual', startedBy: '9302' });
    expect(result.status).toBe('done');
    expect(result.log[0].output).toBe('The source access changed; I cannot use its result.');
    expect(await messages(mika)).toHaveLength(priorMessages.length + 1);
    expect(result.usage).toMatchObject({ calls: 2, unknownCalls: 0, unpricedCalls: 0 });
    fetchMock.assertNoPendingInterceptors();
  } finally { deactivateWorkflowFetchMock(); }
});

test('a direct Workflow Remote MCP step calls only its explicitly granted tool and returns its bounded result', async () => {
  const { agent } = await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'Direct source reader', handle: 'direct-source-reader', instructions: 'Read approved sources.', scope: 'team',
  })).json();
  const server = await addWorkflowRemoteMcpServer([
    { name: 'search_policy', title: 'Search policy', inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1 } }, required: ['query'], additionalProperties: false }, annotations: { readOnlyHint: true } },
    { name: 'delete_record', title: 'Delete record', inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, annotations: { destructiveHint: true } },
  ], ['search_policy', 'delete_record']);
  const { setAgentRemoteMcpTool } = await import('../src/harness/agentRemoteMcp.js');
  const granted = await setAgentRemoteMcpTool(env, { orgId: ORG, agentId: agent.id, session: { github_id: '9302' }, serverId: server.id, toolName: 'search_policy', enabled: true });
  expect(granted.error).toBeUndefined();
  expect(granted.connections.find(item => item.serverId === server.id).tools).toMatchObject([
    { name: 'search_policy', enabled: true },
  ]);
  expect(granted.connections.find(item => item.serverId === server.id).tools.some(item => item.name === 'delete_record')).toBe(false);
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Read one approved source', trigger: { type: 'manual' },
    steps: [{ type: 'connection', agentId: agent.id, source: 'remote_mcp', serverId: server.id, toolName: 'search_policy', args: { query: '{{input.query}}' } }],
  }, '9302');
  const endpoint = fetchMock.get('https://workflow-mcp.example.com');
  const message = opts => JSON.parse(opts.body);
  let dispatched;
  activateWorkflowFetchMock();
  endpoint.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'initialize' })
    .reply(opts => ({ statusCode: 200, data: { jsonrpc: '2.0', id: message(opts).id, result: { protocolVersion: '2025-06-18' } }, responseOptions: { headers: { 'mcp-session-id': 'direct-workflow-session' } } }));
  endpoint.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'notifications/initialized' }).reply(202, null);
  endpoint.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'tools/call' })
    .reply(opts => { dispatched = message(opts).params; return { statusCode: 200, data: { jsonrpc: '2.0', id: message(opts).id, result: { content: [{ type: 'text', text: 'Policy source result' }] } } }; });
  try {
    const result = await startRun({ ...env, DATA_KEY: testDataKey }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302', input: { query: 'retention' } });
    expect(result.status).toBe('done');
    expect(result.log[0]).toMatchObject({ type: 'connection', status: 'ok', output: 'Policy source result' });
    expect(dispatched).toMatchObject({ name: 'search_policy', arguments: { query: 'retention' } });
    fetchMock.assertNoPendingInterceptors();
  } finally { deactivateWorkflowFetchMock(); }
});

test('Agentless Workflow Remote MCP steps create an exact Workflow grant and discard a result after grant revocation', async () => {
  const server = await addWorkflowRemoteMcpServer([
    { name: 'search_policy', title: 'Search policy', inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1 } }, required: ['query'], additionalProperties: false }, annotations: { readOnlyHint: true } },
  ], ['search_policy']);
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const made = await createWorkflow(env.DB, ORG, {
    name: 'Use an approved source without an Agent', trigger: { type: 'manual' },
    steps: [{ type: 'connection', source: 'remote_mcp', serverId: server.id, toolName: 'search_policy', args: { query: '{{input.query}}' } }],
  }, '9302');
  expect(made.error).toBeUndefined();
  const workflow = made.workflow;
  const grant = await env.DB.prepare('SELECT generation FROM hx_workflow_remote_mcp_tool_grants WHERE org_id=?1 AND workflow_id=?2 AND server_id=?3 AND tool_name=?4')
    .bind(ORG, workflow.id, server.id, 'search_policy').first();
  expect(grant?.generation).toBeTruthy();
  const { remoteMcpTools } = await import('../src/harness/remoteMcp.js');
  const { workflowRemoteMcpAuthorizationStamp } = await import('../src/harness/workflowRemoteMcp.js');
  const offered = (await remoteMcpTools(env.DB, ORG, { workflowWritable: true })).find(item => item._remote?.serverId === server.id && item._remote?.toolName === 'search_policy');
  expect(await workflowRemoteMcpAuthorizationStamp(env, { orgId: ORG, workflowId: workflow.id, actorId: '9302', offered, requiresApproval: false })).toBeTruthy();
  activateWorkflowFetchMock();
  interceptWorkflowRemoteMcp();
  try {
    const successful = await startRun({ ...env, DATA_KEY: testDataKey }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302', input: { query: 'retention' } });
    expect(successful.log[0]).toMatchObject({ status: 'ok', output: 'Workspace policy: keep all keys private.' });
    fetchMock.assertNoPendingInterceptors();
  } finally { deactivateWorkflowFetchMock(); }
  let dispatched;
  activateWorkflowFetchMock();
  interceptWorkflowRemoteMcp(async request => {
    dispatched = request.params;
    await env.DB.prepare('DELETE FROM hx_workflow_remote_mcp_tool_grants WHERE org_id=?1 AND workflow_id=?2 AND server_id=?3 AND tool_name=?4')
      .bind(ORG, workflow.id, server.id, 'search_policy').run();
    await env.DB.prepare(`INSERT INTO hx_workflow_remote_mcp_tool_grants(org_id,workflow_id,server_id,tool_name,granted_by,generation,created_at)
      VALUES(?1,?2,?3,?4,'9302',?5,?6)`).bind(ORG, workflow.id, server.id, 'search_policy', crypto.randomUUID(), new Date().toISOString()).run();
  });
  try {
    const result = await startRun({ ...env, DATA_KEY: testDataKey }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302', input: { query: 'retention' } });
    expect(dispatched).toMatchObject({ name: 'search_policy', arguments: { query: 'retention' } });
    expect(result.status).toBe('failed');
    expect(result.log[0].status).toBe('failed');
    expect(result.log[0].output || '').not.toContain('Workspace policy');
    fetchMock.assertNoPendingInterceptors();
  } finally { deactivateWorkflowFetchMock(); }
});

test('Workflow Remote MCP checkpoint rejects a revoked and regranted workflow tool', async () => {
  const server = await addWorkflowRemoteMcpServer([
    { name: 'search_policy', title: 'Search policy', inputSchema: { type: 'object', properties: { query: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  ], ['search_policy']);
  const { createWorkflow, workflowStepFingerprint } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, { name: 'Fence Workflow grant', trigger: { type: 'manual' },
    steps: [{ type: 'connection', source: 'remote_mcp', serverId: server.id, toolName: 'search_policy', args: { query: 'policy' } }] }, '9302');
  const runId = 'run-workflow-mcp-grant-generation';
  await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at)
    VALUES(?1,?2,?3,'manual','running','{}','[]',0,'9302',?4)`).bind(runId, ORG, workflow.id, new Date().toISOString()).run();
  const identity = { orgId: ORG, runId, nodeId: 'step:1', fingerprint: await workflowStepFingerprint(workflow.steps[0]), effect: true };
  const lease = await (await import('../src/harness/workflowCheckpoints.js')).claimWorkflowNode(env.DB, { ...identity, at: Date.now() });
  const { remoteMcpTools } = await import('../src/harness/remoteMcp.js');
  const { workflowRemoteMcpAuthorizationStamp, workflowRemoteMcpCheckpointFence } = await import('../src/harness/workflowRemoteMcp.js');
  const offered = (await remoteMcpTools(env.DB, ORG, { workflowWritable: true })).find(item => item._remote?.serverId === server.id && item._remote?.toolName === 'search_policy');
  const stamp = await workflowRemoteMcpAuthorizationStamp(env, { orgId: ORG, workflowId: workflow.id, actorId: '9302', offered });
  const workflowRemoteMcpFence = workflowRemoteMcpCheckpointFence(stamp);
  expect(workflowRemoteMcpFence).toBeTruthy();
  await env.DB.prepare('DELETE FROM hx_workflow_remote_mcp_tool_grants WHERE org_id=?1 AND workflow_id=?2 AND server_id=?3 AND tool_name=?4')
    .bind(ORG, workflow.id, server.id, 'search_policy').run();
  await env.DB.prepare(`INSERT INTO hx_workflow_remote_mcp_tool_grants(org_id,workflow_id,server_id,tool_name,granted_by,generation,created_at)
    VALUES(?1,?2,?3,?4,'9302',?5,?6)`).bind(ORG, workflow.id, server.id, 'search_policy', crypto.randomUUID(), new Date().toISOString()).run();
  const saved = await (await import('../src/harness/workflowCheckpoints.js')).finishWorkflowNode(env.DB, {
    ...identity, ...lease, result: { status: 'ok', output: 'must not persist' }, workflowRemoteMcpFence, at: Date.now(),
  });
  expect(saved).toBe(false);
  expect((await env.DB.prepare('SELECT status,result FROM hx_workflow_node_checkpoints WHERE org_id=?1 AND run_id=?2 AND node_id=?3')
    .bind(ORG, runId, 'step:1').first())).toMatchObject({ status: 'running', result: null });
});

test('Remote MCP checkpoint commits reject a grant that was revoked and regranted after the result check', async () => {
  const { agent } = await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'Checkpoint reviewer', handle: 'checkpoint-reviewer', instructions: 'Review policy.', scope: 'team',
  })).json();
  const server = await addWorkflowRemoteMcpServer([
    { name: 'search_policy', title: 'Search policy', inputSchema: { type: 'object', properties: { query: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  ], ['search_policy']);
  await grantWorkflowRemoteMcp(agent.id, server.id);
  const { createWorkflow, workflowStepFingerprint } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Fence Remote MCP checkpoint', trigger: { type: 'manual' },
    steps: [{ type: 'connection', agentId: agent.id, source: 'remote_mcp', serverId: server.id, toolName: 'search_policy', args: { query: 'policy' } }],
  }, '9302');
  const runId = 'run-remote-mcp-grant-generation';
  const startedAt = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at)
    VALUES(?1,?2,?3,'manual','running','{}','[]',0,'9302',?4)`).bind(runId, ORG, workflow.id, startedAt).run();
  const step = workflow.steps[0];
  const identity = { orgId: ORG, runId, nodeId: 'step:1', fingerprint: await workflowStepFingerprint(step), effect: true };
  const lease = await (await import('../src/harness/workflowCheckpoints.js')).claimWorkflowNode(env.DB, { ...identity, at: Date.now() });
  const { remoteMcpTools } = await import('../src/harness/remoteMcp.js');
  const { workflowRemoteToolAuthorizationStamp, workflowRemoteToolCheckpointFence } = await import('../src/harness/workflowAgentRemoteTools.js');
  const tool = (await remoteMcpTools(env.DB, ORG, { workflowWritable: true })).find(item => item._remote?.serverId === server.id && item._remote?.toolName === 'search_policy');
  const stamp = await workflowRemoteToolAuthorizationStamp(env, ORG, agent.id, '9302', tool, { workflowOwnerId: '9302' });
  const remoteMcpFence = workflowRemoteToolCheckpointFence(stamp, { workflowOwnerId: '9302' });
  expect(remoteMcpFence).toBeTruthy();

  await env.DB.prepare('DELETE FROM hx_agent_remote_mcp_grants WHERE org_id=?1 AND agent_id=?2 AND user_github_id=?3 AND server_id=?4')
    .bind(ORG, agent.id, '9302', server.id).run();
  await grantWorkflowRemoteMcp(agent.id, server.id);
  const saved = await (await import('../src/harness/workflowCheckpoints.js')).finishWorkflowNode(env.DB, {
    ...identity, ...lease, result: { status: 'ok', output: 'must not persist' }, remoteMcpFence, at: Date.now(),
  });
  expect(saved).toBe(false);
  expect((await env.DB.prepare('SELECT status,result FROM hx_workflow_node_checkpoints WHERE org_id=?1 AND run_id=?2 AND node_id=?3')
    .bind(ORG, runId, 'step:1').first())).toMatchObject({ status: 'running', result: null });
});


test('write-capable Remote MCP tools require an exact Agent grant and an immediately preceding approval before dispatch', async () => {
  const { agent } = await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'Workflow writer', handle: 'workflow-writer', instructions: 'Write only when approved.', scope: 'team',
  })).json();
  const server = await addWorkflowRemoteMcpServer([
    { name: 'create_ticket', title: 'Create ticket', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false }, annotations: { readOnlyHint: false } },
  ], ['create_ticket'], ['create_ticket']);
  const policy = await send('PUT', `/remote-mcp/${server.id}/tools`, toru, { orgId: ORG, allowedTools: ['create_ticket'], writeTools: ['create_ticket'] });
  expect(policy.status).toBe(200);
  expect((await policy.json()).server.writeTools).toEqual(['create_ticket']);
  const invalidPolicy = await send('PUT', `/remote-mcp/${server.id}/tools`, toru, { orgId: ORG, allowedTools: [], writeTools: ['create_ticket'] });
  expect(invalidPolicy.status).toBe(400);
  const { setAgentRemoteMcpTool, agentRemoteMcpTools, setAgentRemoteMcpConnection, mayUseAgentRemoteMcp } = await import('../src/harness/agentRemoteMcp.js');
  await setAgentRemoteMcpConnection(env, { orgId: ORG, agentId: agent.id, session: { github_id: '9302' }, serverId: server.id, enabled: true });
  expect(await mayUseAgentRemoteMcp(env, { orgId: ORG, agentId: agent.id, session: { github_id: '9302' }, serverId: server.id, toolName: 'create_ticket' })).toBe(false);
  expect(await agentRemoteMcpTools(env, { orgId: ORG, agentId: agent.id, session: { github_id: '9302' } })).toEqual([]);
  await env.DB.prepare('DELETE FROM hx_agent_remote_mcp_grants WHERE org_id=?1 AND agent_id=?2 AND server_id=?3').bind(ORG, agent.id, server.id).run();
  const granted = await setAgentRemoteMcpTool(env, { orgId: ORG, agentId: agent.id, session: { github_id: '9302' }, serverId: server.id, toolName: 'create_ticket', enabled: true });
  expect(granted.error).toBeUndefined();
  expect(granted.connections.find(item => item.serverId === server.id).tools).toMatchObject([{ name: 'create_ticket', enabled: true, requiresApproval: true }]);
  expect(await agentRemoteMcpTools(env, { orgId: ORG, agentId: agent.id, session: { github_id: '9302' } })).toEqual([]);
  const { createWorkflow, startRun, settleWorkflowApproval } = await import('../src/harness/workflows.js');
  const action = { type: 'connection', agentId: agent.id, source: 'remote_mcp', serverId: server.id, toolName: 'create_ticket', args: { title: '{{input.title}}' } };
  const rejected = await createWorkflow(env.DB, ORG, { name: 'Unsafe workflow', trigger: { type: 'manual' }, steps: [action] }, '9302');
  expect(rejected.error).toContain('immediately follow an approval');
  const { workflow } = await createWorkflow(env.DB, ORG, { name: 'Approved ticket', trigger: { type: 'manual' }, steps: [
    { type: 'approval', to: 'toru', title: 'Create this ticket?', summary: 'Review the exact ticket details.' }, action,
  ] }, '9302');
  expect(workflow.error).toBeUndefined();
  let dispatched = 0;
  const endpoint = fetchMock.get('https://workflow-mcp.example.com');
  const rpc = opts => JSON.parse(opts.body);
  activateWorkflowFetchMock();
  endpoint.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'initialize' })
    .reply(opts => ({ statusCode: 200, data: { jsonrpc: '2.0', id: rpc(opts).id, result: { protocolVersion: '2025-06-18' } }, responseOptions: { headers: { 'mcp-session-id': 'write-workflow-session' } } }));
  endpoint.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'notifications/initialized' }).reply(202, null);
  endpoint.intercept({ path: '/mcp', method: 'POST', body: body => JSON.parse(body).method === 'tools/call' })
    .reply(opts => { dispatched++; expect(rpc(opts).params).toMatchObject({ name: 'create_ticket', arguments: { title: 'Investigate outage' } }); return { statusCode: 200, data: { jsonrpc: '2.0', id: rpc(opts).id, result: { content: [{ type: 'text', text: 'Ticket created' }] } } }; });
  try {
    const waiting = await startRun({ ...env, DATA_KEY: testDataKey }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302', input: { title: 'Investigate outage' } });
    expect(waiting.status).toBe('waiting');
    const { getCard } = await import('../src/db.js');
    const card = await getCard(env.DB, ORG, waiting.cardId);
    expect(card.context).toContain('Workflow knowledge: Create ticket');
    expect(card.context).not.toContain(server.id);
    expect(card.context).toContain('Investigate outage');
    expect(card.workflowApproval.remoteMcp).toMatchObject({ approvalStep: 1, connectionStep: 2, serverId: server.id, toolName: 'create_ticket' });
    expect(card.workflowApproval.remoteMcp.argsHash).toMatch(/^[a-f0-9]{64}$/);
    expect(card.workflowApproval.remoteMcp.toolDescriptorHash).toMatch(/^[a-f0-9]{64}$/);
    expect(dispatched).toBe(0);
    const done = await settleWorkflowApproval({ ...env, DATA_KEY: testDataKey }, ORG, { ...card, status: 'approved', decision: { action: 'approve', actorUserID: 'toru', decidedAt: new Date().toISOString() } });
    expect(done.status).toBe('done');
    expect(dispatched).toBe(1);
    expect(done.log[1]).toMatchObject({ type: 'connection', status: 'ok', output: 'Ticket created' });
    expect(done.log[0].remoteMcpApproval).toMatchObject({ runId: done.id, workflowId: workflow.id, approvalStep: 1, connectionStep: 2, serverId: server.id, toolName: 'create_ticket', approvedBy: 'toru' });

    const staleWaiting = await startRun({ ...env, DATA_KEY: testDataKey }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302', input: { title: 'Investigate outage' } });
    const staleCard = await getCard(env.DB, ORG, staleWaiting.cardId);
    await env.DB.prepare('UPDATE hx_workflow_runs SET input=?1 WHERE org_id=?2 AND id=?3')
      .bind(JSON.stringify({ title: 'Changed after approval' }), ORG, staleWaiting.id).run();
    const stale = await settleWorkflowApproval({ ...env, DATA_KEY: testDataKey }, ORG, { ...staleCard, status: 'approved', decision: { action: 'approve', actorUserID: 'toru', decidedAt: new Date().toISOString() } });
    expect(stale.status).toBe('failed');
    expect(stale.log[1].error).toContain('matching approval');
    expect(dispatched).toBe(1);

    const changedDefinitionWaiting = await startRun({ ...env, DATA_KEY: testDataKey }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302', input: { title: 'Investigate outage' } });
    const changedDefinitionCard = await getCard(env.DB, ORG, changedDefinitionWaiting.cardId);
    await env.DB.prepare('UPDATE hx_remote_mcp_servers SET tools_json=?1 WHERE org_id=?2 AND id=?3')
      .bind(JSON.stringify([{ name: 'create_ticket', title: 'Create ticket', description: 'Creates an incident ticket in a different system.', inputSchema: { type: 'object', properties: { title: { type: 'string', description: 'Ticket summary' } }, required: ['title'], additionalProperties: false }, annotations: { readOnlyHint: false } }]), ORG, server.id).run();
    const changedDefinition = await settleWorkflowApproval({ ...env, DATA_KEY: testDataKey }, ORG, { ...changedDefinitionCard, status: 'approved', decision: { action: 'approve', actorUserID: 'toru', decidedAt: new Date().toISOString() } });
    expect(changedDefinition.status).toBe('failed');
    expect(changedDefinition.log[1].error).toContain('matching approval');
    expect(dispatched).toBe(1);
    fetchMock.assertNoPendingInterceptors();
  } finally { deactivateWorkflowFetchMock(); }
});

test('Workflow editor catalog separates workspace write approval from Agent tool grants', async () => {
  const { agent } = await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'Approved writer', handle: 'approved-writer', instructions: 'Update approved records.', scope: 'team',
  })).json();
  const server = await addWorkflowRemoteMcpServer([
    { name: 'update_record', title: 'Update record', inputSchema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'], additionalProperties: false }, annotations: { readOnlyHint: false } },
    { name: 'search_policy', title: 'Search policy', inputSchema: { type: 'object', properties: { query: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  ], ['update_record', 'search_policy'], ['update_record']);
  const workflowConnections = await get(`/hx/agents/${agent.id}/apps?${q({ orgId: ORG, workflow: '1' })}`, mika);
  expect(workflowConnections.status).toBe(200);
  expect((await workflowConnections.json()).workflowRemoteMcpConnections).toMatchObject([{
    serverId: server.id, available: true,
    tools: [
      { name: 'update_record', enabled: false, requiresApproval: true },
      { name: 'search_policy', enabled: false, requiresApproval: false },
    ],
  }]);
  const { setAgentRemoteMcpTool } = await import('../src/harness/agentRemoteMcp.js');
  expect((await setAgentRemoteMcpTool(env, { orgId: ORG, agentId: agent.id, session: { github_id: '9302' }, serverId: server.id, toolName: 'update_record', enabled: true })).error).toBeUndefined();
  expect((await setAgentRemoteMcpTool(env, { orgId: ORG, agentId: agent.id, session: { github_id: '9302' }, serverId: server.id, toolName: 'search_policy', enabled: true })).error).toBeUndefined();
  const grantedConnections = await get(`/hx/agents/${agent.id}/apps?${q({ orgId: ORG, workflow: '1' })}`, mika);
  expect((await grantedConnections.json()).workflowRemoteMcpConnections[0].tools.map(tool=>tool.enabled)).toEqual([true,true]);
});

test('a Workflow card update cannot replace the approved Remote MCP arguments or what the approver saw', async () => {
  const { agent } = await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'Approval integrity writer', handle: 'approval-integrity-writer', instructions: 'Update approved records.', scope: 'team',
  })).json();
  const server = await addWorkflowRemoteMcpServer([
    { name: 'update_record', title: 'Update record', inputSchema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'], additionalProperties: false }, annotations: { readOnlyHint: false } },
  ], ['update_record'], ['update_record']);
  const { setAgentRemoteMcpTool } = await import('../src/harness/agentRemoteMcp.js');
  expect((await setAgentRemoteMcpTool(env, { orgId: ORG, agentId: agent.id, session: { github_id: '9302' }, serverId: server.id, toolName: 'update_record', enabled: true })).error).toBeUndefined();
  const { createWorkflow, startRun, getRun } = await import('../src/harness/workflows.js');
  const connection = { type: 'connection', agentId: agent.id, source: 'remote_mcp', serverId: server.id, toolName: 'update_record', args: { status: '{{input.status}}' } };
  const created = await createWorkflow(env.DB, ORG, {
    name: 'Keep approval exact', trigger: { type: 'manual' },
    steps: [{ type: 'approval', to: 'toru', title: 'Approve planned status?' }, connection],
  }, '9302');
  expect(created.error).toBeUndefined();
  const { workflow } = created;
  const waiting = await startRun(env, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302', input: { status: 'Planned' } });
  const { getCard } = await import('../src/db.js');
  const original = await getCard(env.DB, ORG, waiting.cardId);
  expect(original.context).toContain('Planned');

  // Simulate the run input changing after the card was rendered, then try to
  // use a full-card client update to rewrite both the approval evidence and
  // visible card into authorizing the changed write.
  await env.DB.prepare('UPDATE hx_workflow_runs SET input=?1 WHERE org_id=?2 AND id=?3')
    .bind(JSON.stringify({ status: 'Changed after approval' }), ORG, waiting.id).run();
  const changedArgs = { status: 'Changed after approval' };
  const changedHash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(changedArgs))))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  let dispatched = 0;
  fetchMock.activate();
  const normalFetch = globalThis.fetch;
  globalThis.fetch = async () => { dispatched += 1; throw new Error('Remote MCP call was blocked by the test spy.'); };
  const { ws, messages } = await joined(ORG, toru);
  try {
    ws.send(JSON.stringify({ type: 'card_updated', payload: { card: {
      ...original,
      title: 'Approve changed write?',
      context: `Workflow: ${workflow.name}\\nApproved next action: ${server.name}: Update record\\nArguments: ${JSON.stringify(changedArgs)}`,
      workflowApproval: { ...original.workflowApproval, remoteMcp: {
        ...original.workflowApproval.remoteMcp, argsHash: changedHash,
      } },
      status: 'approved', decision: { action: 'approve', decidedAt: new Date().toISOString() },
    } } }));
    const result = await until(async () => {
      const run = await getRun(env.DB, ORG, waiting.id);
      return run?.status === 'failed' || run?.status === 'done' ? run : null;
    });
    expect(result.status).toBe('failed');
    expect(result.log[1].error).toContain('matching approval');
    expect(dispatched).toBe(0);
    const stored = await getCard(env.DB, ORG, original.id);
    expect(stored.workflowApproval).toEqual(original.workflowApproval);
    expect(stored.title).toBe(original.title);
    expect(stored.context).toBe(original.context);
    expect(messages.some(item => item.type === 'RUN_ERROR')).toBe(false);
  } finally { globalThis.fetch = normalFetch; fetchMock.deactivate(); ws.close(); }
});

test('a Workflow Agent does not receive workspace Remote MCP tools without its personal grant', async () => {
  const { agent } = await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'No grant reviewer', handle: 'no-grant-reviewer', instructions: 'Review the request.', scope: 'team',
  })).json();
  await addWorkflowRemoteMcpServer([
    { name: 'search_policy', title: 'Search policy', inputSchema: { type: 'object', properties: { query: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  ], ['search_policy']);
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Do not inherit workspace connection', trigger: { type: 'manual' },
    steps: [{ type: 'agent', agentId: agent.id, prompt: 'Summarize the release.' }],
  }, '9302');
  let requestBody;
  activateWorkflowFetchMock();
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, opts => {
    requestBody = JSON.parse(opts.body);
    return { choices: [{ message: { content: 'No connection was used.' } }], usage: { prompt_tokens: 10, completion_tokens: 3 } };
  });
  try {
    const result = await startRun({ ...env, DATA_KEY: testDataKey, OPENAI_API_KEY: 'sk-test' }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' });
    expect(result.status).toBe('done');
    expect(requestBody.tools || []).toEqual([]);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_agent_remote_mcp_grants WHERE org_id=?1').bind(ORG).first()).n).toBe(0);
    fetchMock.assertNoPendingInterceptors();
  } finally { deactivateWorkflowFetchMock(); }
});

test('a Workflow Agent discards a read-only Remote MCP result when its source App is revoked during the tool call', async () => {
  const sourceApp = (await (await send('POST', '/apps', toru, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  const { agent } = await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'App source reviewer', handle: 'app-source-reviewer', instructions: 'Review the changed record.', scope: 'team',
  })).json();
  const remoteServer = await addWorkflowRemoteMcpServer([
    { name: 'search_policy', title: 'Search policy', inputSchema: { type: 'object', properties: { query: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  ], ['search_policy']);
  await grantWorkflowRemoteMcp(agent.id, remoteServer.id);
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Review app record with policy',
    trigger: { type: 'app_record_change', appId: sourceApp.id, entityId: 'primary', events: ['update'] },
    steps: [{ type: 'agent', agentId: agent.id, channel: 'b:ops', prompt: 'Review the changed record and policy.' }],
  }, '9302');
  const requests = [];
  let remoteToolName = null;
  activateWorkflowFetchMock();
  interceptWorkflowRemoteMcp(async () => {
    await env.DB.prepare(`INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES(?1,?2,'private',1)
      ON CONFLICT(org_id,app_id) DO UPDATE SET visibility='private',version=version+1`).bind(ORG, sourceApp.id).run();
  });
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(opts => {
    const body = JSON.parse(opts.body);
    requests.push(body);
    const names = (body.tools || []).map(tool => tool.function.name);
    remoteToolName = names.find(name => name.startsWith('mcp_'));
    return { statusCode: 200, data: {
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'source-policy-search', type: 'function', function: { name: remoteToolName, arguments: JSON.stringify({ query: 'record policy' }) } }] } }],
      usage: { prompt_tokens: 10, completion_tokens: 4 },
    } };
  }).times(1);
  try {
    const result = await startRun({ ...env, DATA_KEY: testDataKey, OPENAI_API_KEY: 'sk-test' }, {
      orgId: ORG, workflow, trigger: 'app_record_change', startedBy: '9302',
      input: { tableId: sourceApp.tableId, records: [{ event: 'update', appId: sourceApp.id, entityId: 'primary', recordId: 'private-row', data: { Status: 'private' } }], totalCount: 1, truncated: false },
    });
    expect(remoteToolName).toBeTruthy();
    expect(result.status).toBe('failed');
    expect(result.log[0].error).toBe('The workflow, source, agent, or conversation access changed while this step was running.');
    expect(requests).toHaveLength(1);
    expect((await messages(mika)).some(message => message.body.includes('Workspace policy: keep all keys private.'))).toBe(false);
    fetchMock.assertNoPendingInterceptors();
  } finally { deactivateWorkflowFetchMock(); }
});

test('Workflow Agent steps do not receive Remote MCP tools in Simple mode', async () => {
  const { agent } = await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'Simple reviewer', handle: 'simple-reviewer', instructions: 'Review the prompt.', scope: 'team',
  })).json();
  await addWorkflowRemoteMcpServer([
    { name: 'search_policy', title: 'Search policy', inputSchema: { type: 'object', properties: { query: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  ], ['search_policy']);
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Simple mode check', trigger: { type: 'manual' },
    steps: [{ type: 'agent', agentId: agent.id, prompt: 'Review the release.' }],
  }, '9302');
  await send('PUT', '/orgs/mode', toru, { orgId: ORG, mode: 'simple' });
  let requestBody;
  activateWorkflowFetchMock();
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, opts => {
    requestBody = JSON.parse(opts.body);
    return { choices: [{ message: { content: 'Simple stays simple.' } }], usage: { prompt_tokens: 10, completion_tokens: 3 } };
  });
  try {
    const result = await startRun({ ...env, DATA_KEY: testDataKey, OPENAI_API_KEY: 'sk-test' }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' });
    expect(result.status).toBe('done');
    expect(requestBody.tools || []).toEqual([]);
    expect(result.log[0].output).toBe('Simple stays simple.');
    fetchMock.assertNoPendingInterceptors();
  } finally { deactivateWorkflowFetchMock(); }
});

test('an app record workflow stops its Agent after its maker loses app access during the model turn', async () => {
  const sourceApp = (await (await send('POST', '/apps', toru, {
    orgId: ORG, template: 'invoices', sample: false,
  })).json()).app;
  const { agent } = await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'App reviewer', handle: 'app-reviewer', instructions: 'Review the record.', scope: 'team',
  })).json();
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Review app record',
    trigger: { type: 'app_record_change', appId: sourceApp.id, entityId: 'primary', events: ['update'] },
    steps: [{ type: 'agent', agentId: agent.id, channel: 'b:ops', prompt: 'Review the changed record.' }],
  }, '9302');
  let requestBody;
  let requestAborted = false;
  fetchMock.activate();
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(async opts => {
    requestBody = JSON.parse(opts.body);
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Provider request was not aborted after source access was removed.')), 10000);
      opts.signal.addEventListener('abort', () => {
        requestAborted = true;
        clearTimeout(timeout);
        reject(new Error('Provider request aborted after source access was removed.'));
      }, { once: true });
      setTimeout(() => {
        env.DB.prepare(`INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES(?1,?2,'private',1)
          ON CONFLICT(org_id,app_id) DO UPDATE SET visibility='private',version=version+1`).bind(ORG, sourceApp.id).run().catch(error => {
            clearTimeout(timeout);
            reject(error);
          });
      }, 10);
    });
  });
  try {
    const result = await startRun({ ...env, OPENAI_API_KEY: 'sk-test' }, {
      orgId: ORG,
      workflow,
      trigger: 'app_record_change',
      input: { tableId: sourceApp.tableId, records: [{ event: 'update', appId: sourceApp.id, entityId: 'primary', recordId: 'private-row', data: { status: 'review' } }] },
      startedBy: '9302',
    });
    expect(result.status).toBe('failed');
    expect(result.log[0].error).toBe('The workflow, source, agent, or conversation access changed while this step was running.');
    expect(result.log[0].authorization).toEqual(expect.arrayContaining([
      expect.objectContaining({ actorId: '9302', resourceType: 'table', resourceId: sourceApp.tableId, outcome: 'denied' }),
      expect.objectContaining({ actorId: '9302', resourceType: 'app', resourceId: sourceApp.id, outcome: 'denied' }),
    ]));
    expect((await messages(mika)).map(message => message.body)).not.toContain('This private app reply must not be published.');
    expect(requestAborted).toBe(true);
    expect(result.usage).toMatchObject({ calls: 1, unknownCalls: 1, unpricedCalls: 1 });
    expect(requestBody.messages.some(message => message.content?.includes('Review the changed record.'))).toBe(true);
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
});

test('an app record post is fenced atomically when source access is revoked before message insertion', async () => {
  const sourceApp = (await (await send('POST', '/apps', toru, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  const { createWorkflow } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Post current app record',
    trigger: { type: 'app_record_change', appId: sourceApp.id, entityId: 'primary', events: ['update'] },
    steps: [{ type: 'post', channel: 'b:ops', text: 'Source data: {{row.Status}}' }],
  }, '9302');
  const fenced = revokeSourceBeforeWrite(env.DB, sourceApp.id, /^INSERT INTO channel_messages\b/);
  const result = await startRun({ ...env, DB: fenced.db }, {
    orgId: ORG, workflow, trigger: 'app_record_change', startedBy: '9302',
    input: { tableId: sourceApp.tableId, records: [{ event: 'update', appId: sourceApp.id, entityId: 'primary', recordId: 'private-row', data: { Status: 'PRIVATE-CANARY' } }], totalCount: 1, truncated: false },
  });
  expect(fenced.wasRevoked()).toBe(true);
  expect(result.status).toBe('failed');
  expect((await messages(mika)).some(message => message.body.includes('PRIVATE-CANARY'))).toBe(false);
});

test('an app record approval is fenced atomically when source access is revoked before card insertion', async () => {
  const sourceApp = (await (await send('POST', '/apps', toru, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  const { createWorkflow } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Approve current app record',
    trigger: { type: 'app_record_change', appId: sourceApp.id, entityId: 'primary', events: ['update'] },
    steps: [{ type: 'approval', to: 'toru', title: 'Review {{row.Status}}?' }],
  }, '9302');
  const fenced = revokeSourceBeforeWrite(env.DB, sourceApp.id, /^INSERT INTO cards\b/);
  const result = await startRun({ ...env, DB: fenced.db }, {
    orgId: ORG, workflow, trigger: 'app_record_change', startedBy: '9302',
    input: { tableId: sourceApp.tableId, records: [{ event: 'update', appId: sourceApp.id, entityId: 'primary', recordId: 'private-row', data: { Status: 'PRIVATE-CANARY' } }], totalCount: 1, truncated: false },
  });
  expect(fenced.wasRevoked()).toBe(true);
  expect(result.status).toBe('failed');
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM cards WHERE org_id=?1 AND card_id=?2').bind(ORG, `wf-${result.id}-1`).first()).n).toBe(0);
});

test('an app record follow-up is fenced when source access is revoked before scheduling', async () => {
  const sourceApp = (await (await send('POST', '/apps', toru, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  const { createWorkflow } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Schedule app record follow-up',
    trigger: { type: 'app_record_change', appId: sourceApp.id, entityId: 'primary', events: ['update'] },
    steps: [{ type: 'followup', channel: 'b:ops', text: 'Check {{row.Status}}', minutes: 60 }],
  }, '9302');
  const fenced = revokeSourceBeforeWrite(env.DB, sourceApp.id, /^INSERT INTO hx_followups\b/);
  const result = await startRun({ ...env, DB: fenced.db }, {
    orgId: ORG, workflow, trigger: 'app_record_change', startedBy: '9302',
    input: { tableId: sourceApp.tableId, records: [{ event: 'update', appId: sourceApp.id, entityId: 'primary', recordId: 'private-row', data: { Status: 'PRIVATE-CANARY' } }], totalCount: 1, truncated: false },
  });
  expect(fenced.wasRevoked()).toBe(true);
  expect(result.status).toBe('failed');
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_followups WHERE org_id=?1').bind(ORG).first()).n).toBe(0);
});

test('an app record add_row is fenced atomically when source access is revoked before the row write', async () => {
  const sourceApp = (await (await send('POST', '/apps', mika, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  const { createWorkflow } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Add row from current app record',
    trigger: { type: 'app_record_change', appId: sourceApp.id, entityId: 'primary', events: ['update'] },
    steps: [{ type: 'add_row', tableId: invoices, values: { Client: 'Must not be added', Status: 'Draft' } }],
  }, '9301');
  const fenced = revokeSourceBeforeWrite(env.DB, sourceApp.id, /^INSERT INTO hx_rows\b/);
  const result = await startRun({ ...env, DB: fenced.db }, {
    orgId: ORG, workflow, trigger: 'app_record_change', startedBy: '9302',
    input: { tableId: sourceApp.tableId, records: [{ event: 'update', appId: sourceApp.id, entityId: 'primary', recordId: 'source-row', data: { Status: 'PRIVATE-CANARY' } }], totalCount: 1, truncated: false },
  });
  expect(fenced.wasRevoked()).toBe(true);
  expect(result.status).toBe('failed');
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_rows WHERE org_id=?1 AND table_id=?2 AND json_extract(data,\'$.Client\')=?3').bind(ORG, invoices, 'Must not be added').first()).n).toBe(0);
});

test('an app record update_row is fenced atomically when source access is revoked before the row write', async () => {
  const sourceApp = (await (await send('POST', '/apps', mika, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  const target = (await (await send('POST', `/tables/${invoices}/rows`, mika, { orgId: ORG, values: { Client: 'Keep unchanged', Status: 'Draft' } })).json()).row;
  const { createWorkflow } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Update row from current app record',
    trigger: { type: 'app_record_change', appId: sourceApp.id, entityId: 'primary', events: ['update'] },
    steps: [{ type: 'update_row', tableId: invoices, rowId: target.id, values: { Status: 'Must not update' } }],
  }, '9301');
  const fenced = revokeSourceBeforeWrite(env.DB, sourceApp.id, /^UPDATE hx_rows\b/);
  const result = await startRun({ ...env, DB: fenced.db }, {
    orgId: ORG, workflow, trigger: 'app_record_change', startedBy: '9302',
    input: { tableId: sourceApp.tableId, records: [{ event: 'update', appId: sourceApp.id, entityId: 'primary', recordId: 'source-row', data: { Status: 'PRIVATE-CANARY' } }], totalCount: 1, truncated: false },
  });
  expect(fenced.wasRevoked()).toBe(true);
  expect(result.status).toBe('failed');
  expect((await env.DB.prepare('SELECT data FROM hx_rows WHERE org_id=?1 AND table_id=?2 AND id=?3').bind(ORG, invoices, target.id).first()).data).toContain('Draft');
});

test('a scheduled app record follow-up fails closed after its source App access is revoked', async () => {
  const sourceApp = (await (await send('POST', '/apps', toru, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  const { createWorkflow } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Check an app record later',
    trigger: { type: 'app_record_change', appId: sourceApp.id, entityId: 'primary', events: ['update'] },
    steps: [{ type: 'followup', channel: 'b:ops', text: 'Check {{row.Status}}', minutes: 60 }],
  }, '9302');
  const result = await startRun(env, {
    orgId: ORG, workflow, trigger: 'app_record_change', startedBy: '9302',
    input: { tableId: sourceApp.tableId, records: [{ event: 'update', appId: sourceApp.id, entityId: 'primary', recordId: 'private-row', data: { Status: 'PRIVATE-CANARY' } }], totalCount: 1, truncated: false },
  });
  expect(result.status).toBe('done');
  const followupId = result.log[0].output;
  expect(await env.DB.prepare('SELECT source_app_id,source_entity_id,source_table_id FROM hx_followups WHERE id=?1').bind(followupId).first())
    .toEqual({ source_app_id: sourceApp.id, source_entity_id: 'primary', source_table_id: sourceApp.tableId });
  await env.DB.prepare(`INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES(?1,?2,'private',1)
    ON CONFLICT(org_id,app_id) DO UPDATE SET visibility='private',version=version+1`).bind(ORG, sourceApp.id).run();
  await env.DB.prepare('UPDATE hx_followups SET due_at=?1 WHERE id=?2').bind(new Date(Date.now() - 1_000).toISOString(),followupId).run();
  await runDueFollowups(env, { now: new Date() });
  const stored = await env.DB.prepare('SELECT status,result FROM hx_followups WHERE id=?1').bind(followupId).first();
  expect(stored.status).toBe('failed');
  expect(stored.result).toMatch(/source app, entity, or table/i);
  expect((await messages(mika)).some(message => message.body.includes('PRIVATE-CANARY'))).toBe(false);
});

test('follow-up provenance keeps standalone and non-App legacy rows while rejecting known App-trigger legacy rows', async () => {
  const { followupSourceAuthority } = await import('../src/harness/appRecordSourceAuthority.js');
  const standaloneId = 'legacy_standalone_followup';
  await env.DB.prepare(`INSERT INTO hx_followups(id,org_id,channel,instruction,due_at,status,created_by,created_at)
    VALUES(?1,?2,'b:ops','Standalone',?3,'scheduled','9302',?3)`)
    .bind(standaloneId, ORG, new Date(Date.now() + 60_000).toISOString()).run();
  const isAuthorized = id => env.DB.prepare(`SELECT 1 AS allowed FROM hx_followups f WHERE f.org_id=?1 AND f.id=?2 AND ${followupSourceAuthority('f')}`).bind(ORG, id).first();
  expect(await isAuthorized(standaloneId)).toEqual({ allowed: 1 });

  const sourceApp = (await (await send('POST', '/apps', toru, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  const { createWorkflow } = await import('../src/harness/workflows.js');
  const appWorkflow = (await createWorkflow(env.DB, ORG, {
    name: 'Legacy app follow-up source',
    trigger: { type: 'app_record_change', appId: sourceApp.id, entityId: 'primary', events: ['update'] },
    steps: [{ type: 'followup', channel: 'b:ops', text: 'App follow-up', minutes: 60 }],
  }, '9302')).workflow;
  const appRun = await startRun(env, {
    orgId: ORG, workflow: appWorkflow, trigger: 'app_record_change', startedBy: '9302',
    input: { tableId: sourceApp.tableId, records: [{ event: 'update', appId: sourceApp.id, entityId: 'primary', recordId: 'legacy-row', data: {} }], totalCount: 1, truncated: false },
  });
  const appFollowupId = appRun.log[0].output;
  await env.DB.prepare('UPDATE hx_followups SET source_app_id=NULL,source_entity_id=NULL,source_table_id=NULL,source_authority_version=0 WHERE id=?1').bind(appFollowupId).run();
  expect(await isAuthorized(appFollowupId)).toBeNull();

  // Deleting a workflow removes the run log used to classify legacy v0
  // follow-ups. That must not turn an App-sourced reminder into a standalone
  // one after a later access change.
  const { deleteWorkflow } = await import('../src/harness/workflows.js');
  await deleteWorkflow(env.DB, ORG, appWorkflow.id);
  expect(await env.DB.prepare('SELECT 1 FROM hx_workflow_runs WHERE org_id=?1 AND workflow_id=?2').bind(ORG, appWorkflow.id).first()).toBeNull();
  expect(await isAuthorized(appFollowupId)).toBeNull();
  expect((await env.DB.prepare('SELECT source_authority_version FROM hx_followups WHERE org_id=?1 AND id=?2').bind(ORG, appFollowupId).first()).source_authority_version).toBe(-1);

  const manualWorkflow = (await createWorkflow(env.DB, ORG, {
    name: 'Legacy manual follow-up source', trigger: { type: 'manual' },
    steps: [{ type: 'followup', channel: 'b:ops', text: 'Manual follow-up', minutes: 60 }],
  }, '9302')).workflow;
  const manualRun = await startRun(env, { orgId: ORG, workflow: manualWorkflow, trigger: 'manual', startedBy: '9302', input: { text: 'legacy' } });
  const manualFollowupId = manualRun.log[0].output;
  await env.DB.prepare('UPDATE hx_followups SET source_authority_version=0 WHERE id=?1').bind(manualFollowupId).run();
  expect(await isAuthorized(manualFollowupId)).toEqual({ allowed: 1 });
});

test('a workflow Agent grant revoked during its model turn prevents publishing the reply', async () => {
  await send('PUT', '/orgs/mode', toru, { orgId: ORG, mode: 'simple' });
  const { agent } = await (await send('POST', '/channels/agents', toru, {
    orgId: ORG, name: 'Restricted reviewer', handle: 'restricted-reviewer', instructions: 'Review the release.', scope: 'team',
  })).json();
  await send('PUT', '/orgs/mode', toru, { orgId: ORG, mode: 'harness' });
  await env.DB.prepare(`INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,updated_at)
    VALUES (?1,?2,'people','["mika"]','now')
    ON CONFLICT(org_id,agent_id) DO UPDATE SET access='people',people='["mika"]'`).bind(ORG, agent.id).run();
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Restricted review', trigger: { type: 'manual' },
    steps: [{ type: 'agent', agentId: agent.id, channel: 'b:ops', prompt: 'Review the release' }],
  }, '9302');
  let requestBody;
  fetchMock.activate();
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, async opts => {
    requestBody = JSON.parse(opts.body);
    await env.DB.prepare("UPDATE hx_agent_profiles SET people='[\"toru\"]' WHERE org_id=?1 AND agent_id=?2").bind(ORG, agent.id).run();
    return { choices: [{ message: { content: 'This reply must not be published.' } }], usage: { prompt_tokens: 10, completion_tokens: 4 } };
  });
  try {
    const result = await startRun({ ...env, OPENAI_API_KEY: 'sk-test' }, {
      orgId: ORG, workflow, trigger: 'manual', startedBy: '9302',
    });
    expect(result.status).toBe('failed');
    expect(result.log[0].error).toBe('The workflow, source, agent, or conversation access changed while this step was running.');
    expect(result.log[0].authorization).toEqual(expect.arrayContaining([
      expect.objectContaining({ actorId: '9302', resourceType: 'agent', resourceId: agent.id, outcome: 'allowed' }),
      expect.objectContaining({ actorId: '9302', resourceType: 'agent', resourceId: agent.id, outcome: 'denied' }),
    ]));
    expect(result.log[0].authorization.every(event => Object.keys(event).sort().join(',') === 'actorId,checkedAt,outcome,resourceId,resourceType')).toBe(true);
    expect((await messages(mika)).map(message => message.body)).not.toContain('This reply must not be published.');
    expect(requestBody.messages.some(message => message.content?.includes('Review the release'))).toBe(true);
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
});

test('a personal-agent follow-up reads connected sources before reporting and never exposes write tools', async () => {
  const agent = (await (await send('POST', '/channels/agents', mika, { orgId: ORG, name: 'Invoice checker', handle: 'invoice-checker', instructions: 'Check the invoice status.', scope: 'personal' })).json()).agent;
  const channel = `ag:${agent.id}|mika`;
  await env.DB.prepare(`INSERT INTO org_apps (org_id,server,name,description,verified,allow_writes,added_by,added_at)
    VALUES (?1,'linear','Linear','Issue tracker',1,1,'9301',?2)`).bind(ORG, new Date().toISOString()).run();
  await env.DB.prepare(`INSERT INTO app_connections (id,org_id,user_github_id,server,status,created_at,updated_at)
    VALUES ('connection-mika',?1,'9302','linear','connected',?2,?2)`).bind(ORG, new Date().toISOString()).run();
  await env.DB.prepare(`INSERT INTO hx_agent_app_grants (org_id,agent_id,user_github_id,membership_since,server,created_at)
    SELECT ?1,?2,'9302',m.created_at,'linear',?3 FROM memberships m WHERE m.org_id=?1 AND m.user_github_id='9302'`)
    .bind(ORG, agent.id, new Date().toISOString()).run();
  const { followup } = await (await import('../src/harness/followups.js')).scheduleFollowup(env.DB, {
    orgId: ORG, channel, agentId: agent.id, instruction: 'Check whether invoice INV-7 is paid',
    dueAt: new Date(Date.now() + 60_000).toISOString(), by: '9302',
  });
  expect(followup).toBeTruthy();
  const bodies = [];
  fetchMock.activate();
  fetchMock.get('https://api.smithery.ai').intercept({ path: '/tokens', method: 'POST' })
    .reply(200, { token: 'short-lived-test-token' });
  fetchMock.get('https://api.smithery.ai').intercept({ path: '/connect/honmaru-test/connection-mika/.tools', method: 'GET' })
    .reply(200, { tools: [
      { name: 'search_issues', description: 'Search issues', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'create_issue', description: 'Create issue', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
    ] });
  fetchMock.get('https://api.smithery.ai').intercept({ path: '/connect/honmaru-test/connection-mika/.tools/search_issues', method: 'POST' })
    .reply(200, { content: [{ type: 'text', text: 'INV-7 status: paid; https://linear.app/acme/issue/INV-7' }] });
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, opts => {
    const body = JSON.parse(opts.body); bodies.push(body);
    expect(body.tool_choice).toBe('required');
    expect(body.tools.map(tool => tool.function.name)).toContain('app1_search_issues');
    expect(body.tools.map(tool => tool.function.name)).not.toContain('app1_create_issue');
    return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'search-invoice', type: 'function', function: { name: 'app1_search_issues', arguments: JSON.stringify({ query: 'INV-7' }) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 3 } };
  });
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, opts => {
    bodies.push(JSON.parse(opts.body));
    return { choices: [{ message: { content: 'Invoice INV-7 is paid (Linear issue INV-7: https://linear.app/acme/issue/INV-7).' } }], usage: { prompt_tokens: 20, completion_tokens: 8 } };
  });
  try {
    const modelEnv = { ...env, OPENAI_API_KEY: 'sk-test', SMITHERY_API_KEY: 'sk-smithery-test', SMITHERY_NAMESPACE: 'honmaru-test' };
    await runDueFollowups(modelEnv, { now: new Date(Date.now() + 120_000) });
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
  expect(bodies).toHaveLength(2);
  expect(bodies[1].messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('INV-7 status: paid') });
  expect(await env.DB.prepare('SELECT status,result FROM hx_followups WHERE id=?').bind(followup.id).first())
    .toMatchObject({ status: 'done', result: expect.stringContaining('https://linear.app/acme/issue/INV-7') });
});

test('a Harness room follow-up reads its room-shared App even when a private App points to the same table', async () => {
  await send('PUT', '/orgs/mode', toru, { orgId: ORG, mode: 'harness' });
  const { upsertUser, upsertMembership } = await import('../src/db.js');
  await upsertUser(env.DB, { githubId: '9303', login: 'rina', name: 'Rina', avatarUrl: null, locale: 'en' });
  await upsertMembership(env.DB, ORG, '9303', 'member');
  const privateApp = (await (await send('POST', '/apps', mika, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  const deniedApp = (await (await send('POST', '/apps', mika, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  expect((await send('PUT', `/apps/${deniedApp.id}/access`, mika, {
    orgId: ORG, visibility: 'room', channel: 'b:ops', version: 0, people: [{ userId: '9303', permission: 'none' }],
  })).status).toBe(200);
  const app = (await (await send('POST', '/apps', mika, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  expect((await send('PUT', `/apps/${app.id}/access`, mika, { orgId: ORG, visibility: 'room', channel: 'b:ops', version: 0 })).status).toBe(200);
  // Another App can reference this table without making its own private App
  // policy control reads explicitly authorized through the Room-shared App.
  await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(app.tableId, ORG, privateApp.id).run();
  await send('POST', `/tables/${app.tableId}/rows`, mika, { orgId: ORG, values: { Client: 'INV-7', Status: 'Paid' } });
  const { followup } = await (await import('../src/harness/followups.js')).scheduleFollowup(env.DB, {
    orgId: ORG, channel: 'b:ops', instruction: 'Check whether INV-7 is paid',
    dueAt: new Date(Date.now() + 60_000).toISOString(), by: '9302',
  });
  expect(followup).toBeTruthy();
  const bodies = [];
  fetchMock.activate();
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, opts => {
    const body = JSON.parse(opts.body); bodies.push(body);
    const query = body.tools?.find(tool => tool.function.name === 'query_room_app_rows');
    expect(query.function.parameters.properties.appId.enum).toEqual([app.id]);
    expect(query.function.parameters.properties.appId.enum).not.toContain(privateApp.id);
    expect(query.function.parameters.properties.appId.enum).not.toContain(deniedApp.id);
    return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'list-room-apps', type: 'function', function: { name: 'list_room_apps', arguments: '{}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 3 } };
  });
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, opts => {
    bodies.push(JSON.parse(opts.body));
    return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'read-invoice', type: 'function', function: { name: 'query_room_app_rows', arguments: JSON.stringify({ appId: app.id, entityId: 'primary', q: 'INV-7' }) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 3 } };
  });
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, opts => {
    bodies.push(JSON.parse(opts.body));
    return { choices: [{ message: { content: 'INV-7 is paid according to the Invoices App.' } }], usage: { prompt_tokens: 10, completion_tokens: 3 } };
  });
  try {
    await runDueFollowups({ ...env, OPENAI_API_KEY: 'sk-test' }, { now: new Date(Date.now() + 120_000) });
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
  expect(bodies).toHaveLength(3);
  expect((bodies[0].tools || []).map(tool => tool.function.name)).toContain('list_room_apps');
  expect((bodies[0].tools || []).map(tool => tool.function.name)).toContain('query_room_app_rows');
  expect(bodies[2].messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('Paid') });
  expect((await messages(mika)).some(message => message.body.includes('INV-7 is paid'))).toBe(true);
});

test('a Harness Room follow-up searches every readable entity in a shared App and records entity provenance',async()=>{
  await send('PUT','/orgs/mode',toru,{orgId:ORG,mode:'harness'});
  const app=(await(await send('POST','/apps',mika,{orgId:ORG,template:'invoices',sample:false})).json()).app;
  expect((await send('PUT',`/apps/${app.id}/access`,mika,{orgId:ORG,visibility:'room',channel:'b:ops',version:0})).status).toBe(200);
  const {createTable}=await import('../src/harness/tables.js');
  const extra=(await createTable(env.DB,{orgId:ORG,name:'Contracts',columns:[{name:'Contract number'},{name:'Status'}],by:'9302'})).table;
  await env.DB.prepare('INSERT INTO hx_app_entities(org_id,app_id,entity_key,table_id) VALUES(?1,?2,\'contracts\',?3)').bind(ORG,app.id,extra.id).run();
  await send('POST',`/tables/${extra.id}/rows`,mika,{orgId:ORG,values:{'Contract number':'CT-42',Status:'Active'}});
  const {roomFollowupAppTools,roomFollowupAppsStillAuthorized}=await import('../src/harness/followupRoomApps.js');
  const source={org_id:ORG,channel:'b:ops',created_by:'9302'},used=new Map();
  const tools=await roomFollowupAppTools(env,source,used);
  const listing=JSON.parse(await tools.list_room_apps.run());
  expect(listing.apps.find(candidate=>candidate.id===app.id).entities).toEqual(expect.arrayContaining([
    expect.objectContaining({entityId:'primary',tableId:app.tableId}),
    expect.objectContaining({entityId:'contracts',tableId:extra.id,name:'Contracts'}),
  ]));
  expect(tools.query_room_app_rows.parameters.required).toEqual(['appId','entityId','q']);
  const found=JSON.parse(await tools.query_room_app_rows.run({appId:app.id,entityId:'contracts',q:'CT-42'}));
  expect(found).toMatchObject({app:app.name,appId:app.id,appUrl:expect.stringContaining(`/apps/${app.id}/`),entityId:'contracts',tableId:extra.id,table:'Contracts',totalMatches:1});
  expect(found.rows[0].values).toMatchObject({contract_number:'CT-42',status:'Active'});
  expect(found.rows[0].url).toContain(`table=${extra.id}`);
  expect(found.rows[0].url).toContain(`row=${found.rows[0].id}`);
  expect(await roomFollowupAppsStillAuthorized(env,source,used)).toBe(true);
  await env.DB.prepare('UPDATE hx_tables SET data_version=data_version+1 WHERE org_id=?1 AND id=?2').bind(ORG,extra.id).run();
  expect(await roomFollowupAppsStillAuthorized(env,source,used)).toBe(false);
});

test('a Room App read is discarded when its sharing is revoked during the model turn', async () => {
  await send('PUT', '/orgs/mode', toru, { orgId: ORG, mode: 'harness' });
  const app = (await (await send('POST', '/apps', mika, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  await send('PUT', `/apps/${app.id}/access`, mika, { orgId: ORG, visibility: 'room', channel: 'b:ops', version: 0 });
  await send('POST', `/tables/${app.tableId}/rows`, mika, { orgId: ORG, values: { Client: 'INV-SECRET-9', Status: 'Confidential paid' } });
  const { followup } = await (await import('../src/harness/followups.js')).scheduleFollowup(env.DB, {
    orgId: ORG, channel: 'b:ops', instruction: 'Check INV-SECRET-9',
    dueAt: new Date(Date.now() + 60_000).toISOString(), by: '9302',
  });
  const bodies = [];
  fetchMock.activate();
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, opts => {
    bodies.push(JSON.parse(opts.body));
    return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'read-secret', type: 'function', function: { name: 'query_room_app_rows', arguments: JSON.stringify({ appId: app.id, entityId: 'primary', q: 'INV-SECRET-9' }) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 3 } };
  });
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, async opts => {
    bodies.push(JSON.parse(opts.body));
    await send('PUT', `/apps/${app.id}/access`, mika, { orgId: ORG, visibility: 'private', version: 1 });
    return { choices: [{ message: { content: 'INV-SECRET-9 is paid.' } }], usage: { prompt_tokens: 10, completion_tokens: 3 } };
  });
  try {
    const done = await runDueFollowups({ ...env, OPENAI_API_KEY: 'sk-test' }, { now: new Date(Date.now() + 120_000) });
    expect(done).toBe(0);
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
  expect(bodies).toHaveLength(2);
  expect(bodies[1].messages.filter(message => message.role === 'tool').map(message => message.content).join('\n')).toContain('INV-SECRET-9');
  expect(await env.DB.prepare('SELECT status FROM hx_followups WHERE id=?1').bind(followup.id).first()).toEqual({ status: 'failed' });
  expect((await messages(mika)).some(message => message.body.includes('INV-SECRET-9'))).toBe(false);
});

test('Simple follow-ups do not receive the Harness Room App tools', async () => {
  const app = (await (await send('POST', '/apps', mika, { orgId: ORG, template: 'invoices', sample: false })).json()).app;
  await send('PUT', `/apps/${app.id}/access`, mika, { orgId: ORG, visibility: 'room', channel: 'b:ops', version: 0 });
  await send('PUT', '/orgs/mode', toru, { orgId: ORG, mode: 'simple' });
  const { followup } = await (await import('../src/harness/followups.js')).scheduleFollowup(env.DB, {
    orgId: ORG, channel: 'b:ops', instruction: 'Remind the team to check invoices',
    dueAt: new Date(Date.now() + 60_000).toISOString(), by: '9302',
  });
  const bodies = [];
  fetchMock.activate();
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, opts => {
    bodies.push(JSON.parse(opts.body));
    return { choices: [{ message: { content: 'Reminder: check invoices.' } }], usage: { prompt_tokens: 10, completion_tokens: 3 } };
  });
  try {
    await runDueFollowups({ ...env, OPENAI_API_KEY: 'sk-test' }, { now: new Date(Date.now() + 120_000) });
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
  expect((bodies[0].tools || []).map(tool => tool.function.name)).not.toContain('list_room_apps');
  expect((bodies[0].tools || []).map(tool => tool.function.name)).not.toContain('query_room_app_rows');
  expect((await messages(mika)).some(message => message.body.includes('Reminder: check invoices.'))).toBe(true);
  expect(followup).toBeTruthy();
});

test('a personal-agent follow-up drops native-source results if its grant is revoked before the model responds', async () => {
  const agent = (await (await send('POST', '/channels/agents', mika, { orgId: ORG, name: 'Payroll checker', handle: 'payroll-checker', instructions: 'Check the policy.', scope: 'personal' })).json()).agent;
  const at = new Date().toISOString();
  await env.DB.prepare("INSERT INTO connector_sync_state (user_github_id,synced_at,org_id) VALUES ('9302',?1,?2)").bind(at, ORG).run();
  await env.DB.prepare("INSERT INTO connector_config (user_github_id,connector,config,updated_at) VALUES ('9302','notion',?1,?2)")
    .bind(JSON.stringify({ connected: true }), at).run();
  const grant = await call(`/hx/agents/${agent.id}/apps`, {
    method: 'POST', headers: headers(mika), body: JSON.stringify({ orgId: ORG, source: 'notion' }),
  }, { COMPOSIO_API_KEY: 'ck-test' });
  expect(grant.status).toBe(200);

  const followupId = 'fu_native_grant_revoke';
  await env.DB.prepare(`INSERT INTO hx_followups (id,org_id,channel,agent_id,instruction,due_at,status,created_by,created_at)
    VALUES (?1,?2,?3,?4,'Check the payroll policy',?5,'scheduled','9302',?6)`)
    .bind(followupId, ORG, `ag:${agent.id}|mika`, agent.id, new Date(Date.now() + 60_000).toISOString(), at).run();

  fetchMock.activate();
  fetchMock.get('https://backend.composio.dev').intercept({ path: '/api/v3/tools/execute/NOTION_SEARCH_NOTION_PAGE', method: 'POST' })
    .reply(200, { results: [{ response: { data: { results: [{
      properties: { Title: { type: 'title', title: [{ plain_text: 'Private payroll policy' }] }, Notes: { type: 'rich_text', rich_text: [{ plain_text: 'Confidential details.' }] } },
      url: 'https://notion.so/private-payroll-policy',
    }] } } }] });
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, {
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'private-search', type: 'function', function: { name: 'search_notion', arguments: JSON.stringify({ query: 'payroll policy' }) } }] } }],
    usage: { prompt_tokens: 10, completion_tokens: 3 },
  });
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, async () => {
    await env.DB.prepare("DELETE FROM hx_agent_source_grants WHERE org_id=?1 AND agent_id=?2 AND user_github_id='9302' AND source='notion'").bind(ORG, agent.id).run();
    return { choices: [{ message: { content: 'Private payroll policy: confidential details.' } }], usage: { prompt_tokens: 20, completion_tokens: 8 } };
  });
  try {
    const ran = await runDueFollowups({ ...env, OPENAI_API_KEY: 'sk-test', COMPOSIO_API_KEY: 'ck-test' }, { now: new Date(Date.now() + 120_000) });
    expect(ran).toBe(0);
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
  expect(await env.DB.prepare('SELECT status,result FROM hx_followups WHERE id=?1').bind(followupId).first())
    .toMatchObject({ status: 'failed', result: 'The follow-up did not receive a result. No completion was posted.' });
  expect((await messages(mika)).some(message => /Private payroll policy|confidential details/i.test(message.body))).toBe(false);
});

async function workflowNotionAgent() {
  const agent = (await (await send('POST', '/channels/agents', mika, {
    orgId: ORG, name: 'Policy finder', handle: 'policy-finder', instructions: 'Find relevant policy pages.', scope: 'team',
  })).json()).agent;
  const at = new Date().toISOString();
  await env.DB.prepare("INSERT INTO connector_sync_state (user_github_id,synced_at,org_id) VALUES ('9302',?1,?2)").bind(at, ORG).run();
  await env.DB.prepare("INSERT INTO connector_config (user_github_id,connector,config,updated_at) VALUES ('9302','notion',?1,?2)")
    .bind(JSON.stringify({ connected: true }), at).run();
  const grant = await call(`/hx/agents/${agent.id}/apps`, {
    method: 'POST', headers: headers(mika), body: JSON.stringify({ orgId: ORG, source: 'notion' }),
  }, { COMPOSIO_API_KEY: 'ck-test' });
  expect(grant.status).toBe(200);
  return agent;
}

test('Workflow Connection search uses the selected Agent grant and records an auditable read-only result', async () => {
  const agent = await workflowNotionAgent();
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Find policy', trigger: { type: 'manual' },
    steps: [{ type: 'connection', agentId: agent.id, source: 'notion', action: 'search', query: '{{input.query}}' }],
  }, '9302');
  expect(workflow.steps[0]).toMatchObject({ type: 'connection', source: 'notion', action: 'search' });

  fetchMock.activate();
  fetchMock.get('https://backend.composio.dev').intercept({ path: '/api/v3/tools/execute/NOTION_SEARCH_NOTION_PAGE', method: 'POST' })
    .reply(200, { results: [{ response: { data: { results: [{
      properties: { Title: { type: 'title', title: [{ plain_text: 'Travel policy' }] }, Notes: { type: 'rich_text', rich_text: [{ plain_text: 'Book refundable fares.' }] } },
      url: 'https://notion.so/travel-policy', last_edited_time: '2026-11-05T10:00:00.000Z',
    }] } } }] });
  try {
    const run = await startRun({ ...env, COMPOSIO_API_KEY: 'ck-test' }, { orgId: ORG, workflow, trigger: 'manual', input: { query: 'travel policy' }, startedBy: '9302' });
    expect(run).toMatchObject({ status: 'done', log: [expect.objectContaining({ status: 'ok', connection: expect.objectContaining({ source: 'notion', action: 'search', query: 'travel policy', agentId: agent.id, actorId: '9302' }) })] });
    expect(run.log[0].output).toContain('Travel policy');
    expect(run.log[0].output).toContain('Book refundable fares.');
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
});

test('Workflow run-log reads hide past Connection output from a member without the Agent source grant', async () => {
  const agent = await workflowNotionAgent();
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { mayRunAgent } = await import('../src/harness/agents.js');
  const memberState = await (await get(`/hx/agents/${agent.id}/members?${q({ orgId: ORG })}`, mika)).json();
  const toruCandidate = memberState.candidates.find(candidate => candidate.name === 'Toru');
  expect(toruCandidate).toBeTruthy();
  expect((await send('PUT', `/hx/agents/${agent.id}/members`, mika, { orgId: ORG, ref: toruCandidate.ref, role: 'member', expectedVersion: memberState.version })).status).toBe(200);
  const agentRow = await env.DB.prepare('SELECT * FROM custom_agents WHERE org_id=?1 AND id=?2').bind(ORG, agent.id).first();
  expect(await mayRunAgent(env.DB, ORG, agentRow, '9301')).toBe(true);
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Private connection output', trigger: { type: 'manual' },
    steps: [{ type: 'connection', agentId: agent.id, source: 'notion', action: 'search', query: 'payroll' }],
  }, '9302');
  fetchMock.activate();
  fetchMock.get('https://backend.composio.dev').intercept({ path: '/api/v3/tools/execute/NOTION_SEARCH_NOTION_PAGE', method: 'POST' })
    .reply(200, { results: [{ response: { data: { results: [{
      properties: { Title: { type: 'title', title: [{ plain_text: 'Restricted payroll procedure' }] } },
      url: 'https://notion.so/restricted-payroll-procedure',
    }] } } }] });
  try {
    const run = await startRun({ ...env, COMPOSIO_API_KEY: 'ck-test' }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' });
    expect(run.status).toBe('done');
    const response = await get(`/workflows/${workflow.id}/runs/${run.id}?${q({ orgId: ORG })}`, toru);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('Restricted payroll procedure');
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
});

test('Workflow Connection fails closed for an unrecognized nonnumeric run actor', async () => {
  const agent = await workflowNotionAgent();
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Unknown actor lookup', trigger: { type: 'manual' },
    steps: [{ type: 'connection', agentId: agent.id, source: 'notion', action: 'search', query: 'policy' }],
  }, '9302');
  const run = await startRun({ ...env, COMPOSIO_API_KEY: 'ck-test' }, {
    orgId: ORG, workflow, trigger: 'manual', startedBy: 'unrecognized-login',
  });
  expect(run.status).toBe('failed');
  expect(run.log[0]).toMatchObject({ status: 'failed', error: 'The Workflow run actor is not a human connection principal.' });
});

test('Workflow Connection discards provider results when the selected Agent grant is revoked in flight', async () => {
  const agent = await workflowNotionAgent();
  const { createWorkflow, startRun } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Private policy lookup', trigger: { type: 'manual' },
    steps: [{ type: 'connection', agentId: agent.id, source: 'notion', action: 'search', query: 'payroll' }],
  }, '9302');
  fetchMock.activate();
  fetchMock.get('https://backend.composio.dev').intercept({ path: '/api/v3/tools/execute/NOTION_SEARCH_NOTION_PAGE', method: 'POST' })
    .reply(async () => {
      await env.DB.prepare("DELETE FROM hx_agent_source_grants WHERE org_id=?1 AND agent_id=?2 AND user_github_id='9302' AND source='notion'").bind(ORG, agent.id).run();
      return { results: [{ response: { data: { results: [{
        properties: { Title: { type: 'title', title: [{ plain_text: 'Private payroll policy' }] }, Notes: { type: 'rich_text', rich_text: [{ plain_text: 'Secret details.' }] } },
        url: 'https://notion.so/private-payroll-policy',
      }] } } }] };
    });
  try {
    const run = await startRun({ ...env, COMPOSIO_API_KEY: 'ck-test' }, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' });
    expect(run.status).toBe('failed');
    expect(run.log[0]).toMatchObject({ status: 'failed', error: 'Connection access changed while the search was running; the result was discarded.' });
    expect(JSON.stringify(run.log)).not.toMatch(/Private payroll policy|Secret details/);
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
});

test("a follow-up with no model result fails instead of posting its instruction as a completed answer", async () => {
  const made = await (await send("POST", "/followups", mika, { orgId: ORG, channel: "b:ops", instruction: "Verify the invoice payment", minutes: 1 })).json();
  fetchMock.activate();
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(503, "Unavailable");
  try {
    expect(await runDueFollowups({ ...env, OPENAI_API_KEY: "sk-test" }, { now: new Date(Date.now() + 120000) })).toBe(0);
    fetchMock.assertNoPendingInterceptors();
  } finally { fetchMock.deactivate(); }
  const result = await env.DB.prepare("SELECT status, result FROM hx_followups WHERE org_id = ?1 AND id = ?2").bind(ORG, made.followup.id).first();
  expect(result.status).toBe("failed");
  expect(result.result).toContain("did not receive a result");
  expect((await messages(mika)).some(m => m.body.includes("Verify the invoice payment"))).toBe(false);
});

test("follow-up agent filtering happens before the workspace limit and preserves conversation access", async () => {
  const at = "2026-10-01T00:00:00Z";
  const insert = env.DB.prepare("INSERT INTO hx_followups (id,org_id,channel,agent_id,instruction,due_at,status,created_by,created_at) VALUES (?1,?2,?3,?4,'history',?5,'failed','maker',?5)");
  await env.DB.batch(Array.from({ length: 201 }, (_, i) => insert.bind(`other_${i}`, ORG, 'b:ops', 'other-agent', at)));
  await env.DB.batch([
    insert.bind('target_visible', ORG, 'b:ops', 'target-agent', '2026-10-02T00:00:00Z'),
    insert.bind('target_hidden', ORG, 'b:not-accessible', 'target-agent', '2026-10-02T00:00:00Z'),
  ]);
  const response = await get(`/followups?${q({ orgId: ORG, status: 'failed', agentId: 'target-agent' })}`, mika);
  expect(response.status).toBe(200);
  expect((await response.json()).followups.map(f => f.id)).toEqual(['target_visible']);
});

test("follow-up history pages use visible records and stable tied-date ordering", async () => {
  const insert = env.DB.prepare("INSERT INTO hx_followups (id,org_id,channel,agent_id,instruction,due_at,status,created_by,created_at) VALUES (?1,?2,?3,'paged-agent','history','2026-10-01T00:00:00Z','failed','maker','2026-10-01T00:00:00Z')");
  await env.DB.batch(Array.from({length:55},(_,i)=>insert.bind(`visible_${String(i).padStart(3,'0')}`,ORG,'b:ops')));
  await env.DB.batch(Array.from({length:201},(_,i)=>insert.bind(`hidden_${i}`,ORG,'b:not-accessible')));
  const query={orgId:ORG,status:'failed',agentId:'paged-agent',paged:'1'};
  const first=await (await get(`/followups?${q(query)}`,mika)).json();
  expect(first.followups).toHaveLength(50);
  expect(first.nextCursor).not.toContain('hidden_');
  const { followupHistory } = await import('../src/harness/followups.js');
  expect(await followupHistory(null, 'another-workspace', { agentId: 'paged-agent', status: 'failed', viewerId: 'maker', cursor: first.nextCursor })).toMatchObject({ status: 400 });
  const second=await (await get(`/followups?${q({...query,cursor:first.nextCursor})}`,mika)).json();
  expect(second.followups).toHaveLength(5);
  expect(second.nextCursor).toBeNull();
  expect(new Set([...first.followups,...second.followups].map(x=>x.id)).size).toBe(55);
  expect((await get(`/followups?${q({...query,status:'done',cursor:first.nextCursor})}`,mika)).status).toBe(400);
  expect((await get(`/followups?${q({...query,cursor:'not-json'})}`,mika)).status).toBe(400);
});

test('all follow-up statuses retain agent, workspace and conversation scope', async () => {
  const statuses = ['scheduled', 'running', 'done', 'failed', 'cancelled'];
  const insert = env.DB.prepare("INSERT INTO hx_followups (id,org_id,channel,agent_id,instruction,due_at,status,created_by,created_at) VALUES (?1,?2,?3,?4,'all history','2026-10-01T00:00:00Z',?5,'maker','2026-10-01T00:00:00Z')");
  await env.DB.batch([
    ...statuses.map((status,i)=>insert.bind(`all_${i}`,ORG,'b:ops','all-agent',status)),
    insert.bind('all_hidden',ORG,'b:not-accessible','all-agent','done'),
    insert.bind('all_other_agent',ORG,'b:ops','other-agent','done'),
    insert.bind('all_other_workspace','other-org','b:ops','all-agent','done'),
  ]);
  for (const paged of [undefined, '1']) {
    const response = await get(`/followups?${q({orgId:ORG,status:'all',agentId:'all-agent',...(paged?{paged}:{})})}`,mika);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.followups.map(f=>f.status)).toEqual(statuses);
    expect(body.followups.map(f=>f.id)).toEqual(statuses.map((_,i)=>`all_${i}`));
  }
  const defaults = await (await get(`/followups?${q({orgId:ORG,agentId:'all-agent'})}`,mika)).json();
  // The default view keeps running follow-ups visible, so a stalled one is not hidden.
  expect(defaults.followups.map(f=>f.status)).toEqual(['scheduled','running']);
});

test('follow-ups reject invalid thread destinations and fail if their root is deleted before delivery', async () => {
  const { postMessage } = await import('../src/channels.js');
  const root = await postMessage(env.DB, {orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Follow-up source'});
  const reply = await postMessage(env.DB, {orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Reply',parentId:root.row.id});
  const other = await postMessage(env.DB, {orgId:ORG,key:'b:other',authorLogin:'mika',body:'Other conversation'});
  for (const threadId of ['missing-root', reply.row.id, other.row.id]) {
    const res = await send('POST','/followups',mika,{orgId:ORG,channel:'b:ops',threadId,instruction:'Do not deliver',minutes:60});
    expect(res.status).toBe(404);
  }
  const made = await (await send('POST','/followups',mika,{orgId:ORG,channel:'b:ops',threadId:root.row.id,instruction:'Check delivery',minutes:60})).json();
  expect(made.followup.threadId).toBe(root.row.id);
  await env.DB.prepare('UPDATE channel_messages SET deleted_at = ?1 WHERE org_id = ?2 AND id = ?3').bind(new Date().toISOString(),ORG,root.row.id).run();
  expect(await runDueFollowups(env,{now:new Date(Date.now()+120*60000)})).toBe(0);
  const stored = await env.DB.prepare('SELECT status,result FROM hx_followups WHERE org_id = ?1 AND id = ?2').bind(ORG,made.followup.id).first();
  expect(stored.status).toBe('failed');
  expect(stored.result).toContain('thread is unavailable');
});

test('a maker can reconcile a stale workflow run without replaying its uncertain step', async () => {
  const created = await send('POST', '/workflows', mika, { orgId: ORG, name: 'Stalled recovery', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Do not replay' }] });
  expect(created.status).toBe(201);
  const { workflow } = await created.json();
  const runId = 'run-stalled-recovery';
  const startedAt = new Date(Date.now() - 31 * 60 * 1000).toISOString();
  await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at)
    VALUES(?1,?2,?3,'manual','running','{}','[]',0,'9302',?4)`).bind(runId, ORG, workflow.id, startedAt).run();
  const response = await send('POST', `/workflows/${workflow.id}/runs/${runId}/recover`, mika, { orgId: ORG, expectedStartedAt: startedAt, confirmNoReplay: true });
  expect(response.status).toBe(200);
  const { run } = await response.json();
  expect(run.status).toBe('failed');
  expect(run.log).toEqual([expect.objectContaining({ step: 1, status: 'interrupted', outcome: 'unknown', error: expect.stringContaining('was not replayed') })]);
  expect((await messages(mika)).map(message => message.body)).not.toContain('Do not replay');
  expect((await send('POST', `/workflows/${workflow.id}/run`, mika, { orgId: ORG, text: 'new run' })).status).toBe(201);
});

test('a maker can record a provider-side check for an unknown external write without replaying it',async()=>{
 const made=await send('POST','/workflows',mika,{orgId:ORG,name:'External write check',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'unused'}]});
 expect(made.status).toBe(201);const {workflow}=await made.json();
 const runId='run-external-write-check',startedAt='2026-11-22T00:00:00.000Z',operationId='operation-uncertain-1';
 const log=[{step:1,type:'code',status:'failed',at:startedAt,error:'External result may be unknown; do not retry.',externalWrites:[{appId:'app-1',name:'create_issue',method:'POST',operationId,status:'unknown'}]}];
 await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at,finished_at)
  VALUES(?1,?2,?3,'manual','failed','{}',?4,1,'9302',?5,?5)`).bind(runId,ORG,workflow.id,JSON.stringify(log),startedAt).run();
 const payload={expectedStartedAt:startedAt,operationId,outcome:'sent',confirmProviderChecked:true,confirmNoReplay:true};
 const response=await send('POST',`/workflows/${workflow.id}/runs/${runId}/reconcile-external-write`,mika,{orgId:ORG,...payload});
 expect(response.status).toBe(200);const body=await response.json();
 expect(body.run.log[0].externalWrites[0].status).toBe('unknown');
 expect(body.run.log[0].externalWriteReconciliations).toEqual([{appId:'app-1',name:'create_issue',method:'POST',operationId,outcome:'sent',checkedAt:expect.any(String)}]);
 expect(JSON.stringify(body.run.log)).not.toContain('checkedBy');
 expect((await env.DB.prepare("SELECT action,body FROM audit_events WHERE org_id=?1 AND action='workflow.external_write_reconciled'").bind(ORG).first()).action).toBe('workflow.external_write_reconciled');
 const duplicate=await send('POST',`/workflows/${workflow.id}/runs/${runId}/reconcile-external-write`,mika,{orgId:ORG,...payload});
 expect(duplicate.status).toBe(409);
});

test('external write reconciliation rejects missing confirmation, stale runs, and unknown operation IDs',async()=>{
 const made=await send('POST','/workflows',mika,{orgId:ORG,name:'External write guard',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'unused'}]});
 const {workflow}=await made.json();const runId='run-external-write-guard',startedAt='2026-11-22T00:00:00.000Z';
 const log=[{step:1,type:'code',status:'failed',at:startedAt,externalWrites:[{appId:'app-1',name:'create_issue',method:'POST',operationId:'known-uncertain',status:'unknown'}]}];
 await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at,finished_at)
  VALUES(?1,?2,?3,'manual','failed','{}',?4,1,'9302',?5,?5)`).bind(runId,ORG,workflow.id,JSON.stringify(log),startedAt).run();
 const path=`/workflows/${workflow.id}/runs/${runId}/reconcile-external-write`;
 const unconfirmed=await send('POST',path,mika,{orgId:ORG,expectedStartedAt:startedAt,operationId:'known-uncertain',outcome:'sent'});
 expect(unconfirmed.status).toBe(400);
 const unknown=await send('POST',path,mika,{orgId:ORG,expectedStartedAt:startedAt,operationId:'missing',outcome:'sent',confirmProviderChecked:true,confirmNoReplay:true});
 expect(unknown.status).toBe(409);
 const stale=await send('POST',path,mika,{orgId:ORG,expectedStartedAt:'2026-11-21T00:00:00.000Z',operationId:'known-uncertain',outcome:'not_sent',confirmProviderChecked:true,confirmNoReplay:true});
 expect(stale.status).toBe(409);
});

test('stale recovery marks the actual later step unknown without replacing earlier success',async()=>{
 const created=await send('POST','/workflows',mika,{orgId:ORG,name:'Recover second step',trigger:{type:'manual'},steps:[
  {type:'post',channel:'b:ops',text:'Completed before interruption'},
  {type:'post',channel:'b:ops',text:'Unknown current step'},
 ]});
 const {workflow}=await created.json(),runId='run-recover-second-step',startedAt=new Date(Date.now()-31*60*1000).toISOString();
 const {ensureWorkflowSafety}=await import('../src/harness/workflowSafety.js');
 const {recoverStalledRun}=await import('../src/harness/workflows.js');
 const safety=await ensureWorkflowSafety(env.DB,ORG,workflow.id);
 const definition={id:workflow.id,name:workflow.name,enabled:true,trigger:workflow.trigger,steps:workflow.steps,createdBy:'9302',safetyGeneration:safety.generation};
 const prior=[{step:1,type:'post',status:'ok',output:'Completed before interruption',messageId:'prior'}];
 await env.DB.batch([
  env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at) VALUES(?1,?2,?3,'manual','running','{}',?4,1,'9302',?5)`).bind(runId,ORG,workflow.id,JSON.stringify(prior),startedAt),
  env.DB.prepare('INSERT INTO hx_workflow_run_definitions(run_id,org_id,definition,created_at) VALUES(?1,?2,?3,?4)').bind(runId,ORG,JSON.stringify(definition),startedAt),
 ]);
 const result=await recoverStalledRun(env.DB,{orgId:ORG,workflowId:workflow.id,runId,expectedStartedAt:startedAt,actorId:'9302'});
 expect(result.run).toMatchObject({status:'failed',nextStep:2,log:[
  expect.objectContaining({step:1,status:'ok',output:'Completed before interruption'}),
  expect.objectContaining({step:2,status:'interrupted',outcome:'unknown'}),
 ]});
});

test('checkpoint replay returns committed add_row and update_row results without repeating row writes',async()=>{
 const {createWorkflow,startRun,continueRun}=await import('../src/harness/workflows.js');
 const seed=(await(await send('POST',`/tables/${invoices}/rows`,mika,{orgId:ORG,values:{Client:'Checkpoint replay',Status:'Draft'}})).json()).row;
 const specs=[
  {name:'Checkpoint add row',steps:[{type:'add_row',tableId:invoices,values:{Client:'Once only',Status:'Draft'}}]},
  {name:'Checkpoint update row',steps:[{type:'update_row',tableId:invoices,rowId:seed.id,values:{Status:'Reviewed'}}]},
 ];
 for(const spec of specs){
  const {workflow}=await createWorkflow(env.DB,ORG,{...spec,trigger:{type:'manual'}},'9302');
  const first=await startRun(env,{orgId:ORG,workflow,trigger:'manual',input:{},startedBy:'9302'});
  expect(first.status).toBe('done');
  expect(await env.DB.prepare("SELECT status FROM hx_workflow_row_event_outbox WHERE org_id=?1 AND table_id=?2 ORDER BY created_at DESC LIMIT 1").bind(ORG,invoices).first())
   .toEqual({status:'done'});
  const before=await env.DB.prepare('SELECT data,updated_at FROM hx_rows WHERE org_id=?1 AND table_id=?2 AND id=?3').bind(ORG,invoices,spec.name==='Checkpoint update row'?seed.id:first.log[0].rowId).first();
  await env.DB.prepare("UPDATE hx_workflow_runs SET status='running',next_step=0,log='[]',finished_at=NULL WHERE org_id=?1 AND id=?2").bind(ORG,first.id).run();
  const replay=await continueRun(env,{orgId:ORG,runId:first.id});
  expect(replay.status).toBe('done');
  const after=await env.DB.prepare('SELECT data,updated_at FROM hx_rows WHERE org_id=?1 AND table_id=?2 AND id=?3').bind(ORG,invoices,spec.name==='Checkpoint update row'?seed.id:first.log[0].rowId).first();
  expect(after).toEqual(before);
 }
});

test('durable row-event retries refresh row receipts so long outbox delays do not start duplicate runs',async()=>{
 const {createWorkflow,startRun}=await import('../src/harness/workflows.js');
 const {workflow}=await createWorkflow(env.DB,ORG,{name:'Durable row receipt',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'A durable row event.'}]},'9302');
 const rowEventHash='durable-row-event-receipt';
 const input={tableId:invoices,recordId:'row-1',row:{id:'row-1'},rowIdentityAliases:['id']};
 const first=await startRun(env,{orgId:ORG,workflow,trigger:'row',input,startedBy:'9302',rowEventHash,rowEventPersistent:true});
 expect(first.status).toBe('done');
 await env.DB.prepare("UPDATE hx_workflow_row_receipts SET expires_at='2000-01-01T00:00:00.000Z' WHERE org_id=?1 AND workflow_id=?2 AND event_hash=?3")
  .bind(ORG,workflow.id,rowEventHash).run();
 const retry=await startRun(env,{orgId:ORG,workflow,trigger:'row',input,startedBy:'9302',rowEventHash,rowEventPersistent:true});
 expect(retry).toMatchObject({status:'duplicate',runId:first.id});
 expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_runs WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).first()).n).toBe(1);
 expect(Date.parse((await env.DB.prepare('SELECT expires_at FROM hx_workflow_row_receipts WHERE org_id=?1 AND workflow_id=?2 AND event_hash=?3')
  .bind(ORG,workflow.id,rowEventHash).first()).expires_at)).toBeGreaterThan(Date.now());
});

test('expired row receipts stay available while an outbox event for that workspace is pending',async()=>{
 const {cleanupExpiredRowEventReceipts,createWorkflow}=await import('../src/harness/workflows.js');
 const {workflow}=await createWorkflow(env.DB,ORG,{name:'Receipt cleanup guard',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Receipt cleanup guard'}]},'9302');
 await env.DB.prepare(`INSERT INTO hx_workflow_row_receipts(org_id,workflow_id,event_hash,received_at,expires_at,run_id)
  VALUES(?1,?2,'matching-hash','2000-01-01T00:00:00.000Z','2000-01-02T00:00:00.000Z',NULL),
        (?1,?2,'unrelated-hash','2000-01-01T00:00:00.000Z','2000-01-02T00:00:00.000Z',NULL)`).bind(ORG,workflow.id).run();
 await env.DB.prepare(`INSERT INTO hx_workflow_row_event_outbox(id,org_id,table_id,event_hash,payload,status,created_at)
  VALUES('pending-row-event',?1,'table-1','matching-hash','{}','pending',1)`).bind(ORG).run();
 await cleanupExpiredRowEventReceipts(env.DB,'2000-01-03T00:00:00.000Z');
 expect(await env.DB.prepare(`SELECT event_hash FROM hx_workflow_row_receipts WHERE org_id=?1 AND workflow_id=?2`).bind(ORG,workflow.id).first())
  .toEqual({event_hash:'matching-hash'});
 expect(await env.DB.prepare(`SELECT event_hash FROM hx_workflow_row_receipts WHERE org_id=?1 AND workflow_id=?2 AND event_hash='unrelated-hash'`).bind(ORG,workflow.id).first()).toBeNull();
 await env.DB.prepare("UPDATE hx_workflow_row_event_outbox SET status='done' WHERE id='pending-row-event'").run();
 await cleanupExpiredRowEventReceipts(env.DB,'2000-01-03T00:00:00.000Z');
 expect(await env.DB.prepare(`SELECT event_hash FROM hx_workflow_row_receipts WHERE org_id=?1 AND workflow_id=?2`).bind(ORG,workflow.id).first()).toBeNull();
});

test('a redelivered continuation reuses a saved step result instead of posting twice',async()=>{
 const created=await send('POST','/workflows',mika,{orgId:ORG,name:'Checkpoint result replay',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Already sent once'}]});
 const {workflow}=await created.json(),runId='run-step-checkpoint-replay',startedAt=new Date().toISOString();
 const {ensureWorkflowSafety}=await import('../src/harness/workflowSafety.js');
 const {claimWorkflowNode,finishWorkflowNode}=await import('../src/harness/workflowCheckpoints.js');
 const {workflowStepFingerprint,continueRun}=await import('../src/harness/workflows.js');
 const safety=await ensureWorkflowSafety(env.DB,ORG,workflow.id);
 const definition={id:workflow.id,name:workflow.name,enabled:true,trigger:workflow.trigger,steps:workflow.steps,createdBy:'9302',safetyGeneration:safety.generation};
 await env.DB.batch([
  env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at) VALUES(?1,?2,?3,'manual','running','{}','[]',0,'9302',?4)`).bind(runId,ORG,workflow.id,startedAt),
  env.DB.prepare('INSERT INTO hx_workflow_run_definitions(run_id,org_id,definition,created_at) VALUES(?1,?2,?3,?4)').bind(runId,ORG,JSON.stringify(definition),startedAt),
 ]);
 const step=definition.steps[0],lease=await claimWorkflowNode(env.DB,{orgId:ORG,runId,nodeId:'step:1',fingerprint:await workflowStepFingerprint(step),effect:true,at:Date.now()});
 expect(lease.status).toBe('acquired');
 expect(await finishWorkflowNode(env.DB,{orgId:ORG,runId,nodeId:'step:1',fingerprint:await workflowStepFingerprint(step),effect:true,...lease,result:{status:'ok',output:'Already sent once',messageId:'prior-post'}})).toBe(true);
 const run=await continueRun(env,{orgId:ORG,runId,workflow:definition});
 expect(run).toMatchObject({status:'done',log:[expect.objectContaining({status:'ok',output:'Already sent once',messageId:'prior-post'})]});
 expect((await messages(mika)).map(message=>message.body)).not.toContain('Already sent once');
});

test('an expired effectful Workflow step is recorded as unknown and is never dispatched again',async()=>{
 const created=await send('POST','/workflows',mika,{orgId:ORG,name:'Checkpoint unknown recovery',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Must not be repeated'}]});
 const {workflow}=await created.json(),runId='run-step-checkpoint-unknown',startedAt=new Date().toISOString();
 const {ensureWorkflowSafety}=await import('../src/harness/workflowSafety.js');
 const {claimWorkflowNode}=await import('../src/harness/workflowCheckpoints.js');
 const {workflowStepFingerprint,continueRun}=await import('../src/harness/workflows.js');
 const safety=await ensureWorkflowSafety(env.DB,ORG,workflow.id);
 const definition={id:workflow.id,name:workflow.name,enabled:true,trigger:workflow.trigger,steps:workflow.steps,createdBy:'9302',safetyGeneration:safety.generation};
 await env.DB.batch([
  env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at) VALUES(?1,?2,?3,'manual','running','{}','[]',0,'9302',?4)`).bind(runId,ORG,workflow.id,startedAt),
  env.DB.prepare('INSERT INTO hx_workflow_run_definitions(run_id,org_id,definition,created_at) VALUES(?1,?2,?3,?4)').bind(runId,ORG,JSON.stringify(definition),startedAt),
 ]);
 const step=definition.steps[0];
 expect((await claimWorkflowNode(env.DB,{orgId:ORG,runId,nodeId:'step:1',fingerprint:await workflowStepFingerprint(step),effect:true,at:Date.now()-10_000,ttl:1000})).status).toBe('acquired');
 const run=await continueRun(env,{orgId:ORG,runId,workflow:definition});
 expect(run).toMatchObject({status:'failed',log:[expect.objectContaining({status:'failed',outcome:'unknown',error:expect.stringContaining('not replayed')})]});
 expect((await messages(mika)).map(message=>message.body)).not.toContain('Must not be repeated');
 expect((await env.DB.prepare("SELECT status FROM hx_workflow_node_checkpoints WHERE run_id=?1 AND node_id='step:1'").bind(runId).first()).status).toBe('unknown');
});

test('a maker or admin can cancel a running workflow and fence later steps', async () => {
  const { workflow } = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Cancelable', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Must not post after cancellation' }],
  })).json();
  const runId = 'run-cancel-active';
  const startedAt = new Date().toISOString();
  const { ensureWorkflowSafety } = await import('../src/harness/workflowSafety.js');
  const safety = await ensureWorkflowSafety(env.DB, ORG, workflow.id);
  const definition = { id: workflow.id, name: workflow.name, enabled: true, trigger: workflow.trigger, steps: workflow.steps, createdBy: '9301', safetyGeneration: safety.generation };
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at)
      VALUES(?1,?2,?3,'manual','running','{}','[]',0,'9301',?4)`).bind(runId, ORG, workflow.id, startedAt),
    env.DB.prepare('INSERT INTO hx_workflow_run_definitions(run_id,org_id,definition,created_at) VALUES(?1,?2,?3,?4)')
      .bind(runId, ORG, JSON.stringify(definition), startedAt),
  ]);
  const cancelled = await send('POST', `/workflows/${workflow.id}/runs/${runId}/cancel`, toru, { orgId: ORG, expectedStartedAt: startedAt });
  expect(cancelled.status).toBe(200);
  const { run } = await cancelled.json();
  expect(run).toMatchObject({ id: runId, status: 'cancelled', log: [expect.objectContaining({ step: 1, status: 'cancelled', outcome: 'unknown', actorId: '9301' })] });
  const { continueRun } = await import('../src/harness/workflows.js');
  expect((await continueRun(env, { orgId: ORG, runId, workflow: definition })).status).toBe('cancelled');
  expect((await messages(toru)).map(message => message.body)).not.toContain('Must not post after cancellation');
  const duplicate = await send('POST', `/workflows/${workflow.id}/runs/${runId}/cancel`, toru, { orgId: ORG, expectedStartedAt: startedAt });
  expect(duplicate.status).toBe(409);
});

test('workflow archive preserves history, disables triggers, blocks new runs, and restores prior schedule state', async () => {
  const at = new Date(Date.now() + 86400000).toISOString();
  const created = await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Archive lifecycle', trigger: { type: 'schedule', kind: 'at', at }, steps: [{ type: 'post', channel: 'b:ops', text: 'Keep history' }],
  });
  const { workflow } = await created.json();
  await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at,finished_at)
    VALUES('run-archive-history',?1,?2,'schedule','done','{}','[]',1,'9301',?3,?3)`).bind(ORG, workflow.id, new Date().toISOString()).run();

  const archivedResponse = await send('POST', `/workflows/${workflow.id}/archive`, toru, { orgId: ORG, archived: true, expectedUpdatedAt: workflow.updatedAt });
  expect(archivedResponse.status).toBe(200);
  const { workflow: archived } = await archivedResponse.json();
  expect(archived).toMatchObject({ archivedAt: expect.any(String), archivedPreviousEnabled: true, enabled: false, nextRunAt: null });
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_runs WHERE org_id=?1 AND workflow_id=?2').bind(ORG, workflow.id).first()).n).toBe(1);
  const { startRun } = await import('../src/harness/workflows.js');
  expect(await startRun(env, { orgId: ORG, workflow, trigger: 'manual', input: { text: 'stale pre-archive snapshot' }, startedBy: '9301' })).toBeNull();
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_workflow_runs WHERE org_id=?1 AND workflow_id=?2 AND status='running'").bind(ORG, workflow.id).first()).n).toBe(0);
  expect((await send('POST', `/workflows/${workflow.id}`, toru, { orgId: ORG, input: { text: 'must not start' } })).status).toBe(409);
  expect((await send('PUT', `/workflows/${workflow.id}`, toru, { orgId: ORG, name: 'Edit while archived' })).status).toBe(409);

  const restoredResponse = await send('POST', `/workflows/${workflow.id}/archive`, toru, { orgId: ORG, archived: false, expectedUpdatedAt: archived.updatedAt });
  expect(restoredResponse.status).toBe(200);
  const { workflow: restored } = await restoredResponse.json();
  expect(restored).toMatchObject({ archivedAt: null, archivedPreviousEnabled: null, enabled: true });
  expect(restored.nextRunAt).toBeTruthy();
  const detail = await (await send('GET', `/workflows/${workflow.id}?${q({ orgId: ORG })}`, toru)).json();
  expect(detail.runs.map(run => run.id)).toContain('run-archive-history');
});

test('workflow archive rejects unauthorized callers and active or approval-waiting runs', async () => {
  const { workflow } = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Archive guard', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Guard' }],
  })).json();
  expect((await send('POST', `/workflows/${workflow.id}/archive`, mika, { orgId: ORG, archived: true, expectedUpdatedAt: workflow.updatedAt })).status).toBe(403);
  const startedAt = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at)
    VALUES('run-archive-active',?1,?2,'manual','waiting','{}','[]',0,'9301',?3)`).bind(ORG, workflow.id, startedAt).run();
  const response = await send('POST', `/workflows/${workflow.id}/archive`, toru, { orgId: ORG, archived: true, expectedUpdatedAt: workflow.updatedAt });
  expect(response.status).toBe(409);
  expect((await response.json()).message).toContain('approval-waiting');
  const current = await env.DB.prepare('SELECT archived_at,enabled FROM hx_workflows WHERE org_id=?1 AND id=?2').bind(ORG, workflow.id).first();
  expect(current).toMatchObject({ archived_at: null, enabled: 1 });
});

test('cancelling during a later step preserves prior completions and marks only the active step unknown',async()=>{
 const {agent}=await(await send('POST','/channels/agents',mika,{orgId:ORG,name:'Paused workflow reviewer',handle:'paused-reviewer',instructions:'Review the release.',scope:'team'})).json();
 const {createWorkflow}=await import('../src/harness/workflows.js');
 const {workflow}=await createWorkflow(env.DB,ORG,{name:'Cancel second step',trigger:{type:'manual'},steps:[
  {type:'post',channel:'b:ops',text:'First step completed'},
  {type:'agent',agentId:agent.id,channel:'b:ops',prompt:'Wait for review.'},
  {type:'post',channel:'b:ops',text:'Must not run after cancellation'},
 ]},'9302');
 let releaseProvider,providerStarted=false;
 const providerReply=new Promise(resolve=>{releaseProvider=resolve;});
 fetchMock.activate();
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(async()=>{
  providerStarted=true;
  return providerReply;
 });
 try{
  const execution=startRun({...env,OPENAI_API_KEY:'sk-test'},{orgId:ORG,workflow,trigger:'manual',startedBy:'9302'});
  expect(await until(()=>providerStarted)).toBe(true);
  const active=await until(()=>env.DB.prepare("SELECT id,started_at,status,log,next_step FROM hx_workflow_runs WHERE org_id=?1 AND workflow_id=?2 AND status='running'").bind(ORG,workflow.id).first());
  expect(active).toMatchObject({next_step:1,status:'running'});
  expect(JSON.parse(active.log)).toEqual([expect.objectContaining({step:1,status:'ok',output:'First step completed'})]);
  const response=await send('POST',`/workflows/${workflow.id}/runs/${active.id}/cancel`,mika,{orgId:ORG,expectedStartedAt:active.started_at});
  expect(response.status).toBe(200);
  const cancelled=await response.json();
  expect(cancelled.run).toMatchObject({status:'cancelled',log:[
   expect.objectContaining({step:1,status:'ok',output:'First step completed'}),
   expect.objectContaining({step:2,status:'cancelled',outcome:'unknown'}),
  ]});
  releaseProvider({choices:[{message:{content:'A late answer.'}}],usage:{prompt_tokens:10,completion_tokens:4}});
  expect((await execution).status).toBe('cancelled');
  expect((await messages(mika)).map(message=>message.body)).toContain('First step completed');
  expect((await messages(mika)).map(message=>message.body)).not.toContain('A late answer.');
  expect((await messages(mika)).map(message=>message.body)).not.toContain('Must not run after cancellation');
  expect((await env.DB.prepare("SELECT status FROM hx_workflow_node_checkpoints WHERE org_id=?1 AND run_id=?2 AND node_id='step:2'").bind(ORG,active.id).first()).status).toBe('unknown');
  fetchMock.assertNoPendingInterceptors();
 }finally{
  releaseProvider?.({choices:[{message:{content:'Test cleanup.'}}],usage:{prompt_tokens:1,completion_tokens:1}});
  fetchMock.deactivate();
 }
});

test('a non-owner member cannot cancel another maker\'s workflow run', async () => {
  const { workflow } = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Admin-owned cancel target', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Still running' }],
  })).json();
  const runId = 'run-cancel-forbidden';
  const startedAt = new Date().toISOString();
  const { ensureWorkflowSafety } = await import('../src/harness/workflowSafety.js');
  const safety = await ensureWorkflowSafety(env.DB, ORG, workflow.id);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at)
      VALUES(?1,?2,?3,'manual','running','{}','[]',0,'9301',?4)`).bind(runId, ORG, workflow.id, startedAt),
    env.DB.prepare('INSERT INTO hx_workflow_run_definitions(run_id,org_id,definition,created_at) VALUES(?1,?2,?3,?4)')
      .bind(runId, ORG, JSON.stringify({ id: workflow.id, name: workflow.name, enabled: true, trigger: workflow.trigger, steps: workflow.steps, createdBy: '9301', safetyGeneration: safety.generation }), startedAt),
  ]);
  const denied = await send('POST', `/workflows/${workflow.id}/runs/${runId}/cancel`, mika, { orgId: ORG, expectedStartedAt: startedAt });
  expect(denied.status).toBe(403);
  expect((await env.DB.prepare('SELECT status FROM hx_workflow_runs WHERE id=?1').bind(runId).first()).status).toBe('running');
});

test('stale-run reconciliation rejects fresh runs and runs with live node leases', async () => {
  const { recoverStalledRun } = await import('../src/harness/workflows.js');
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Lease recovery', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Lease' }] })).json();
  const now = Date.now();
  const freshId = 'run-fresh-recovery';
  const freshAt = new Date(now - 5 * 60 * 1000).toISOString();
  await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,log,next_step,started_at) VALUES(?1,?2,?3,'manual','running','[]',0,?4)`).bind(freshId, ORG, workflow.id, freshAt).run();
  expect(await recoverStalledRun(env.DB, { orgId: ORG, workflowId: workflow.id, runId: freshId, expectedStartedAt: freshAt, actorId: '9302', at: now })).toMatchObject({ error: expect.stringContaining('not stale'), status: 409 });
  const leasedId = 'run-leased-recovery';
  const oldAt = new Date(now - 31 * 60 * 1000).toISOString();
  await env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,log,next_step,started_at) VALUES(?1,?2,?3,'manual','running','[]',0,?4)`).bind(leasedId, ORG, workflow.id, oldAt).run();
  await env.DB.prepare(`INSERT INTO hx_workflow_node_checkpoints(org_id,run_id,node_id,fingerprint,effect,status,owner,attempt,lease_until) VALUES(?1,?2,'program','hash',1,'running','worker',1,?3)`).bind(ORG, leasedId, now + 60000).run();
  expect(await recoverStalledRun(env.DB, { orgId: ORG, workflowId: workflow.id, runId: leasedId, expectedStartedAt: oldAt, actorId: '9302', at: now })).toMatchObject({ error: expect.stringContaining('active execution lease'), status: 409 });
});

test('continuation does not advance waiting or terminal workflow runs',async()=>{
 const {continueRun}=await import('../src/harness/workflows.js');
 const workflow={id:'protected-flow',name:'Protected',createdBy:'9301',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Must not be posted'}]};
 for(const status of ['waiting','done','failed','declined']) {
  const id=`protected-${status}`;
  await env.DB.prepare('INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,log,next_step,started_at) VALUES (?1,?2,?3,?4,?5,?6,0,?7)').bind(id,ORG,workflow.id,'manual',status,'[]',new Date().toISOString()).run();
  const result=await continueRun(env,{orgId:ORG,runId:id,workflow});expect(result.status).toBe(status);expect(result.log).toEqual([]);expect(result.nextStep).toBe(0);
 }
 expect((await messages(toru)).map(m=>m.body)).not.toContain('Must not be posted');
});

test('concurrent triggers admit one run, approval waits hold admission, and terminal runs release it', async () => {
  const { createWorkflow } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: 'Single active execution', trigger: { type: 'manual' },
    steps: [{ type: 'post', channel: 'b:ops', text: 'Only once' }, { type: 'approval', to: 'toru', title: 'Continue?' }],
  }, '9302');
  const results = await Promise.all(Array.from({ length: 4 }, () => startRun(env, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' })));
  const admitted = results.filter(r => r.id);
  expect(admitted).toHaveLength(1);
  expect(admitted[0].status).toBe('waiting');
  expect(results.filter(r => r.status === 'skipped')).toHaveLength(3);
  expect((await messages(mika)).filter(m => m.body === 'Only once')).toHaveLength(1);
  const manual = await send('POST', `/workflows/${workflow.id}/run`, mika, { orgId: ORG });
  expect(manual.status).toBe(409);
  expect(await manual.json()).toMatchObject({ reason: 'already_running' });
  const count = await env.DB.prepare('SELECT count(*) AS n FROM hx_workflow_run_definitions WHERE org_id=?1').bind(ORG).first();
  expect(count.n).toBe(1);
  // Simulate terminal settlement: only running/waiting executions hold admission.
  await env.DB.prepare("UPDATE hx_workflow_runs SET status='failed' WHERE id=?1 AND org_id=?2").bind(admitted[0].id, ORG).run();
  expect((await startRun(env, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' })).status).toBe('waiting');
});

test('busy webhook deliveries are acknowledged as skipped without duplicate approval or retry instruction', async () => {
  const made = await send('POST', '/workflows', mika, {
    orgId: ORG, name: 'One hook at a time', enabled: true, trigger: { type: 'webhook' },
    steps: [{ type: 'approval', to: 'toru', title: 'Review hook?' }],
  });
  const { hookUrl, workflow } = await made.json();
  const deliver = () => signedWebhook(hookUrl, workflow.hookSecret, '{}');
  expect((await (await deliver()).json()).status).toBe('waiting');
  const second = await deliver();
  expect(second.status).toBe(202);
  expect(await second.json()).toEqual({ status: 'skipped', reason: 'already_running' });
  const detail = await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json();
  expect(detail.runs).toHaveLength(1);
});

test('replay leaves held events unconsumed when an earlier replay waits for approval', async () => {
  const made = await (await send('POST', '/workflows', toru, {
    orgId: ORG, name: 'Held approval', enabled: false, trigger: { type: 'webhook' },
    steps: [{ type: 'approval', to: 'toru', title: 'Review delivery?' }],
  })).json();
  const ids = [];
  for (let n = 0; n < 2; n++) ids.push((await (await signedWebhook(made.hookUrl, made.workflow.hookSecret, '{}')).json()).eventId);
  await send('PUT', `/workflows/${made.workflow.id}`, toru, { orgId: ORG, enabled: true });
  const result = await (await send('POST', `/workflows/${made.workflow.id}/webhook/replay`, toru, { orgId: ORG, eventIds: ids })).json();
  expect(result.runs).toHaveLength(1);
  expect(result.skipped).toBe(1);
  const detail = await (await get(`/workflows/${made.workflow.id}?${q({ orgId: ORG })}`, toru)).json();
  expect(detail.runs).toHaveLength(1);
  expect(detail.held.count).toBe(1);
});

test('three real failures pause execution, keep webhook input, and require authorized generation-aware resume',async()=>{
 const {agent}=await(await send('POST','/channels/agents',mika,{orgId:ORG,name:'No model',handle:'no-model',instructions:'Run',scope:'team'})).json();
 const made=await(await send('POST','/workflows',mika,{orgId:ORG,name:'Failing automation',enabled:true,trigger:{type:'webhook'},steps:[{type:'agent',agentId:agent.id,prompt:'Run'}]})).json();
 const id=made.workflow.id;
 const {postMessage}=await import('../src/channels.js');
 const root=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Created here'});
 expect((await send('POST',`/workflows/${id}/source`,mika,{orgId:ORG,messageId:root.row.id})).status).toBe(200);
 for(let n=0;n<3;n++){
  const result=await send('POST',`/workflows/${id}/run`,mika,{orgId:ORG});
  expect(result.status).toBe(201);expect((await result.json()).run.status).toBe('failed');
 }
 const detail=await(await get(`/workflows/${id}?${q({orgId:ORG})}`,mika)).json();
 const replies=await env.DB.prepare('SELECT body FROM channel_messages WHERE org_id=?1 AND parent_id=?2').bind(ORG,root.row.id).all();
 expect(replies.results).toHaveLength(1);expect(replies.results[0].body).toContain('three consecutive failures');
 expect(detail.workflow.enabled).toBe(true);
 expect(detail.workflow.safety).toMatchObject({failure_streak:3,pause_reason:'consecutive_failures'});
 expect((await send('POST',`/workflows/${id}/run`,mika,{orgId:ORG})).status).toBe(409);
 expect((await(await signedWebhook(made.hookUrl,made.workflow.hookSecret,'{}')).json()).status).toBe('held');
 const generation=detail.workflow.safety.generation;
 expect((await send('POST',`/workflows/${id}/resume`,mika,{orgId:ORG,generation:'stale'})).status).toBe(409);
 const resumed=await send('POST',`/workflows/${id}/resume`,mika,{orgId:ORG,generation});
 expect(resumed.status).toBe(200);
 expect((await resumed.json()).safety).toMatchObject({failure_streak:0,paused_at:null});
 expect((await send('POST',`/workflows/${id}/resume`,mika,{orgId:ORG,generation})).status).toBe(409);
 expect((await send('POST',`/workflows/${id}/run`,mika,{orgId:ORG})).status).toBe(201);
 const after=await(await get(`/workflows/${id}?${q({orgId:ORG})}`,mika)).json();
 expect(after.runs).toHaveLength(4);expect(after.held.count).toBe(1);
});

test('operational pause is visible in the list but only maker/admin can resume it',async()=>{
 const {workflow}=await(await send('POST','/workflows',toru,{orgId:ORG,name:'Admin automation',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Hello'}]})).json();
 const {ensureWorkflowSafety}=await import('../src/harness/workflowSafety.js');
 const safety=await ensureWorkflowSafety(env.DB,ORG,workflow.id);
 await env.DB.prepare("UPDATE hx_workflow_safety SET failure_streak=3,paused_at='now',pause_reason='consecutive_failures' WHERE org_id=?1 AND workflow_id=?2").bind(ORG,workflow.id).run();
 const list=await(await get(`/workflows?${q({orgId:ORG})}`,mika)).json();
 expect(list.workflows.find(w=>w.id===workflow.id).safety.paused_at).toBe('now');
 expect((await send('POST',`/workflows/${workflow.id}/resume`,mika,{orgId:ORG,generation:safety.generation})).status).toBe(403);
 expect((await send('POST',`/workflows/${workflow.id}/resume`,toru,{orgId:ORG,generation:safety.generation})).status).toBe(200);
});

test('safety notices are creator-scoped, require current workflow access, and read acknowledgement is idempotent',async()=>{
 const {workflow}=await(await send('POST','/workflows',mika,{orgId:ORG,name:'Notice target',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Hello'}]})).json();
 await env.DB.prepare("INSERT INTO hx_workflow_safety_notices(org_id,workflow_id,generation,run_id,recipient_id,created_at) VALUES(?1,?2,'g','r','9302','now')").bind(ORG,workflow.id).run();
 const list=async(token)=>(await(await get(`/workflows/notices?${q({orgId:ORG})}`,token)).json()).items;
 expect(await list(toru)).toEqual([]);
 expect(await list(mika)).toEqual([expect.objectContaining({workflowId:workflow.id,name:'Notice target',readAt:null})]);
 const body={orgId:ORG,workflowId:workflow.id,generation:'g'};
 expect((await send('POST','/workflows/notices',toru,body)).status).toBe(404);
 expect((await send('POST','/workflows/notices',mika,body)).status).toBe(200);
 const readAt=(await list(mika))[0].readAt;
 expect(typeof readAt).toBe('string');
 await send('POST','/workflows/notices',mika,body);
 expect((await list(mika))[0].readAt).toBe(readAt);
 // Current resource ACL, not past recipient identity, controls disclosure.
 await env.DB.prepare("UPDATE hx_workflows SET steps=?1 WHERE org_id=?2 AND id=?3").bind(JSON.stringify([{type:'agent',agentId:'deleted-private-agent',prompt:'Hidden'}]),ORG,workflow.id).run();
 expect(await list(mika)).toEqual([]);
 expect((await send('POST','/workflows/notices',mika,body)).status).toBe(404);
});

test('safety notice acknowledgement checks only its target within the latest 100 recipient rows', async () => {
 const makeWorkflow = async (name, type) => {
  const result = await send('POST', '/workflows', mika, {
   orgId: ORG, name, trigger: { type }, steps: [{ type: 'post', channel: 'b:ops', text: 'Hello' }],
  });
  expect(result.status).toBe(201);
  return (await result.json()).workflow.id;
 };
 const target = await makeWorkflow('Target', 'manual');
 const other = await makeWorkflow('Other', 'webhook');
 await env.DB.prepare("UPDATE hx_workflows SET hook_secret='fixture-legacy-secret' WHERE org_id=?1 AND id=?2").bind(ORG, other).run();
 await env.DB.prepare(`WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n<101)
  INSERT INTO hx_workflow_safety_notices(org_id,workflow_id,generation,run_id,recipient_id,created_at)
  SELECT ?1,CASE WHEN n<=2 THEN ?2 WHEN n IN (99,100) THEN ?3 ELSE 'missing' END,
   'g'||n,'run'||n,'9302',strftime('%Y-%m-%dT%H:%M:%fZ','2020-01-01','+'||n||' seconds') FROM seq`)
  .bind(ORG, target, other).run();
 const acknowledge = (generation) => send('POST', '/workflows/notices', mika, { orgId: ORG, workflowId: target, generation });
 expect((await acknowledge('g1')).status).toBe(404);
 expect((await acknowledge('g2')).status).toBe(200);
 const { results: read } = await env.DB.prepare('SELECT generation FROM hx_workflow_safety_notices WHERE org_id=?1 AND read_at IS NOT NULL')
  .bind(ORG).all();
 expect(read).toEqual([{ generation: 'g2' }]);
 const stored = () => env.DB.prepare('SELECT hook_secret FROM hx_workflows WHERE org_id=?1 AND id=?2').bind(ORG, other).first('hook_secret');
 expect(await stored()).toBe('fixture-legacy-secret');
 const listed = await get(`/workflows/notices?${q({ orgId: ORG })}`, mika);
 expect(listed.status).toBe(200);
 const { items } = await listed.json();
 expect(items.map(n => n.generation)).toEqual(['g100', 'g99', 'g2']);
 expect(items[0]).toEqual({
  workflowId: other, generation: 'g100', runId: 'run100', createdAt: '2020-01-01T00:01:40.000Z',
  readAt: null, name: 'Other', paused: false,
 });
 expect(await stored()).toMatch(/^sha256l:[0-9a-f]{64}$/);
});

test('safety notice listing keeps pause state without reading budget usage', async () => {
 const made = await send('POST', '/workflows', mika, {
  orgId: ORG, name: 'Budgeted notices', enabled: true, trigger: { type: 'manual' },
  steps: [{ type: 'post', channel: 'b:ops', text: 'Hello' }],
 });
 expect(made.status).toBe(201);
 const { workflow } = await made.json();
 const budget = await send('PUT', `/workflows/${workflow.id}/budget`, mika, {
  orgId: ORG, revision: 0, dailyLimit: 1, weeklyLimit: 0, monthlyLimit: 0,
 });
 expect(budget.status).toBe(200);
 const started = await send('POST', `/workflows/${workflow.id}/run`, mika, { orgId: ORG });
 expect(started.status).toBe(201);
 const { run } = await started.json();
 expect(run.status).toBe('done');
 await env.DB.prepare(`INSERT INTO hx_workflow_safety_notices(org_id,workflow_id,generation,run_id,recipient_id,created_at)
  VALUES(?1,?2,'historical','old-run','9302','2000-01-01T00:00:00.000Z')`).bind(ORG, workflow.id).run();
 const budgetReads = [];
 const db = {
  prepare(sql) {
   if (/FROM hx_workflow_(usage|ai_budget_reservations)\b/i.test(sql)) budgetReads.push(sql);
   return env.DB.prepare(sql);
  },
  batch: env.DB.batch.bind(env.DB),
 };
 const path = `/workflows/notices?${q({ orgId: ORG })}`;
 const listed = await call(path, { headers: headers(mika) }, { DB: db });
 expect(listed.status).toBe(200);
 expect((await listed.json()).items).toEqual([
  expect.objectContaining({ workflowId: workflow.id, runId: run.id, name: 'Budgeted notices', paused: true }),
  expect.objectContaining({ workflowId: workflow.id, generation: 'historical', paused: false }),
 ]);
 expect(budgetReads).toEqual([]);
 await env.DB.prepare("UPDATE memberships SET role='guest' WHERE org_id=?1 AND user_github_id='9302'").bind(ORG).run();
 expect((await get(path, mika)).status).toBe(403);
 expect((await send('POST', '/workflows/notices', mika, { orgId: ORG, workflowId: workflow.id, generation: 'historical' })).status).toBe(403);
});

test('workflow source is explicit, creator-bound, immutable and never exposes another workspace thread',async()=>{
 const {postMessage}=await import('../src/channels.js');
 const {workflow}=await(await send('POST','/workflows',mika,{orgId:ORG,name:'Threaded automation',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Done'}]})).json();
 const root=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Create this automation'});
 const other=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'A different thread'});
 const reply=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Reply',parentId:root.row.id});
 const source=(token,messageId)=>send('POST',`/workflows/${workflow.id}/source`,token,{orgId:ORG,messageId});
 const candidates=await(await get(`/workflows/${workflow.id}/source?${q({orgId:ORG,candidates:'1'})}`,mika)).json();
 expect(candidates.canBind).toBe(true);expect(candidates.candidates.map(r=>r.id)).toContain(root.row.id);expect(candidates.candidates.map(r=>r.id)).not.toContain(reply.row.id);
 const otherViewer=await(await get(`/workflows/${workflow.id}/source?${q({orgId:ORG,candidates:'1'})}`,toru)).json();
 expect(otherViewer).toMatchObject({canBind:false,candidates:[]});
 const foreign=await postMessage(env.DB,{orgId:'other-workspace',key:'b:ops',authorLogin:'mika',body:'Foreign thread'});
 expect((await source(mika,foreign.row.id)).status).toBe(404);
 expect((await source(toru,root.row.id)).status).toBe(403);
 expect((await source(mika,reply.row.id)).status).toBe(404);
 expect((await source(mika,root.row.id)).status).toBe(200);
 expect((await source(mika,root.row.id)).status).toBe(200);
 expect((await source(mika,other.row.id)).status).toBe(409);
 const read=await(await get(`/workflows/${workflow.id}/source?${q({orgId:ORG})}`,mika)).json();
 expect(read.source.threadId).toBe(root.row.id);
 await env.DB.prepare('UPDATE channel_messages SET deleted_at=?1 WHERE org_id=?2 AND id=?3').bind('now',ORG,root.row.id).run();
 expect((await get(`/workflows/${workflow.id}/source?${q({orgId:ORG})}`,mika)).status).toBe(404);
});

test('workflow source can move atomically to another accessible Room thread',async()=>{
 const {postMessage}=await import('../src/channels.js');
 const {upsertBusiness}=await import('../src/db.js');
 const {workflowSourceMayRun}=await import('../src/harness/workflowSourceAuthority.js');
 await upsertBusiness(env.DB,ORG,{name:'Research',createdBy:'9301'});
 await upsertBusiness(env.DB,ORG,{name:'Private',createdBy:'9301'});
 await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='private'").bind(ORG).run();
 const {workflow}=await(await send('POST','/workflows',mika,{orgId:ORG,name:'Movable automation',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Done'}]})).json();
 const origin=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Source room'});
 const sameRoom=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Another thread in the source room'});
 const destination=await postMessage(env.DB,{orgId:ORG,key:'b:research',authorLogin:'mika',body:'Destination room'});
 const inaccessible=await postMessage(env.DB,{orgId:ORG,key:'b:private',authorLogin:'mika',body:'Private destination'});
 expect((await send('POST',`/workflows/${workflow.id}/source`,mika,{orgId:ORG,messageId:origin.row.id})).status).toBe(200);
 const candidates=await(await get(`/workflows/${workflow.id}/source?${q({orgId:ORG,candidates:'1'})}`,mika)).json();
 expect(candidates.canMove).toBe(true);
 expect(candidates.candidates).toEqual(expect.arrayContaining([expect.objectContaining({id:destination.row.id,channel:'b:research'})]));
 expect(candidates.candidates).not.toEqual(expect.arrayContaining([expect.objectContaining({id:destination.row.id,channel:'b:ops'})]));
 const denied=await(await get(`/workflows/${workflow.id}/source?${q({orgId:ORG,candidates:'1'})}`,toru)).json();
 expect(denied.canMove).toBe(false);expect(denied.candidates).toEqual([]);
 expect((await send('POST',`/workflows/${workflow.id}/source/move`,toru,{orgId:ORG,messageId:destination.row.id,expectedChannel:'b:ops',expectedThreadId:origin.row.id})).status).toBe(403);
 expect((await send('POST',`/workflows/${workflow.id}/source/move`,mika,{orgId:ORG,messageId:sameRoom.row.id,expectedChannel:'b:ops',expectedThreadId:origin.row.id})).status).toBe(400);
 expect((await send('POST',`/workflows/${workflow.id}/source/move`,mika,{orgId:ORG,messageId:inaccessible.row.id,expectedChannel:'b:ops',expectedThreadId:origin.row.id})).status).toBe(404);
 const moved=await send('POST',`/workflows/${workflow.id}/source/move`,mika,{orgId:ORG,messageId:destination.row.id,expectedChannel:'b:ops',expectedThreadId:origin.row.id});
 expect(moved.status).toBe(200);
 expect(await moved.json()).toMatchObject({source:{channel:'b:research',threadId:destination.row.id,createdBy:'9302'}});
 expect((await send('POST',`/workflows/${workflow.id}/source/move`,mika,{orgId:ORG,messageId:origin.row.id,expectedChannel:'b:ops',expectedThreadId:origin.row.id})).status).toBe(409);
 expect((await send('POST',`/workflows/${workflow.id}/source`,mika,{orgId:ORG,messageId:origin.row.id})).status).toBe(409);
 const listed=await(await get(`/workflows?${q({orgId:ORG})}`,mika)).json();
 expect(listed.workflows.find(item=>item.id===workflow.id).sourceChannel).toBe('b:research');
 expect(await workflowSourceMayRun(env.DB,ORG,workflow.id,'9302')).toBe(true);
 await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='research'").bind(ORG).run();
 expect(await workflowSourceMayRun(env.DB,ORG,workflow.id,'9302')).toBe(false);
 expect((await get(`/workflows/${workflow.id}/source?${q({orgId:ORG})}`,mika)).status).toBe(404);
});

test('pause delivery posts once to the bound thread despite concurrent retries and a lost delivery acknowledgement',async()=>{
 const {postMessage}=await import('../src/channels.js');
 const {ensureWorkflowSafety}=await import('../src/harness/workflowSafety.js');
 const {deliverWorkflowNotices}=await import('../src/harness/workflowNoticeDelivery.js');
 const {workflow}=await(await send('POST','/workflows',mika,{orgId:ORG,name:'Thread notice',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Done'}]})).json();
 const root=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Automation source'});
 await send('POST',`/workflows/${workflow.id}/source`,mika,{orgId:ORG,messageId:root.row.id});
 const {generation}=await ensureWorkflowSafety(env.DB,ORG,workflow.id);
 await env.DB.prepare("UPDATE hx_workflow_safety SET paused_at='now',failure_streak=3 WHERE org_id=?1 AND workflow_id=?2").bind(ORG,workflow.id).run();
 await env.DB.prepare("INSERT INTO hx_workflow_safety_notices(org_id,workflow_id,generation,run_id,recipient_id,created_at) VALUES(?1,?2,?3,'failed-run','9302','now')").bind(ORG,workflow.id,generation).run();
 await Promise.all([deliverWorkflowNotices(env,ORG,workflow.id),deliverWorkflowNotices(env,ORG,workflow.id)]);
 await env.DB.prepare('UPDATE hx_workflow_safety_notices SET delivered_at=NULL WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).run();
 const {retryWorkflowNotices}=await import('../src/harness/workflowNoticeDelivery.js');
 expect(await retryWorkflowNotices(env)).toBe(1);
 const replies=await env.DB.prepare('SELECT body,kind FROM channel_messages WHERE org_id=?1 AND parent_id=?2').bind(ORG,root.row.id).all();
 expect(replies.results).toHaveLength(1);expect(replies.results[0].kind).toBe('ai');expect(replies.results[0].body).toContain('three consecutive failures');
 await env.DB.prepare('UPDATE hx_workflow_safety_notices SET delivered_at=NULL WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).run();
 const guarded=()=>postMessage(env.DB,{orgId:ORG,key:'b:ops',parentId:root.row.id,authorLogin:'__workflow',kind:'ai',body:'No stale notice',clientId:'tmp-stale-notice',workflowNotice:{workflowId:workflow.id,generation,recipientId:'9302'}});
 await env.DB.prepare("UPDATE hx_workflow_safety SET paused_at=NULL WHERE org_id=?1 AND workflow_id=?2").bind(ORG,workflow.id).run();
 expect((await guarded()).code).toBe('notice_changed');
 await env.DB.prepare("UPDATE hx_workflow_safety SET paused_at='now' WHERE org_id=?1 AND workflow_id=?2").bind(ORG,workflow.id).run();
 await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='ops'").bind(ORG).run();
 await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:ops' AND login='mika'").bind(ORG).run();
 expect((await guarded()).code).toBe('notice_changed');
 await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9302'").bind(ORG).run();
 expect((await guarded()).code).toBe('notice_changed');
 expect(await deliverWorkflowNotices(env,ORG,workflow.id)).toBe(0);
});

test('warning-mode AI budget posts a price-estimate notice once to the bound source thread',async()=>{
 const {postMessage}=await import('../src/channels.js');
 const {ensureWorkflowSafety,saveWorkflowBudget,workflowSettlementStatements}=await import('../src/harness/workflowSafety.js');
 const {deliverWorkflowAiBudgetNotices}=await import('../src/harness/workflowNoticeDelivery.js');
 const {workflow}=await(await send('POST','/workflows',mika,{orgId:ORG,name:'AI budget warning',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Review'}]})).json();
 const root=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Budget warning source'});
 await send('POST',`/workflows/${workflow.id}/source`,mika,{orgId:ORG,messageId:root.row.id});
 const {generation}=await ensureWorkflowSafety(env.DB,ORG,workflow.id);
 await saveWorkflowBudget(env.DB,ORG,workflow.id,{revision:0,dailyLimit:0,weeklyLimit:0,monthlyLimit:0,dailyAiLimitUsd:.1,weeklyAiLimitUsd:0,monthlyAiLimitUsd:0,aiBudgetAction:'warn'});
 const runId='ai-budget-warning-run',now=new Date().toISOString();
 await env.DB.batch([
  env.DB.prepare("INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,log,started_at,finished_at) VALUES(?1,?2,?3,'manual','done','[]',?4,?4)").bind(runId,ORG,workflow.id,now),
  env.DB.prepare("INSERT INTO hx_workflow_run_definitions(run_id,org_id,definition,created_at) VALUES(?1,?2,?3,?4)").bind(runId,ORG,JSON.stringify({safetyGeneration:generation}),now),
  env.DB.prepare("INSERT INTO hx_workflow_usage(id,org_id,workflow_id,run_id,step_number,provider,model,input_tokens,output_tokens,byok,created_at,estimated_micros) VALUES('ai-budget-warning-usage',?1,?2,?3,1,'OpenAI','gpt-4o-mini',1000000,0,0,?4,150000)").bind(ORG,workflow.id,runId,now),
 ]);
 await env.DB.batch(workflowSettlementStatements(env.DB,ORG,runId));
 expect(await deliverWorkflowAiBudgetNotices(env,ORG,workflow.id)).toBe(1);
 expect(await deliverWorkflowAiBudgetNotices(env,ORG,workflow.id)).toBe(0);
 const replies=await env.DB.prepare('SELECT body,kind FROM channel_messages WHERE org_id=?1 AND parent_id=?2').bind(ORG,root.row.id).all();
 expect(replies.results).toHaveLength(1);
 expect(replies.results[0].kind).toBe('ai');
 expect(replies.results[0].body).toContain('rolling 24 hours');
 expect(replies.results[0].body).toContain('not an invoice');
 expect(await env.DB.prepare('SELECT delivered_at FROM hx_workflow_ai_budget_notices WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).first()).toMatchObject({delivered_at:expect.any(String)});
});

test('conditional steps save their decision, skip unmatched effects and retain step numbering',async()=>{
 const when={path:['input','amount'],op:'gt',value:100};
 const response=await send('POST','/workflows',mika,{orgId:ORG,name:'Conditional invoice',trigger:{type:'manual'},steps:[
  {type:'post',channel:'b:ops',text:'Large invoice',when},
  {type:'post',channel:'b:ops',text:'Small invoice',when:{not:when}},
 ]});
 expect(response.status).toBe(201);
 const {workflow}=await response.json();expect(workflow.steps[0].when).toEqual(when);
 const run=await startRun(env,{orgId:ORG,workflow,trigger:'manual',input:{amount:150},startedBy:'9302'});
 expect(run.status).toBe('done');expect(run.log.map(entry=>[entry.step,entry.status])).toEqual([[1,'ok'],[2,'skipped']]);
 const bodies=(await messages(mika)).map(message=>message.body);
 expect(bodies).toContain('Large invoice');expect(bodies).not.toContain('Small invoice');
 const checkpoints=await env.DB.prepare('SELECT node_id,status,result FROM hx_workflow_node_checkpoints WHERE org_id=?1 AND run_id=?2 ORDER BY node_id').bind(ORG,run.id).all();
 expect(checkpoints.results.map(row=>[row.node_id,row.status,JSON.parse(row.result).matches??null])).toEqual([['condition:1','done',true],['condition:2','done',false],['step:1','done',null]]);
 expect(normalizeSteps([{type:'post',channel:'b:ops',text:'bad',when:{path:['input','__proto__'],op:'exists',value:true}}]).error).toBeTruthy();
});

test('conditions reject forward, self and malformed step references even inside groups',()=>{
 const step={type:'post',channel:'b:ops',text:'Review'};
 for(const index of ['0','1','2','3','01','-1','1.5','output']) {
  const when={all:[{not:{path:['steps',index,'status'],op:'eq',value:'done'}}]};
  const result=normalizeSteps([{...step,when}]);
  expect(result.error).toContain('earlier steps');
 }
 const when={any:[{path:['steps','1','status'],op:'eq',value:'done'},{path:['input','override'],op:'eq',value:true}]};
 expect(normalizeSteps([step,{...step,when}]).steps[1].when).toEqual(when);
 expect(normalizeSteps([step,{...step,when:{path:['steps','2','output'],op:'exists',value:false}}]).error).toContain('earlier steps');
});

test('workflow edits reject stale observed updates without overwriting the winning definition',async()=>{
 const {createWorkflow,updateWorkflow,getWorkflow}=await import('../src/harness/workflows.js');
 const made=await createWorkflow(env.DB,ORG,{name:'Original',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Before'}]},'9302');
 const first=made.workflow;
 const result=await updateWorkflow(env.DB,ORG,first.id,{name:'Winner',expectedUpdatedAt:first.updatedAt});
 expect(result.workflow.name).toBe('Winner');
 expect(result.workflow.updatedAt).not.toBe(first.updatedAt);
 expect(await updateWorkflow(env.DB,ORG,first.id,{name:'Stale',expectedUpdatedAt:first.updatedAt})).toMatchObject({status:409});
 expect((await getWorkflow(env.DB,ORG,first.id)).name).toBe('Winner');
});


test('editing content preserves the scheduled cursor, while disabling and schedule changes recalculate it',async()=>{
 const {createWorkflow,updateWorkflow,getWorkflow}=await import('../src/harness/workflows.js');
 const {workflow}=await createWorkflow(env.DB,ORG,{name:'Schedule',trigger:{type:'schedule',cadence:'daily',hour:9,timezone:'UTC'},steps:[{type:'post',channel:'b:ops',text:'Before'}]},'9302');
 const due='2026-01-01T09:00:00.000Z';
 await env.DB.prepare('UPDATE hx_workflows SET next_run_at=?1 WHERE id=?2').bind(due,workflow.id).run();
 const edited=await updateWorkflow(env.DB,ORG,workflow.id,{name:'Renamed',trigger:workflow.trigger,steps:workflow.steps,expectedUpdatedAt:workflow.updatedAt});
 expect(edited.workflow.nextRunAt).toBe(due);
 const paused=await updateWorkflow(env.DB,ORG,workflow.id,{enabled:false});
 expect(paused.workflow.nextRunAt).toBeNull();
 const resumed=await updateWorkflow(env.DB,ORG,workflow.id,{enabled:true});
 expect(Date.parse(resumed.workflow.nextRunAt)).toBeGreaterThan(Date.now());
 const changed=await updateWorkflow(env.DB,ORG,workflow.id,{trigger:{...workflow.trigger,hour:10}});
 expect(changed.workflow.nextRunAt).not.toBe(resumed.workflow.nextRunAt);
 expect((await getWorkflow(env.DB,ORG,workflow.id)).name).toBe('Renamed');
});


test('schedule definitions reject invalid values rather than silently shifting execution time',async()=>{
 const {normalizeTrigger}=await import('../src/harness/workflows.js');
 const schedule={type:'schedule',cadence:'weekly',hour:9,minute:30,weekday:0,timezone:'Asia/Tokyo'};
 for(const patch of [{hour:24},{hour:-1},{minute:60},{minute:null},{weekday:7},{weekday:1.5},{timezone:'Not/AZone'},{timezone:''},{cadence:'monthly',monthday:0},{cadence:'monthly',monthday:32}])expect(normalizeTrigger({...schedule,...patch}).error).toBeTruthy();
 expect(normalizeTrigger(schedule).trigger).toEqual(schedule);
 expect(normalizeTrigger({type:'schedule',cadence:'daily'}).trigger).toMatchObject({hour:9,minute:0,timezone:'UTC'});
 expect(normalizeTrigger({type:'schedule',kind:'cron',expr:'0 9 * * 1-5',timezone:'Asia/Tokyo'}).trigger).toEqual({type:'schedule',kind:'cron',expr:'0 9 * * 1-5',timezone:'Asia/Tokyo'});
 expect(normalizeTrigger({type:'schedule',kind:'every',everyMs:600000}).trigger).toEqual({type:'schedule',kind:'every',everyMs:600000});
 expect(normalizeTrigger({type:'schedule',kind:'at',at:'2026-10-26T09:00:00+09:00'}).trigger.at).toBe('2026-10-26T00:00:00.000Z');
 for(const invalid of [
  {type:'schedule',kind:'cron',expr:'* * * * *',timezone:'UTC'},
  {type:'schedule',kind:'cron',expr:'0 9 * * *',timezone:'Not/AZone'},
  {type:'schedule',kind:'every',everyMs:599999},
  {type:'schedule',kind:'every',everyMs:8640000000000001},
  {type:'schedule',kind:'at',at:'2026-02-30T09:00:00Z'},
  {type:'schedule',kind:'unknown'},
 ]) expect(normalizeTrigger(invalid).error).toBeTruthy();
});

test('workflow revision HTTP route returns accessible history and rejects invalid cursors',async()=>{
 const created=await send('POST','/workflows',mika,{orgId:ORG,name:'History original',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'History'}]});
 const {workflow}=await created.json();
 await send('PUT',`/workflows/${workflow.id}`,mika,{orgId:ORG,name:'History edited',expectedUpdatedAt:workflow.updatedAt});
 const result=await get(`/workflows/${workflow.id}/revisions?orgId=${encodeURIComponent(ORG)}`,mika);
 expect(result.status).toBe(200);
 const data=await result.json();expect(data.items.map(item=>item.definition.name)).toEqual(['History edited','History original']);
 expect((await get(`/workflows/${workflow.id}/revisions?orgId=${encodeURIComponent(ORG)}&before=-1`,mika)).status).toBe(400);
});

test('workflow rollback is maker/admin-only, compare-and-swap protected, and audited',async()=>{
 const created=await send('POST','/workflows',toru,{orgId:ORG,name:'Rollback original',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Original'}]});
 const {workflow}=await created.json();
 const edited=await send('PUT',`/workflows/${workflow.id}`,toru,{orgId:ORG,name:'Rollback current',expectedUpdatedAt:workflow.updatedAt});
 const current=(await edited.json()).workflow;
 expect((await send('POST',`/workflows/${workflow.id}/rollback`,mika,{orgId:ORG,revision:1,expectedUpdatedAt:current.updatedAt})).status).toBe(403);
 expect((await send('POST',`/workflows/${workflow.id}/rollback`,toru,{orgId:ORG,revision:1,expectedUpdatedAt:workflow.updatedAt})).status).toBe(409);
 const restored=await send('POST',`/workflows/${workflow.id}/rollback`,toru,{orgId:ORG,revision:1,expectedUpdatedAt:current.updatedAt});
 expect(restored.status).toBe(200);
 expect(await restored.json()).toMatchObject({restoredRevision:1,revision:3,workflow:{name:'Rollback original'}});
 expect((await env.DB.prepare("SELECT action FROM audit_events WHERE org_id=?1 AND action='workflow.revision_restored'").bind(ORG).all()).results).toHaveLength(1);
});

test('legacy workflow runs show only an exact revision that existed when their snapshot started',async()=>{
 const {createWorkflow,listRuns,getRun}=await import('../src/harness/workflows.js');
 const {workflow}=await createWorkflow(env.DB,ORG,{name:'Legacy history',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Stable'}]},'9302');
 const definition={name:workflow.name,enabled:workflow.enabled,trigger:workflow.trigger,steps:workflow.steps,createdBy:workflow.createdBy};
 await env.DB.prepare('DELETE FROM hx_workflow_revisions WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).run();
 for(const [revision,recordedAt] of [[1,'2026-10-28T00:00:00.000Z'],[2,'2026-10-30T00:00:00.000Z']]){
  await env.DB.prepare('INSERT INTO hx_workflow_revisions(org_id,workflow_id,revision,definition,recorded_at) VALUES(?1,?2,?3,?4,?5)')
   .bind(ORG,workflow.id,revision,JSON.stringify(definition),recordedAt).run();
 }
 const addRun=async(id,startedAt,snapshot)=>{
  await env.DB.prepare("INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,next_step,started_by,started_at,finished_at) VALUES(?1,?2,?3,'manual','done',NULL,'[]',0,'9302',?4,?4)")
   .bind(id,ORG,workflow.id,startedAt).run();
  if(snapshot!==undefined)await env.DB.prepare('INSERT INTO hx_workflow_run_definitions(run_id,org_id,definition,created_at) VALUES(?1,?2,?3,?4)')
   .bind(id,ORG,JSON.stringify(snapshot),'2026-10-30T00:00:00.000Z').run();
 };
 const frozen={...definition,id:workflow.id,safetyGeneration:'legacy'};
 await addRun('run-before-revision','2026-10-27T00:00:00.000Z',frozen);
 await addRun('run-matched-as-of','2026-10-29T00:00:00.000Z',frozen);
 await addRun('run-unmatched-snapshot','2026-10-29T00:00:00.000Z',{...frozen,name:'Unrecorded edit'});
 await addRun('run-without-snapshot','2026-10-29T00:00:00.000Z');
 const runs=await listRuns(env.DB,ORG,workflow.id);
 const byId=Object.fromEntries(runs.map(run=>[run.id,run]));
 expect(byId['run-matched-as-of']).toMatchObject({definitionRevision:1,definitionSnapshotAvailable:true});
 expect(byId['run-before-revision']).toMatchObject({definitionRevision:null,definitionSnapshotAvailable:true});
 expect(byId['run-unmatched-snapshot']).toMatchObject({definitionRevision:null,definitionSnapshotAvailable:true});
 expect(byId['run-without-snapshot']).toMatchObject({definitionRevision:null,definitionSnapshotAvailable:false});
 expect(await getRun(env.DB,ORG,'run-matched-as-of')).toMatchObject({definitionRevision:1,definitionSnapshotAvailable:true});
});

test('workflow run budgets enforce limits, reject stale editors, and resume after usage rolls into a new window',async()=>{
 const created=await send('POST','/workflows',mika,{orgId:ORG,name:'Budgeted workflow',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Budgeted run'}]});
 expect(created.status).toBe(201);
 const {workflow}=await created.json();
 const budgetResponse=await send('PUT',`/workflows/${workflow.id}/budget`,mika,{orgId:ORG,revision:0,dailyLimit:1,weeklyLimit:0,monthlyLimit:0});
 expect(budgetResponse.status).toBe(200);
 const saved=await budgetResponse.json();expect(saved.budget).toMatchObject({revision:1,daily:{limit:1,used:0,exhausted:false}});
 const first=await send('POST',`/workflows/${workflow.id}/run`,mika,{orgId:ORG,text:''});
 expect(first.status).toBe(201);
 const {run:firstRun}=await first.json();expect(firstRun.status).toBe('done');
 const detail=await(await get(`/workflows/${workflow.id}?orgId=${encodeURIComponent(ORG)}`,mika)).json();
 expect(detail.workflow.safety).toMatchObject({pause_reason:'budget_daily',budget:{daily:{limit:1,used:1,exhausted:true}}});
 const blocked=await send('POST',`/workflows/${workflow.id}/run`,mika,{orgId:ORG,text:''});
 expect(blocked.status).toBe(409);expect((await blocked.json()).reason).toBe('budget_daily');
 const stale=await send('PUT',`/workflows/${workflow.id}/budget`,mika,{orgId:ORG,revision:0,dailyLimit:2,weeklyLimit:0,monthlyLimit:0});
 expect(stale.status).toBe(409);
 const raised=await send('PUT',`/workflows/${workflow.id}/budget`,mika,{orgId:ORG,revision:1,dailyLimit:2,weeklyLimit:0,monthlyLimit:0});
 expect(raised.status).toBe(200);expect((await raised.json()).safety.paused_at).toBeNull();
 const second=await send('POST',`/workflows/${workflow.id}/run`,mika,{orgId:ORG,text:''});
 expect(second.status).toBe(201);expect((await second.json()).run.status).toBe('done');
 expect((await(await get(`/workflows/${workflow.id}?orgId=${encodeURIComponent(ORG)}`,mika)).json()).workflow.safety.pause_reason).toBe('budget_daily');
 await env.DB.prepare("UPDATE hx_workflow_runs SET started_at='2000-01-01T00:00:00.000Z' WHERE org_id=?1 AND workflow_id=?2").bind(ORG,workflow.id).run();
 const afterReset=await send('POST',`/workflows/${workflow.id}/run`,mika,{orgId:ORG,text:''});
 const afterResetBody=await afterReset.json();expect(afterReset.status,JSON.stringify(afterResetBody)).toBe(201);expect(afterResetBody.run.status).toBe('done');
});

test('workspace AI pause blocks a new Harness workflow run before it is created', async () => {
 const created=await send('POST','/workflows',mika,{orgId:ORG,name:'Workspace paused workflow',trigger:{type:'manual'},steps:[{type:'post',channel:'b:ops',text:'Must not post'}]});
 expect(created.status).toBe(201);
 const {workflow}=await created.json();
 const at=new Date(Date.now()-1_000).toISOString();
 await saveWorkspaceAIBudget(env.DB,ORG,{revision:0,dailyLimitUsd:0.5,weeklyLimitUsd:0,monthlyLimitUsd:0,action:'pause'},'9302',at);
 await env.DB.prepare(`INSERT INTO ai_calls(org_id,user_github_id,purpose,provider,model,input_tokens,output_tokens,usd,byok,created_at)
   VALUES(?1,'9302','ask','OpenAI','gpt-4o-mini',100,100,0.5,0,?2)`).bind(ORG,at).run();

 const response=await send('POST',`/workflows/${workflow.id}/run`,mika,{orgId:ORG,text:''});
 expect(response.status).toBe(409);
 expect(await response.json()).toMatchObject({reason:'workspace_ai_budget',message:expect.stringContaining('estimated AI usage limit')});
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_runs WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).first()).toMatchObject({n:0});
 expect((await messages(mika)).some(message=>message.body==='Must not post')).toBe(false);
});

test('scheduled workspace-budget skips keep the Automation enabled and notify once per exhaustion episode',async()=>{
 const {postMessage}=await import('../src/channels.js');
 const {createWorkflow,getWorkflow}=await import('../src/harness/workflows.js');
 const {deliverScheduledBudgetNotices}=await import('../src/harness/workflowNoticeDelivery.js');
 const made=await createWorkflow(env.DB,ORG,{name:'Budgeted schedule',trigger:{type:'schedule',cadence:'daily',hour:9,timezone:'UTC'},steps:[{type:'post',channel:'b:ops',text:'Scheduled work'}]},'9302');
 const workflow=made.workflow,root=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Automation source'});
 await send('POST',`/workflows/${workflow.id}/source`,mika,{orgId:ORG,messageId:root.row.id});
 const at=new Date(Date.now()-1_000).toISOString();
 await saveWorkspaceAIBudget(env.DB,ORG,{revision:0,dailyLimitUsd:.000001,weeklyLimitUsd:0,monthlyLimitUsd:0,action:'pause'},'9302',at);
 await env.DB.prepare(`INSERT INTO ai_calls(org_id,user_github_id,purpose,provider,model,input_tokens,output_tokens,usd,byok,created_at)
  VALUES(?1,'9302','ask','OpenAI','gpt-4o-mini',100,100,.000001,0,?2)`).bind(ORG,at).run();
 await env.DB.prepare('UPDATE hx_workflows SET next_run_at=?1 WHERE org_id=?2 AND id=?3').bind(at,ORG,workflow.id).run();
 const concurrentSkips=await Promise.all([0,1,2,3].map(()=>startRun(env,{orgId:ORG,workflow,trigger:'schedule',startedBy:'9302'})));
 expect(concurrentSkips.map(run=>run.status)).toEqual(['skipped','skipped','skipped','skipped']);
 await runDueWorkflows(env,{now:new Date()});
 expect(await getWorkflow(env.DB,ORG,workflow.id)).toMatchObject({enabled:true});
 expect(Date.parse((await getWorkflow(env.DB,ORG,workflow.id)).nextRunAt)).toBeGreaterThan(Date.parse(at));
 expect(await env.DB.prepare('SELECT status FROM hx_workflow_runs WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).first()).toBeNull();
 expect(await deliverScheduledBudgetNotices(env,ORG,workflow.id)).toBe(0);
 const replies=()=>env.DB.prepare('SELECT body FROM channel_messages WHERE org_id=?1 AND parent_id=?2').bind(ORG,root.row.id).all();
 expect((await replies()).results.map(row=>row.body).filter(body=>body.includes('skipped this scheduled run'))).toHaveLength(1);
 const scheduled=await getWorkflow(env.DB,ORG,workflow.id);
 await startRun(env,{orgId:ORG,workflow:scheduled,trigger:'schedule',startedBy:'9302'});
 expect((await replies()).results.map(row=>row.body).filter(body=>body.includes('skipped this scheduled run'))).toHaveLength(1);
 await env.DB.prepare('DELETE FROM ai_calls WHERE org_id=?1').bind(ORG).run();
 expect((await startRun(env,{orgId:ORG,workflow:scheduled,trigger:'schedule',startedBy:'9302'})).status).toBe('done');
 await env.DB.prepare(`INSERT INTO ai_calls(org_id,user_github_id,purpose,provider,model,input_tokens,output_tokens,usd,byok,created_at)
  VALUES(?1,'9302','ask','OpenAI','gpt-4o-mini',100,100,.000001,0,?2)`).bind(ORG,at).run();
 expect((await startRun(env,{orgId:ORG,workflow:scheduled,trigger:'schedule',startedBy:'9302'})).status).toBe('skipped');
 expect((await replies()).results.map(row=>row.body).filter(body=>body.includes('skipped this scheduled run'))).toHaveLength(2);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_schedule_budget_notices WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).first()).toMatchObject({n:2});
});

test('scheduled workspace-budget notice retries a failed message write once without premature delivery',async()=>{
 const {postMessage}=await import('../src/channels.js');
 const {createWorkflow}=await import('../src/harness/workflows.js');
 const {recordScheduledBudgetSkip,retryWorkflowNotices}=await import('../src/harness/workflowNoticeDelivery.js');
 const {workflow}=await createWorkflow(env.DB,ORG,{name:'Budget notice retry',trigger:{type:'schedule',cadence:'daily',hour:9,timezone:'UTC'},steps:[{type:'post',channel:'b:ops',text:'Scheduled work'}]},'9302');
 const root=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Retry source'});
 await send('POST',`/workflows/${workflow.id}/source`,mika,{orgId:ORG,messageId:root.row.id});
 await recordScheduledBudgetSkip(env.DB,ORG,workflow,'workspace_ai_budget');

 let failed=false;
 const failOnceDB=new Proxy(env.DB,{get(target,property){
  if(property==='prepare')return sql=>{
   const statement=target.prepare(sql);
   if(!sql.includes('INSERT INTO channel_messages'))return statement;
   return {bind(...values){const bound=statement.bind(...values);return {run(){if(!failed){failed=true;throw new Error('simulated message persistence failure');}return bound.run();}};}};
  };
  const value=target[property];return typeof value==='function'?value.bind(target):value;
 }});
 expect(await retryWorkflowNotices({...env,DB:failOnceDB})).toBe(0);
 expect(failed).toBe(true);
 const pendingNotice=await env.DB.prepare('SELECT delivered_at,last_attempt_at FROM hx_workflow_schedule_budget_notices WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).first();
 expect(pendingNotice.delivered_at).toBeNull();
 expect(pendingNotice.last_attempt_at).toBeTruthy();

 expect(await retryWorkflowNotices(env)).toBe(1);
 const deliveredNotice=await env.DB.prepare('SELECT delivered_at FROM hx_workflow_schedule_budget_notices WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).first();
 expect(deliveredNotice.delivered_at).toBeTruthy();
 expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_messages WHERE org_id=?1 AND parent_id=?2 AND body LIKE '%skipped this scheduled run%'").bind(ORG,root.row.id).first()).n).toBe(1);
 expect(await retryWorkflowNotices(env)).toBe(0);
 expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_messages WHERE org_id=?1 AND parent_id=?2 AND body LIKE '%skipped this scheduled run%'").bind(ORG,root.row.id).first()).n).toBe(1);
});

test('scheduled workspace-budget notice stays pending when its source or owner membership is revoked',async()=>{
 const {postMessage}=await import('../src/channels.js');
 const {createWorkflow}=await import('../src/harness/workflows.js');
 const {recordScheduledBudgetSkip,deliverScheduledBudgetNotices}=await import('../src/harness/workflowNoticeDelivery.js');
 const {workflow}=await createWorkflow(env.DB,ORG,{name:'Budget notice authorization',trigger:{type:'schedule',cadence:'daily',hour:9,timezone:'UTC'},steps:[{type:'post',channel:'b:ops',text:'Scheduled work'}]},'9302');
 const root=await postMessage(env.DB,{orgId:ORG,key:'b:ops',authorLogin:'mika',body:'Authorization source'});
 await send('POST',`/workflows/${workflow.id}/source`,mika,{orgId:ORG,messageId:root.row.id});
 await recordScheduledBudgetSkip(env.DB,ORG,workflow,'workspace_ai_budget');

 await env.DB.prepare('UPDATE hx_workflow_sources SET thread_id=?1 WHERE org_id=?2 AND workflow_id=?3').bind('stale-thread',ORG,workflow.id).run();
 expect(await deliverScheduledBudgetNotices(env,ORG,workflow.id)).toBe(0);
 expect((await env.DB.prepare('SELECT delivered_at FROM hx_workflow_schedule_budget_notices WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).first()).delivered_at).toBeNull();

 await env.DB.prepare('UPDATE hx_workflow_sources SET thread_id=?1 WHERE org_id=?2 AND workflow_id=?3').bind(root.row.id,ORG,workflow.id).run();
 await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9302'").bind(ORG).run();
 expect(await deliverScheduledBudgetNotices(env,ORG,workflow.id)).toBe(0);
 expect((await env.DB.prepare('SELECT delivered_at FROM hx_workflow_schedule_budget_notices WHERE org_id=?1 AND workflow_id=?2').bind(ORG,workflow.id).first()).delivered_at).toBeNull();
 expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_messages WHERE org_id=?1 AND parent_id=?2 AND body LIKE '%skipped this scheduled run%'").bind(ORG,root.row.id).first()).n).toBe(0);
});

test('an Agent model request that cannot fit the workspace pause is cancelled before dispatch', async () => {
 const {agent}=await(await send('POST','/channels/agents',mika,{orgId:ORG,name:'Budget reviewer',handle:'budget-reviewer',instructions:'Review and summarize.',scope:'team'})).json();
 const {workflow}=await(await send('POST','/workflows',mika,{orgId:ORG,name:'Agent then post under workspace pause',trigger:{type:'manual'},steps:[
   {type:'agent',agentId:agent.id,prompt:'Review the report.'},
   {type:'post',channel:'b:ops',text:'Must not post after the budget is reached.'},
 ]})).json();
 const at=new Date(Date.now()-1_000).toISOString();
 await saveWorkspaceAIBudget(env.DB,ORG,{revision:0,dailyLimitUsd:0.000001,weeklyLimitUsd:0,monthlyLimitUsd:0,action:'pause'},'9302',at);
 fetchMock.activate();
 try {
  const run=await startRun({...env,OPENAI_API_KEY:'sk-test'},{orgId:ORG,workflow,trigger:'manual',startedBy:'9302'});
  expect(run.status).toBe('cancelled');
  expect(run.log.at(-1)).toMatchObject({status:'cancelled',reason:'workspace_budget_exceeded'});
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_calls WHERE org_id=?1 AND byok=0').bind(ORG).first()).n).toBe(0);
  expect((await messages(mika)).map(message=>message.body)).not.toContain('Must not post after the budget is reached.');
  fetchMock.assertNoPendingInterceptors();
 } finally {fetchMock.deactivate();}
});

test.each([
  ['row', 'ID#', '{{row.ID#}}'], ['row', 'ID#', '{{input.row.id#}}'],
  ['row', 'ID#', '{{before.ID#}}'], ['row', 'ID#', '{{input.before.id#}}'],
  ['app_record_change', 'ID#', '{{row.id#}}'], ['app_record_change', 'ID#', '{{row.ID#}}'],
  ['row', 'ＩＤ', '{{row.ＩＤ}}'], ['app_record_change', 'ＩＤ', '{{row.ｉｄ}}'],
])('%s event blocks ID alias %s via %s', async (triggerType, column, rowId) => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Audit ID alias', columns: [
    { name: column, type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { [column]: other.id, Status: 'Ready' } })).json()).row;
  expect(source.values.id).toBe(other.id);
  const trigger = triggerType === 'row' ? { type: 'row', tableId: app.tableId, on: 'changed' } : { type: 'app_record_change', appId: app.id, entityId: 'primary', events: ['update'] };
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Audit alias', trigger, steps: [
    { type: 'update_row', rowId, values: { Status: 'Done' } },
  ] })).json();
  await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { Status: 'Triggered' } });
  const run = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs.find(item => (item.input.recordId || item.input.records?.[0]?.recordId) === source.id);
  expect(run).toMatchObject({ status: 'failed', log: [{ error: expect.stringContaining('row.id update target is ambiguous') }] });
  const rows = (await (await get(`/tables/${app.tableId}?${q({ orgId: ORG })}`, mika)).json()).rows;
  expect(rows.find(row => row.id === other.id).values.status).toBe('Ready');
  expect(rows.find(row => row.id === source.id).values.status).toBe('Triggered');
});

test('new row events still permit another unambiguous user column as the target', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Unambiguous target', columns: [
    { name: 'Target', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { Target: other.id, Status: 'Ready' } })).json()).row;
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Target column', trigger: { type: 'row', tableId: app.tableId, on: 'changed' }, steps: [
    { type: 'update_row', rowId: '{{row.Target}}', values: { Status: 'Done' } },
  ] })).json();
  await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { Status: 'Triggered' } });
  const run = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs.find(item => item.input.recordId === source.id);
  expect(run).toMatchObject({ status: 'done', log: [{ rowId: other.id }] });
});

test('an older approval run without identity alias provenance fails closed', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Old ID alias', columns: [
    { name: 'ID#', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { 'ID#': other.id, Status: 'Ready' } })).json()).row;
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Old alias', trigger: { type: 'row', tableId: app.tableId, on: 'changed' }, steps: [
    { type: 'approval', to: 'toru', title: 'Update?' }, { type: 'update_row', rowId: '{{row.ID#}}', values: { Status: 'Done' } },
  ] })).json();
  await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { Status: 'Triggered' } });
  const waiting = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs[0];
  await env.DB.prepare("UPDATE hx_workflow_runs SET input=json_remove(input,'$.rowIdentityAliases') WHERE id=? AND org_id=?").bind(waiting.id, ORG).run();
  const { ws } = await joined(ORG, toru);
  ws.send(JSON.stringify({ type: 'tool_result', payload: { toolCallId: 'old-alias', content: { cardId: waiting.cardId, action: 'approve', decidedAt: new Date().toISOString() } } }));
  const done = await until(async () => {
    const run = (await (await get(`/workflows/${workflow.id}/runs/${waiting.id}?${q({ orgId: ORG })}`, mika)).json()).run;
    return run.status === 'failed' ? run : null;
  });
  expect(done.log[1].error).toContain('row.id update target is ambiguous');
  const rows = (await (await get(`/tables/${app.tableId}?${q({ orgId: ORG })}`, mika)).json()).rows;
  expect(rows.find(row => row.id === other.id).values.status).toBe('Ready');
});

test('app record alias guards account for schema renames while waiting for approval', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Renamed during approval', columns: [
    { name: 'Code', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { Code: other.id, Status: 'Ready' } })).json()).row;
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Rename alias', trigger: { type: 'app_record_change', appId: app.id, entityId: 'primary', events: ['update'] }, steps: [
    { type: 'approval', to: 'toru', title: 'Update?' }, { type: 'update_row', rowId: '{{row.ID}}', values: { Status: 'Done' } },
  ] })).json();
  await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { Status: 'Triggered' } });
  const waiting = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs[0];
  expect(waiting.input.rowIdentityAliases).toEqual(['id']);
  const table = await env.DB.prepare('SELECT columns FROM hx_tables WHERE org_id=? AND id=?').bind(ORG, app.tableId).first();
  const columns = JSON.parse(table.columns).map(c => c.id === 'code' ? { ...c, name: 'ID' } : c);
  await env.DB.prepare('UPDATE hx_tables SET columns=? WHERE org_id=? AND id=?').bind(JSON.stringify(columns), ORG, app.tableId).run();
  const { ws } = await joined(ORG, toru);
  ws.send(JSON.stringify({ type: 'tool_result', payload: { toolCallId: 'renamed-alias', content: { cardId: waiting.cardId, action: 'approve', decidedAt: new Date().toISOString() } } }));
  const done = await until(async () => {
    const run = (await (await get(`/workflows/${workflow.id}/runs/${waiting.id}?${q({ orgId: ORG })}`, mika)).json()).run;
    return run.status === 'failed' ? run : null;
  });
  expect(done.log[1].error).toContain('row.id update target is ambiguous');
  const rows = (await (await get(`/tables/${app.tableId}?${q({ orgId: ORG })}`, mika)).json()).rows;
  expect(rows.find(row => row.id === other.id).values.status).toBe('Ready');
});

test('legacy deletion resume never uses the removed user ID value as an update target', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Legacy deletion', columns: [
    { name: 'ID', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { ID: other.id, Status: 'Ready' } })).json()).row;
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Deleted row', trigger: { type: 'row', tableId: app.tableId, on: 'deleted' }, steps: [
    { type: 'approval', to: 'toru', title: 'Update?' }, { type: 'update_row', values: { Status: 'Done' } },
  ] })).json();
  expect((await send('DELETE', `${path}/${source.id}?${q({ orgId: ORG, expectedUpdatedAt: source.updatedAt })}`, mika)).status).toBe(200);
  const waiting = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs[0];
  expect(waiting.input.row).toEqual({ id: source.id });
  await env.DB.prepare("UPDATE hx_workflow_runs SET input=json_remove(input,'$.recordId','$.rowIdentityAliases') WHERE id=? AND org_id=?").bind(waiting.id, ORG).run();
  const { ws } = await joined(ORG, toru);
  ws.send(JSON.stringify({ type: 'tool_result', payload: { toolCallId: 'legacy-delete', content: { cardId: waiting.cardId, action: 'approve', decidedAt: new Date().toISOString() } } }));
  const done = await until(async () => {
    const run = (await (await get(`/workflows/${workflow.id}/runs/${waiting.id}?${q({ orgId: ORG })}`, mika)).json()).run;
    return run.status === 'failed' ? run : null;
  });
  expect(done.log[1].error).toBeTruthy();
  const rows = (await (await get(`/tables/${app.tableId}?${q({ orgId: ORG })}`, mika)).json()).rows;
  expect(rows.find(row => row.id === other.id).values.status).toBe('Ready');
});


test('a previous user ID can be used intentionally through beforeFields', async () => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Explicit prior target', columns: [
    { name: 'ID#', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path = `/tables/${app.tableId}/rows`;
  const other = (await (await send('POST', path, mika, { orgId: ORG, values: { Status: 'Ready' } })).json()).row;
  const source = (await (await send('POST', path, mika, { orgId: ORG, values: { 'ID#': other.id, Status: 'Ready' } })).json()).row;
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Prior field', trigger: { type: 'row', tableId: app.tableId, on: 'changed' }, steps: [
    { type: 'update_row', rowId: '{{input.beforeFields.id}}', values: { Status: 'Done' } },
  ] })).json();
  await send('PATCH', `${path}/${source.id}`, mika, { orgId: ORG, values: { 'ID#': '', Status: 'Triggered' } });
  const run = (await (await get(`/workflows/${workflow.id}?${q({ orgId: ORG })}`, mika)).json()).runs.find(item => item.input.recordId === source.id);
  expect(run).toMatchObject({ status: 'done', input: { beforeFields: { id: other.id } }, log: [{ rowId: other.id }] });
});

test.each(['{{row.ID}}', '{{input.before.ID}}'])('row scope and ID aliases use the event schema if a column is renamed before dispatch: %s', async rowId => {
  const { app } = await (await send('POST', '/apps', mika, { orgId: ORG, name: 'Interleaved rename', columns: [
    { name: 'Code', type: 'text' }, { name: 'Status', type: 'text' },
  ] })).json();
  const path=`/tables/${app.tableId}/rows`;
  const other=(await (await send('POST',path,mika,{orgId:ORG,values:{Status:'Ready'}})).json()).row;
  const source=(await (await send('POST',path,mika,{orgId:ORG,values:{Code:other.id,Status:'Ready'}})).json()).row;
  const {workflow}=(await (await send('POST','/workflows',mika,{orgId:ORG,name:'Update source',trigger:{type:'row',tableId:app.tableId,on:'changed'},steps:[{type:'update_row',rowId,values:{Status:'Done'}}]})).json());
  const {updateRow}=await import('../src/harness/tables.js');
  const changed=await updateRow(env.DB,ORG,app.tableId,source.id,{Status:'Triggered'},'9302',source.updatedAt);
  const columns=changed.table.columns.map(c=>c.id==='code'?{...c,name:'ID'}:c);
  await env.DB.prepare('UPDATE hx_tables SET columns=?1 WHERE org_id=?2 AND id=?3').bind(JSON.stringify(columns),ORG,app.tableId).run();
  await onRowChange(env,{orgId:ORG,table:changed.table,before:changed.before,row:changed.row,by:'9302'});
  const runs=(await (await get(`/workflows/${workflow.id}?${q({orgId:ORG})}`,mika)).json()).runs;
  const rows=(await (await get(`/tables/${app.tableId}?${q({orgId:ORG})}`,mika)).json()).rows;
  expect(runs[0]).toMatchObject({status:'done',input:{rowIdentityAliases:['id']},log:[{rowId:source.id}]});
  expect(rows.find(r=>r.id===other.id).values.status).toBe('Ready');
  expect(rows.find(r=>r.id===source.id).values.status).toBe('Done');
});

test('app record scope and alias guard use one schema snapshot when a column changes during approval resume', async () => {
  const {app}=await (await send('POST','/apps',mika,{orgId:ORG,name:'Resume interleaved rename',columns:[
    {name:'Code',type:'text'},{name:'Status',type:'text'},
  ]})).json();
  const path=`/tables/${app.tableId}/rows`;
  const other=(await (await send('POST',path,mika,{orgId:ORG,values:{Status:'Ready'}})).json()).row;
  const source=(await (await send('POST',path,mika,{orgId:ORG,values:{Code:other.id,Status:'Ready'}})).json()).row;
  const {workflow}=await (await send('POST','/workflows',mika,{orgId:ORG,name:'Resume guard',trigger:{type:'app_record_change',appId:app.id,entityId:'primary',events:['update']},steps:[
    {type:'approval',to:'toru',title:'Update?'},{type:'update_row',rowId:'{{row.ID}}',values:{Status:'Done'}},
  ]})).json();
  await send('PATCH',`${path}/${source.id}`,mika,{orgId:ORG,values:{Status:'Triggered'}});
  const waiting=(await (await get(`/workflows/${workflow.id}?${q({orgId:ORG})}`,mika)).json()).runs[0];
  expect(waiting.status).toBe('waiting');
  const saved=await env.DB.prepare('SELECT columns FROM hx_tables WHERE org_id=?1 AND id=?2').bind(ORG,app.tableId).first();
  const oldColumns=JSON.parse(saved.columns), renamed=oldColumns.map(c=>c.id==='code'?{...c,name:'ID'}:c);
  await env.DB.prepare('UPDATE hx_tables SET columns=?1 WHERE org_id=?2 AND id=?3').bind(JSON.stringify(renamed),ORG,app.tableId).run();
  let schemaReads=0,changed=false;
  const racingDb={
    prepare(sql){
      const statement=env.DB.prepare(sql);
      if(sql!=='SELECT * FROM hx_tables WHERE id = ?1 AND org_id = ?2')return statement;
      return {bind(...args){const bound=statement.bind(...args);return {async first(){
        const row=await bound.first();
        if(args[0]===app.tableId && ++schemaReads===2) {
          await env.DB.prepare('UPDATE hx_tables SET columns=?1 WHERE org_id=?2 AND id=?3').bind(JSON.stringify(oldColumns),ORG,app.tableId).run();
          changed=true;
        }
        return row;
      }}}};
    },
    batch(statements){return env.DB.batch(statements)},
  };
  const {getCard}=await import('../src/db.js');
  const card=await getCard(env.DB,ORG,waiting.cardId);
  const result=await settleWorkflowApproval({...env,DB:racingDb},ORG,{...card,decision:{action:'approve',actorUserID:'toru'}});
  expect(changed).toBe(true);
  expect(result).toMatchObject({status:'failed',log:[{status:'ok'},{error:expect.stringContaining('row.id update target is ambiguous')}]});
  const rows=(await (await get(`/tables/${app.tableId}?${q({orgId:ORG})}`,mika)).json()).rows;
  expect(rows.find(r=>r.id===other.id).values.status).toBe('Ready');
  expect(rows.find(r=>r.id===source.id).values.status).toBe('Triggered');
});

test('workflow row steps handle 39 valid relation fields',async()=>{
 const app=(await (await send('POST','/apps',mika,{orgId:ORG,name:'Workflow Relations',columns:[{name:'Task',type:'text'}]})).json()).app;
 const relations=Array.from({length:39},(_,i)=>({name:`Link ${i}`,type:'relation',targetEntity:'primary',multiple:i%2===1}));
 const migration=await send('POST',`/apps/${app.id}/database`,mika,{orgId:ORG,action:'migrate',id:'workflow_many_relations',version:0,operations:[{op:'add_columns',entity:'primary',columns:relations}]});expect(migration.status).toBe(200);
 const seed=(await (await send('POST',`/tables/${app.tableId}/rows`,mika,{orgId:ORG,values:{task:'Seed'}})).json()).row;
 const values={task:'Workflow'};for(let i=0;i<39;i++)values[`link_${i}`]=i%2?[seed.id]:seed.id;
 const {createWorkflow}=await import('../src/harness/workflows.js');const {workflow}=await createWorkflow(env.DB,ORG,{name:'Many links',trigger:{type:'manual'},steps:[{type:'add_row',tableId:app.tableId,values},{type:'update_row',tableId:app.tableId,rowId:seed.id,values}]},'9302');
 const run=await startRun(env,{orgId:ORG,workflow,trigger:'manual',startedBy:'9302'});expect(run.status).toBe('done');expect(run.log).toHaveLength(2);
});


test("workflow admission stores the selected credential source before an approval wait", async () => {
  const { createWorkflow } = await import("../src/harness/workflows.js");
  const { agent } = await (await send("POST", "/channels/agents", mika, {
    orgId: ORG, name: "Credential pin test", handle: "credential-pin-test",
    instructions: "Return the source test result.", scope: "team",
  })).json();
  const { workflow } = await createWorkflow(env.DB, ORG, {
    name: "Credential pin approval", trigger: { type: "manual" },
    steps: [
      { type: "approval", to: "toru", title: "Continue credential pin test" },
      { type: "agent", agentId: agent.id, prompt: "Continue." },
    ],
  }, "9302");
  const run = await startRun({ ...env, OPENAI_API_KEY: "sk-deployment-pin-test-abcdefghijkl" }, {
    orgId: ORG, workflow, trigger: "manual", startedBy: "9302",
  });
  expect(run.status).toBe("waiting");
  expect(run.credentialSource).toBe("deployment");
  const stored = await env.DB.prepare("SELECT credential_source FROM hx_workflow_runs WHERE id=?1").bind(run.id).first();
  expect(stored).toEqual({ credential_source: "deployment" });
});

// A run waiting on approval blocks every later trigger of its workflow. Its
// maker or an admin must be able to end it, an approval nobody can or did
// answer must not hold the workflow forever, and a run that died while
// running is reconciled by the cron rather than only by hand.
async function waitingApprovalRun(name = 'Gate on approval') {
  const { createWorkflow } = await import('../src/harness/workflows.js');
  const { workflow } = await createWorkflow(env.DB, ORG, { name, enabled: true, trigger: { type: 'manual' },
    steps: [{ type: 'approval', to: 'toru', title: 'Proceed?' }, { type: 'post', channel: 'b:ops', text: `${name} continued` }] }, '9302');
  const run = await startRun(env, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' });
  expect(run.status).toBe('waiting');
  return { workflow, run };
}
const decidedCard = card => ({ ...card, status: 'approved', decision: { action: 'approve', actorUserID: 'toru', decidedAt: new Date().toISOString() } });

test('the maker can cancel a run waiting on approval; its card closes and the next trigger starts', async () => {
  const { getCard, upsertUser, upsertMembership, createSession } = await import('../src/db.js');
  const { workflow, run } = await waitingApprovalRun();
  expect(await startRun(env, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' })).toEqual({ status: 'skipped', reason: 'already_running' });
  await upsertUser(env.DB, { githubId: '9303', login: 'kenji', name: 'Kenji', avatarUrl: null, locale: 'en' });
  await upsertMembership(env.DB, ORG, '9303', 'member');
  const kenji = await createSession(env.DB, '9303', 'gho_k');
  const path = `/workflows/${workflow.id}/runs/${run.id}/cancel`;
  expect((await send('POST', path, kenji, { orgId: ORG, expectedStartedAt: run.startedAt })).status).toBe(403);
  const cancelled = await send('POST', path, mika, { orgId: ORG, expectedStartedAt: run.startedAt });
  expect(cancelled.status).toBe(200);
  expect((await cancelled.json()).run).toMatchObject({ status: 'cancelled', log: [expect.objectContaining({ step: 1, status: 'cancelled', actorId: '9302' })] });
  const card = await getCard(env.DB, ORG, run.cardId);
  expect(card.status).toBe('rejected');
  expect(await settleWorkflowApproval(env, ORG, decidedCard(card))).toBeNull();
  expect((await env.DB.prepare('SELECT status FROM hx_workflow_runs WHERE id=?1 AND org_id=?2').bind(run.id, ORG).first()).status).toBe('cancelled');
  expect((await messages(mika)).map(m => m.body)).not.toContain('Gate on approval continued');
  expect((await startRun(env, { orgId: ORG, workflow, trigger: 'manual', startedBy: '9302' })).status).toBe('waiting');
});

test('an approval left undecided past its limit, or whose approver left, is closed by the cron', async () => {
  const { getCard } = await import('../src/db.js');
  const { WORKFLOW_APPROVAL_TTL_MS } = await import('../src/harness/workflows.js');
  const fresh = await waitingApprovalRun('Fresh approval');
  const old = await waitingApprovalRun('Old approval');
  await env.DB.prepare('UPDATE cards SET created_at=?3 WHERE org_id=?1 AND card_id=?2').bind(ORG, old.run.cardId, new Date(Date.now() - WORKFLOW_APPROVAL_TTL_MS - 60000).toISOString()).run();
  await runDueWorkflows(env);
  expect((await env.DB.prepare('SELECT status FROM hx_workflow_runs WHERE id=?1 AND org_id=?2').bind(old.run.id, ORG).first()).status).toBe('cancelled');
  expect((await getCard(env.DB, ORG, old.run.cardId)).status).toBe('rejected');
  expect((await env.DB.prepare('SELECT status FROM hx_workflow_runs WHERE id=?1 AND org_id=?2').bind(fresh.run.id, ORG).first()).status).toBe('waiting');
  expect((await startRun(env, { orgId: ORG, workflow: old.workflow, trigger: 'manual', startedBy: '9302' })).status).toBe('waiting');
  await env.DB.prepare('DELETE FROM memberships WHERE org_id=?1 AND user_github_id=?2').bind(ORG, '9301').run();
  await runDueWorkflows(env);
  const left = await env.DB.prepare('SELECT status,log FROM hx_workflow_runs WHERE id=?1 AND org_id=?2').bind(fresh.run.id, ORG).first();
  expect(left.status).toBe('cancelled');
  expect(left.log).toContain('no longer in this workspace');
});

test('the cron reconciles a dead running run but leaves live and recently active runs alone', async () => {
  const { workflow } = await (await send('POST', '/workflows', mika, { orgId: ORG, name: 'Auto recovery', trigger: { type: 'manual' }, steps: [{ type: 'post', channel: 'b:ops', text: 'Never replayed' }] })).json();
  const now = Date.now(), oldAt = new Date(now - 31 * 60 * 1000).toISOString();
  const insert = env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,log,next_step,started_at) VALUES(?1,?2,?3,'manual','running',?4,?5,?6)`);
  await env.DB.batch([
    insert.bind('run-dead', ORG, workflow.id, '[]', 0, oldAt),
    insert.bind('run-leased', ORG, workflow.id, '[]', 0, oldAt),
    insert.bind('run-resumed', ORG, workflow.id, JSON.stringify([{ step: 1, type: 'approval', status: 'ok', at: new Date(now - 60000).toISOString() }]), 1, oldAt),
    insert.bind('run-fresh', ORG, workflow.id, '[]', 0, new Date(now - 60000).toISOString()),
  ]);
  await env.DB.prepare(`INSERT INTO hx_workflow_node_checkpoints(org_id,run_id,node_id,fingerprint,effect,status,owner,attempt,lease_until) VALUES(?1,'run-leased','step:1','hash',1,'running','worker',1,?2)`).bind(ORG, now + 60000).run();
  await runDueWorkflows(env, { now: new Date(now) });
  const status = async id => (await env.DB.prepare('SELECT status,log FROM hx_workflow_runs WHERE id=?1 AND org_id=?2').bind(id, ORG).first());
  const dead = await status('run-dead');
  expect(dead.status).toBe('failed');
  expect(JSON.parse(dead.log)).toEqual([expect.objectContaining({ step: 1, status: 'interrupted', outcome: 'unknown' })]);
  for (const id of ['run-leased', 'run-resumed', 'run-fresh']) expect((await status(id)).status).toBe('running');
  expect((await messages(mika)).map(m => m.body)).not.toContain('Never replayed');
});
