import { env } from "cloudflare:test";
import { fetchMock } from "./helpers/fetch-mock.js";
import { beforeEach, afterEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { groupByDay, dayDigest, localDay, dayStart } from "../src/journal.js";
import { linksIn } from "../src/channelDetails.js";
import { recordingMessage } from "../src/jam.js";
import { validateRoutineInput, postsToChannel, runRoutine, getRoutine } from "../src/routines.js";

// What a channel's header opens: the journal (a few lines a day, each citing
// its messages), the details panel (members, what was shared, what runs into
// it), and a Jam's recording, turned into notes in the channel.

const ORG = "personal:panel";
let toru; let mika; let outsider;
const ENV = (over = {}) => ({ ...env, ...over });
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const settle = async () => { while (pending.length) await pending.shift(); };
const call = async (path, init, over) => {
  const res = await worker.fetch(new Request("https://example.com" + path, init), ENV(over), ctx);
  await settle();
  return res;
};
const headers = (token) => ({ "content-type": "application/json", "x-session-token": token });
const post = (path, token, body, over) => call(path, { method: "POST", headers: headers(token), body: JSON.stringify(body) }, over);
const put = (path, token, body, over) => call(path, { method: "PUT", headers: headers(token), body: JSON.stringify(body) }, over);
const get = (path, token, over) => call(path, { headers: headers(token) }, over);
const q = (o) => new URLSearchParams(o).toString();
const QUIET = { OPENAI_API_KEY: undefined, OPENROUTER_API_KEY: undefined };

async function say(channel, login, body, createdAt, extra = {}) {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO channel_messages (id, org_id, channel, author_login, kind, body, created_at, parent_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"
  ).bind(id, ORG, channel, login, extra.kind || "message", body, createdAt, extra.parentId || null).run();
  return id;
}

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  await env.DB.exec("DELETE FROM channel_messages; DELETE FROM channel_journal; DELETE FROM routines; DELETE FROM rate_limits;");
  const { createSession, upsertUser, upsertMembership, upsertBusiness } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "9801", login: "toru", name: "Toru", avatarUrl: null, locale: "ja" });
  await upsertUser(env.DB, { githubId: "9802", login: "mika", name: "Mika", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "9803", login: "stranger", name: "Stranger", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, ORG, "9801", "admin");
  await upsertMembership(env.DB, ORG, "9802", "member");
  await upsertMembership(env.DB, "personal:other", "9803", "admin");
  await upsertBusiness(env.DB, ORG, { name: "Cafe", createdBy: "9801" });
  toru = await createSession(env.DB, "9801", "gho_t");
  mika = await createSession(env.DB, "9802", "gho_m");
  outsider = await createSession(env.DB, "9803", "gho_s");
});
afterEach(() => fetchMock.deactivate?.());

test("days are the reader's days: a message at 23:30 UTC is tomorrow in Tokyo", () => {
  expect(localDay("2026-09-23T23:30:00Z", "UTC")).toBe("2026-09-23");
  expect(localDay("2026-09-23T23:30:00Z", "Asia/Tokyo")).toBe("2026-09-24");
  expect(dayStart("2026-09-24", "Asia/Tokyo").toISOString()).toBe("2026-09-23T15:00:00.000Z");
  const rows = [
    { id: "c", created_at: "2026-09-24T02:00:00Z" },
    { id: "b", created_at: "2026-09-23T23:30:00Z" },
    { id: "a", created_at: "2026-09-23T10:00:00Z" },
  ];
  expect(groupByDay(rows, "Asia/Tokyo").map((d) => [d.day, d.rows.map((r) => r.id)])).toEqual([
    ["2026-09-24", ["b", "c"]],
    ["2026-09-23", ["a"]],
  ]);
});

test("without a model a day is its busiest conversations, in the order they happened", () => {
  const members = [{ login: "toru", name: "Toru" }, { login: "mika", name: "Mika" }];
  const rows = [
    { id: "1", author_login: "toru", body: "morning", created_at: "t1" },
    { id: "2", author_login: "mika", body: "The roaster wants +8% from Friday", created_at: "t2" },
    { id: "3", author_login: "toru", body: "ok", created_at: "t3", parent_id: "2" },
    { id: "4", author_login: "toru", body: "Let's see", created_at: "t4", parent_id: "2" },
  ];
  expect(dayDigest(rows, members, "en")).toEqual([
    { text: "Toru: morning", messageIds: ["1"] },
    { text: "Mika: The roaster wants +8% from Friday", messageIds: ["2"] },
  ]);
});

test("a message in the journal's digest reads as prose, not markup", async () => {
  const { plain } = await import("../src/journal.js");
  expect(plain("*What I did today*\n- Approved the fridge\n- Wrote 5 messages\n\n*Tomorrow*\n- Call the roaster")).toBe(
    "What I did today: Approved the fridge; Wrote 5 messages; Tomorrow: Call the roaster"
  );
  expect(plain("Price is up.\nTake it?")).toBe("Price is up. Take it?");
  expect(plain("See `config.js` and _this_")).toBe("See config.js and this");
});

test("the links shared in a channel, once each, with who shared them", () => {
  const members = [{ login: "mika", name: "Mika" }];
  const links = linksIn([
    { id: "m2", author_login: "mika", body: "again https://example.com/a.", created_at: "2" },
    { id: "m1", author_login: "mika", body: "see https://www.example.com/a and (https://docs.test/x)", created_at: "1" },
  ], members);
  expect(links).toEqual([
    { url: "https://example.com/a", host: "example.com", messageId: "m2", authorName: "Mika", at: "2" },
    { url: "https://www.example.com/a", host: "example.com", messageId: "m1", authorName: "Mika", at: "1" },
    { url: "https://docs.test/x", host: "docs.test", messageId: "m1", authorName: "Mika", at: "1" },
  ]);
});

test("the details panel: what the channel is, who is in it, what was shared, what runs into it", async () => {
  await say("b:cafe", "mika", "Menu draft: https://docs.test/menu", "2026-09-20T01:00:00Z");
  const described = await put("/channels/description", mika, { orgId: ORG, channel: "b:cafe", description: "  Everything about   the cafe  " });
  expect(described.status).toBe(200);
  expect(await described.json()).toEqual({ description: "Everything about the cafe" });
  expect((await put("/channels/description", mika, { orgId: ORG, channel: "b:cafe", description: "x".repeat(501) })).status).toBe(400);
  expect((await put("/channels/description", outsider, { orgId: ORG, channel: "b:cafe", description: "mine" })).status).toBe(403);

  const made = await post("/routines", toru, {
    orgId: ORG, kind: "report", instruction: "Weekly sales", cadence: "weekly", weekday: 1, hour: 9, timezone: "Asia/Tokyo", channel: "b:cafe",
  });
  expect(made.status).toBe(201);
  await post("/routines", toru, { orgId: ORG, kind: "report", instruction: "Just for me", cadence: "daily", hour: 9 });

  const res = await get(`/channels/details?${q({ orgId: ORG, channel: "b:cafe" })}`, mika);
  expect(res.status).toBe(200);
  const d = await res.json();
  expect(d.channel).toMatchObject({ key: "b:cafe", view: "b:cafe", kind: "channel", name: "Cafe", description: "Everything about the cafe", createdBy: "Toru" });
  expect(d.members.people.map((p) => [p.name, p.you])).toEqual(expect.arrayContaining([["Toru", false], ["Mika", true]]));
  expect(d.members.agents[0]).toMatchObject({ name: "Your AI", kind: "ai" });
  expect(d.attachments).toEqual([expect.objectContaining({ url: "https://docs.test/menu", authorName: "Mika" })]);
  // Only what runs into this channel; mika sees toru's but it is not hers.
  expect(d.automations).toHaveLength(1);
  expect(d.automations[0]).toMatchObject({ kind: "report", enabled: true, ownerName: "Toru", mine: false });
  expect(d.counts).toEqual({ members: 3, automations: 1, attachments: 1 });
  expect(JSON.stringify(d)).not.toContain("mika@");

  // In toru's language: "Your AI" is "あなたのAI".
  const ja = await (await get(`/channels/details?${q({ orgId: ORG, channel: "b:cafe" })}`, toru)).json();
  expect(ja.members.agents[0].name).toBe("あなたのAI");
  expect(ja.automations[0].mine).toBe(true);
  expect((await get(`/channels/details?${q({ orgId: ORG, channel: "b:cafe" })}`, outsider)).status).toBe(403);
});

test("a report can be posted into a channel as well as the feed; a daily report still has to name one", () => {
  expect(postsToChannel("report")).toBe(true);
  expect(postsToChannel("brief")).toBe(false);
  expect(validateRoutineInput({ kind: "report", instruction: "x", cadence: "daily", hour: 9, channel: "b:cafe" }).value.channel).toBe("b:cafe");
  expect(validateRoutineInput({ kind: "report", instruction: "x", cadence: "daily", hour: 9, channel: "" }).value.channel).toBe(null);
  expect(validateRoutineInput({ kind: "report", instruction: "x", cadence: "daily", hour: 9, channel: "b:Not A Slug" }).error).toBe("No such channel.");
  expect(validateRoutineInput({ kind: "daily_report", cadence: "daily", hour: 22, channel: "" }).error).toMatch(/daily report/);
});

test("a report with a channel is said there by the AI when it runs", async () => {
  const made = await (await post("/routines", toru, {
    orgId: ORG, kind: "report", instruction: "Weekly sales", cadence: "daily", hour: 9, channel: "b:cafe",
  })).json();
  const routine = await getRoutine(env.DB, ORG, made.routine.id);
  const out = await runRoutine(ENV(QUIET), routine, { now: new Date("2026-09-24T00:00:00Z"), manual: true });
  expect(out.card).toBeTruthy();
  const row = await env.DB.prepare("SELECT kind, body, card_id FROM channel_messages WHERE org_id = ?1 AND channel = 'b:cafe'").bind(ORG).first();
  expect(row).toMatchObject({ kind: "ai", card_id: out.card.id });
  expect(row.body.startsWith(`*${out.card.title}*`)).toBe(true);
});

test("the journal: a page of days, newest first, each citing its messages, to the start", async () => {
  await say("b:cafe", "mika", "Kickoff for the autumn menu", "2026-09-20T01:00:00Z");
  const roaster = await say("b:cafe", "mika", "The roaster wants +8% from Friday https://docs.test/quote", "2026-09-23T23:30:00Z");
  await say("b:cafe", "toru", "Let's take it", "2026-09-24T00:10:00Z", { parentId: roaster });
  const res = await get(`/channels/journal?${q({ orgId: ORG, channel: "b:cafe", tz: "Asia/Tokyo" })}`, mika, QUIET);
  expect(res.status).toBe(200);
  const page = await res.json();
  expect(page).toMatchObject({ channel: "b:cafe", tz: "Asia/Tokyo", more: false, next: null, description: null, describable: true });
  expect(page.days.map((d) => [d.day, d.count])).toEqual([["2026-09-24", 2], ["2026-09-20", 1]]);
  expect(page.days[0].byModel).toBe(false);
  expect(page.days[0].items[0]).toEqual({
    text: "Mika: The roaster wants +8% from Friday https://docs.test/quote",
    messageIds: [roaster],
    cites: [{ id: roaster, parentId: null, at: "2026-09-23T23:30:00Z" }],
    links: [{ url: "https://docs.test/quote", host: "docs.test" }],
  });

  // Paged: before a day, the days before it.
  const older = await (await get(`/channels/journal?${q({ orgId: ORG, channel: "b:cafe", tz: "Asia/Tokyo", before: "2026-09-24" })}`, mika, QUIET)).json();
  expect(older.days.map((d) => d.day)).toEqual(["2026-09-20"]);
  expect((await get(`/channels/journal?${q({ orgId: ORG, channel: "b:cafe", before: "yesterday" })}`, mika, QUIET)).status).toBe(400);
  expect((await get(`/channels/journal?${q({ orgId: ORG, channel: "b:cafe" })}`, outsider, QUIET)).status).toBe(403);
});

test("with a model the journal is written in the reader's language, cited, and kept until the day changes", async () => {
  const a = await say("b:cafe", "mika", "The roaster wants +8% from Friday", "2026-09-24T01:00:00Z");
  const b = await say("b:cafe", "toru", "OK, take it", "2026-09-24T02:00:00Z");
  let prompt;
  fetchMock.activate();
  fetchMock.get("https://api.openai.com")
    .intercept({ path: "/v1/chat/completions", method: "POST", body: (x) => { prompt = JSON.parse(x); return true; } })
    .reply(200, { choices: [{ message: { content: JSON.stringify({ items: [{ text: "焙煎所の8%値上げを受け入れることにした。", cites: [1, 2, 9] }] }) } }] });
  const over = { OPENAI_API_KEY: "sk-test" };
  const page = await (await get(`/channels/journal?${q({ orgId: ORG, channel: "b:cafe", tz: "UTC" })}`, toru, over)).json();
  fetchMock.assertNoPendingInterceptors();
  expect(prompt.messages[1].content).toContain("Reader language: ja");
  expect(prompt.messages[1].content).toContain("#cafe");
  expect(page.days[0]).toMatchObject({ day: "2026-09-24", count: 2, byModel: true });
  // A citation past the end is dropped, not invented.
  expect(page.days[0].items).toEqual([{
    text: "焙煎所の8%値上げを受け入れることにした。",
    messageIds: [a, b],
    cites: [{ id: a, parentId: null, at: "2026-09-24T01:00:00Z" }, { id: b, parentId: null, at: "2026-09-24T02:00:00Z" }],
    links: [],
  }]);

  // The same day, unchanged: from what was kept, no second call.
  const again = await (await get(`/channels/journal?${q({ orgId: ORG, channel: "b:cafe", tz: "UTC" })}`, toru, over)).json();
  expect(again.days[0].items[0].text).toBe("焙煎所の8%値上げを受け入れることにした。");
  fetchMock.assertNoPendingInterceptors();

  // A message deleted: that day is forgotten and written again.
  const del = await call("/channels/messages", { method: "DELETE", headers: headers(toru), body: JSON.stringify({ orgId: ORG, channel: "b:cafe", messageId: b }) }, QUIET);
  expect(del.status).toBe(200);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_journal").first()).toEqual({ n: 0 });
});

test("the journal leaves out what the app said, skips a day with nothing in it, and rewrites days kept the old way", async () => {
  await say("b:cafe", "yusuf", "joined", "2026-09-24T01:00:00Z", { kind: "joined" });
  await say("b:cafe", null, "Yusufさんがワークスペースに参加しました。ようこそ！", "2026-09-24T01:01:00Z", { kind: "ai" });
  const a = await say("b:cafe", "toru", "Bugs and requests go in this thread, with a screenshot", "2026-09-24T02:00:00Z");
  await say("b:cafe", "mika", "thanks!", "2026-09-25T02:00:00Z");
  // A day kept by an older version of the journal is not trusted.
  await env.DB.prepare(
    "INSERT INTO channel_journal (org_id, channel, day, tz, locale, count, items, by_model, updated_at) VALUES (?1, 'b:cafe', '2026-09-24', 'UTC', 'ja', 1, ?2, 1, ?3)"
  ).bind(ORG, JSON.stringify([{ text: "old line", messageIds: [] }]), new Date().toISOString()).run();
  let prompt;
  fetchMock.activate();
  const pool = fetchMock.get("https://api.openai.com");
  pool.intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, { choices: [{ message: { content: JSON.stringify({ items: [] }) } }] });
  pool.intercept({ path: "/v1/chat/completions", method: "POST", body: (x) => { prompt = JSON.parse(x); return true; } })
    .reply(200, { choices: [{ message: { content: JSON.stringify({ items: [{ text: "*不具合の報告先* — スクショ付きでこのスレッドへ（Toru）", cites: [1] }] }) } }] });
  const page = await (await get(`/channels/journal?${q({ orgId: ORG, channel: "b:cafe", tz: "UTC" })}`, toru, { OPENAI_API_KEY: "sk-test" })).json();
  // Only the team's words reach the model; the joins never do.
  expect(prompt.messages[1].content).not.toContain("参加しました");
  expect(prompt.messages[1].content).not.toContain("joined");
  expect(prompt.messages[0].content).toContain("Merge every message about the same topic");
  // "thanks!" alone is no day at all; the 24th is written again, compressed.
  expect(page.days.map((d) => [d.day, d.count])).toEqual([["2026-09-24", 1]]);
  expect(page.days[0].items).toEqual([expect.objectContaining({ text: "*不具合の報告先* — スクショ付きでこのスレッドへ（Toru）", messageIds: [a] })]);
});

test("a Jam's recording becomes notes in the channel; a full recording is kept and played back", async () => {
  fetchMock.activate();
  fetchMock.get("https://api.openai.com")
    .intercept({ path: "/v1/audio/transcriptions", method: "POST" })
    .reply(200, { text: "We agreed to take the roaster's price. Mika sends the menu Friday." });
  let prompt;
  fetchMock.get("https://api.openai.com")
    .intercept({ path: "/v1/chat/completions", method: "POST", body: (x) => { prompt = JSON.parse(x); return true; } })
    .reply(200, { choices: [{ message: { content: JSON.stringify({ notes: "- Take the roaster's price\n- Mika: menu by Friday" }) } }] });
  const refs = Object.fromEntries((await (await get(`/channels?${q({ orgId: ORG })}`, mika)).json()).members.map((m) => [m.name, m.ref]));
  const audio = new Uint8Array(4096).fill(7);
  const res = await call(`/channels/jam/recording?${q({
    orgId: ORG, channel: "b:cafe", mode: "full", startedAt: "2026-09-24T01:00:00Z", endedAt: "2026-09-24T01:12:00Z", people: `${refs.Mika},${refs.Toru}`,
  })}`, { method: "POST", headers: { "x-session-token": mika, "content-type": "audio/webm;codecs=opus" }, body: audio }, { OPENAI_API_KEY: "sk-test" });
  expect(res.status).toBe(202);
  const { id, url } = await res.json();
  expect(url).toBe(`https://example.com/channels/jam/audio/${id}`);
  fetchMock.assertNoPendingInterceptors();
  expect(prompt.messages[1].content).toContain("roaster's price");
  const row = await env.DB.prepare("SELECT kind, body FROM channel_messages WHERE org_id = ?1 AND channel = 'b:cafe'").bind(ORG).first();
  expect(row.kind).toBe("ai");
  expect(row.body).toBe(`*Notes from the Jam · 12 min · Mika, Toru*\n- Take the roaster's price\n- Mika: menu by Friday\n\nRecording: ${url}`);

  const played = await call(`/channels/jam/audio/${id}`, {});
  expect(played.status).toBe(200);
  expect(played.headers.get("content-type")).toBe("audio/webm");
  expect(new Uint8Array(await played.arrayBuffer()).length).toBe(4096);
  expect((await call("/channels/jam/audio/not-an-id", {})).status).toBe(404);
});

test("a recording is audio, from someone in the channel", async () => {
  const body = new Uint8Array(4096);
  const up = (token, type, channel = "b:cafe") => call(`/channels/jam/recording?${q({ orgId: ORG, channel, mode: "notes" })}`,
    { method: "POST", headers: { "x-session-token": token, "content-type": type }, body }, QUIET);
  expect((await up(mika, "text/html")).status).toBe(415);
  expect((await up(outsider, "audio/webm")).status).toBe(403);
  // Notes only, and no model: nothing to say, nothing kept.
  const quiet = await up(mika, "audio/webm");
  expect(quiet.status).toBe(202);
  expect(await quiet.json()).toMatchObject({ id: null, url: null });
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_messages").first()).toEqual({ n: 0 });
});

test("the message a recording leaves stays within a message, link and all", () => {
  const long = recordingMessage("en", { minutes: 90, people: "A", notes: "- x".repeat(3000), url: "https://example.com/channels/jam/audio/abc" });
  expect(long.length).toBeLessThanOrEqual(4000);
  expect(long.endsWith("Recording: https://example.com/channels/jam/audio/abc")).toBe(true);
  expect(recordingMessage("ja", { minutes: 3, people: "A", notes: null, url: null })).toBe("*Jamのメモ · 3分 · A*\nJamを録音しましたが、メモにできるほど声を聞き取れませんでした。");
});

// A recording played to anyone holding its link, in the channel or not, for
// as long as it was kept.
test("with the Worker's key, a recording plays only by an address signed for someone in its conversation", async () => {
  const KEYED = { DATA_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))) };
  const res = await call(`/channels/jam/recording?${q({ orgId: ORG, channel: "b:cafe", mode: "full" })}`,
    { method: "POST", headers: { "x-session-token": mika, "content-type": "audio/webm" }, body: new Uint8Array(4096).fill(3) }, { ...QUIET, ...KEYED });
  const { id, url } = await res.json();
  // The link in the message opens nothing by itself.
  expect((await call(new URL(url).pathname, {}, KEYED)).status).toBe(404);
  const asked = await post("/channels/jam/audio-url", mika, { orgId: ORG, id }, KEYED);
  expect(asked.status).toBe(200);
  const signed = await asked.json();
  expect(signed.expiresAt - Date.now()).toBeLessThanOrEqual(1200_000);
  const u = new URL(signed.url);
  expect((await call(`${u.pathname}${u.search}`, {}, KEYED)).status).toBe(200);
  // Someone outside the workspace is given no address.
  expect((await post("/channels/jam/audio-url", outsider, { orgId: ORG, id }, KEYED)).status).toBe(403);
});

test("shared items page through live roots and replies within the reader's conversation", async () => {
  const channel = "b:cafe", time = "2026-09-23T10:00:00.000Z";
  const root = await say(channel, "toru", "", time);
  const reply = await say(channel, "mika", "https://example.org/one, https://example.org/two https://cdn.test/files/id?e=1&s=secret https://user:password@example.org", time, { parentId: root });
  for (const [id, source, type] of [["photo", root, "image/jpeg"], ["doc", reply, "application/pdf"]]) {
    await env.DB.prepare("INSERT INTO message_files(id,org_id,channel,message_id,uploader,name,type,size,created_at) VALUES(?1,?2,?3,?4,'toru',?1,?5,100,?6)")
      .bind(id, ORG, channel, source, type, time).run();
  }
  const gone = await say(channel, "toru", "https://gone.test", time);
  await say(channel, "toru", "https://orphan.test", time, { parentId: gone });
  await env.DB.prepare("UPDATE channel_messages SET deleted_at=?1 WHERE org_id=?2 AND id=?3").bind(time, ORG, gone).run();
  await env.DB.prepare("INSERT INTO businesses (org_id,slug,name,private,created_at) VALUES (?1,'other','Other',1,?2)").bind(ORG, time).run();
  await say("b:other", "toru", "https://private.test", time);
  await say(channel, "toru", "plain text", time);
  const page = (params = {}, token = mika) => get("/channels/details?" + q({ orgId: ORG, channel, shared: "1", limit: "1", ...params }), token);
  const first = await (await page()).json();
  expect(first.items).toEqual([expect.objectContaining({ id: reply, parentId: root, links: ["https://example.org/one", "https://example.org/two"], files: [expect.objectContaining({ id: "doc" })] })]);
  expect(first.nextCursor).toBeTruthy();
  const last = await (await page({ before: first.nextCursor })).json();
  expect(last.items.map(item => item.id)).toEqual([root]);
  expect(last.items[0].files[0].expiresAt).toBeGreaterThan(Date.now());
  expect(last.nextCursor).toBeNull();
  expect((await page({ before: "bad" })).status).toBe(400);
  expect((await page({}, outsider)).ok).toBe(false);
  expect((await page({ channel: "b:other" })).ok).toBe(false);
});

test("the gallery keeps files and links in retained replies but drops the deleted starter", async () => {
  const channel = "b:cafe", time = "2026-09-23T10:00:00.000Z";
  const root = await say(channel, "toru", "https://deleted.test", time);
  const reply = await say(channel, "mika", "https://kept.test", time, { parentId: root });
  await env.DB.prepare("INSERT INTO message_files(id,org_id,channel,message_id,uploader,name,type,size,created_at) VALUES('kept',?1,?2,?3,'mika','photo.jpg','image/jpeg',100,?4)")
    .bind(ORG, channel, reply, time).run();
  await env.DB.prepare("UPDATE channel_messages SET deleted_at=?1, keep_replies=1 WHERE org_id=?2 AND id=?3").bind(time, ORG, root).run();
  const page = await (await get("/channels/details?" + q({ orgId: ORG, channel, shared: "1" }), mika)).json();
  expect(page.items).toEqual([expect.objectContaining({ id: reply, parentId: root, links: ["https://kept.test"], files: [expect.objectContaining({ id: "kept" })] })]);
});

test("a gallery page with a cursor keeps reading past filtered links until it holds an item", async () => {
  const channel = "b:cafe";
  const at = (i) => new Date(Date.UTC(2026, 8, 1) + i * 1000).toISOString();
  const shared = await say(channel, "mika", "https://example.org/kept", at(0));
  // Newer than the shared link: signed addresses the gallery drops, and plain talk.
  for (let i = 1; i <= 6; i++) await say(channel, "toru", i % 2 ? `https://cdn.test/f?e=1&s=sig${i}` : `note ${i}`, at(i));
  const page = (params = {}) => get("/channels/details?" + q({ orgId: ORG, channel, shared: "1", limit: "1", ...params }), mika);
  const first = await (await page()).json();
  expect(first.items.map(item => item.id)).toEqual([shared]);
  expect(first.nextCursor).toBeNull();
});

test.each(["missing link index", "missing file index", "many claims", "many links"])("a gallery keeps paging at the scan limit with %s", async (condition) => {
  const { sharedItems, SHARED_SCAN_LIMIT } = await import("../src/channelDetails.js");
  const channel = "b:cafe";
  const base = Date.UTC(2026, 8, 1);
  const old = await say(channel, "mika", "https://example.org/old", new Date(base).toISOString());
  const seq = "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?4)";
  await env.DB.prepare(`${seq}
    INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at)
    SELECT 'talk-' || n,?1,?2,'toru','plain text',?3 FROM seq`)
    .bind(ORG, channel, new Date(base + 1000).toISOString(), SHARED_SCAN_LIMIT + 5).run();
  if (condition === "missing link index") {
    await env.DB.exec("DROP INDEX idx_gallery_message_links");
  } else if (condition === "missing file index") {
    await env.DB.exec("DROP INDEX idx_gallery_claimed_files");
  } else if (condition === "many claims") {
    await env.DB.prepare(`${seq}
      INSERT INTO message_files(id,org_id,channel,message_id,uploader,name,type,size,created_at)
      SELECT 'claim-' || n,?1,?2,'missing-' || n,'toru','old.jpg','image/jpeg',100,?3 FROM seq`)
      .bind(ORG, channel, new Date(base - 1000).toISOString(), 300).run();
  } else {
    await env.DB.prepare(`${seq}
      INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at,deleted_at)
      SELECT 'removed-' || n,?1,?2,'toru','https://removed.test',?3,?3 FROM seq`)
      .bind(ORG, channel, new Date(base - 1000).toISOString(), 300).run();
  }
  let reads = 0;
  const counting = new Proxy(env.DB, { get(db, key) {
    if (key !== "prepare") return db[key].bind(db);
    return (sql) => { if (/FROM channel_messages m\s+WHERE m.org_id=\?1 AND m.channel=\?2/.test(sql)) reads += 1; return db.prepare(sql); };
  } });
  const first = await sharedItems(counting, ORG, channel, [], { limit: 24, before: null });
  expect(first.items).toEqual([]);
  expect(first.nextCursor).toBeTruthy();
  expect(reads).toBeGreaterThan(1);
  const cursor = JSON.parse(atob(first.nextCursor.replace(/-/g, "+").replace(/_/g, "/")));
  const second = await sharedItems(env.DB, ORG, channel, [], { limit: 24, before: cursor });
  expect(second.items.map(item => item.id)).toEqual([old]);
  expect(second.nextCursor).toBeNull();
});

test("the gallery finds older shares after a full page of plain messages", async () => {
  const { SHARED_SCAN_LIMIT } = await import("../src/channelDetails.js");
  const channel = "b:cafe", time = "2026-09-23T10:00:00.000Z";
  const fileOnly = await say(channel, "toru", "", time);
  const mixed = await say(channel, "mika", "HTTPS://example.org/old, https://user:pass@example.org", time);
  const removed = await say(channel, "toru", "https://removed.test", time);
  await say(channel, "mika", "https://hidden.test", time, { parentId: removed });
  await say(channel, "toru", "https://[", time);
  const wrongRoom = await say(channel, "toru", "", time);
  await env.DB.prepare("UPDATE channel_messages SET deleted_at=?1 WHERE org_id=?2 AND id=?3").bind(time, ORG, removed).run();
  await env.DB.prepare(`INSERT INTO message_files(id,org_id,channel,message_id,uploader,name,type,size,created_at)
    VALUES ('gallery-old-file',?1,?2,?3,'toru','photo.jpg','image/jpeg',100,?4),
           ('gallery-mixed-file',?1,?2,?5,'mika','doc.pdf','application/pdf',100,?4),
           ('gallery-wrong-room',?1,'b:other',?6,'toru','wrong.jpg','image/jpeg',100,?4),
           ('gallery-wrong-org','personal:other',?2,?6,'stranger','wrong.jpg','image/jpeg',100,?4),
           ('gallery-unclaimed',?1,?2,NULL,'toru','draft.jpg','image/jpeg',100,?4)`)
    .bind(ORG, channel, fileOnly, time, mixed, wrongRoom).run();
  // The shares and the plain rows have the same time so the cursor must use rowid.
  await env.DB.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?4)
    INSERT INTO channel_messages(id,org_id,channel,author_login,body,created_at)
    SELECT 'gallery-plain-' || n,?1,?2,'toru','plain text',?3 FROM seq`)
    .bind(ORG, channel, time, SHARED_SCAN_LIMIT + 5).run();
  const page = (before, token = mika) => get("/channels/details?" + q({
    orgId: ORG, channel, shared: "1", limit: "1", ...(before ? { before } : {}),
  }), token);
  const first = await (await page()).json();
  expect(first.items).toEqual([expect.objectContaining({
    id: mixed, links: ["HTTPS://example.org/old"], files: [expect.objectContaining({ id: "gallery-mixed-file" })],
  })]);
  expect(first.nextCursor).toBeTruthy();
  const last = await (await page(first.nextCursor)).json();
  expect(last.items).toEqual([expect.objectContaining({ id: fileOnly, links: [], files: [expect.objectContaining({ id: "gallery-old-file" })] })]);
  expect(last.nextCursor).toBeNull();
  expect((await page("bad")).status).toBe(400);
  expect((await page(null, outsider)).ok).toBe(false);
});
