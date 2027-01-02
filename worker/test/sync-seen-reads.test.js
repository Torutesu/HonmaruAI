import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, test } from "vitest";
import { gmail } from "../src/connectors/gmail.js";
import { markIngested } from "../src/db.js";
import { syncConnector } from "../src/sync.js";
import { fetchMock } from "./helpers/fetch-mock.js";

const githubId = "700";
const orgId = "example/workspace";
const sync = (DB) => syncConnector(gmail, {
  env: { DB }, session: { github_id: githubId }, orgId,
});
const mail = (messages) => fetchMock.get("https://backend.composio.dev")
  .intercept({ path: "/api/v3/tools/execute/GMAIL_FETCH_EMAILS", method: "POST" })
  .reply(200, { data: { messages } });
const seed = (externalId, scope) => markIngested(env.DB, {
  connector: gmail.id, externalId, githubId, orgId, ...scope,
});

beforeEach(() => fetchMock.activate());
afterEach(() => fetchMock.assertNoPendingInterceptors());

test("repeat Gmail sync uses bounded batches with no separate config or seen reads", async () => {
  const messages = Array.from({ length: 110 }, (_, i) => ({ id: `seen-${i}` }));
  await Promise.all(messages.map(({ id }) => seed(id)));
  mail(messages);
  const reads = [];
  const DB = {
    prepare(sql) {
      const stmt = env.DB.prepare(sql);
      return {
        bind(...args) {
          const bound = stmt.bind(...args);
          return {
            bound,
            first() {
              reads.push("first");
              return bound.first();
            },
          };
        },
      };
    },
    batch(statements) {
      reads.push(statements.length);
      return env.DB.batch(statements.map(({ bound }) => bound));
    },
  };

  expect(await sync(DB)).toEqual({ connector: "gmail", scanned: 110, created: 0 });
  expect(reads).toEqual([50, 50, 10]);
});

test("mixed mail keeps account scope and source order, including a marker written before claim", async () => {
  await seed("seen", { orgId: "example/other-workspace" });
  await seed("new-z", { githubId: "701" });
  await seed("new-a", { connector: "slack" });
  mail([{ id: "seen" }, {}, { id: "new-z" }, { id: "raced" }, { id: "new-a" }, { id: "new-z" }]);

  const claims = [];
  const ingestions = [];
  const DB = {
    prepare(sql) {
      const stmt = env.DB.prepare(sql);
      if (!sql.startsWith("INSERT INTO ingested_items")) return stmt;
      return {
        bind(...args) {
          const [connector, id] = args;
          const bound = stmt.bind(...args);
          return {
            async run() {
              (connector === "claim:gmail" ? claims : ingestions).push(id);
              if (connector === "claim:gmail" && id === "raced") await seed(id);
              return bound.run();
            },
          };
        },
      };
    },
    batch: env.DB.batch.bind(env.DB),
  };

  expect(await sync(DB)).toEqual({ connector: "gmail", scanned: 6, created: 0 });
  expect(claims).toEqual(["new-z", "raced", "new-a"]);
  expect(ingestions).toEqual(["new-z", "new-a"]);
  const { results } = await env.DB.prepare(
    "SELECT connector, external_id FROM ingested_items WHERE user_github_id = ?1 AND org_id = ?2 ORDER BY connector, external_id"
  ).bind(githubId, orgId).all();
  expect(results).toEqual([
    { connector: "gmail", external_id: "new-a" },
    { connector: "gmail", external_id: "new-z" },
    { connector: "gmail", external_id: "raced" },
    { connector: "slack", external_id: "new-a" },
  ]);
});

test("a seen lookup outage leaves new mail untouched", async () => {
  mail([{ id: "new" }]);
  const writes = [];
  let singleReads = 0;
  const DB = {
    prepare(sql) {
      if (sql.startsWith("INSERT INTO ingested_items")) writes.push(sql);
      if (sql.startsWith("SELECT 1 AS ok FROM ingested_items")) {
        return {
          bind() {
            return {
              async first() {
                singleReads++;
                throw new Error("D1 unavailable");
              },
            };
          },
        };
      }
      return env.DB.prepare(sql);
    },
    async batch() { throw new Error("D1 unavailable"); },
  };

  await expect(sync(DB)).rejects.toThrow("D1 unavailable");
  expect(singleReads).toBe(1);
  expect(writes).toEqual([]);
  expect(await env.DB.prepare("SELECT 1 FROM ingested_items LIMIT 1").first()).toBeNull();
});

test("a rejected D1 batch preserves progress up to the first unreadable item", async () => {
  const messages = [{ id: "first" }, { id: "unreadable" }, { id: "last" }];
  mail(messages);
  const DB = {
    prepare(sql) {
      const stmt = env.DB.prepare(sql);
      if (!sql.startsWith("SELECT 1 AS ok FROM ingested_items")) return stmt;
      return {
        bind(...args) {
          if (args[1] !== "unreadable") return stmt.bind(...args);
          return env.DB.prepare("SELECT missing_column FROM ingested_items");
        },
      };
    },
    batch: env.DB.batch.bind(env.DB),
  };
  const storedIds = async () => {
    const { results } = await env.DB.prepare("SELECT external_id FROM ingested_items ORDER BY rowid").all();
    return results.map(({ external_id }) => external_id);
  };

  await expect(sync(DB)).rejects.toThrow("no such column: missing_column");
  expect(await storedIds()).toEqual(["first"]);

  mail(messages);
  expect(await sync(env.DB)).toMatchObject({ scanned: 3, created: 0 });
  expect(await storedIds()).toEqual(["first", "unreadable", "last"]);
});

test("an incomplete, unsuccessful, or malformed batch falls back to individual reads", async () => {
  const messages = [{ id: "seen-a" }, { id: "seen-b" }];
  await Promise.all(messages.map(({ id }) => seed(id)));
  const seen = { success: true, results: [{ ok: 1 }] };
  for (const batchResult of [
    [seen],
    [seen, { ...seen, success: false }],
    [seen, { ...seen, results: [{}] }],
  ]) {
    mail(messages);
    const prepared = [];
    const DB = {
      prepare(sql) {
        prepared.push(sql);
        return env.DB.prepare(sql);
      },
      async batch() { return batchResult; },
    };

    expect(await sync(DB)).toMatchObject({ scanned: 2, created: 0 });
    expect(prepared).toHaveLength(3);
    expect(prepared.every((sql) => sql.startsWith("SELECT 1 AS ok FROM ingested_items"))).toBe(true);
  }
});
