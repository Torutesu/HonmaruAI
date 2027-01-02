import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { liveChannelReaders } from "../src/access.js";

test("live audience looks up online users before workspace memberships", async () => {
  let plan;
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async all() {
              ({ results: plan } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...args).all());
              return env.DB.prepare(sql).bind(...args).all();
            },
          };
        },
      };
    },
  };

  await liveChannelReaders(db, "workspace", "b:general", ["online"]);
  // Assert the outer loop without depending on SQLite's index names or IDs.
  expect(plan[0].detail).toMatch(/^SCAN candidate VIRTUAL TABLE/);
});

test("live audience preserves current access and candidate duplicates", async () => {
  const db = env.DB;
  await db.batch([
    db.prepare(`INSERT INTO users (github_id, login, created_at) VALUES
      ('1', 'member', 'now'), ('2', 'invited', 'now'), ('3', 'guest', 'now'),
      ('4', 'former', 'now'), ('5', 'offline', 'now')`),
    db.prepare(`INSERT INTO memberships (org_id, user_github_id, role, created_at) VALUES
      ('workspace', '1', 'member', 'now'), ('workspace', '2', 'guest', 'now'),
      ('workspace', '3', ' GuEsT ', 'now'), ('other', '4', 'member', 'now'),
      ('workspace', '5', 'member', 'now')`),
    db.prepare(`INSERT INTO businesses (org_id, slug, name, created_at, private, archived_at) VALUES
      ('workspace', 'public', 'Public', 'now', 0, NULL),
      ('workspace', 'private', 'Private', 'now', 1, NULL),
      ('workspace', 'archived', 'Archived', 'now', 0, 'now')`),
    db.prepare(`INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES
      ('workspace', 'b:public', 'invited', 'now'),
      ('workspace', 'b:private', 'invited', 'now'),
      ('workspace', 'b:private', 'former', 'now'),
      ('other', 'b:private', 'member', 'now'),
      ('workspace', 'b:archived', 'invited', 'now'),
      ('workspace', 'b:deleted', 'invited', 'now'),
      ('workspace', 'g:0123456789abcdef', 'invited', 'now')`),
    db.prepare(`INSERT INTO hx_room_access (org_id, channel, version, deleted_at)
      VALUES ('workspace', 'b:deleted', 1, 'now')`),
  ]);

  const candidates = ["member", "invited", "guest", "former", "missing", "member"];
  const readers = async (key) => (await liveChannelReaders(db, "workspace", key, candidates)).sort();
  expect(await readers("b:public")).toEqual(["invited", "member", "member"]);
  expect(await readers("b:virtual")).toEqual(["member", "member"]);
  expect(await readers("b:private")).toEqual(["invited"]);
  expect(await readers("b:archived")).toEqual([]);
  expect(await readers("b:deleted")).toEqual([]);
  expect(await readers("g:0123456789abcdef")).toEqual(["invited"]);
  expect(await readers("dm:invited|former")).toEqual(["invited"]);
  expect(await readers("ag:assistant|invited")).toEqual(["invited"]);
  expect(await readers("unknown")).toEqual([]);
});

test("live audience propagates a failed permissions read", async () => {
  const db = {
    prepare() {
      return {
        bind() {
          return {
            async all() { throw new Error("permissions read failed"); },
          };
        },
      };
    },
  };

  await expect(liveChannelReaders(db, "workspace", "b:public", ["member"]))
    .rejects.toThrow("permissions read failed");
});
