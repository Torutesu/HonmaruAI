import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { searchMessages, VISIBLE } from "../src/channels.js";

const org = "search-visibility";
const otherOrg = "search-visibility-other";
const login = "reader";
const at = "2026-12-01T12:00:00.000Z";

test("visibility builds one workspace private-room list and preserves SQLite channel matching", async () => {
  const db = env.DB;
  await db.prepare(`INSERT INTO businesses (org_id, slug, name, created_at, private, archived_at)
    VALUES (?1, 'café', 'Café', ?3, 1, ?3),
      (?1, 'prefix' || char(0) || 'tail', 'NUL', ?3, 1, NULL),
      (?1, x'626C6F62', 'Blob', ?3, 1, NULL),
      (?1, x'FF', 'Invalid UTF-8', ?3, 1, NULL),
      (?1, '', 'Empty', ?3, 1, NULL),
      (?2, 'other', 'Elsewhere', ?3, 1, NULL)`).bind(org, otherOrg, at).run();

  const sql = `WITH candidates(id, channel) AS (VALUES
    ('archived-private', 'b:café'), ('different-case', 'b:CAFÉ'),
    ('nul-exact', 'b:prefix' || char(0) || 'tail'),
    ('nul-other', 'b:prefix' || char(0) || 'else'), ('prefix-only', 'b:prefix'),
    ('blob-slug', 'b:blob'), ('blob-channel', x'623A626C6F62'),
    ('invalid-utf8', CAST(x'623AFF' AS TEXT)), ('replacement-char', 'b:�'),
    ('empty-slug', 'b:'), ('missing-room', 'b:other'),
    ('null', NULL), ('malformed', 'b-orphan'))
    SELECT id FROM candidates m WHERE ${VISIBLE} ORDER BY id`;
  const { results } = await db.prepare(sql).bind(org, login).all();
  // SQLite builds differ on whether LIKE accepts a BLOB. Even on builds that
  // accept one, the BLOB channel does not equal the concatenated text key.
  const { matchesBlob } = await db.prepare("SELECT x'623A626C6F62' LIKE 'b:%' AS matchesBlob").first();
  expect(results.map(({ id }) => id)).toEqual([
    ...(matchesBlob ? ["blob-channel"] : []),
    "different-case", "missing-room", "nul-other", "prefix-only", "replacement-char",
  ]);

  const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(org, login).all();
  const roomRead = plan.results.find(row => /\b(?:SEARCH|SCAN) b\b/.test(row.detail));
  expect(roomRead).toBeDefined();
  expect(plan.results.find(row => row.id === roomRead.parent)?.detail).toMatch(/^LIST SUBQUERY/);
});

test("search filters private rooms before pagination and rechecks changed access", async () => {
  const db = env.DB;
  await db.batch([
    db.prepare("INSERT INTO users (github_id, login, name, created_at) VALUES (?1, ?1, ?1, ?2)").bind(login, at),
    db.prepare("INSERT INTO memberships (org_id, user_github_id, role, created_at) VALUES (?1, ?2, 'new-role', ?3)").bind(org, login, at),
    db.prepare("INSERT INTO businesses (org_id, slug, name, created_at, private) VALUES (?1, 'private', 'Private', ?2, 1)").bind(org, at),
    db.prepare(`INSERT INTO channel_messages (id, org_id, channel, body, created_at) VALUES
      ('older', ?1, 'b:virtual', 'needle', ?3),
      ('newer', ?1, 'b:public', 'needle', ?3),
      ('private', ?1, 'b:private', 'needle', ?3),
      ('foreign', ?2, 'b:public', 'needle', ?3)`).bind(org, otherOrg, at),
  ]);
  const search = (connection = db, cursor = null) =>
    searchMessages(connection, org, login, [], "needle", { paged: true, limit: 1, cursor });
  const first = await search();
  expect(first.messages.map(row => row.id)).toEqual(["newer"]);
  expect(first.nextCursor).not.toBeNull();
  expect((await search(db, first.nextCursor)).messages.map(row => row.id)).toEqual(["older"]);

  const join = db.prepare("INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, 'b:private', ?2, ?3)").bind(org, login, at);
  const leave = db.prepare("DELETE FROM conversation_members WHERE org_id = ?1 AND channel = 'b:private' AND login = ?2").bind(org, login);
  const guest = db.prepare("UPDATE memberships SET role = 'GuEsT' WHERE org_id = ?1 AND user_github_id = ?2").bind(org, login);

  // The SQL results can arrive after access changes. Run the mutation after
  // the first read, before handing those results back to searchMessages.
  const afterCandidateRead = (action) => ({
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!sql.includes("AS mcp_rowid")) return statement;
      return { bind: (...args) => ({ all: async () => {
        const result = await statement.bind(...args).all();
        await action();
        return result;
      } }) };
    },
  });
  await join.run();
  expect((await search(afterCandidateRead(() => leave.run()))).messages).toEqual([]);
  expect((await search(afterCandidateRead(() => guest.run()))).messages).toEqual([]);
  expect((await search()).messages).toEqual([]);
  await join.run();
  expect((await search()).messages.map(row => row.id)).toEqual(["private"]);

  await expect(search(afterCandidateRead(() => { throw new Error("candidate read dropped"); })))
    .rejects.toThrow("candidate read dropped");
  await expect(search({ prepare(sql) {
    if (sql.startsWith("SELECT slug, private FROM businesses")) throw new Error("room access read denied");
    return db.prepare(sql);
  } })).rejects.toThrow("room access read denied");
});
