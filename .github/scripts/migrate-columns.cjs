// Inspect names, never user data. Unsupported/failed inspection falls back to
// the original per-statement migration; only proven existing columns are skipped.
function createBatchExecutor({ database, flags = [], spawnSync }) {
  const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  return sql => {
    const directory = mkdtempSync(join(tmpdir(), 'honmaru-d1-migrations-'));
    const file = join(directory, 'pending.sql');
    try {
      writeFileSync(file, `${sql.trim()}\n`, { encoding: 'utf8', flag: 'wx' });
      return spawnSync('npx', ['-y', 'wrangler@4', 'd1', 'execute', database, ...flags, '--remote', '--file', file, '--yes'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

function columnInspection(statements) {
  const tables = [...new Set(statements.map(addedColumn).filter(Boolean).map(key => key.split('.')[0]))];
  return { tables, sql: tables.map(table => `PRAGMA table_info("${table}");`).join(' ') };
}
function inspectionResults(result) {
  if (result?.status !== 0) return null;
  try {
    const data = JSON.parse(result.stdout);
    return Array.isArray(data) ? data : null;
  } catch { return null; }
}
function columnsFromInspection(data, tables) {
  if (data?.length !== tables.length) return null;
  const columns = new Set();
  for (let i = 0; i < tables.length; i++) {
    if (data[i]?.success !== true || !Array.isArray(data[i].results)) return null;
    for (const row of data[i].results) {
      if (typeof row?.name !== 'string') return null;
      columns.add(`${tables[i]}.${row.name.toLowerCase()}`);
    }
  }
  return columns;
}
function existingColumns(result, tables) {
  return columnsFromInspection(inspectionResults(result), tables);
}
async function readInspection(inspect, sql) {
  try { return inspectionResults(await inspect(sql)); } catch { return null; }
}
function addedColumn(statement) {
  const match = /^ALTER TABLE ([a-z_][a-z0-9_]*) ADD COLUMN ([a-z_][a-z0-9_]*)\s+[^;]+;\s*$/i.exec(statement);
  return match ? `${match[1].toLowerCase()}.${match[2].toLowerCase()}` : null;
}

const OUTBOX_INDEX_PREFIX = 'idx_hx_workflow_row_event_outbox_';
const OUTBOX_REPLACEMENTS = ['pending_due', 'completed_at'].map(suffix => OUTBOX_INDEX_PREFIX + suffix);
const OUTBOX_RETIREMENTS = new Map(['due', 'done_expiry'].map(suffix => {
  const name = OUTBOX_INDEX_PREFIX + suffix;
  return [`DROP INDEX IF EXISTS ${name};`, name];
}));
const OUTBOX_CATALOG_QUERY = `SELECT name, sql FROM sqlite_schema WHERE type='index' AND name IN (${[
  ...OUTBOX_REPLACEMENTS, ...OUTBOX_RETIREMENTS.values(),
].map(name => `'${name}'`).join(', ')});`;

function migrationStatements(sql) {
  return sql.split(/\r?\n/).filter(line =>
    /^(ALTER TABLE|CREATE |INSERT OR IGNORE INTO|DROP TABLE|UPDATE )/.test(line) || OUTBOX_RETIREMENTS.has(line));
}

function normalizeIndexSql(sql) {
  return sql.trim().replace(/^CREATE INDEX IF NOT EXISTS /, 'CREATE INDEX ').replace(/\s+/g, ' ').replace(/;$/, '');
}

function verifiedOutboxIndexes(statements, catalog) {
  if (catalog?.success !== true || !Array.isArray(catalog.results)) return null;
  try {
    const definitions = new Map(catalog.results.map(row => [row.name, normalizeIndexSql(row.sql)]));
    const matches = OUTBOX_REPLACEMENTS.every(name => {
      const expected = statements.find(sql => sql.startsWith(`CREATE INDEX IF NOT EXISTS ${name} `));
      return expected && definitions.get(name) === normalizeIndexSql(expected);
    });
    return matches ? definitions : null;
  } catch { return null; }
}
async function inspectOutboxIndexes(statements, inspect) {
  if (!inspect) return null;
  const results = await readInspection(inspect, OUTBOX_CATALOG_QUERY);
  return results?.length === 1 ? verifiedOutboxIndexes(statements, results[0]) : null;
}

// A lost response may follow a successful ALTER; its next duplicate-column
// response is the existing already-applied signal. Other failures stay fatal.
async function migrateColumns({ statements, execute, executeBatch, inspect, wait = ms => new Promise(r => setTimeout(r, ms)), log = console.log }) {
  let columns = null;
  let outboxAlreadyRetired = false;
  if (inspect) {
    const { tables, sql } = columnInspection(statements);
    const includeOutbox = tables.length > 0 && statements.some(statement => OUTBOX_RETIREMENTS.has(statement));
    const query = includeOutbox ? `${sql} ${OUTBOX_CATALOG_QUERY}` : sql;
    const results = tables.length ? await readInspection(inspect, query) : [];
    if (results?.length === tables.length + Number(includeOutbox)) {
      columns = columnsFromInspection(results.slice(0, tables.length), tables);
      if (includeOutbox) {
        const indexes = verifiedOutboxIndexes(statements, results[tables.length]);
        outboxAlreadyRetired = Boolean(indexes && [...OUTBOX_RETIREMENTS.values()].every(name => !indexes.has(name)));
      }
    } else if (includeOutbox) {
      columns = columnsFromInspection(await readInspection(inspect, sql), tables);
    }
    log(columns ? `Inspected ${columns.size} existing columns.` : 'Column inspection unavailable; using individual migration checks.');
  }

  let failed = false;
  async function executeIndividually(statement) {
    log(`-> ${statement}`);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = execute(statement);
      const output = `${result.stdout || ''}${result.stderr || ''}`;
      log(output);
      if (result.status === 0) return true;
      if (/duplicate column name/i.test(output)) { log('   already applied'); return true; }
      const transient = /internal error; reference\s*=/i.test(output) && /\[code:\s*7500\]/i.test(output);
      if (!transient || attempt === 3) return false;
      log(`Transient D1 internal error; retry ${attempt + 1}/3.`);
      await wait(attempt * 2000);
    }
    return false;
  }
  async function flushBatch(batch) {
    if (!batch.length) return;
    if (batch.length === 1 || !executeBatch) {
      for (const statement of batch) {
        if (!await executeIndividually(statement)) failed = true;
      }
      return;
    }
    log(`Applying ${batch.length} ordered schema statements in one D1 import.`);
    try {
      const result = executeBatch(batch.join('\n'));
      if (result?.status === 0) return;
      log('D1 schema import failed; retrying its idempotent statements individually.');
      log(`${result?.stdout || ''}${result?.stderr || ''}`);
    } catch (error) {
      log(`D1 schema import could not be completed; retrying individually: ${error.message}`);
    }
    for (const statement of batch) {
      if (!await executeIndividually(statement)) failed = true;
    }
  }

  let batch = [];
  let outboxIndexes = null;
  for (const statement of statements) {
    const column = addedColumn(statement);
    const retiredOutboxIndex = OUTBOX_RETIREMENTS.get(statement);
    if (column && columns?.has(column)) {
      log(`Already present: ${column}`);
      continue;
    }
    if (retiredOutboxIndex && outboxAlreadyRetired) continue;
    // ALTERs stay single for duplicate handling. CREATE INDEX IF NOT EXISTS
    // can succeed with a different definition, so verify before retiring an index.
    if (column || retiredOutboxIndex) {
      await flushBatch(batch);
      batch = [];
      if (retiredOutboxIndex) {
        if (failed) continue;
        outboxIndexes ??= await inspectOutboxIndexes(statements, inspect);
        if (!outboxIndexes) {
          log('Outbox index definitions could not be verified. Keeping legacy indexes.');
          failed = true;
          continue;
        }
        if (!outboxIndexes.has(retiredOutboxIndex)) continue;
      }
      if (!await executeIndividually(statement)) failed = true;
    } else {
      batch.push(statement);
    }
  }
  await flushBatch(batch);
  return failed ? 1 : 0;
}
module.exports = { migrateColumns, existingColumns, columnInspection, createBatchExecutor, migrationStatements };
if (require.main === module) {
  const { spawnSync } = require('node:child_process');
  const { readFileSync } = require('node:fs');
  const [database, ...flags] = process.argv.slice(2);
  if (!database || !(flags.length === 0 || flags.length === 2 && flags[0] === '--env' && flags[1] === 'staging')) {
    console.error('Usage: node migrate-columns.cjs <database> [--env staging]'); process.exitCode = 1;
  } else {
    const statements = migrationStatements(readFileSync('migrations.sql', 'utf8'));
    const run = statement => spawnSync('npx', ['-y', 'wrangler@4', 'd1', 'execute', database, ...flags, '--remote', '--command', statement, '--yes'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
    migrateColumns({ statements, inspect: statement => spawnSync('npx', ['-y', 'wrangler@4', 'd1', 'execute', database, ...flags, '--remote', '--command', statement, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 }), execute: run, executeBatch: createBatchExecutor({ database, flags, spawnSync }) })
      .then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}
