const { test } = require('node:test');
const assert = require('node:assert/strict');
const { migrateColumns, migrationStatements } = require('./migrate-columns.cjs');
const internal = { status: 1, stderr: 'internal error; reference = e_test [code: 7500]' };
async function run(results, statements = ['ALTER TABLE x ADD COLUMN y TEXT;']) {
  const calls = [], waits = [];
  const code = await migrateColumns({ statements, execute: sql => { calls.push(sql); return results.shift(); }, wait: async ms => waits.push(ms), log: () => {} });
  return { code, calls, waits };
}
test('internal API failure retries the same statement and accepts success', async () => {
  const r = await run([internal, { status: 0 }]); assert.equal(r.code, 0); assert.equal(r.calls.length, 2); assert.equal(r.calls[0], r.calls[1]); assert.deepEqual(r.waits, [2000]);
});
test('successful ALTER whose response was lost accepts duplicate on retry', async () => {
  const r = await run([internal, { status: 1, stderr: 'duplicate column name: y: SQLITE_ERROR [code: 7500]' }]); assert.equal(r.code, 0); assert.equal(r.calls.length, 2);
});
test('persistent internal errors stop after three attempts', async () => {
  const r = await run([internal, internal, internal]); assert.equal(r.code, 1); assert.equal(r.calls.length, 3); assert.deepEqual(r.waits, [2000, 4000]);
});
test('SQL, authorization and process errors fail without retry and do not hide failures', async () => {
  for (const failure of [{status:1,stderr:'syntax error [code: 7500]'}, {status:1,stderr:'Authentication error [code: 10000]'}, {status:null,stderr:''}]) {
    const r = await run([failure, {status:0}], ['ALTER TABLE x ADD COLUMN y TEXT;', 'CREATE INDEX IF NOT EXISTS z ON x(y);']);
    assert.equal(r.code, 1); assert.equal(r.calls.length, 2); assert.deepEqual(r.waits, []);
  }
});

const snapshot = rows => ({status:0,stdout:JSON.stringify([{success:true,results:rows.map(row=>({name:row.column_name}))}])});
test('inspection skips only existing columns and still runs missing columns and indexes in order',async()=>{
 const calls=[];
 const statements=['ALTER TABLE users ADD COLUMN email TEXT;','ALTER TABLE users ADD COLUMN alias TEXT;','CREATE INDEX IF NOT EXISTS email_idx ON users(email);'];
 const code=await migrateColumns({statements,inspect:()=>snapshot([{table_name:'users',column_name:'email'}]),execute:sql=>{calls.push(sql);return {status:0}},log:()=>{}});
 assert.equal(code,0);assert.deepEqual(calls,statements.slice(1));
});
test('failed, malformed or partial inspection never skips an unproven migration',async()=>{
 const statement='ALTER TABLE x ADD COLUMN y TEXT;';
 for(const result of [{status:1}, {status:0,stdout:'not JSON'}, snapshot([{table_name:'x'}]), {status:0,stdout:JSON.stringify([{success:false,results:[{table_name:'x',column_name:'y'}]}])},snapshot([])]) {
  const calls=[];
  const code=await migrateColumns({statements:[statement],inspect:()=>result,execute:sql=>{calls.push(sql);return {status:1,stderr:'permission denied'}},log:()=>{}});
  assert.equal(code,1);assert.deepEqual(calls,[statement]);
 }
});
test('inspection errors preserve duplicate handling and ambiguous SQL is executed rather than skipped',async()=>{
 let calls=0;
 const code=await migrateColumns({statements:['ALTER TABLE x ADD COLUMN y TEXT;'],inspect:()=>{throw Error('offline')},execute:()=>{calls++;return {status:1,stderr:'duplicate column name: y'}},log:()=>{}});
 assert.equal(code,0);assert.equal(calls,1);
 const sql='ALTER TABLE x ADD COLUMN y TEXT; ALTER TABLE x ADD COLUMN z TEXT;';
 await migrateColumns({statements:[sql],inspect:()=>snapshot([{table_name:'x',column_name:'y'}]),execute:value=>{assert.equal(value,sql);calls++;return {status:0}},log:()=>{}});
 assert.equal(calls,2);
});

test('batched PRAGMA results align with their requested tables and missing results fall back',()=>{
 const {columnInspection,existingColumns}=require('./migrate-columns.cjs');
 const plan=columnInspection(['ALTER TABLE users ADD COLUMN email TEXT;','ALTER TABLE rooms ADD COLUMN name TEXT;','ALTER TABLE users ADD COLUMN alias TEXT;']);
 assert.deepEqual(plan.tables,['users','rooms']);
 assert.equal(plan.sql,'PRAGMA table_info("users"); PRAGMA table_info("rooms");');
 const result={status:0,stdout:JSON.stringify([{success:true,results:[{name:'email'}]},{success:true,results:[{name:'name'}]}])};
 assert.deepEqual([...existingColumns(result,plan.tables)],['users.email','rooms.name']);
 assert.equal(existingColumns(snapshot([{column_name:'email'}]),plan.tables),null);
});

test('ordered schema statement runs batch around individually applied ALTERs', async () => {
  const statements = [
    'ALTER TABLE users ADD COLUMN email TEXT;',
    'CREATE INDEX IF NOT EXISTS email_idx ON users(email);',
    'CREATE INDEX IF NOT EXISTS alias_idx ON users(alias);',
    'ALTER TABLE users ADD COLUMN alias TEXT;',
    'CREATE TABLE IF NOT EXISTS next_table (id TEXT PRIMARY KEY);',
    'CREATE INDEX IF NOT EXISTS next_table_id ON next_table(id);',
  ];
  const batches = [], singles = [];
  const code = await migrateColumns({
    statements,
    inspect: () => snapshot([{ table_name: 'users', column_name: 'email' }]),
    executeBatch: sql => { batches.push(sql); return { status: 0 }; },
    execute: sql => { singles.push(sql); return { status: 0 }; },
    log: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(batches, [
    statements.slice(1, 3).join('\n'),
    statements.slice(4).join('\n'),
  ]);
  assert.deepEqual(singles, [statements[3]]);
});

test('failed D1 import falls back to idempotent statements before continuing with ALTERs', async () => {
  const statements = [
    'CREATE INDEX IF NOT EXISTS first_idx ON users(first);',
    'CREATE INDEX IF NOT EXISTS second_idx ON users(second);',
    'ALTER TABLE users ADD COLUMN alias TEXT;',
  ];
  const batches = [], singles = [];
  const code = await migrateColumns({
    statements,
    inspect: () => snapshot([]),
    executeBatch: sql => { batches.push(sql); return { status: 1, stderr: 'import failed' }; },
    execute: sql => {
      singles.push(sql);
      return sql.startsWith('ALTER TABLE')
        ? { status: 1, stderr: 'duplicate column name: alias' }
        : { status: 0 };
    },
    log: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(batches, [statements.slice(0, 2).join('\n')]);
  assert.deepEqual(singles, statements);
});

const outboxPending = "CREATE INDEX IF NOT EXISTS idx_hx_workflow_row_event_outbox_pending_due ON hx_workflow_row_event_outbox(next_attempt,lease_until,created_at) WHERE status='pending';";
const outboxCompleted = "CREATE INDEX IF NOT EXISTS idx_hx_workflow_row_event_outbox_completed_at ON hx_workflow_row_event_outbox(completed_at) WHERE status='done';";
const legacyOutboxDue = "CREATE INDEX IF NOT EXISTS idx_hx_workflow_row_event_outbox_due ON hx_workflow_row_event_outbox(status,next_attempt,lease_until,created_at);";
const legacyOutboxExpiry = "CREATE INDEX IF NOT EXISTS idx_hx_workflow_row_event_outbox_done_expiry ON hx_workflow_row_event_outbox(status,completed_at) WHERE status='done';";
const outboxDrops = ['due', 'done_expiry'].map(suffix => `DROP INDEX IF EXISTS idx_hx_workflow_row_event_outbox_${suffix};`);
const outboxSnapshot = (...definitions) => ({ status: 0, stdout: JSON.stringify([{
  success: true,
  results: definitions.map(definition => {
    const sql = definition.replace('IF NOT EXISTS ', '').slice(0, -1);
    return { name: sql.split(' ')[2], sql };
  }),
}]) });

test('the migration file selects only the two legacy outbox index drops', () => {
  const statements = [outboxPending, outboxCompleted, ...outboxDrops, 'DROP INDEX IF EXISTS unrelated_idx;'];
  assert.deepEqual(migrationStatements(statements.join('\n')), statements.slice(0, -1));
});

test('outbox retirement frees space before channel message migrations', () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const statements = migrationStatements(readFileSync(join(__dirname, '../../worker/migrations.sql'), 'utf8'));
  const channelMigration = statements.findIndex(sql => sql.startsWith('ALTER TABLE channel_messages '));
  for (const drop of outboxDrops) {
    const retirement = statements.indexOf(drop);
    assert.ok(retirement >= 0 && retirement < channelMigration);
  }
});

test('outbox index retirement waits for replacement indexes even after a batch falls back', async () => {
  for (const status of [0, 1]) {
    const batches = [], singles = [];
    const code = await migrateColumns({
      statements: [outboxPending, outboxCompleted, ...outboxDrops],
      inspect: () => outboxSnapshot(outboxPending, outboxCompleted, legacyOutboxDue, legacyOutboxExpiry),
      executeBatch: sql => { batches.push(sql); return { status: 1 }; },
      execute: sql => { singles.push(sql); return { status: sql === outboxCompleted ? status : 0 }; },
      log: () => {},
    });
    assert.equal(code, status);
    assert.deepEqual(batches, [[outboxPending, outboxCompleted].join('\n')]);
    assert.deepEqual(singles, status === 0 ? [outboxPending, outboxCompleted, ...outboxDrops] : [outboxPending, outboxCompleted]);
  }
});

test('outbox index retirement skips drops for indexes absent from the verified catalog', async () => {
  for (const [legacy, expected] of [[[], []], [[legacyOutboxDue], [outboxDrops[0]]]]) {
    const calls = [];
    let catalogReads = 0;
    const code = await migrateColumns({
      statements: [outboxPending, outboxCompleted, ...outboxDrops],
      inspect: () => { catalogReads++; return outboxSnapshot(outboxPending, outboxCompleted, ...legacy); },
      execute: sql => { calls.push(sql); return { status: 0 }; },
      log: () => {},
    });
    assert.equal(code, 0);
    assert.equal(catalogReads, 1);
    assert.deepEqual(calls, [outboxPending, outboxCompleted, ...expected]);
  }
});

test('an already upgraded outbox reuses column inspection and the migration batch', async () => {
  const alter = 'ALTER TABLE channel_messages ADD COLUMN pinned_at TEXT;';
  const later = 'CREATE INDEX IF NOT EXISTS channel_message_pins ON channel_messages(pinned_at);';
  const catalog = outboxSnapshot(outboxPending, outboxCompleted);
  const inspections = [], batches = [], singles = [];
  const code = await migrateColumns({
    statements: [outboxPending, outboxCompleted, ...outboxDrops, alter, later],
    inspect: sql => {
      inspections.push(sql);
      const results = [];
      if (sql.includes('PRAGMA table_info')) results.push({success:true,results:[{name:'pinned_at'}]});
      if (sql.includes('FROM sqlite_schema')) results.push(...JSON.parse(catalog.stdout));
      return {status:0,stdout:JSON.stringify(results)};
    },
    executeBatch: sql => { batches.push(sql); return {status:0}; },
    execute: sql => { singles.push(sql); return {status:0}; },
    log: () => {},
  });
  assert.equal(code,0);
  assert.equal(inspections.length,1);
  assert.match(inspections[0], /PRAGMA table_info.*FROM sqlite_schema/);
  assert.deepEqual(batches,[[outboxPending, outboxCompleted, later].join('\n')]);
  assert.deepEqual(singles,[]);
});

test('a failed combined inspection preserves the separate column and index checks', async () => {
  const alter = 'ALTER TABLE channel_messages ADD COLUMN pinned_at TEXT;';
  const inspections = [], singles = [];
  const code = await migrateColumns({
    statements: [outboxPending, outboxCompleted, ...outboxDrops, alter],
    inspect: sql => {
      inspections.push(sql);
      if (sql.includes('PRAGMA table_info') && sql.includes('FROM sqlite_schema')) return {status:1};
      if (sql.includes('PRAGMA table_info')) return snapshot([{column_name:'pinned_at'}]);
      return outboxSnapshot(outboxPending,outboxCompleted,legacyOutboxDue);
    },
    executeBatch: () => ({status:0}),
    execute: sql => { singles.push(sql); return {status:0}; },
    log: () => {},
  });
  assert.equal(code,0);
  assert.equal(inspections.length,3);
  assert.deepEqual(singles,[outboxDrops[0]]);
});

test('outbox index retirement preserves legacy indexes when replacement definitions cannot be verified', async () => {
  for (const inspect of [
    undefined,
    () => { throw Error('inspection unavailable'); },
    () => outboxSnapshot(outboxPending),
    () => outboxSnapshot(outboxPending, outboxCompleted.replace('(completed_at)', '(status,completed_at)')),
    () => outboxSnapshot(outboxPending, outboxCompleted.replace("status='done'", "status='DONE'")),
  ]) {
    const calls = [];
    const code = await migrateColumns({
      statements: [outboxPending, outboxCompleted, ...outboxDrops],
      inspect,
      execute: sql => { calls.push(sql); return { status: 0 }; },
      log: () => {},
    });
    assert.equal(code, 1);
    assert.deepEqual(calls, [outboxPending, outboxCompleted]);
  }
});

test('batch executor uses one temporary SQL file and removes it afterward', () => {
  const fs = require('node:fs');
  const migration = require('./migrate-columns.cjs');
  const calls = [];
  const execute = migration.createBatchExecutor({
    database: 'honmaru-test',
    flags: ['--env', 'staging'],
    spawnSync: (binary, args, options) => {
      calls.push({ binary, args, options });
      const file = args[args.indexOf('--file') + 1];
      assert.equal(fs.readFileSync(file, 'utf8'), `CREATE TABLE IF NOT EXISTS sample (id TEXT PRIMARY KEY);\n`);
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(execute('CREATE TABLE IF NOT EXISTS sample (id TEXT PRIMARY KEY);').status, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].binary, 'npx');
  assert.deepEqual(calls[0].args.slice(0, 7), ['-y', 'wrangler@4', 'd1', 'execute', 'honmaru-test', '--env', 'staging']);
  const path = calls[0].args[calls[0].args.indexOf('--file') + 1];
  assert.equal(fs.existsSync(path), false);
});
