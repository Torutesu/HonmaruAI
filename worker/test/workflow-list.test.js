import assert from 'node:assert/strict';
import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { ROLE_RANK } from '../src/auth.js';
import { createSession, upsertMembership, upsertUser } from '../src/db.js';
import { handleHarness } from '../src/harness/routes.js';
import { listWorkflows, mayViewWorkflow } from '../src/harness/workflows.js';

const org = 'personal:workflow-list';
const otherOrg = 'personal:other-workflow-list';
const at = '2026-01-01T00:00:00.000Z';
const viewerId = '7101';
const otherViewerId = '7102';
const viewer = { viewerId };

async function room(orgId, slug, privateRoom = 0) {
  await env.DB.prepare('INSERT INTO businesses(org_id,slug,name,private,created_at) VALUES(?1,?2,?2,?3,?4)')
    .bind(orgId, slug, privateRoom, at).run();
}

async function workflow(id, { orgId = org, channel = 'b:ops', channels = [channel], source, trigger = 'manual', secret = null } = {}) {
  const steps = channels.map(channel => ({ type: 'post', channel, text: 'Done' }));
  await env.DB.prepare('INSERT INTO hx_workflows(id,org_id,name,trigger,steps,hook_secret,created_by,created_at,updated_at) VALUES(?1,?2,?1,?3,?4,?5,?6,?7,?7)')
    .bind(id, orgId, JSON.stringify({ type: trigger }), JSON.stringify(steps), secret, viewerId, at).run();
  if (source) {
    await env.DB.prepare('INSERT INTO hx_workflow_sources(org_id,workflow_id,channel,thread_id,created_by) VALUES(?1,?2,?3,?2,?4)')
      .bind(orgId, id, source, viewerId).run();
  }
}

function observeReads(onRead = () => {}, afterRead) {
  return {
    prepare(sql) {
      return {
        bind(...values) {
          const statement = env.DB.prepare(sql).bind(...values);
          return {
            async all() {
              await onRead(sql);
              const result = await statement.all();
              return (await afterRead?.(sql, result)) ?? result;
            },
            async first() { await onRead(sql); return statement.first(); },
            run: () => statement.run(),
          };
        },
      };
    },
  };
}

const setViewerRole = role => env.DB.prepare('UPDATE memberships SET role=?3 WHERE org_id=?1 AND user_github_id=?2')
  .bind(org, viewerId, role).run();

beforeEach(async () => {
  await upsertUser(env.DB, { githubId: viewerId, login: 'viewer' });
  await upsertUser(env.DB, { githubId: otherViewerId, login: 'other-viewer' });
  await upsertMembership(env.DB, org, viewerId, 'member');
  await upsertMembership(env.DB, org, otherViewerId, 'member');
  await upsertMembership(env.DB, otherOrg, viewerId, 'member');
  await room(org, 'ops');
});

test('GET /workflows keeps tied order and safety fields without per-workflow reads', async () => {
  await room(org, 'research');
  const ids = ['z', 'a', 'x', 'b', 'y', 'c', 't', 'd'];
  for (const [index, id] of ids.entries()) {
    await workflow(id, index % 2 ? { channel: 'b:research', source: 'b:research' } : {});
  }
  await env.DB.prepare(`INSERT INTO hx_workflow_safety(org_id,workflow_id,generation,failure_streak,
    paused_at,pause_reason,daily_run_limit,weekly_run_limit,monthly_run_limit,budget_revision,
    daily_ai_budget_micros,weekly_ai_budget_micros,monthly_ai_budget_micros,ai_budget_action)
    VALUES(?1,'z','generation',3,?2,'failure_streak',5,10,20,2,100,200,300,'warn')`).bind(org, at).run();

  const token = await createSession(env.DB, viewerId, 'email-auth');
  const url = new URL('/workflows?orgId=' + org, 'https://example.test');
  let reads = 0;
  const response = await handleHarness(new Request(url, { headers: { 'x-session-token': token } }),
    { DB: observeReads(() => { reads++; }) }, url);
  assert.equal(response.status, 200);
  const { workflows } = await response.json();
  assert.deepEqual(workflows.map(item => item.id), ids);
  assert.deepEqual(workflows[0].safety, {
    generation: 'generation', failure_streak: 3, paused_at: at, pause_reason: 'failure_streak',
    daily_run_limit: 5, weekly_run_limit: 10, monthly_run_limit: 20, budget_revision: 2,
    daily_ai_budget_micros: 100, weekly_ai_budget_micros: 200, monthly_ai_budget_micros: 300,
    ai_budget_action: 'warn',
  });
  assert.equal(workflows[1].safety, null);
  assert.equal(workflows[1].sourceChannel, 'b:research');
  assert.ok(reads <= 20, `Expected at most 20 database reads, got ${reads}`);
});

test('a private source remains private when the destination is public', async () => {
  await room(org, 'private', 1);
  await room(otherOrg, 'private');
  await workflow('sourced', { source: 'b:private' });
  await workflow('other-org', { orgId: otherOrg, channel: 'b:private' });
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?1,'b:private','viewer',?2)")
    .bind(org, at).run();
  const [item] = await listWorkflows(env.DB, org, viewer);
  assert.equal(item.id, 'sourced');
  assert.equal(item.sourceChannel, 'b:private');
  assert.deepEqual(await listWorkflows(env.DB, org, { viewerId: otherViewerId }), []);
  assert.equal(await mayViewWorkflow(env.DB, org, item, otherViewerId), false);
  assert.deepEqual((await listWorkflows(env.DB, otherOrg, viewer)).map(row => row.id), ['other-org']);
});

test('a Room-only workflow checks the current workspace and private Room membership', async () => {
  await room(org, 'private', 1);
  await room(otherOrg, 'private', 1);
  await workflow('same-room', { channel: 'b:private', source: 'b:private' });
  await workflow('other-org-private', { orgId: otherOrg, channel: 'b:private' });
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?1,'b:private','viewer',?2)")
    .bind(org, at).run();
  assert.deepEqual((await listWorkflows(env.DB, org, viewer)).map(row => row.id), ['same-room']);
  assert.deepEqual(await listWorkflows(env.DB, org, { viewerId: otherViewerId }), []);
  assert.deepEqual(await listWorkflows(env.DB, otherOrg, viewer), []);
  await upsertMembership(env.DB, org, viewerId, 'guest');
  assert.deepEqual(await listWorkflows(env.DB, org, viewer), []);
});

test('room access, source moves and changed steps are checked after workflow metadata reads', async () => {
  await room(org, 'private', 1);
  await workflow('revoked', { source: 'b:ops' });
  await room(org, 'research');
  await workflow('moved', { channel: 'b:research', source: 'b:research' });
  await workflow('edited', { channel: 'b:research' });
  const db = observeReads(async sql => {
    if (!sql.includes('FROM hx_workflow_safety')) return;
    await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='ops'").bind(org).run();
    await env.DB.prepare("UPDATE hx_workflow_sources SET channel='b:private' WHERE org_id=?1 AND workflow_id='moved'").bind(org).run();
    await env.DB.prepare("UPDATE hx_workflows SET steps=replace(steps,'b:research','b:private') WHERE org_id=?1 AND id='edited'").bind(org).run();
  });
  assert.deepEqual((await listWorkflows(db, org, viewer)).map(item => item.id), []);
});

test('a late guest demotion hides both Room-only and multi-Room workflows', async () => {
  await room(org, 'research');
  await workflow('single');
  await workflow('multiple', { channels: ['b:ops', 'b:research'] });
  let demoted = false;
  const db = observeReads(async sql => {
    if (!sql.includes('readable_rooms AS MATERIALIZED')) return;
    await setViewerRole('guest');
    demoted = true;
  });
  const items = await listWorkflows(db, org, viewer);
  assert.equal(demoted, true);
  assert.deepEqual(items.map(item => item.id), []);
});

test.each(['\t GUEST\u00a0', 'unrecognized'])('a changed workspace role %j cannot release any workflow', async role => {
  await room(org, 'research');
  await workflow('single');
  await workflow('multiple', { channels: ['b:ops', 'b:research'] });
  let changed = false;
  const db = observeReads(undefined, async sql => {
    if (!sql.includes('FROM hx_workflows') || !sql.includes('ORDER BY')) return;
    await setViewerRole(role);
    changed = true;
  });
  const items = await listWorkflows(db, org, viewer);
  assert.equal(changed, true);
  assert.deepEqual(items.map(item => item.id), []);
});

test('a denied Room does not hide a visible fallback workflow from a current member', async () => {
  await room(org, 'private', 1);
  await room(org, 'research');
  await workflow('denied', { channel: 'b:private' });
  await workflow('multiple', { channels: ['b:ops', 'b:research'] });
  assert.deepEqual((await listWorkflows(env.DB, org, viewer)).map(item => item.id), ['multiple']);
});

test('a listing of fallback workflows checks current membership and propagates read failures', async () => {
  await room(org, 'research');
  await workflow('fallback', { channels: ['b:ops', 'b:research'] });
  assert.deepEqual((await listWorkflows(env.DB, org, viewer)).map(item => item.id), ['fallback']);
  const membershipRead = 'SELECT role FROM memberships WHERE org_id=?1 AND user_github_id=?2';
  const db = observeReads(sql => {
    if (sql === membershipRead) throw new Error('membership read unavailable');
  });
  await expect(listWorkflows(db, org, viewer)).rejects.toThrow('membership read unavailable');
  const removed = observeReads(async sql => {
    if (sql === membershipRead) {
      await env.DB.prepare('DELETE FROM memberships WHERE org_id=?1 AND user_github_id=?2').bind(org, viewerId).run();
    }
  });
  assert.deepEqual((await listWorkflows(removed, org, viewer)).map(item => item.id), []);
});

test('all recognized non-guest roles can still list workflows', async () => {
  await workflow('single');
  for (const role of ROLE_RANK.keys()) {
    if (role === 'guest') continue;
    await setViewerRole(`\t ${role.toUpperCase()}\u00a0`);
    assert.deepEqual((await listWorkflows(env.DB, org, viewer)).map(item => item.id), ['single']);
  }
});

test('missing rooms, tombstones and failed reads never expose a workflow', async () => {
  await room(org, 'deleted');
  await workflow('missing', { channel: 'b:missing' });
  await workflow('deleted', { channel: 'b:deleted' });
  await env.DB.prepare("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?1,'b:deleted',1,?2)").bind(org, at).run();
  assert.deepEqual(await listWorkflows(env.DB, org, viewer), []);
  await workflow('open');
  await expect(listWorkflows(observeReads(sql => {
    if (sql.includes('hx_workflow_safety')) throw new Error('safety read unavailable');
  }), org, viewer)).rejects.toThrow('safety read unavailable');
  await expect(listWorkflows(observeReads(sql => {
    if (sql.includes('FROM businesses')) throw new Error('room access read unavailable');
  }), org, viewer)).rejects.toThrow('room access read unavailable');
  await expect(listWorkflows(observeReads(undefined, (sql, result) => {
    if (sql.includes('readable_rooms AS MATERIALIZED')) return { ...result, success: false };
  }), org, viewer)).rejects.toThrow('Could not read workflow listing permissions.');
});

test('listing seals legacy credentials without returning them', async () => {
  const secret = 'legacy-bearer';
  await workflow('hook', { trigger: 'webhook', secret });
  const [listed] = await listWorkflows(env.DB, org, viewer);
  assert.equal(listed.webhookActive, true);
  assert.equal(JSON.stringify(listed).includes(secret), false);
  const row = await env.DB.prepare("SELECT hook_secret,updated_at FROM hx_workflows WHERE org_id=?1 AND id='hook'").bind(org).first();
  assert.match(row.hook_secret, /^sha256l:[a-f0-9]{64}$/);
  assert.equal(row.updated_at, at);
});
