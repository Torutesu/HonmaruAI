import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

// Keep the same ordered, one-statement-per-line input as the shell harness.
// A duplicate is expected only on the ALTER that tried to add that column.
export async function migrate(db, sql) {
  for (const statement of sql.split(/\r?\n/)) {
    if (!/^(ALTER TABLE|CREATE |INSERT OR IGNORE INTO|UPDATE )/.test(statement)) continue
    try {
      await db.exec(statement)
    } catch (error) {
      if (!statement.startsWith('ALTER TABLE ') || !/duplicate column name/i.test(error.message)) throw error
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Use the Worker's installed Wrangler and the same local D1 as wrangler dev.
  const require = createRequire(new URL('../worker/package.json', import.meta.url))
  const { getPlatformProxy } = require('wrangler')
  const proxy = await getPlatformProxy({ remoteBindings: false })
  try {
    await migrate(proxy.env.DB, readFileSync('migrations.sql', 'utf8'))
  } finally {
    await proxy.dispose()
  }
}
