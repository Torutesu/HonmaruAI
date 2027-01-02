import { env } from "cloudflare:test";
import { fetchMock } from "./helpers/fetch-mock.js";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { asksTheAI, withoutAI, recentBusinessTalk } from "../src/channels.js";

// Channels you can talk in: a business's, read by the workspace; a direct
// one, read by the two in it. "@AI" — or a click — turns a message into a
// decision written from the conversation around it.

const ORG = "personal:channels";
let toru; let mika; let kenji; let outsider;
const ENV = (over = {}) => ({ ...env, ...over });
// Work the Worker hands to waitUntil, awaited before a test looks at it.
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
const get = (path, token) => call(path, { headers: headers(token) });
const q = (o) => new URLSearchParams(o).toString();
let refs;

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const { createSession, upsertUser, upsertMembership, upsertBusiness } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "9701", login: "toru", name: "Toru", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "email:mika@example.com", login: "u:mika@example.com", name: "Mika", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "9703", login: "kenji", name: "Kenji", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "9704", login: "nobody", name: "Nobody", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, ORG, "9701", "admin");
  await upsertMembership(env.DB, ORG, "email:mika@example.com", "member");
  await upsertMembership(env.DB, ORG, "9703", "member");
  await upsertMembership(env.DB, "personal:else", "9704", "admin");
  await upsertBusiness(env.DB, ORG, { name: "Cafe", createdBy: "9701" });
  toru = await createSession(env.DB, "9701", "gho_t");
  mika = await createSession(env.DB, "email:mika@example.com", "gho_m");
  kenji = await createSession(env.DB, "9703", "gho_k");
  outsider = await createSession(env.DB, "9704", "gho_n");
  const list = await (await get(`/channels?${q({ orgId: ORG })}`, toru)).json();
  refs = Object.fromEntries(list.members.map((m) => [m.name, m.ref]));
  fetchMock.activate();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

test("@AI is read where a mention starts, and in Japanese", () => {
  expect(asksTheAI("@AI approve this")).toBe(true);
  expect(asksTheAI("@AIにまとめて")).toBe(true);
  expect(asksTheAI("＠ai これ決めて")).toBe(true);
  expect(asksTheAI("mail me at x@ai.com")).toBe(false);
  expect(asksTheAI("@aida can you")).toBe(false);
  expect(withoutAI("@AIに先週の売上をまとめて")).toBe("先週の売上をまとめて");
  expect(withoutAI("@AI, @Mika approve the price")).toBe("@Mika approve the price");
  // Right after Japanese, as a Japanese keyboard types it — never inside an address or a link.
  expect(asksTheAI("確認して@AI")).toBe(true);
  expect(asksTheAI("これ＠AIにまとめて")).toBe(true);
  expect(asksTheAI("https://example.com/@ai")).toBe(false);
  expect(withoutAI("確認して@AIにまとめて")).toBe("確認してまとめて");
});

test("a business channel is the workspace's; messages come back by name, never by login", async () => {
  const sent = await post("/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "Roaster wants +8% from Friday" });
  expect(sent.status).toBe(201);
  const { message } = await sent.json();
  expect(message).toMatchObject({ channel: "b:cafe", kind: "message", authorName: "Mika", mine: true });
  const { messages } = await (await get(`/channels/messages?${q({ orgId: ORG, channel: "b:cafe" })}`, toru)).json();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ body: "Roaster wants +8% from Friday", authorName: "Mika", mine: false, authorRef: refs.Mika });
  expect(JSON.stringify(messages)).not.toContain("mika@example.com");
  expect((await get(`/channels/messages?${q({ orgId: ORG, channel: "b:cafe" })}`, outsider)).status).toBe(403);
  expect((await post("/channels/messages", toru, { orgId: ORG, channel: "b:Not A Slug", body: "x" })).status).toBe(404);
  expect((await post("/channels/messages", toru, { orgId: ORG, channel: "b:cafe", body: "   " })).status).toBe(400);
});

test("workspace unread badges count only visible unread conversations across authorized workspaces", async () => {
  const SECOND = "personal:second";
  const { upsertMembership, upsertBusiness } = await import("../src/db.js");
  await upsertMembership(env.DB, SECOND, "9701", "admin");
  await upsertMembership(env.DB, SECOND, "email:mika@example.com", "member");
  await upsertBusiness(env.DB, SECOND, { name: "Other cafe", createdBy: "9701" });
  await env.DB.prepare("INSERT INTO businesses (org_id,slug,name,created_by,created_at,private) VALUES (?1,'secret','Secret','9701',?2,1)")
    .bind(ORG, new Date().toISOString()).run();
  await env.DB.prepare("INSERT INTO conversation_members (org_id,channel,login,added_at) VALUES (?1,'b:secret','u:mika@example.com',?2)")
    .bind(ORG, new Date().toISOString()).run();
  await post("/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "Cafe update" });
  await post("/channels/messages", mika, { orgId: ORG, channel: "b:secret", body: "Private update" });
  await post("/channels/messages", mika, { orgId: SECOND, channel: "b:other-cafe", body: "Second workspace update" });

  const summary = await post("/channels/workspace-unread", toru, { orgIds: [ORG, SECOND, "personal:else"] });
  expect(summary.status).toBe(200);
  expect(await summary.json()).toEqual({ counts: { [ORG]: 1, [SECOND]: 1 } });
  await env.DB.prepare("UPDATE memberships SET role='guest' WHERE org_id=?1 AND user_github_id='9703'").bind(ORG).run();
  expect(await (await post("/channels/workspace-unread", kenji, { orgIds: [ORG] })).json()).toEqual({ counts: { [ORG]: 0 } });

  await post("/channels/read", toru, { orgId: ORG, channel: "b:cafe" });
  await env.DB.prepare("INSERT INTO channel_prefs (org_id,login,channel,level) VALUES (?1,'toru','b:other-cafe','mute')").bind(SECOND).run();
  const afterChanges = await post("/channels/workspace-unread", toru, { orgIds: [ORG, SECOND] });
  expect(await afterChanges.json()).toEqual({ counts: { [ORG]: 0, [SECOND]: 0 } });
  await env.DB.prepare("INSERT INTO channel_prefs (org_id,login,channel,level) VALUES (?1,'toru','b:cafe','mentions')").bind(ORG).run();
  await post("/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@Toru please review this" });
  const mentioned = await post("/channels/workspace-unread", toru, { orgIds: [ORG] });
  expect(await mentioned.json()).toEqual({ counts: { [ORG]: 1 } });
  await post("/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "A regular update" });
  const mentionsOnly = await post("/channels/workspace-unread", toru, { orgIds: [ORG] });
  expect(await mentionsOnly.json()).toEqual({ counts: { [ORG]: 0 } });
  expect((await post("/channels/workspace-unread", toru, { orgIds: [ORG, ORG] })).status).toBe(400);
});

test("workspace unread badges skip the roster for unrelated mentions and keep exact matches", async () => {
  const at = "2026-01-01T00:00:00.000Z";
  const room = "b:cafe";
  const dm = "dm:toru|u:mika@example.com";
  const batch = { orgIds: [ORG, "personal:else"] };
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET name='Toru Shared' WHERE login='toru'"),
    env.DB.prepare("UPDATE users SET name='Kenji Shared' WHERE login='kenji'"),
    env.DB.prepare("UPDATE users SET name='Roster Sentinel Shared' WHERE login='u:mika@example.com'"),
    env.DB.prepare("UPDATE memberships SET created_at=CASE WHEN user_github_id='9703' THEN ?1 ELSE ?2 END WHERE org_id=?3")
      .bind(at, "2026-01-02T00:00:00.000Z", ORG),
    env.DB.prepare("INSERT INTO user_group_members (org_id,handle,login) VALUES (?1,'shared','kenji'),(?1,'oncall','toru')").bind(ORG),
    env.DB.prepare("INSERT INTO channel_prefs (org_id,login,channel,level) VALUES (?1,'toru',?2,'mentions'),(?1,'toru',?3,'mentions')").bind(ORG, room, dm),
    env.DB.prepare(`INSERT INTO channel_messages (org_id,id,channel,author_login,kind,body,created_at)
      VALUES (?1,'badge-room',?2,'kenji','message','@out-of-workspace',?4),
             (?1,'badge-dm',?3,'u:mika@example.com','message','Hello',?4)`).bind(ORG, room, dm, at),
  ]);
  const badge = async (count) => {
    const response = await post("/channels/workspace-unread", toru, batch);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ counts: { [ORG]: count } });
  };
  const normalize = String.prototype.normalize;
  let rosterVisits = 0;
  const spy = vi.spyOn(String.prototype, "normalize").mockImplementation(function (...args) {
    if (String(this) === "Roster Sentinel Shared") rosterVisits++;
    return normalize.apply(this, args);
  });
  try {
    await badge(1);
  } finally {
    spy.mockRestore();
  }
  expect(rosterVisits).toBe(0);

  for (const [body, count] of [
    ["@Shared", 1], // An earlier member also answers to Shared.
    ["@here @channel @all @everyone @room", 1],
    ["@Shared and ＠ＯＮＣＡＬＬ", 2],
    ["@ToruShared", 2],
  ]) {
    await env.DB.prepare("UPDATE channel_messages SET body=?1 WHERE org_id=?2 AND id='badge-room'").bind(body, ORG).run();
    await badge(count);
  }
  await env.DB.prepare("UPDATE channel_prefs SET level='mute' WHERE org_id=?1 AND login='toru' AND channel=?2").bind(ORG, dm).run();
  await badge(1);
  await env.DB.prepare("UPDATE channel_messages SET body='@toru' WHERE org_id=?1 AND id='badge-dm'").bind(ORG).run();
  await badge(2);
  await env.DB.prepare("UPDATE memberships SET created_at='2026-01-03T00:00:00.000Z' WHERE org_id=?1 AND user_github_id='9703'").bind(ORG).run();
  await env.DB.prepare("UPDATE channel_messages SET body='@Shared' WHERE org_id=?1 AND id='badge-room'").bind(ORG).run();
  await badge(2);
});

test("a direct conversation is the two people's, named by the other's handle", async () => {
  await post("/channels/messages", toru, { orgId: ORG, channel: `dm:${refs.Mika}`, body: "Can you check the lease?" });
  const mine = await (await get(`/channels/messages?${q({ orgId: ORG, channel: `dm:${refs.Mika}` })}`, toru)).json();
  expect(mine.messages).toHaveLength(1);
  const mikaRefs = Object.fromEntries((await (await get(`/channels?${q({ orgId: ORG })}`, mika)).json()).members.map((m) => [m.name, m.ref]));
  const theirs = await (await get(`/channels/messages?${q({ orgId: ORG, channel: `dm:${mikaRefs.Toru}` })}`, mika)).json();
  expect(theirs.messages[0]).toMatchObject({ body: "Can you check the lease?", channel: `dm:${mikaRefs.Toru}`, mine: false });
  // Kenji reading "his" conversation with Mika sees nothing of Toru's.
  const kenjiRefs = Object.fromEntries((await (await get(`/channels?${q({ orgId: ORG })}`, kenji)).json()).members.map((m) => [m.name, m.ref]));
  expect((await (await get(`/channels/messages?${q({ orgId: ORG, channel: `dm:${kenjiRefs.Mika}` })}`, kenji)).json()).messages).toEqual([]);
  // And the sidebar's activity lists it for the two of them only.
  const act = (await (await get(`/channels?${q({ orgId: ORG })}`, toru)).json()).activity;
  expect(act).toEqual([expect.objectContaining({ channel: `dm:${refs.Mika}`, preview: "Can you check the lease?", lastBy: "me" })]);
  expect((await (await get(`/channels?${q({ orgId: ORG })}`, kenji)).json()).activity).toEqual([]);
});

test("@AI turns a message into a decision written from the conversation, and says so in the channel", async () => {
  await post("/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "The roaster quote came in: +8% from Friday, same beans" });
  await post("/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", body: "Last year we declined +5% until the lease was settled" });
  let prompt;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    prompt = JSON.parse(opts.body);
    return { choices: [{ message: { content: null, tool_calls: [] } }] };
  });
  const res = await post("/channels/messages", toru, { orgId: ORG, channel: "b:cafe", body: "@AI @Mika approve the new roaster price" }, { OPENAI_API_KEY: "sk-test" });
  expect((await res.json()).deciding).toBe(true);
  const user = prompt.messages.find((m) => m.role === "user").content;
  expect(user).toContain("The roaster quote came in: +8% from Friday");
  expect(user).toContain("Last year we declined +5%");
  const { results } = await env.DB.prepare("SELECT data FROM cards WHERE org_id = ?1").bind(ORG).all();
  expect(results).toHaveLength(1);
  const card = JSON.parse(results[0].data);
  expect(card).toMatchObject({ recipientUserID: "u:mika@example.com", senderUserID: "toru", business: "cafe", status: "pending" });
  expect(card.sourceInstruction).toBe("@Mika approve the new roaster price");
  const { messages } = await (await get(`/channels/messages?${q({ orgId: ORG, channel: "b:cafe" })}`, toru)).json();
  const asked = messages.find((m) => m.body.startsWith("@AI"));
  expect(asked.cardId).toBe(card.id);
  const ai = messages[messages.length - 1];
  expect(ai).toMatchObject({ kind: "ai", cardId: card.id, authorName: null });
  expect(ai.body).toContain("Mika");
});

test("@AI asked a question answers it in the thread and makes no card", async () => {
  const savedGuidelines = await call(`/hx/rooms/guidelines?${q({ orgId: ORG, channel: "b:cafe" })}`, {
    method: "PUT", headers: headers(toru),
    body: JSON.stringify({ orgId: ORG, channel: "b:cafe", body: "Cite the source for each number.", version: 0 }),
  });
  expect(savedGuidelines.status).toBe(200);
  await post("/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "The roaster quote came in: +8% from Friday, same beans" });
  let prompt;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    prompt = JSON.parse(opts.body);
    return { choices: [{ message: { content: "+8% from Friday, same beans." } }] };
  });
  const res = await post("/channels/messages", toru, { orgId: ORG, channel: "b:cafe", body: "@AI 今の話を要約して" }, { OPENAI_API_KEY: "sk-test", OPENAI_MODEL: "gpt-4o-mini" });
  const { message, deciding } = await res.json();
  expect(deciding).toBe(false);
  expect(prompt.messages.find((m) => m.role === "system").content).toContain("Cite the source for each number.");
  const { results } = await env.DB.prepare("SELECT data FROM cards WHERE org_id = ?1").bind(ORG).all();
  expect(results).toHaveLength(0);
  expect(prompt.messages.find((m) => m.role === "user").content).toContain("The roaster quote came in");
  const { replies } = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: message.id })}`, toru)).json();
  expect(replies).toEqual([expect.objectContaining({ kind: "ai", body: "+8% from Friday, same beans." })]);
});

test("only words that ask for one make \"@AI\" a card", async () => {
  const { asksForDecision } = await import("../src/channels.js");
  expect(asksForDecision("@Mika approve the new roaster price")).toBe(true);
  expect(asksForDecision("店長に承認もらって")).toBe(true);
  expect(asksForDecision("これカードにして")).toBe(true);
  expect(asksForDecision("今の話を要約して")).toBe(false);
  expect(asksForDecision("what do you think about the new menu?")).toBe(false);
  expect(asksForDecision("@Mika の意見をまとめて")).toBe(false);
});

test("any message can be made a decision afterwards, once; in a direct conversation it goes to the other person", async () => {
  const { message } = await (await post("/channels/messages", toru, { orgId: ORG, channel: `dm:${refs.Kenji}`, body: "Sign off the menu photos by Thursday" })).json();
  const made = await post("/channels/decide", toru, { orgId: ORG, channel: `dm:${refs.Kenji}`, messageId: message.id }, { OPENAI_API_KEY: undefined });
  expect(made.status).toBe(202);
  const card = JSON.parse((await env.DB.prepare("SELECT data FROM cards WHERE org_id = ?1").bind(ORG).first()).data);
  expect(card.recipientUserID).toBe("kenji");
  const again = await post("/channels/decide", toru, { orgId: ORG, channel: `dm:${refs.Kenji}`, messageId: message.id });
  expect(again.status).toBe(409);
  // Mika is not in that conversation and cannot reach its messages.
  const mikaRefs = Object.fromEntries((await (await get(`/channels?${q({ orgId: ORG })}`, mika)).json()).members.map((m) => [m.name, m.ref]));
  expect((await post("/channels/decide", mika, { orgId: ORG, channel: `dm:${mikaRefs.Kenji}`, messageId: message.id })).status).toBe(404);
});

test("a double click, or two people at once, make one decision from a message, not two", async () => {
  const { message } = await (await post("/channels/messages", toru, { orgId: ORG, channel: "b:cafe", body: "Approve the new roaster price" })).json();
  const ask = () => post("/channels/decide", toru, { orgId: ORG, channel: "b:cafe", messageId: message.id }, { OPENAI_API_KEY: undefined });
  const statuses = (await Promise.all([ask(), ask()])).map((r) => r.status).sort();
  expect(statuses).toEqual([202, 409]);
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE org_id = ?1").bind(ORG).first();
  expect(n).toBe(1);
  // Done, the claim goes: the message is a decision now, and says so.
  expect((await ask()).status).toBe(409);
  const { n: claims } = await env.DB.prepare("SELECT COUNT(*) AS n FROM ingested_items WHERE connector = 'claim:decide'").first();
  expect(claims).toBe(0);
});

test("what a channel says is context for Ask and for routines", async () => {
  await post("/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "Beans are 20% cheaper at the new place" });
  const talk = await recentBusinessTalk(env.DB, ORG, ["cafe"]);
  expect(talk).toEqual([expect.objectContaining({ channel: "#cafe", who: "Mika", text: "Beans are 20% cheaper at the new place" })]);
  const { saveCard } = await import("../src/db.js");
  await saveCard(env.DB, ORG, { id: "c1", recipientUserID: "toru", senderUserID: "kenji", title: "Switch roaster", business: "cafe", status: "pending", createdAt: new Date().toISOString() });
  let prompt;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    prompt = JSON.parse(opts.body);
    return { choices: [{ message: { content: "Mika says the new place is 20% cheaper." } }] };
  });
  const res = await post("/ai/ask", toru, { orgId: ORG, cardId: "c1", question: "Why switch?" }, { OPENAI_API_KEY: "sk-test" });
  expect(res.status).toBe(200);
  expect(prompt.messages[1].content).toContain("Beans are 20% cheaper at the new place");
});

test('agent status batches require every source message to remain readable in the current conversation', async () => {
  const {message: publicRow} = await (await post('/channels/messages', toru, {orgId: ORG, channel: 'b:cafe', body: 'Public request'})).json();
  const {message: privateRow} = await (await post('/channels/messages', toru, {orgId: ORG, channel: `dm:${refs.Mika}`, body: 'Private request'})).json();
  let calls = 0;
  const runner = {idFromName: name => name, get: () => ({fetch: async (_url, init) => {
    calls++;
    const input = JSON.parse(init.body);
    expect(input).toEqual({orgId: ORG, rowIds: [publicRow.id]});
    return Response.json({results: [{rowId: publicRow.id, status: 'finished', answered: 1, version: 42}]});
  }})};
  const status = (ids, token = mika, over = {AGENT_RUNNER: runner}) => {
    const query = new URLSearchParams({orgId: ORG, channel: 'b:cafe'});
    ids.forEach(id => query.append('messageId', id));
    return call(`/channels/agent-runs?${query}`, {headers: headers(token)}, over);
  };
  const response = await status([publicRow.id]);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({available: true, results: [{rowId: publicRow.id, status: 'finished', answered: 1, version: 42}]});
  expect((await status([publicRow.id, privateRow.id])).status).toBe(404);
  expect((await status(['missing'])).status).toBe(404);
  expect((await status([publicRow.id], outsider)).status).toBe(403);
  expect((await status([publicRow.id], '')).status).toBe(401);
  expect((await status([publicRow.id, publicRow.id])).status).toBe(400);
  expect(calls).toBe(1);
  expect(await (await status([publicRow.id], mika, {AGENT_RUNNER: undefined})).json()).toEqual({available: false, results: [{rowId: publicRow.id, status: 'unknown', answered: 0}]});
  await env.DB.prepare('UPDATE channel_messages SET deleted_at = ?1 WHERE org_id = ?2 AND id = ?3').bind(new Date().toISOString(), ORG, publicRow.id).run();
  expect((await status([publicRow.id])).status).toBe(404);
  expect(calls).toBe(1);
});
