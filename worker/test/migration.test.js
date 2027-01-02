import { sqlBatches } from "./sqlBatches.js";
import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import migrationsSql from "../migrations.sql?raw";

// schema.sql is replayed on every deploy, so anything it must guarantee has to
// survive that replay. The previous arrangement put the indexes behind ALTERs
// that fail on a database schema.sql itself had built, so D1 aborted the file
// and the constraints were never created — while the deploy reported success.

// The deploy runs schema.sql, then migrations.sql statement by statement,
// tolerating "duplicate column name" per statement. Asserting against schema
// alone is what let an index land in a file that could not create it.

// Exactly what .github/scripts/migrate-columns.cjs selects. Reproduced here
// rather than approximated, because a test that extracts statements its own way
// can pass while the deploy silently skips one — which is the shape of the bug
// this file exists to prevent.
const DEPLOY_STATEMENT = /^(ALTER TABLE|CREATE |INSERT OR IGNORE INTO|DROP TABLE|UPDATE )|^DROP INDEX IF EXISTS idx_hx_workflow_row_event_outbox_(?:due|done_expiry);$/;

function deployStatements(sql) {
  return sql.split("\n").filter((line) => DEPLOY_STATEMENT.test(line)).map((l) => l.trim());
}

async function applyDeploy(db) {
  await db.exec(schemaSql.replace(/\n/g, " "));
  for (const sql of deployStatements(migrationsSql)) {
    try {
      await db.exec(sql);
    } catch (err) {
      if (!/duplicate column name/i.test(String(err))) throw err;
    }
  }
}

test("a deploy leaves both user indexes in place", async () => {
  await applyDeploy(env.DB);
  const { results } = await env.DB
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='users'")
    .all();
  const names = results.map((r) => r.name);
  expect(names).toContain("idx_users_email");
  expect(names).toContain("idx_users_login");
});

test("workflow usage dashboards have an organization and time-window index", async () => {
  await applyDeploy(env.DB);
  const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='hx_workflow_usage'").all();
  expect(results.map((row) => row.name)).toContain("idx_hx_workflow_usage_org_created");
});

test("scheduled workflow occurrences survive the deploy migration path", async () => {
  await applyDeploy(env.DB);
  const columns = await env.DB.prepare("PRAGMA table_info(hx_workflow_runs)").all();
  expect(columns.results.map(column => column.name)).toContain("scheduled_for");
  const occurrence = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='hx_workflow_schedule_occurrences'").first();
  expect(occurrence?.name).toBe("hx_workflow_schedule_occurrences");
  const indexes = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_hx_runs_schedule_occurrence','idx_hx_workflow_schedule_pending')").all();
  expect(indexes.results.map(index => index.name)).toEqual(expect.arrayContaining(["idx_hx_runs_schedule_occurrence","idx_hx_workflow_schedule_pending"]));
  await expect(applyDeploy(env.DB)).resolves.not.toThrow();
});

test("App action history uses a creator-scoped locator index on the deploy path", async () => {
  await applyDeploy(env.DB);
  const index = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_hx_app_action_jobs_creator'").first();
  expect(index?.name).toBe('idx_hx_app_action_jobs_creator');
  const columns = await env.DB.prepare('PRAGMA index_info(idx_hx_app_action_jobs_creator)').all();
  expect(columns.results.map(row => row.name)).toEqual(['org_id','app_id','created_by','job_id']);
  const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT g.id
    FROM hx_app_action_jobs j JOIN hx_gateway_jobs g ON g.org_id=j.org_id AND g.id=j.job_id AND g.created_by=j.created_by
    WHERE j.org_id='history-org' AND j.app_id='history-app' AND j.created_by='history-user'
    ORDER BY g.created_at DESC,g.id DESC LIMIT 51`).all();
  expect(plan.results.map(row => row.detail).join(' ')).toContain('idx_hx_app_action_jobs_creator');
  await expect(applyDeploy(env.DB)).resolves.not.toThrow();
});

test("schema.sql recreates all App row generation triggers without migration help", async () => {
  await applyDeploy(env.DB);
  await env.DB.exec("DROP TRIGGER IF EXISTS hx_rows_data_version_insert; DROP TRIGGER IF EXISTS hx_rows_data_version_update; DROP TRIGGER IF EXISTS hx_rows_data_version_delete;");
  for (const statement of schemaSql.split("\n").filter(line => line.startsWith('CREATE TRIGGER IF NOT EXISTS hx_rows_data_version_'))) {
    await env.DB.exec(statement);
  }
  const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'hx_rows_data_version_%'").all();
  expect(results.map(row => row.name).sort()).toEqual([
    'hx_rows_data_version_delete', 'hx_rows_data_version_insert', 'hx_rows_data_version_update',
  ]);
});

test("Agent peer-role migration creates its table and lookup index on the deploy path", async () => {
  await applyDeploy(env.DB);
  const table = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='hx_agent_agent_members'").first();
  const index = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_hx_agent_agent_members_peer'").first();
  expect(table?.name).toBe('hx_agent_agent_members');
  expect(index?.name).toBe('idx_hx_agent_agent_members_peer');
  const columns=await env.DB.prepare('PRAGMA table_info(hx_agent_agent_members)').all();
  expect(columns.results.map(column=>column.name)).toEqual(['org_id','agent_id','member_agent_id','role','updated_by','updated_at']);
  await expect(applyDeploy(env.DB)).resolves.not.toThrow();
});

test("a deploy and membership writes canonicalize role casing and whitespace", async () => {
  await applyDeploy(env.DB);
  await env.DB.prepare("INSERT OR REPLACE INTO memberships(org_id,user_github_id,role,created_at) VALUES('legacy-role-org','legacy-guest',' Guest ','2026-01-01')").run();
  await applyDeploy(env.DB);
  expect(await env.DB.prepare("SELECT role FROM memberships WHERE org_id='legacy-role-org' AND user_github_id='legacy-guest'").first())
    .toEqual({ role: "guest" });

  const { upsertMembership, addMembership } = await import("../src/db.js");
  await upsertMembership(env.DB, "legacy-role-org", "updated-member", " ADMIN ");
  expect(await env.DB.prepare("SELECT role FROM memberships WHERE org_id='legacy-role-org' AND user_github_id='updated-member'").first())
    .toEqual({ role: "admin" });
  expect(await addMembership(env.DB, "legacy-role-org", "new-guest", "Guest")).toBe(true);
  expect(await env.DB.prepare("SELECT role FROM memberships WHERE org_id='legacy-role-org' AND user_github_id='new-guest'").first())
    .toEqual({ role: "guest" });
});

test("a deploy creates row-trigger idempotency receipts", async () => {
  await applyDeploy(env.DB);
  const table = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='hx_workflow_row_receipts'").first();
  const index = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_hx_workflow_row_receipts_expiry'").first();
  expect(table).toBeTruthy();
  expect(index).toBeTruthy();
});

test("outbox index migrations replace both legacy indexes and resume after interruption", async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await env.DB.exec("DROP INDEX IF EXISTS idx_hx_workflow_row_event_outbox_completed_at; DROP INDEX IF EXISTS idx_hx_workflow_row_event_outbox_done_expiry; DROP INDEX IF EXISTS idx_hx_workflow_row_event_outbox_pending_due;");
  await env.DB.exec("CREATE INDEX IF NOT EXISTS idx_hx_workflow_row_event_outbox_due ON hx_workflow_row_event_outbox(status,next_attempt,lease_until,created_at)");
  await env.DB.exec("CREATE INDEX IF NOT EXISTS idx_hx_workflow_row_event_outbox_done_expiry ON hx_workflow_row_event_outbox(status,completed_at) WHERE status='done'");
  await env.DB.prepare(`INSERT INTO hx_workflow_row_event_outbox(id,org_id,table_id,event_hash,payload,status,created_at,completed_at)
    VALUES ('old-done','legacy-outbox','table-1','test-hash','{}','done',100,100),
           ('old-pending','legacy-outbox','table-1','test-hash','{}','pending',100,NULL)`).run();
  const statements = deployStatements(migrationsSql)
    .filter(sql => /idx_hx_workflow_row_event_outbox_(completed_at|done_expiry|pending_due|due)\b/.test(sql));
  expect(statements.map(sql => sql.split(" ").slice(0, 2).join(" ")))
    .toEqual(["CREATE INDEX", "CREATE INDEX", "DROP INDEX", "DROP INDEX"]);
  for (const sql of statements.slice(0, 2)) await env.DB.exec(sql);
  const catalog = await env.DB.prepare(`SELECT sql FROM sqlite_schema WHERE type='index' AND name IN
    ('idx_hx_workflow_row_event_outbox_pending_due', 'idx_hx_workflow_row_event_outbox_completed_at')`).all();
  expect(catalog.results.map(row => row.sql)).toEqual(expect.arrayContaining(
    statements.slice(0, 2).map(sql => sql.replace("IF NOT EXISTS ", "").slice(0, -1)),
  ));
  await env.DB.exec(statements[2]);
  for (const sql of [...statements, ...statements]) await env.DB.exec(sql);
  const { results } = await env.DB.prepare("PRAGMA index_list(hx_workflow_row_event_outbox)").all();
  expect(results.map(({ name, partial }) => [name, partial])).toEqual(expect.arrayContaining([
    ["idx_hx_workflow_row_event_outbox_completed_at", 1],
    ["idx_hx_workflow_row_event_outbox_pending_due", 1],
  ]));
  expect(results.map(row => row.name)).not.toContain("idx_hx_workflow_row_event_outbox_due");
  expect(results.map(row => row.name)).not.toContain("idx_hx_workflow_row_event_outbox_done_expiry");
  const expiry = await env.DB.prepare("PRAGMA index_info(idx_hx_workflow_row_event_outbox_completed_at)").all();
  expect(expiry.results.map(row => row.name)).toEqual(["completed_at"]);
  const outbox = await env.DB.prepare("SELECT id FROM hx_workflow_row_event_outbox WHERE org_id=?1 ORDER BY id").bind("legacy-outbox").all();
  expect(outbox.results).toEqual([{ id: "old-done" }, { id: "old-pending" }]);
});

test("a deploy normalizes the default General Room and keeps it assigned to workspace members", async () => {
  await env.DB.exec("INSERT INTO users(github_id,login,created_at) VALUES ('default-room-member','default-room-member','now')");
  await env.DB.exec("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES ('default-room-org','default-room-member','member','now')");
  await env.DB.exec("INSERT INTO businesses(org_id,slug,name,created_by,created_at,private,archived_at) VALUES ('default-room-org','general','General','default-room-member','now',1,'archived')");
  await applyDeploy(env.DB);
  expect(await env.DB.prepare("SELECT private,archived_at FROM businesses WHERE org_id='default-room-org' AND slug='general'").first())
    .toEqual({private:0,archived_at:null});
  expect(await env.DB.prepare("SELECT added_by FROM conversation_members WHERE org_id='default-room-org' AND channel='b:general' AND login='default-room-member'").first())
    .toEqual({added_by:'default-room-member'});
});

test("default Room policy assigns existing and future non-guest members across multiple Rooms", async () => {
  await applyDeploy(env.DB);
  for (const [id, role] of [["multi-default-a", "owner"], ["multi-default-b", "member"], ["multi-default-guest", "guest"]]) {
    await env.DB.prepare("INSERT OR REPLACE INTO users(github_id,login,created_at) VALUES (?1,?1,'now')").bind(id).run();
    await env.DB.prepare("INSERT OR REPLACE INTO memberships(org_id,user_github_id,role,created_at) VALUES ('multi-default-org',?1,?2,'now')").bind(id, role).run();
  }
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,created_at,is_default) VALUES ('multi-default-org','planning','Planning','now',1)").run();
  expect(await env.DB.prepare("SELECT login FROM conversation_members WHERE org_id='multi-default-org' AND channel='b:planning' ORDER BY login").all())
    .toMatchObject({results:[{login:"multi-default-a"},{login:"multi-default-b"}]});
  await env.DB.prepare("INSERT INTO users(github_id,login,created_at) VALUES ('multi-default-later','multi-default-later','now')").run();
  await env.DB.prepare("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES ('multi-default-org','multi-default-later','member','now')").run();
  expect(await env.DB.prepare("SELECT 1 FROM conversation_members WHERE org_id='multi-default-org' AND channel='b:planning' AND login='multi-default-later'").first()).toBeTruthy();
  await env.DB.prepare("UPDATE memberships SET role='member' WHERE org_id='multi-default-org' AND user_github_id='multi-default-guest'").run();
  expect(await env.DB.prepare("SELECT 1 FROM conversation_members WHERE org_id='multi-default-org' AND channel='b:planning' AND login='multi-default-guest'").first()).toBeTruthy();
  await env.DB.prepare("UPDATE memberships SET role='guest' WHERE org_id='multi-default-org' AND user_github_id='multi-default-later'").run();
  expect(await env.DB.prepare("SELECT 1 FROM conversation_members WHERE org_id='multi-default-org' AND channel='b:planning' AND login='multi-default-later'").first()).toBeNull();
});

test("a deploy recreates app annotation storage and its screen index", async () => {
  await applyDeploy(env.DB);
  await env.DB.exec("DROP TABLE hx_app_annotations");
  await applyDeploy(env.DB);
  await applyDeploy(env.DB);
  const table = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='hx_app_annotations'").first();
  const index = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_hx_app_annotations_screen'").first();
  expect(table).toBeTruthy();
  expect(index).toBeTruthy();
});

test("a deploy onto a database predating the auth columns still succeeds", async () => {
  // Production: users exists without email/password columns. schema.sql is a
  // no-op for the table, so anything depending on those columns has to come
  // after the ALTER, not before it.
  await env.DB.exec("DROP TABLE IF EXISTS users");
  await env.DB.exec(
    "CREATE TABLE users (github_id TEXT PRIMARY KEY, login TEXT NOT NULL, name TEXT, avatar_url TEXT, locale TEXT DEFAULT 'en', created_at TEXT NOT NULL)"
  );
  await applyDeploy(env.DB);
  const { results } = await env.DB.prepare("PRAGMA table_info(users)").all();
  expect(results.map((r) => r.name)).toContain("email");
  const idx = await env.DB
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_users_email'")
    .first();
  expect(idx).toBeTruthy();
});

test("a deploy onto a database predating the invite ref still succeeds", async () => {
  // The same shape as the users case above, and the reason this one exists:
  // the index for `ref` was written into schema.sql first, where it would have
  // been built against a column the deployed database does not have yet. D1
  // aborts a file at its first error, so that would have taken every statement
  // below it in schema.sql with it — while the deploy reported success.
  await env.DB.exec("DROP TABLE IF EXISTS invites");
  await env.DB.exec(
    "CREATE TABLE invites (code TEXT PRIMARY KEY, org_id TEXT NOT NULL, created_by TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at TEXT NOT NULL)"
  );
  await applyDeploy(env.DB);

  const { results } = await env.DB.prepare("PRAGMA table_info(invites)").all();
  const columns = results.map((r) => r.name);
  expect(columns).toContain("ref");
  expect(columns).toContain("max_uses");
  const idx = await env.DB
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_invites_ref'")
    .first();
  expect(idx).toBeTruthy();
});

test("thread paging indexes are created after upgrading a pre-thread messages table", async () => {
  await env.DB.exec("DROP TABLE channel_messages");
  await env.DB.exec(`CREATE TABLE channel_messages (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL, channel TEXT NOT NULL,
    author_login TEXT, kind TEXT NOT NULL DEFAULT 'message', body TEXT NOT NULL,
    card_id TEXT, created_at TEXT NOT NULL
  )`.replace(/\n/g, " "));
  await env.DB.exec("INSERT INTO channel_messages(id,org_id,channel,body,created_at) VALUES('legacy-root','legacy-org','b:general','Keep this message','2026-01-01')");
  await applyDeploy(env.DB);
  await applyDeploy(env.DB);
  expect(await env.DB.prepare("SELECT body,parent_id,deleted_at,content_version FROM channel_messages WHERE id='legacy-root'").first())
    .toEqual({body:'Keep this message',parent_id:null,deleted_at:null,content_version:0});
  const index = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_channel_thread_page'").first();
  expect(index.sql).toContain("WHERE deleted_at IS NULL");
  const plan = await env.DB.prepare("EXPLAIN QUERY PLAN SELECT id FROM channel_messages WHERE org_id='legacy-org' AND parent_id='legacy-root' AND deleted_at IS NULL ORDER BY created_at DESC,rowid DESC LIMIT 51").all();
  expect(plan.results.map(row => row.detail).join(' ')).toContain('idx_channel_thread_page');
});

test("adding webhook execution attribution preserves existing teammate runs", async () => {
  await env.DB.exec("DROP TABLE IF EXISTS ai_teammate_runs");
  await env.DB.exec("CREATE TABLE ai_teammate_runs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, provider TEXT NOT NULL, channel TEXT NOT NULL, thread_id TEXT NOT NULL, remote_id TEXT NOT NULL, remote_turn TEXT, status TEXT NOT NULL, cost_cents INTEGER NOT NULL DEFAULT 0, last_event_at TEXT, started_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, on_behalf_of TEXT)");
  await env.DB.exec("INSERT INTO ai_teammate_runs(id,org_id,provider,channel,thread_id,remote_id,status,cost_cents,created_at,updated_at) VALUES ('existing-run','existing-org','test','general','thread','remote','running',17,'before','before')");
  await applyDeploy(env.DB);
  await applyDeploy(env.DB);
  expect(await env.DB.prepare("SELECT status,cost_cents,room_hook_source FROM ai_teammate_runs WHERE id='existing-run'").first())
    .toEqual({ status: "running", cost_cents: 17, room_hook_source: null });
  const { results } = await env.DB.prepare("PRAGMA index_info(idx_teammate_runs_hook)").all();
  expect(results.map((row) => row.name)).toEqual(["org_id", "room_hook_source", "channel", "status"]);
});

test("schema.sql builds no index on a column migrations.sql adds", () => {
  // The order a deploy runs them in: an index here on a column an ALTER adds
  // there fails on every database older than the column, and D1 drops the
  // rest of schema.sql with it.
  const added = [...migrationsSql.matchAll(/^ALTER TABLE (\w+) ADD COLUMN (\w+)/gm)].map(([, table, column]) => ({ table, column }));
  const indexes = [...schemaSql.matchAll(/^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+) ON (\w+)\(([^)]*)\)(.*)$/gm)];
  const wrong = [];
  for (const [, name, table, cols, rest] of indexes) {
    for (const { table: t, column } of added) {
      if (t === table && new RegExp(`\\b${column}\\b`).test(cols + rest)) wrong.push(`${name} (${table}.${column})`);
    }
  }
  expect(wrong).toEqual([]);
});

test("schema replay succeeds before the memory owner column migration and backfills audit scope after ALTER", async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await env.DB.exec("DROP TRIGGER IF EXISTS hx_memory_review_audit_scope_insert");
  await env.DB.exec("DROP TRIGGER IF EXISTS hx_memory_review_audit_insert");
  await env.DB.exec("DROP TABLE hx_memory_review_audit_scope");
  await env.DB.exec("DROP TABLE hx_memory_scopes");
  await env.DB.exec("CREATE TABLE hx_memory_scopes (memory_id TEXT PRIMARY KEY REFERENCES hx_agent_memories(id) ON DELETE CASCADE, org_id TEXT NOT NULL, channel TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'context')");

  await env.DB.prepare("INSERT INTO hx_agent_memories (id,org_id,agent_id,text,source,created_by,created_at) VALUES ('legacy-memory','legacy-org','legacy-agent','Legacy','person','owner','2026-01-01')").run();
  await env.DB.prepare("INSERT INTO hx_memory_scopes (memory_id,org_id,channel,kind) VALUES ('legacy-memory','legacy-org','b:ops','context')").run();
  await env.DB.prepare("INSERT INTO hx_memory_review_history (id,memory_id,org_id,reviewed_version,verdict,evidence,reviewed_by,reviewed_at) VALUES ('legacy-review','legacy-memory','legacy-org',1,'keep','Retain safely','owner','2026-01-02')").run();

  await expect(applyDeploy(env.DB)).resolves.not.toThrow();
  const columns = await env.DB.prepare("PRAGMA table_info(hx_memory_scopes)").all();
  expect(columns.results.map(row => row.name)).toContain("user_github_id");
  expect(await env.DB.prepare("SELECT id,memory_id,agent_id,channel FROM hx_memory_review_audit WHERE id='legacy-review'").first())
    .toEqual({ id: "legacy-review", memory_id: "legacy-memory", agent_id: "legacy-agent", channel: "b:ops" });
  expect(await env.DB.prepare("SELECT memory_scope,channel,user_github_id FROM hx_memory_review_audit_scope WHERE audit_id='legacy-review'").first())
    .toEqual({ memory_scope: "conversation", channel: "b:ops", user_github_id: null });

  await env.DB.prepare("INSERT INTO hx_agent_memories (id,org_id,agent_id,text,source,created_by,created_at) VALUES ('new-person-memory','legacy-org','legacy-agent','Private','person','person-1','2026-01-03')").run();
  await env.DB.prepare("INSERT INTO hx_memory_scopes (memory_id,org_id,channel,kind,user_github_id) VALUES ('new-person-memory','legacy-org','','preference','person-1')").run();
  await env.DB.prepare("INSERT INTO hx_memory_review_history (id,memory_id,org_id,reviewed_version,verdict,evidence,reviewed_by,reviewed_at) VALUES ('new-person-review','new-person-memory','legacy-org',1,'keep','Owner-only history','person-1','2026-01-04')").run();
  expect(await env.DB.prepare("SELECT memory_scope,channel,user_github_id FROM hx_memory_review_audit_scope WHERE audit_id='new-person-review'").first())
    .toEqual({ memory_scope: "person", channel: "", user_github_id: "person-1" });
});

test("replaying the deploy is safe", async () => {
  // It runs on every push, so a second pass must not throw.
  await applyDeploy(env.DB);
  await expect(applyDeploy(env.DB)).resolves.not.toThrow();
});

test("the email index is a real constraint, not just a name", async () => {
  await applyDeploy(env.DB);
  const { upsertUser } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "e1", login: "e1", name: "E1", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "e2", login: "e2", name: "E2", avatarUrl: null, locale: "en" });
  await env.DB.prepare("UPDATE users SET email = ?1 WHERE github_id = ?2").bind("dup@x.com", "e1").run();
  await expect(
    env.DB.prepare("UPDATE users SET email = ?1 WHERE github_id = ?2").bind("dup@x.com", "e2").run()
  ).rejects.toThrow();
});

test("every statement in migrations.sql is one the deploy will actually run", () => {
  // The runner selects statements by line, so an indented or
  // line-wrapped statement is not skipped loudly — it is skipped silently, and
  // everything depending on it is simply absent. Compare every non-comment
  // line with the exact selected input. A trigger body (or atomic backfill on
  // the CREATE line) legitimately contains multiple semicolons, so terminator
  // counting is not statement counting. applyDeploy above checks real SQL.
  const withoutComments = migrationsSql.replace(/\/\*[\s\S]*?\*\//g, "");
  const lines = withoutComments.split("\n").filter(line => line.trim() && !/^\s*--/.test(line));
  expect(lines.every(line => DEPLOY_STATEMENT.test(line))).toBe(true);
  expect(deployStatements(migrationsSql)).toEqual(lines.map(line => line.trim()));
  expect(lines.every(line => line.trimEnd().endsWith(";"))).toBe(true);
});

test("the dictation preferences migration is a single executable deploy statement", async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const statement = deployStatements(migrationsSql).find(line => line.startsWith("CREATE TABLE IF NOT EXISTS hx_user_dictation_accounts "));
  expect(statement).toBeTruthy();
  await env.DB.exec(statement);
  const { results } = await env.DB.prepare("PRAGMA table_info(hx_user_dictation_accounts)").all();
  expect(results.map(column => column.name)).toEqual(["user_id", "vocabulary", "corrections", "voice_shortcut", "revision", "updated_at"]);
});

test("upgrades an existing private dictation account with the default voice shortcut", async () => {
  await env.DB.exec("DROP TABLE hx_user_dictation_accounts");
  await env.DB.exec("CREATE TABLE hx_user_dictation_accounts (user_id TEXT PRIMARY KEY,vocabulary TEXT NOT NULL DEFAULT '[]',corrections TEXT NOT NULL DEFAULT '[]',revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL)");
  const statement = deployStatements(migrationsSql).find(line => line.startsWith("ALTER TABLE hx_user_dictation_accounts ADD COLUMN voice_shortcut "));
  expect(statement).toBeTruthy();
  await env.DB.exec(statement);
  const { results } = await env.DB.prepare("PRAGMA table_info(hx_user_dictation_accounts)").all();
  expect(results.map(column => column.name)).toContain("voice_shortcut");
  await env.DB.exec("INSERT INTO users(github_id,login,created_at) VALUES ('dictation-upgrade','upgrade','2026-11-01')");
  await env.DB.exec("INSERT INTO hx_user_dictation_accounts(user_id,vocabulary,corrections,revision,updated_at) VALUES ('dictation-upgrade','[]','[]',2,'2026-11-02')");
  const { readDictationVocabulary } = await import("../src/harness/dictationVocabulary.js");
  expect(await readDictationVocabulary(env.DB, "dictation-upgrade")).toMatchObject({ shortcut: "Alt+Shift+V", revision: 2 });
});

test("dictation migration merges workspace-local dictionaries into private account preferences", async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await env.DB.exec("CREATE TABLE hx_user_dictation_preferences (org_id TEXT NOT NULL,user_id TEXT NOT NULL,vocabulary TEXT NOT NULL DEFAULT '[]',corrections TEXT NOT NULL DEFAULT '[]',revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL,PRIMARY KEY(org_id,user_id))");
  await env.DB.exec("INSERT INTO users(github_id,login,created_at) VALUES ('dictation-mika','mika','2026-11-01'),('dictation-toru','toru','2026-11-01')");
  await env.DB.exec("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES ('dictation-org-a','dictation-mika','member','2026-11-01'),('dictation-org-b','dictation-mika','member','2026-11-01'),('dictation-org-a','dictation-toru','member','2026-11-01')");
  await env.DB.prepare("INSERT INTO hx_user_dictation_preferences(org_id,user_id,vocabulary,corrections,revision,updated_at) VALUES (?1,?2,?3,?4,?5,?6)")
    .bind("dictation-org-a", "dictation-mika", JSON.stringify(["Honmaru", "Tokyo"]), JSON.stringify([{ from: "honmaru", to: "Honmaru" }]), 2, "2026-11-02").run();
  await env.DB.prepare("INSERT INTO hx_user_dictation_preferences(org_id,user_id,vocabulary,corrections,revision,updated_at) VALUES (?1,?2,?3,?4,?5,?6)")
    .bind("dictation-org-b", "dictation-mika", JSON.stringify(["Tokyo", "Product Ops"]), JSON.stringify([{ from: "honmaru", to: "HONMARU" }, { from: "HQ", to: "Headquarters" }]), 4, "2026-11-03").run();
  await env.DB.prepare("INSERT INTO hx_user_dictation_preferences(org_id,user_id,vocabulary,corrections,revision,updated_at) VALUES (?1,?2,?3,?4,?5,?6)")
    .bind("dictation-org-a", "dictation-toru", JSON.stringify(["Toru private term"]), "[]", 1, "2026-11-03").run();

  await expect(applyDeploy(env.DB)).resolves.not.toThrow();
  const { readDictationVocabulary } = await import("../src/harness/dictationVocabulary.js");
  expect(await readDictationVocabulary(env.DB, "dictation-mika")).toEqual({
    vocabulary: ["Product Ops", "Tokyo", "Honmaru"],
    corrections: [{ from: "HQ", to: "Headquarters" }, { from: "honmaru", to: "HONMARU" }],
    shortcut: "Alt+Shift+V",
    revision: 4,
  });
  expect(await readDictationVocabulary(env.DB, "dictation-toru")).toMatchObject({ vocabulary: ["Toru private term"] });
  expect(await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='hx_user_dictation_preferences'").first()).toBeNull();
  await expect(applyDeploy(env.DB)).resolves.not.toThrow();
  expect(await readDictationVocabulary(env.DB, "dictation-mika")).toMatchObject({ vocabulary: ["Product Ops", "Tokyo", "Honmaru"] });
});

test("an existing complimentary grant survives adding provider synchronization columns", async () => {
  await env.DB.exec("DROP TABLE IF EXISTS complimentary_access");
  await env.DB.exec("CREATE TABLE complimentary_access (user_github_id TEXT PRIMARY KEY, granted_at TEXT NOT NULL)");
  await env.DB.prepare("INSERT INTO complimentary_access VALUES (?1, ?2)")
    .bind("existing-account", "2026-09-22T00:00:00Z").run();
  await applyDeploy(env.DB);
  expect(await env.DB.prepare("SELECT * FROM complimentary_access WHERE user_github_id = ?1")
    .bind("existing-account").first()).toMatchObject({
      granted_at: "2026-09-22T00:00:00Z", rc_synced_at: null, rc_attempted_at: null,
      rc_operation_until: 0, deletion_requested_at: null,
    });
});

test('signed webhook replay columns and uniqueness migrate an existing held-event table safely', async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, ' '));
  await env.DB.prepare(`INSERT INTO hx_workflows(id,org_id,name,enabled,trigger,steps,created_by,created_at,updated_at)
    VALUES('legacy-webhook','legacy-org','Existing sender',1,'{"type":"webhook"}','[]','owner','before','before')`).run();
  await env.DB.exec('DROP TABLE hx_workflow_held_events');
  await env.DB.exec('CREATE TABLE hx_workflow_held_events (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, workflow_id TEXT NOT NULL, input TEXT NOT NULL, received_at TEXT NOT NULL, expires_at TEXT NOT NULL, run_id TEXT)');
  await applyDeploy(env.DB);
  await applyDeploy(env.DB);
  const { results } = await env.DB.prepare('PRAGMA table_info(hx_workflow_held_events)').all();
  expect(results.map(row => row.name)).toEqual(expect.arrayContaining(['webhook_event_id', 'payload_hash']));
  const index = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_hx_held_webhook_event'").first();
  expect(index.sql).toContain('UNIQUE INDEX');
  expect(index.sql).toContain('WHERE webhook_event_id IS NOT NULL');
  expect(await env.DB.prepare("SELECT webhook_signature_required FROM hx_workflows WHERE id='legacy-webhook'").first())
    .toEqual({ webhook_signature_required: 0 });
  const receipts = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='hx_workflow_webhook_receipts'").first();
  expect(receipts).toBeTruthy();
});

test('adding skill ownership preserves legacy creator attribution and content',async()=>{
  await env.DB.exec('DROP TABLE IF EXISTS hx_skills');
  await env.DB.exec("CREATE TABLE hx_skills (id TEXT PRIMARY KEY,org_id TEXT NOT NULL,name TEXT NOT NULL,description TEXT,body TEXT NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,metadata TEXT NOT NULL DEFAULT '{}')");
  await env.DB.prepare("INSERT INTO hx_skills(id,org_id,name,body,created_by,created_at,updated_at) VALUES ('legacy-skill','legacy-team','Legacy method','Keep this method','original','before','before')").run();
  await applyDeploy(env.DB);
  await applyDeploy(env.DB);
  expect(await env.DB.prepare("SELECT body,created_by,owner_id,COALESCE(owner_id,created_by) AS effective_owner FROM hx_skills WHERE id='legacy-skill'").first())
    .toEqual({body:'Keep this method',created_by:'original',owner_id:null,effective_owner:'original'});
});

test('follow-up origin migration preserves existing standalone reservations',async()=>{
 await env.DB.exec('DROP TABLE IF EXISTS hx_followups');
 await env.DB.exec("CREATE TABLE hx_followups (id TEXT PRIMARY KEY,org_id TEXT NOT NULL,channel TEXT NOT NULL,thread_id TEXT,agent_id TEXT,instruction TEXT NOT NULL,due_at TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'scheduled',created_by TEXT NOT NULL,created_at TEXT NOT NULL,done_at TEXT,result TEXT)");
 await env.DB.exec("INSERT INTO hx_followups(id,org_id,channel,instruction,due_at,created_by,created_at) VALUES ('existing','org','b:ops','Keep this reminder','2099-01-01','user','2026-01-01')");
 await applyDeploy(env.DB);
 expect(await env.DB.prepare('SELECT instruction,status,origin_workflow_id,origin_release_id,source_app_id,source_entity_id,source_table_id,source_authority_version FROM hx_followups WHERE id=?1').bind('existing').first()).toEqual({instruction:'Keep this reminder',status:'scheduled',origin_workflow_id:null,origin_release_id:null,source_app_id:null,source_entity_id:null,source_table_id:null,source_authority_version:0});
 await applyDeploy(env.DB);
 expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_followups WHERE id=?1').bind('existing').first()).n).toBe(1);
});

test('deploy replay installs MCP tables and retains cancelled schedule authority', async () => {
  await applyDeploy(env.DB);
  await applyDeploy(env.DB);
  for (const name of ['mcp_oauth_clients', 'mcp_oauth_requests', 'mcp_oauth_grants', 'mcp_oauth_codes', 'mcp_oauth_tokens', 'mcp_content_mutations', 'mcp_file_uploads', 'hx_mcp_workspace_file_uploads', 'mcp_scheduled_authority', 'mcp_conversation_requests']) {
    expect(await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?1").bind(name).first()).toEqual({ name });
  }
  expect((await env.DB.prepare('PRAGMA foreign_key_list(mcp_scheduled_authority)').all()).results).toEqual([]);
  expect(await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='mcp_oauth_tokens_expiry'").first()).not.toBeNull();
});


test("a deploy creates workspace Agent source grants from a single migration statement", async () => {
  await applyDeploy(env.DB);
  const table = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='hx_agent_workspace_source_grants'").first();
  expect(table).toEqual({ name: "hx_agent_workspace_source_grants" });
  expect(deployStatements(migrationsSql).some(sql => sql.includes("CREATE TABLE IF NOT EXISTS hx_agent_workspace_source_grants"))).toBe(true);
});

test('a deploy creates Workflow-scoped Remote MCP tool grants with generation fencing', async () => {
  await applyDeploy(env.DB);
  const { results = [] } = await env.DB.prepare("PRAGMA table_info('hx_workflow_remote_mcp_tool_grants')").all();
  expect(results.map(row => row.name)).toEqual(['org_id','workflow_id','server_id','tool_name','granted_by','generation','created_at']);
  const statements = deployStatements(migrationsSql).filter(line => line.includes('hx_workflow_remote_mcp_tool_grants'));
  expect(statements).toHaveLength(2);
  expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS hx_workflow_remote_mcp_tool_grants /);
  expect(statements[1]).toMatch(/^CREATE INDEX IF NOT EXISTS hx_workflow_remote_mcp_tool_grants_lookup /);
});

test("fixture batches keep triggers intact and execute statements in order across the size limit", async () => {
  const batches = sqlBatches([
    "CREATE TABLE batch_test(value TEXT);",
    "CREATE TRIGGER fill_test AFTER INSERT ON batch_test BEGIN UPDATE batch_test SET value='a;b'; END;",
    `INSERT INTO batch_test VALUES ('${"x".repeat(47_900)}');`,
    "UPDATE batch_test SET value = value || '!'",
  ]);
  expect(batches).toHaveLength(2);
  for (const batch of batches) {
    expect(batch.length).toBeLessThanOrEqual(48_000);
    await env.DB.exec(batch);
  }
  expect(await env.DB.prepare("SELECT value FROM batch_test").first("value")).toBe("a;b!");
});
