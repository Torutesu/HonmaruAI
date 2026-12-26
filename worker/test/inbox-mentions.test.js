import { env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { activityFeed, threadsFor } from "../src/channels.js";

const orgId = "inbox-mentions";
const login = "viewer";
const viewer = { login, name: "佐藤 健二", aliases: ["night-shift"], groups: ["Support"] };

async function seedThreads(examples) {
  const now = Date.now() - 60_000;
  const insert = env.DB.prepare(
    "INSERT INTO channel_messages (id,org_id,channel,author_login,body,created_at,parent_id) VALUES (?1,?2,?3,'writer',?4,?5,?6)",
  );
  await env.DB.batch(examples.flatMap(([id, body, channel = "b:room"], i) => [
    insert.bind(id, orgId, channel, "Thread starter", new Date(now + i * 1000).toISOString(), null),
    insert.bind(`reply-${id}`, orgId, channel, body, new Date(now + i * 1000 + 1).toISOString(), id),
  ]));
}

test.each([
  ["Activity", activityFeed, { items: [], lastRead: "" }],
  ["Threads", threadsFor, []],
])("%s skips unrelated member names when a mention can't reach the viewer", async (_label, read, expected) => {
  await seedThreads([["miss", "Ask @other"], ["plain", "A regular message"]]);
  const readName = vi.fn(() => "Other");
  const other = { login: "other", get name() { return readName(); } };

  expect(await read(env.DB, orgId, login, [other, viewer])).toEqual(expected);
  expect(readName).not.toHaveBeenCalled();
});

test.each([
  ["Activity", async (members) => (await activityFeed(env.DB, orgId, login, members)).items.map(({ message }) => message.id), "reply-"],
  ["Threads", async (members) => (await threadsFor(env.DB, orgId, login, members)).map(({ parent }) => parent.id), ""],
])("%s resolves a repeated mention token once across different messages", async (_label, readIds, prefix) => {
  await seedThreads([["first", "Please ask @night-shift"], ["second", "For @night-shift tomorrow"]]);
  const readGroups = vi.fn(() => []);
  const other = { login: "other", get groups() { return readGroups(); } };

  expect(await readIds([other, viewer])).toEqual([`${prefix}second`, `${prefix}first`]);
  expect(readGroups).toHaveBeenCalledTimes(1);
});

test("inbox mentions preserve collisions, group and alias matching, Room broadcasts and access", async () => {
  await env.DB.prepare(
    "INSERT INTO businesses (org_id,slug,name,created_at,private) VALUES (?1,'private','Private',?2,1)",
  ).bind(orgId, new Date().toISOString()).run();
  await seedThreads([
    ["name", "確認して＠佐藤健二"],
    ["collision", "@佐藤"],
    ["repeated-collision", "Please ask @佐藤 today"],
    ["alias", "@NIGHT-SHIFT"],
    ["group", "@Support"],
    ["mixed", "Ask @佐藤 and @night-shift"],
    ["channel", "確認して＠ｃｈａｎｎｅｌへ"],
    ["room-in-dm", "確認して＠ｒｏｏｍへ", "dm:viewer|writer"],
    ["room", "確認して＠ｒｏｏｍへ"],
    ["here", "確認して＠ｈｅｒｅへ"],
    ["hidden", "@night-shift @room @channel", "b:private"],
  ]);
  const other = { login: "other", name: "佐藤 美香" };
  const writer = { login: "writer", ref: "writer-ref" };
  const members = [other, viewer, writer];
  const activityIds = async (roster) => (await activityFeed(env.DB, orgId, login, roster)).items
    .map(({ message, type }) => [message.id, type]);
  const threadIds = async (roster) => (await threadsFor(env.DB, orgId, login, roster))
    .map(({ parent }) => parent.id);

  expect(await activityIds(members)).toEqual(
    ["room", "channel", "mixed", "group", "alias", "name"].map((id) => [`reply-${id}`, "mention"]),
  );
  expect(await threadIds(members)).toEqual(["channel", "mixed", "group", "alias", "name"]);
  expect(await activityIds([viewer, other, writer])).toContainEqual(["reply-repeated-collision", "mention"]);
  expect(await threadIds([viewer, other, writer])).toContain("repeated-collision");
  expect(await activityIds([other])).toEqual([]);
  expect(await threadIds([other])).toEqual([]);
});
