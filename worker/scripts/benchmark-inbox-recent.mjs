import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// Node 26+. Run this script with the path to each checkout being compared.
// BENCH_ANALYZE=1 collects SQLite planner statistics. BENCH_PLANS=1 prints plans.
// BENCH_CASES selects comma-separated case names.
const [repo = '.', counts = '5000,50000', repetitions = '5'] = process.argv.slice(2);
const samples = Number(repetitions);
const sizes = counts.split(',').map(Number);
assert(Number.isInteger(samples) && samples >= 3);
assert(sizes.every(size => Number.isInteger(size) && size >= 1000));
const worker = resolve(repo, 'worker');

// The inbox imports these dependencies indirectly. Fail if the benchmark
// ever calls them so it can run without installing Worker dependencies.
const stubs = {
  'cloudflare:workers': 'export class DurableObject { constructor() { throw Error("DurableObject used"); } }',
  '@anthropic-ai/sdk': 'export default class Anthropic { constructor() { throw Error("Anthropic used"); } }',
  yaml: 'export function parseDocument() { throw Error("YAML used"); } export const stringify = parseDocument;',
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(stubs, specifier)) {
      return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const source = file => import(pathToFileURL(resolve(worker, 'src', file)).href);
const { activityFeed, threadsFor, searchMessages, listMessages, listThread, roomThreads } = await source('channels.js');
const { searchThread } = await source('threadSearch.js');
const { searchRoom } = await source('roomSearch.js');
const org = 'fixture';
const members = [
  { login: 'viewer', name: 'Viewer', ref: 'viewer-ref' },
  { login: 'writer', name: 'Writer', ref: 'writer-ref' },
  { login: 'visitor', name: 'Visitor', ref: 'visitor-ref' },
];
const base = Math.floor(Date.now() / 86400000) * 86400 - 60 * 86400;
const analyzed = process.env.BENCH_ANALYZE === '1';
const plans = process.env.BENCH_PLANS === '1';
const selected = process.env.BENCH_CASES?.split(',');

function seed(db, size) {
  db.exec(readFileSync(resolve(worker, 'schema.sql'), 'utf8'));
  const migrations = readFileSync(resolve(worker, 'migrations.sql'), 'utf8');
  for (const sql of migrations.split('\n').filter(line => /^(ALTER TABLE|CREATE |INSERT OR IGNORE INTO|DROP TABLE|UPDATE )/.test(line))) {
    try {
      db.exec(sql);
    } catch (error) {
      if (!/duplicate column name/i.test(error.message)) throw error;
    }
  }
  db.exec(`
    BEGIN;
    INSERT INTO orgs(id,name,created_at) VALUES ('fixture','Fixture','2020'),('other','Other','2020');
    INSERT INTO users(github_id,login,name,created_at) VALUES
      ('viewer','viewer','Viewer','2020'),('writer','writer','Writer','2020'),('visitor','visitor','Visitor','2020');
    INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES
      ('fixture','viewer','member','2020'),('fixture','writer','member','2020'),('fixture','visitor','guest','2020');
    CREATE TEMP TABLE numbers(n INTEGER PRIMARY KEY);
    WITH RECURSIVE seq(n) AS (VALUES (0) UNION ALL SELECT n+1 FROM seq WHERE n+1<${size})
    INSERT INTO numbers SELECT n FROM seq;
    INSERT INTO businesses(org_id,slug,name,created_at,private)
      SELECT 'fixture','room-'||n,'Room '||n,'2020',n%10=0 FROM numbers WHERE n<198;
    INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES
      ('fixture','b:room-0','viewer','2020'),('fixture','b:room-13','visitor','2020');
    WITH rows AS (
      SELECT n,n/5 AS group_id,
        CASE WHEN n/5%4=0 THEN 'b:room-0' WHEN n/5%4=1 THEN 'b:room-10'
          WHEN n/5%19=0 THEN 'dm:visitor|writer' ELSE 'b:room-'||(1+n/5%197) END AS channel
      FROM numbers
    )
    INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at,parent_id,deleted_at)
    SELECT 'm-'||n,'fixture',channel,
      CASE WHEN channel='dm:visitor|writer' AND n%5=0 THEN 'visitor'
        WHEN n%25=0 OR n%101=0 THEN 'viewer' ELSE 'writer' END,
      CASE WHEN n%49=0 THEN '@Viewer fixture' WHEN n%43=0 THEN '@Visitor fixture' ELSE 'fixture' END,
      strftime('%Y-%m-%dT%H:%M:%S.000Z',${base}+n*5184000/${size},'unixepoch'),
      CASE WHEN n%5!=0 THEN 'm-'||(group_id*5) END,
      CASE WHEN n%103=0 THEN '2020' END
    FROM rows;
    INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at)
      SELECT 'other-'||n,'other','b:room-0','writer','@Viewer fixture','9999'
      FROM numbers WHERE n%10=0;
    INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at)
      VALUES ('long','fixture','b:room-0','viewer','fixture long thread',strftime('%Y-%m-%dT%H:%M:%S.000Z',${base}+3628800,'unixepoch'));
    INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at,parent_id)
      SELECT 'long-'||n,'fixture','b:room-0','writer','fixture long reply',
        strftime('%Y-%m-%dT%H:%M:%S.000Z',${base}+3628800+n,'unixepoch'),'long'
      FROM numbers WHERE n<${size}/50;
    INSERT INTO message_reactions(org_id,message_id,emoji,login,created_at)
      SELECT 'fixture',id,'👍','writer',created_at FROM channel_messages WHERE org_id='fixture' AND rowid%9=0;
    COMMIT;
  `);
  if (analyzed) db.exec('ANALYZE');
}

const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const rounded = value => Number(value.toFixed(3));
function timed(run) {
  const start = process.threadCpuUsage();
  const result = run();
  const { user, system } = process.threadCpuUsage(start);
  return { result, cpu: (user + system) / 1000 };
}

async function measure(db, name, run) {
  if (selected && !selected.includes(name)) return;
  const cache = new Map();
  let calls = [];
  const adapter = {
    prepare(sql) {
      return {
        bind(...values) {
          const slots = [...new Set([...sql.matchAll(/\?(\d+)/g)].map(match => match[1]))];
          const bindings = slots.length ? [Object.fromEntries(slots.map(slot => ['?' + slot, values[slot - 1]]))] : values;
          function execute(method) {
            if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
            const { result, cpu } = timed(() => cache.get(sql)[method](...bindings));
            calls.push({ sql, bindings, cpu });
            return result;
          }
          return {
            async all() { return { results: execute('all') }; },
            async first(column) {
              const row = execute('get');
              return column ? row?.[column] ?? null : row ?? null;
            },
          };
        },
      };
    },
  };
  const expected = await run(adapter);
  if (name === 'threads') assert(expected.length > 0, 'Expected participating threads in the fixture');
  const sqlCpu = [];
  const recentSqlCpu = [];
  const wall = [];
  for (let i = 0; i < samples; i++) {
    calls = [];
    const start = performance.now();
    const result = await run(adapter);
    wall.push(performance.now() - start);
    sqlCpu.push(calls.reduce((sum, call) => sum + call.cpu, 0));
    const recent = calls.filter(({ sql }) => /LIMIT (500|1000)$/.test(sql));
    if (recent.length) recentSqlCpu.push(recent.reduce((sum, call) => sum + call.cpu, 0));
    assert.deepEqual(result, expected);
  }
  console.log(name, JSON.stringify({
    sqlCpuMs: rounded(median(sqlCpu)),
    ...(recentSqlCpu.length && { recentSqlCpuMs: rounded(median(recentSqlCpu)) }),
    wallMs: rounded(median(wall)),
    statements: calls.length,
    resultHash: createHash('sha256').update(JSON.stringify(expected)).digest('hex').slice(0, 12),
  }));
  if (plans) {
    const reads = calls.filter(({ sql }) => /LIMIT (?:31|51|500|1000|\?3|\?4|\?6)\b/.test(sql) || sql.includes('cr.last_read_at AS thread_read_at'));
    for (const { sql, bindings } of reads) {
      console.log('  ' + db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...bindings).map(row => row.detail).join(' | '));
    }
  }
}

function writes(db, size) {
  if (selected && !selected.includes('writes')) return;
  const insert = db.prepare(`INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at)
    SELECT 'write-'||n,'fixture','b:room-0','writer','fixture write','9999' FROM numbers WHERE n<?`);
  const softDelete = db.prepare("UPDATE channel_messages SET deleted_at='9999' WHERE id=?");
  const inserts = [];
  const deletes = [];
  const count = Math.min(size, 10000);
  for (let i = 0; i < samples; i++) {
    db.exec('BEGIN');
    inserts.push(timed(() => insert.run(count)).cpu);
    deletes.push(timed(() => {
      for (let n = 0; n < count / 10; n++) softDelete.run('write-' + n);
    }).cpu);
    db.exec('ROLLBACK');
  }
  console.log('writes', JSON.stringify({
    inserts: count, insertCpuMs: rounded(median(inserts)),
    softDeletes: count / 10, softDeleteCpuMs: rounded(median(deletes)),
  }));
}

for (const size of sizes) {
  const db = new DatabaseSync(':memory:');
  seed(db, size);
  const pageSize = db.prepare('PRAGMA page_size').get().page_size;
  const pages = db.prepare('PRAGMA page_count').get().page_count - db.prepare('PRAGMA freelist_count').get().freelist_count;
  const recentIndex = db.prepare("SELECT SUM(pgsize) AS bytes FROM dbstat WHERE name='idx_channel_messages_live_recent'").get().bytes;
  console.log(JSON.stringify({
    sqlite: db.prepare('SELECT sqlite_version() AS version').get().version,
    rows: size, analyzed, samples, databaseBytes: pageSize * pages, recentIndexBytes: recentIndex,
  }));
  await measure(db, 'activity', d => activityFeed(d, org, 'viewer', members));
  await measure(db, 'threads', d => threadsFor(d, org, 'viewer', members));
  await measure(db, 'activity guest', d => activityFeed(d, org, 'visitor', members));
  await measure(db, 'threads guest', d => threadsFor(d, org, 'visitor', members));
  const scope = { parentId: 'm-' + (Math.floor(size / 100) - 1) * 100 };
  await measure(db, 'scoped inbox', d => Promise.all([
    activityFeed(d, org, 'viewer', members, scope),
    threadsFor(d, org, 'viewer', members, scope),
  ]));
  await measure(db, 'workspace search in room', d => searchMessages(d, org, 'viewer', members, 'fixture in:room-0', { paged: true }));
  const roomCursor = String(db.prepare("SELECT rowid FROM channel_messages WHERE id=?").get('m-' + Math.floor(size / 200) * 100).rowid);
  await measure(db, 'room search', d => searchRoom(d, org, 'b:room-0', 'viewer', 'b:room-0', members, 'fixture', null));
  await measure(db, 'room search cursor', d => searchRoom(d, org, 'b:room-0', 'viewer', 'b:room-0', members, 'fixture', roomCursor));
  await measure(db, 'room search miss', d => searchRoom(d, org, 'b:room-0', 'viewer', 'b:room-0', members, 'missing', null));
  await measure(db, 'thread search', d => searchThread(d, org, 'b:room-0', 'long', 'viewer', 'b:room-0', members, 'fixture', null));
  await measure(db, 'chat page', d => listMessages(d, org, { key: 'b:room-0' }, 'viewer', 'b:room-0', members));
  await measure(db, 'reply page', d => listThread(d, org, 'b:room-0', 'long', 'viewer', 'b:room-0', members, { limit: 50 }));
  await measure(db, 'room directory', d => roomThreads(d, org, 'b:room-0', 'viewer', 'b:room-0', members));
  writes(db, size);
  if (!selected || selected.includes('scoped activity with older replies')) {
    db.exec(`INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at,parent_id)
      SELECT 'old-'||n,'fixture','b:room-0','writer','old reply','2020-01-01','long' FROM numbers`);
    if (analyzed) db.exec('ANALYZE');
    await measure(db, 'scoped activity with older replies', d => activityFeed(d, org, 'viewer', members, { parentId: 'long' }));
  }
  db.close();
}
