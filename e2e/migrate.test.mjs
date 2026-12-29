import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { migrate } from './migrate.mjs'

test('a repeat run keeps existing data and applies missing columns before indexes', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES(1)')
  const sql = [
    'ALTER TABLE items ADD COLUMN label TEXT;',
    "UPDATE items SET label = 'ok' WHERE label IS NULL;",
    'CREATE INDEX IF NOT EXISTS idx_label ON items(label);',
  ].join('\r\n')
  await migrate(db, sql)
  await migrate(db, sql)
  assert.equal(db.prepare('SELECT label FROM items INDEXED BY idx_label').get().label, 'ok')
  db.close()
})

test('an earlier duplicate cannot hide a later failure', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE items(id INTEGER)')
  await assert.rejects(migrate(db, 'ALTER TABLE items ADD COLUMN id INTEGER;\nUPDATE missing SET id=1;'), /no such table/)
  db.close()
})

test('the real migrations replay twice on the E2E schema', async () => {
  const db = new DatabaseSync(':memory:')
  const read = name => readFileSync(new URL('../worker/' + name + '.sql', import.meta.url), 'utf8')
  for (const name of ['schema', 'workflow-runtime', 'workflow-revisions']) db.exec(read(name))
  await migrate(db, read('migrations'))
  await migrate(db, read('migrations'))
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  db.close()
})
