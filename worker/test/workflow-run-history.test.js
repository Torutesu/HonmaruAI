import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { getRun, listRunHistoryPage, listRuns } from '../src/harness/workflows.js';

const org = 'history-test';
const workflow = 'history-workflow';
const viewer = 'history-member';
const at = index => new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString();
const trigger = { type: 'manual' };
const steps = [{ type: 'post', channel: 'b:history', text: 'History fixture' }];
const snapshot = JSON.stringify({ id: workflow, trigger, steps });

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(github_id,login,created_at) VALUES(?1,?1,?2)").bind(viewer, at(0)),
    env.DB.prepare("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES(?1,?2,'member',?3)").bind(org, viewer, at(0)),
    env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES(?1,'history','History',0,?2,?3)").bind(org, viewer, at(0)),
    env.DB.prepare(`INSERT INTO hx_workflows(id,org_id,name,trigger,steps,created_by,created_at,updated_at)
      VALUES(?1,?2,'History',?3,?4,?5,?6,?6)`).bind(workflow, org, JSON.stringify(trigger), JSON.stringify(steps), viewer, at(0)),
  ]);
});

function runStatements(index, { definition = snapshot, input = null, status = 'done' } = {}) {
  const id = `history-run-${index}`;
  return [
    env.DB.prepare(`INSERT INTO hx_workflow_runs(id,org_id,workflow_id,trigger,status,input,log,started_at)
      VALUES(?1,?2,?3,'manual',?4,?5,'[]',?6)`).bind(id, org, workflow, status, input && JSON.stringify(input), at(index)),
    ...(definition === null ? [] : [env.DB.prepare(`INSERT INTO hx_workflow_run_definitions(run_id,org_id,definition,created_at)
      VALUES(?1,?2,?3,?4)`).bind(id, org, definition, at(index))]),
  ];
}

function usageStatement(index, step, inputTokens, estimatedMicros) {
  return env.DB.prepare(`INSERT INTO hx_workflow_usage(id,org_id,workflow_id,run_id,step_number,provider,model,input_tokens,output_tokens,byok,created_at,estimated_micros)
    VALUES(?1,?2,?3,?4,?5,'test','test',?6,2,0,?7,?8)`)
    .bind(`usage-${index}-${step}-${inputTokens}`, org, workflow, `history-run-${index}`, step, inputTokens, at(index), estimatedMicros);
}

function observeReads(observe) {
  const wrap = (sql, stmt) => ({
    bind(...args) {
      if (args.length > 100) throw new Error('D1 binding limit exceeded');
      return wrap(sql, stmt.bind(...args));
    },
    async all() { await observe(sql); return stmt.all(); },
    async first() { await observe(sql); return stmt.first(); },
  });
  return { prepare: sql => wrap(sql, env.DB.prepare(sql)) };
}

test('repeated snapshots share reads and batched usage matches run details across the D1 bind limit', async () => {
  for (let start = 1; start <= 205; start += 20) {
    const count = Math.min(20, 206 - start);
    await env.DB.batch(Array.from({ length: count }, (_, offset) => runStatements(start + offset)).flat());
  }
  await env.DB.batch([
    usageStatement(205, 2, null, null),
    usageStatement(205, 1, 10, 20),
    usageStatement(205, 1, 25, 30),
    usageStatement(106, 1, 4, 50),
    usageStatement(6, 1, 2, 100),
  ]);
  const expected = Object.fromEntries(await Promise.all([205, 204, 106, 6].map(async index => {
    const run = await getRun(env.DB, org, `history-run-${index}`, { viewerId: viewer });
    return [run.id, run];
  })));

  let sourceReads = 0;
  let usageReads = 0;
  const db = observeReads(sql => {
    if (sql.includes('FROM hx_workflow_sources')) sourceReads++;
    if (/(?:FROM|JOIN) hx_workflow_usage/.test(sql)) usageReads++;
  });
  const runs = await listRuns(db, org, workflow, 200, viewer);
  expect(runs).toHaveLength(200);
  for (const run of Object.values(expected)) expect(runs.find(item => item.id === run.id)).toEqual(run);
  expect(sourceReads).toBeLessThanOrEqual(4);
  expect(usageReads).toBeLessThanOrEqual(3);

  const first = await listRunHistoryPage(db, org, workflow, { viewerId: viewer, limit: 100 });
  expect(first.runs).toEqual(runs.slice(0, 100));
  expect(first.hasMore).toBe(true);
  const second = await listRunHistoryPage(db, org, workflow, { viewerId: viewer, limit: 100, cursor: first.nextCursor });
  expect(second.runs).toEqual(runs.slice(100));
  expect(second.hasMore).toBe(true);
  const last = await listRunHistoryPage(db, org, workflow, { viewerId: viewer, limit: 100, cursor: second.nextCursor });
  expect(last).toMatchObject({ hasMore: false, nextCursor: null });
  expect(last.runs).toHaveLength(5);
});

test('history applies each input permission and uses the current definition only for legacy runs', async () => {
  await env.DB.batch([
    ...runStatements(1),
    ...runStatements(2, { definition: null }),
    ...runStatements(3, { definition: 'invalid JSON' }),
    ...runStatements(4, { input: { tableId: 'unavailable-table' } }),
    ...runStatements(5, { input: { records: [{ appId: 'unavailable-app' }] } }),
    ...runStatements(6, { definition: JSON.stringify({ id: workflow, trigger, steps: [{ ...steps[0], channel: 'b:missing' }] }) }),
    ...runStatements(7, { status: 'failed' }),
    ...runStatements(8),
  ]);
  const legacy = await getRun(env.DB, org, 'history-run-2', { viewerId: viewer });
  expect(legacy).toMatchObject({ definitionSnapshotAvailable: false });
  expect((await listRuns(env.DB, org, workflow, 20, viewer)).find(run => run.id === legacy.id)).toEqual(legacy);
  await env.DB.prepare("UPDATE hx_workflows SET steps=?1 WHERE org_id=?2 AND id=?3")
      .bind(JSON.stringify([{ ...steps[0], channel: 'b:missing' }]), org, workflow).run();
  const limited = await listRuns(env.DB, org, workflow, 3, viewer);
  expect(limited.map(run => run.id)).toEqual(['history-run-8', 'history-run-7']);
  const first = await listRunHistoryPage(env.DB, org, workflow, { viewerId: viewer, limit: 2 });
  expect(first.runs).toEqual(limited);
  expect(first.hasMore).toBe(true);
  const second = await listRunHistoryPage(env.DB, org, workflow, { viewerId: viewer, limit: 2, cursor: first.nextCursor });
  expect(second.runs.map(run => run.id)).toEqual(['history-run-1']);
  expect(second).toMatchObject({ hasMore: false, nextCursor: null });
  const failed = await listRunHistoryPage(env.DB, org, workflow, { viewerId: viewer, status: 'failed' });
  expect(failed.runs.map(run => run.id)).toEqual(['history-run-7']);

  const trustedDb = observeReads(sql => {
    if (/(?:FROM|JOIN) hx_workflow_usage/.test(sql) || sql.includes('FROM hx_workflow_sources')) {
      throw new Error('Unexpected usage or permission read without a viewer');
    }
  });
  const trusted = await listRuns(trustedDb, org, workflow);
  expect(trusted).toHaveLength(8);
  expect(trusted.every(run => !Object.hasOwn(run, 'usage'))).toBe(true);
  expect((await listRunHistoryPage(trustedDb, org, workflow)).runs).toEqual(trusted);
});

test.each(['list', 'page'])('%s retries permissions for later runs after a dropped room read', async kind => {
  await env.DB.batch([...runStatements(1), ...runStatements(2), ...runStatements(3)]);
  let dropped = false;
  const db = observeReads(sql => {
    if (dropped || !sql.includes('SELECT private, created_at FROM businesses')) return;
    dropped = true;
    throw new Error('Dropped room read');
  });
  const runs = kind === 'list'
    ? await listRuns(db, org, workflow, 50, viewer)
    : (await listRunHistoryPage(db, org, workflow, { viewerId: viewer })).runs;
  expect(dropped).toBe(true);
  expect(runs.map(run => run.id)).toEqual(['history-run-2', 'history-run-1']);
});

test.each(['list', 'page'])('%s checks each distinct or legacy definition once', async kind => {
  await env.DB.batch([
    ...runStatements(1, { definition: null }),
    ...runStatements(2, { definition: JSON.stringify({ id: workflow, name: 'Older definition', trigger, steps }) }),
    ...runStatements(3, { definition: JSON.stringify({ id: workflow, name: 'Newer definition', trigger, steps }) }),
  ]);
  let sourceReads = 0;
  const db = observeReads(sql => {
    if (sql.includes('FROM hx_workflow_sources')) sourceReads++;
  });
  const runs = kind === 'list'
    ? await listRuns(db, org, workflow, 50, viewer)
    : (await listRunHistoryPage(db, org, workflow, { viewerId: viewer })).runs;
  expect(runs.map(run => run.id)).toEqual(['history-run-3', 'history-run-2', 'history-run-1']);
  expect(sourceReads).toBe(3);
});

test.each(['list', 'page'])('%s checks a shared snapshot against permission revoked during usage reads', async kind => {
  await env.DB.batch([...runStatements(1), ...runStatements(2), ...runStatements(3)]);
  let revoked = false;
  const db = observeReads(async sql => {
    if (revoked || !/(?:FROM|JOIN) hx_workflow_usage/.test(sql)) return;
    revoked = true;
    await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id=?2").bind(org, viewer).run();
  });
  const runs = kind === 'list'
    ? await listRuns(db, org, workflow, 50, viewer)
    : (await listRunHistoryPage(db, org, workflow, { viewerId: viewer, limit: 2 })).runs;
  expect(revoked).toBe(true);
  expect(runs).toEqual([]);
  expect(await getRun(env.DB, org, 'history-run-3', { viewerId: viewer })).toBeNull();
});

test('history refills a page after a room revocation and skips a full scan of hidden rows', async () => {
  const openSnapshot = JSON.stringify({ id: workflow, trigger, steps: [{ ...steps[0], channel: 'b:other-history' }] });
  const hiddenSnapshot = JSON.stringify({ id: workflow, trigger, steps: [{ ...steps[0], channel: 'b:missing' }] });
  await env.DB.batch([
    env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_by,created_at) VALUES(?1,'other-history','Other history',0,?2,?3)")
      .bind(org, viewer, at(0)),
    ...runStatements(1, { definition: openSnapshot }),
    ...runStatements(2, { definition: openSnapshot }),
    ...runStatements(203),
    ...runStatements(204),
  ]);
  for (let start = 3; start <= 202; start += 20) {
    await env.DB.batch(Array.from({ length: 20 }, (_, offset) => runStatements(start + offset, { definition: hiddenSnapshot })).flat());
  }
  const initial = await listRunHistoryPage(env.DB, org, workflow, { viewerId: viewer, limit: 1 });
  expect(initial.runs.map(run => run.id)).toEqual(['history-run-204']);

  let revoked = false;
  const db = observeReads(async sql => {
    if (revoked || !/(?:FROM|JOIN) hx_workflow_usage/.test(sql)) return;
    revoked = true;
    await env.DB.prepare("DELETE FROM businesses WHERE org_id=?1 AND slug='history'").bind(org).run();
  });
  const first = await listRunHistoryPage(db, org, workflow, { viewerId: viewer, limit: 1 });
  expect(first.runs.map(run => run.id)).toEqual(['history-run-2']);
  expect(first.hasMore).toBe(true);
  const second = await listRunHistoryPage(env.DB, org, workflow, { viewerId: viewer, limit: 1, cursor: first.nextCursor });
  expect(second.runs.map(run => run.id)).toEqual(['history-run-1']);
  expect(second).toMatchObject({ hasMore: false, nextCursor: null });
  await expect(listRunHistoryPage(env.DB, org, workflow, { viewerId: viewer, cursor: initial.nextCursor }))
    .resolves.toMatchObject({ status: 409 });
});

test.each(['hx_workflow_sources', 'hx_workflow_usage'])('a failed %s read fails both history paths closed', async table => {
  await env.DB.batch([...runStatements(1), ...runStatements(2)]);
  const db = observeReads(sql => {
    if (new RegExp(`(?:FROM|JOIN) ${table}`).test(sql)) throw new Error('History database read failed');
  });
  await expect(listRuns(db, org, workflow, 50, viewer)).rejects.toThrow('History database read failed');
  await expect(listRunHistoryPage(db, org, workflow, { viewerId: viewer })).rejects.toThrow('History database read failed');
});
