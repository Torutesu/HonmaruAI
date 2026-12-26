import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { groupFor, membersOf } from "../src/access.js";

const orgId = "group-lookup";
const logins = ["caller", "second", "third"];
const args = { orgId, logins, createdBy: "caller" };
const insertMember = "INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, ?2, ?3, 't')";

async function seed(key, members, org = orgId) {
  await env.DB.batch(members.map(login => env.DB.prepare(insertMember).bind(org, key, login)));
}

function observeLookup(beforeRead = async () => {}) {
  const reads = [];
  const writes = [];
  const db = {
    prepare(sql) {
      if (!sql.trimStart().startsWith("SELECT")) return env.DB.prepare(sql);
      return { bind(...values) {
        const statement = env.DB.prepare(sql).bind(...values);
        return {
          async all() {
            await beforeRead();
            const result = await statement.all();
            reads.push(result.results.length);
            return result;
          },
          async first(column) {
            await beforeRead();
            const row = await statement.first(column);
            reads.push(row === null ? 0 : 1);
            return row;
          },
        };
      } };
    },
    batch(statements) {
      writes.push(statements.length);
      return env.DB.batch(statements);
    },
  };
  return { db, reads, writes };
}

test("returns one row in one read even when the exact group is last in a large list", async () => {
  await env.DB.exec(`WITH RECURSIVE groups(n) AS (
    VALUES (1) UNION ALL SELECT n + 1 FROM groups WHERE n < 2000
  ), people(login) AS (VALUES ('caller'), ('second'), ('different'))
  INSERT INTO conversation_members (org_id, channel, login, added_at)
  SELECT 'group-lookup', printf('g:%016x', n), login, 't' FROM groups CROSS JOIN people;`.replace(/\n/g, " "));
  const key = "g:ffffffffffffffff";
  await seed(key, logins);
  const { db, reads, writes } = observeLookup();
  expect(await groupFor(db, args)).toBe(key);
  expect(reads).toHaveLength(1);
  expect(reads[0]).toBe(1);
  expect(writes).toEqual([]);
});

test("duplicate groups keep the existing candidate scan order", async () => {
  const keys = ["g:ffffffffffffffff", "g:aaaaaaaaaaaaaaaa"];
  for (const key of keys) {
    await seed(key, logins);
    await seed(key, ["extra"], "another-org");
  }
  const { results: [first] } = await env.DB.prepare(
    "SELECT channel FROM conversation_members WHERE org_id = ?1 AND channel LIKE 'g:%' AND login = ?2"
  ).bind(orgId, args.createdBy).all();
  const { db, reads, writes } = observeLookup();
  expect(await groupFor(db, { ...args, logins: ["third", "caller", "second", "second"] })).toBe(first.channel);
  expect(reads).toEqual([1]);
  expect(writes).toEqual([]);
});

test("a miss creates the requested group without reusing partial, larger, non-group, or foreign matches", async () => {
  await seed("g:0000000000000001", ["caller", "second"]);
  await seed("g:0000000000000001", ["third"], "another-org");
  await seed("g:0000000000000002", [...logins, "extra"]);
  await seed("g:0000000000000003", ["caller", "second", "Third"]);
  await seed("g:0000000000000004", logins, "another-org");
  await seed("b:private", logins);
  const { db, reads, writes } = observeLookup();
  const key = await groupFor(db, args);
  expect(key).toMatch(/^g:[a-f0-9]{16}$/);
  expect(await membersOf(env.DB, orgId, key)).toEqual(logins);
  expect(reads).toEqual([0]);
  expect(writes).toEqual([3]);
});

test("a pending lookup does not write, and a dropped lookup propagates the error", async () => {
  let dropRead;
  const { db, writes } = observeLookup(() => new Promise((_, reject) => { dropRead = reject; }));
  const lookup = groupFor(db, args);
  expect(writes).toEqual([]);
  dropRead(new Error("D1 read dropped"));
  await expect(lookup).rejects.toThrow("D1 read dropped");
  expect(writes).toEqual([]);
});
