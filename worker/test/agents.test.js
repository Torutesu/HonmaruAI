import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { fetchMock } from "./helpers/fetch-mock.js";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { agentTalkFilter, agentsCalled, requestFor, parseAgentMarkdown, agentMarkdown, cleanAgentHandle, PRESETS, presetsFor, readResponse, forChat, MAX_CALLED, askAgent } from "../src/customAgents.js";
import { mayRunAgent } from "../src/harness/agents.js";
import { waitForAgentCancellation } from "../src/agentCancellation.js";

// Agents a team writes for itself: "@hayao" answers in the thread under the
// message that named it, as its Markdown instructions say. A team agent is
// everyone's to call and improve; a personal one answers only its owner.

const ORG = "personal:agents";
let toru; let mika; let kenji; let guest;
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const settle = async () => { while (pending.length) await pending.shift(); };
const call = async (path, init, over = {}) => {
  const res = await worker.fetch(new Request("https://example.com" + path, init), { ...env, OPENAI_API_KEY: undefined, ...over }, ctx);
  await settle();
  return res;
};
const headers = (token) => ({ "content-type": "application/json", "x-session-token": token });
const send = (method, path, token, body, over) => call(path, { method, headers: headers(token), body: JSON.stringify(body) }, over);
const get = (path, token) => call(path, { headers: headers(token) });
const permitPeer = async (targetAgentId, sourceAgentId) => {
  // These fixtures create legacy team Agents in Simple mode. Give them the
  // managed profiles required by the peer-role ACL before granting the role.
  for (const agentId of [targetAgentId, sourceAgentId]) {
    await env.DB.prepare(`INSERT OR IGNORE INTO hx_agent_profiles(org_id,agent_id,access,people,updated_by,updated_at) VALUES (?1,?2,'everyone','[]','8801','test')`).bind(ORG,agentId).run();
  }
  return env.DB.prepare(`INSERT OR IGNORE INTO hx_agent_agent_members(org_id,agent_id,member_agent_id,role,updated_by,updated_at) VALUES (?1,?2,?3,'member','8801','test')`).bind(ORG,targetAgentId,sourceAgentId).run();
};
const q = (o) => new URLSearchParams(o).toString();

const HAYAO = `---
name: Hayao
handle: hayao
emoji: 🎨
description: Art direction for the cafe
scope: team
---

# Hayao

You are the cafe's art director. Answer with *one* clear visual direction.`;

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const { createSession, upsertUser, upsertMembership, upsertBusiness } = await import("../src/db.js");
  for (const [id, login, name, role] of [["8801", "toru", "Toru", "admin"], ["8802", "mika", "Mika", "member"], ["8803", "kenji", "Kenji", "member"], ["8804", "gus", "Gus", "guest"]]) {
    await upsertUser(env.DB, { githubId: id, login, name, avatarUrl: null, locale: "en" });
    await upsertMembership(env.DB, ORG, id, role);
  }
  await upsertBusiness(env.DB, ORG, { name: "Cafe", createdBy: "8801" });
  toru = await createSession(env.DB, "8801", "gho_t");
  mika = await createSession(env.DB, "8802", "gho_m");
  kenji = await createSession(env.DB, "8803", "gho_k");
  guest = await createSession(env.DB, "8804", "gho_g");
  fetchMock.activate();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

test("a handle is letters and numbers, and never a word @ already means", () => {
  expect(cleanAgentHandle("@Hayao")).toBe("hayao");
  expect(cleanAgentHandle("＠秘書")).toBe("秘書");
  expect(cleanAgentHandle("ai")).toBeNull();
  expect(cleanAgentHandle("x")).toBeNull();
  expect(cleanAgentHandle("has space")).toBeNull();
});

test("a .md file is the agent: front matter for its face, the rest its instructions, and back again", () => {
  const parsed = parseAgentMarkdown(HAYAO);
  expect(parsed).toMatchObject({ name: "Hayao", handle: "hayao", emoji: "🎨", description: "Art direction for the cafe", scope: "team" });
  expect(parsed.instructions).toMatch(/^# Hayao\n\nYou are the cafe's art director/);
  const again = parseAgentMarkdown(agentMarkdown({ ...parsed }));
  expect(again).toEqual(parsed);
  // No front matter: all instructions, named by the first heading.
  expect(parseAgentMarkdown("# 経理の鬼\n\n経費を厳しく見る。")).toMatchObject({ name: "経理の鬼", instructions: "# 経理の鬼\n\n経費を厳しく見る。" });
  // A description with a colon survives the trip.
  expect(parseAgentMarkdown(agentMarkdown({ name: "A", handle: "aa", description: "Note: be brief", instructions: "x" })).description).toBe("Note: be brief");
});

test("one message may call five agents at a time, and no more", () => {
  expect(MAX_CALLED).toBe(5);
  const agents = ["a1", "a2", "a3", "a4", "a5", "a6"].map((handle, i) => ({ id: String(i + 1), handle, scope: "team" }));
  expect(agentsCalled("@a1 @a2 @a3 @a4 @a5 plan the launch", agents).map((a) => a.id)).toEqual(["1", "2", "3", "4", "5"]);
  expect(agentsCalled("@a1 @a2 @a3 @a4 @a5 @a6 all of you", agents)).toHaveLength(5);
  // The same agent named twice is still one agent.
  expect(agentsCalled("@a1 @a1 @a2", agents).map((a) => a.id)).toEqual(["1", "2"]);
});

test("a message calls the agents it names, the particle going with the name", () => {
  const agents = [{ id: "1", handle: "hayao", scope: "team" }, { id: "2", handle: "秘書", scope: "team" }, { id: "3", handle: "hayao", scope: "personal" }];
  expect(agentsCalled("@hayaoに ポスター案を", agents).map((a) => a.id)).toEqual(["3"]);
  expect(agentsCalled("@秘書 まとめて。 @hayao も見て", agents).map((a) => a.id)).toEqual(["2", "3"]);
  expect(agentsCalled("mail hayao@cafe.jp", agents)).toEqual([]);
  expect(requestFor("@hayaoに ポスター案を考えて", { handle: "hayao" })).toBe("ポスター案を考えて");
  expect(requestFor("Hi @hayao, what colour?", { handle: "hayao" })).toBe("Hi what colour?");
  // Called right after Japanese, the name still comes out of the request.
  expect(requestFor("ポスター案を考えて＠hayao", { handle: "hayao" })).toBe("ポスター案を考えて");
});

test("Harness can address an Agent by its natural name without changing Simple mode", () => {
  const agents = [
    { id: "1", handle: "hayao", name: "Hayao", scope: "team" },
    { id: "2", handle: "secretary", name: "秘書", scope: "team" },
  ];
  expect(agentsCalled("Hayao, please review this draft", agents)).toEqual([]);
  expect(agentsCalled("Hayao, please review this draft", agents, { naturalNames: true }).map((a) => a.id)).toEqual(["1"]);
  expect(agentsCalled("秘書にこれをまとめて", agents, { naturalNames: true }).map((a) => a.id)).toEqual(["2"]);
  expect(requestFor("Hayao, please review this draft", agents[0])).toBe("Hayao, please review this draft");
  expect(requestFor("Hayao, please review this draft", agents[0], { naturalNames: true })).toBe("please review this draft");
  expect(requestFor("秘書にこれをまとめて", agents[1], { naturalNames: true })).toBe("これをまとめて");
  expect(agentsCalled("Hayao wrote the old draft", agents, { naturalNames: true })).toEqual([]);
  expect(agentsCalled("mail hayao@example.com", agents, { naturalNames: true })).toEqual([]);
  expect(agentsCalled("> Hayao, please review this\n`秘書にまとめて`", agents, { naturalNames: true })).toEqual([]);
});

test("presets come in the reader's language, and one becomes a team agent anyone can call and improve", async () => {
  expect(presetsFor("ja").find((p) => p.id === "secretary")).toMatchObject({ name: "秘書", handle: "secretary" });
  expect(presetsFor("es").find((p) => p.id === "secretary").name).toBe("Secretary");
  const listed = await (await get(`/channels/agents?${q({ orgId: ORG })}`, toru)).json();
  expect(listed.agents).toEqual([]);
  expect(listed.presets).toHaveLength(PRESETS.length);
  const preset = listed.presets.find((p) => p.id === "secretary");

  const made = await send("POST", "/channels/agents", toru, { orgId: ORG, preset: "secretary", ...preset, scope: "team" });
  expect(made.status).toBe(201);
  const { agent } = await made.json();
  expect(agent).toMatchObject({ handle: "secretary", scope: "team", mine: true, canEdit: true, canDelete: true, preset: "secretary" });
  expect(agent.markdown).toContain("handle: secretary");
  expect(JSON.stringify(agent)).not.toContain("toru");

  // Mika sees it, may improve it, may not delete it.
  const seen = await (await get(`/channels/agents?${q({ orgId: ORG })}`, mika)).json();
  expect(seen.agents[0]).toMatchObject({ handle: "secretary", mine: false, canEdit: true, canDelete: false, createdByName: "Toru" });
  const changed = await send("PUT", "/channels/agents", mika, { orgId: ORG, id: agent.id, instructions: "Summarise in three bullets." });
  expect(changed.status).toBe(200);
  expect((await changed.json()).agent).toMatchObject({ instructions: "Summarise in three bullets.", updatedByName: "Mika", scope: "team" });
  expect((await send("DELETE", "/channels/agents", mika, { orgId: ORG, id: agent.id })).status).toBe(403);
  // The overview carries it for @ suggestions.
  const overview = await (await get(`/channels?${q({ orgId: ORG })}`, kenji)).json();
  expect(overview.agents).toEqual([expect.objectContaining({ handle: "secretary", scope: "team" })]);
  // Written to the audit log, as the team's.
  const { results } = await env.DB.prepare("SELECT action FROM audit_events WHERE org_id = ?1 ORDER BY seq").bind(ORG).all();
  expect(results.map((r) => r.action)).toEqual(["agent.created", "agent.updated"]);
});

test("the overview batches callable agent checks by first visible placement", async () => {
  const db = env.DB;
  await db.batch([
    db.prepare(`INSERT INTO businesses (org_id, slug, name, private, created_at)
      VALUES (?1, 'archive', 'Archive', 1, 'test'), (?1, 'design', 'Design', 0, 'test')`).bind(ORG),
    db.prepare(`INSERT INTO custom_agents (org_id, id, handle, name, scope, owner_login, instructions, created_at, updated_at)
      SELECT ?1, value, value, value, CASE WHEN value IN ('team', 'restricted') THEN 'team' ELSE 'personal' END,
        'mika', 'Help', 'test', 'test' FROM json_each(?2)`)
      .bind(ORG, JSON.stringify(['team', 'legacy-a', 'legacy-b', 'legacy-c', 'restricted', 'hidden'])),
    db.prepare(`INSERT INTO hx_agent_profiles (org_id, agent_id, access, updated_at)
      VALUES (?1, 'restricted', 'private', 'test')`).bind(ORG),
    db.prepare(`INSERT INTO channel_agents (org_id, channel, agent_id, added_by, added_at) VALUES
      (?1, 'b:cafe', 'team', 'mika', 'test'), (?1, 'b:cafe', 'legacy-a', 'mika', 'test'),
      (?1, 'b:cafe', 'legacy-b', 'mika', 'test'), (?1, 'b:cafe', 'restricted', 'mika', 'test'),
      (?1, 'b:design', 'legacy-a', 'mika', 'test'), (?1, 'b:design', 'legacy-c', 'mika', 'test'),
      (?1, 'b:archive', 'legacy-a', 'mika', 'test'), (?1, 'b:archive', 'hidden', 'mika', 'test')`).bind(ORG),
  ]);

  const checkedRooms = [];
  const overview = async ({ removePlacement = false } = {}) => {
    const res = await call(`/channels?${q({ orgId: ORG })}`, { headers: headers(kenji) }, { DB: {
      batch: (statements) => db.batch(statements),
      prepare(sql) {
        const statement = db.prepare(sql);
        if (!sql.startsWith('SELECT agent_id FROM channel_agents WHERE')) return statement;
        return { bind(orgId, channel) {
          return { async all() {
            checkedRooms.push(channel);
            if (removePlacement && channel === 'b:cafe') {
              await db.prepare(`DELETE FROM channel_agents WHERE org_id = ?1 AND channel = ?2 AND agent_id = 'legacy-a'`)
                .bind(orgId, channel).run();
            }
            return statement.bind(orgId, channel).all();
          } };
        } };
      },
    } });
    expect(res.status).toBe(200);
    return (await res.json()).agents;
  };

  expect(await overview()).toEqual([
    expect.objectContaining({ id: 'team', channels: ['b:cafe'] }),
    expect.objectContaining({ id: 'legacy-a', channels: ['b:cafe', 'b:design'], placed: true }),
    expect.objectContaining({ id: 'legacy-b', channels: ['b:cafe'], placed: true }),
    expect.objectContaining({ id: 'legacy-c', channels: ['b:design'], placed: true }),
  ]);
  expect(checkedRooms).toEqual(['b:cafe', 'b:design']);

  // A stale placement list cannot grant the agent, even with another readable placement.
  expect((await overview({ removePlacement: true })).map(agent => agent.id)).toEqual(['team', 'legacy-b', 'legacy-c']);
});

test("a handle that means someone else, an agent already, or nothing is refused; a guest makes none", async () => {
  expect((await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO })).status).toBe(201);
  expect((await send("POST", "/channels/agents", mika, { orgId: ORG, markdown: HAYAO })).status).toBe(409);
  expect((await send("POST", "/channels/agents", mika, { orgId: ORG, name: "Mika bot", handle: "mika", instructions: "x" })).status).toBe(409);
  expect((await send("POST", "/channels/agents", mika, { orgId: ORG, name: "AI", handle: "ai", instructions: "x" })).status).toBe(400);
  expect((await send("POST", "/channels/agents", mika, { orgId: ORG, name: "Empty", handle: "empty" })).status).toBe(400);
  expect((await send("POST", "/channels/agents", guest, { orgId: ORG, name: "Mine", handle: "mine", instructions: "x" })).status).toBe(403);
  // A group cannot take an agent's name either.
  expect((await send("POST", "/channels/usergroups", toru, { orgId: ORG, handle: "hayao", refs: [] })).status).toBe(409);
});

test("@hayao answers in the thread under the message, as itself, from its instructions and the message it was called with", async () => {
  await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO });
  const launch = (await (await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", body: "Autumn menu launches on the 1st" })).json()).message;
  await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", body: "UNRELATED: the hotel budget" });
  let prompt;
  // A model that cannot search: the ordinary answer.
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(400, { error: { message: "web_search not supported" } }).times(2);
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    prompt = JSON.parse(opts.body);
    return { choices: [{ message: { content: "Warm amber and chestnut brown, hand-drawn type." } }], usage: { prompt_tokens: 10, completion_tokens: 8 } };
  });
  const sent = await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@hayao ポスターの方向性をください", replyTo: launch.id }, { OPENAI_API_KEY: "sk-test" });
  expect(sent.status).toBe(201);
  const asked = (await sent.json()).message;

  const system = prompt.messages.find((m) => m.role === "system").content;
  const user = prompt.messages.find((m) => m.role === "user").content;
  expect(system).toContain("You are the cafe's art director");
  expect(system).toContain("🎨 Hayao (@hayao)");
  // What it answers, and nothing else the channel was saying.
  expect(user).toContain("Autumn menu launches on the 1st");
  expect(user).not.toContain("UNRELATED");
  expect(user).toContain("Request to you (@hayao): ポスターの方向性をください");
  expect(user).toContain("Asked by: Mika");

  const thread = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: asked.id })}`, kenji)).json();
  expect(thread.parent.replyCount).toBe(1);
  expect(thread.replies).toEqual([expect.objectContaining({
    kind: "agent", body: "Warm amber and chestnut brown, hand-drawn type.", authorName: "Hayao", authorRef: null, mine: false,
    agent: expect.objectContaining({ handle: "hayao", name: "Hayao", emoji: "🎨" }),
  })]);
  // Mika hears it the way a teammate's reply would reach her.
  const queued = await env.DB.prepare("SELECT login, reason FROM push_queue WHERE org_id = ?1 AND message_id = ?2").bind(ORG, thread.replies[0].id).all();
  expect(queued.results).toEqual([{ login: "mika", reason: "thread" }]);
  // It was a model call, on the books.
  const calls = await env.DB.prepare("SELECT purpose FROM ai_calls WHERE org_id = ?1").bind(ORG).all();
  expect(calls.results.map((r) => r.purpose)).toEqual(["agent"]);
  // Deleted, what it said keeps its name.
  const { agents } = await (await get(`/channels/agents?${q({ orgId: ORG })}`, toru)).json();
  expect((await send("DELETE", "/channels/agents", toru, { orgId: ORG, id: agents[0].id })).status).toBe(200);
  const later = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: asked.id })}`, kenji)).json();
  expect(later.replies[0]).toMatchObject({ authorName: "Hayao", agent: expect.objectContaining({ emoji: "🎨" }) });
});

test("five agents called in one message all answer, side by side rather than one after another", async () => {
  for (const n of [1, 2, 3, 4, 5]) {
    expect((await send("POST", "/channels/agents", toru, { orgId: ORG, name: `Agent ${n}`, handle: `helper${n}`, instructions: `You are helper ${n}.` })).status).toBe(201);
  }
  // Each agent tries research twice (refused), then answers with a plain
  // call that takes 400 ms: one after another, five would take two seconds.
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(400, { error: { message: "web_search not supported" } }).times(10);
  // Peak overlapping model calls, not wall-clock time: five in parallel
  // reach 5; one after another never leaves 1. CI clock speed does not matter.
  let active = 0;
  let peak = 0;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, async (opts) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 80));
    active -= 1;
    const system = JSON.parse(opts.body).messages.find((m) => m.role === "system").content;
    const who = /helper (\d)/.exec(system)?.[1] || "?";
    return { choices: [{ message: { content: `Answer from helper ${who}` } }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
  }).times(5);
  const sent = await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@helper1 @helper2 @helper3 @helper4 @helper5 plan the launch" }, { OPENAI_API_KEY: "sk-test" });
  expect(sent.status).toBe(201);
  const asked = (await sent.json()).message;
  const thread = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: asked.id })}`, kenji)).json();
  expect(thread.replies.map((r) => r.body).sort()).toEqual([1, 2, 3, 4, 5].map((n) => `Answer from helper ${n}`));
  expect(peak).toBe(5);
}, 20_000);

test("a metered allowance left at one call answers one agent and tells the rest they are out", async () => {
  for (const n of [1, 2, 3, 4, 5]) {
    expect((await send("POST", "/channels/agents", toru, { orgId: ORG, name: `Agent ${n}`, handle: `helper${n}`, instructions: `You are helper ${n}.` })).status).toBe(201);
  }
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare("INSERT INTO ai_usage (user_github_id, day, used) VALUES (?1, ?2, 199)").bind("8802", day).run();
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(400, { error: { message: "web_search not supported" } }).times(2);
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, () => (
    { choices: [{ message: { content: "Answer from helper 1" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }
  )).times(1);
  const sent = await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@helper1 @helper2 @helper3 @helper4 @helper5 go" }, { OPENAI_API_KEY: "sk-test" });
  expect(sent.status).toBe(201);
  const asked = (await sent.json()).message;
  const thread = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: asked.id })}`, kenji)).json();
  const bodies = thread.replies.map((r) => r.body).sort();
  expect(bodies.filter((b) => b === "Answer from helper 1")).toHaveLength(1);
  expect(bodies.filter((b) => b.includes("today's AI answers"))).toHaveLength(4);
  const used = await env.DB.prepare("SELECT used FROM ai_usage WHERE user_github_id = ?1 AND day = ?2").bind("8802", day).first();
  expect(used.used).toBe(200);
});

test("a personal agent answers only its owner; with no model, the agent says so rather than staying silent", async () => {
  await send("POST", "/channels/agents", mika, { orgId: ORG, name: "My notes", handle: "notes", instructions: "Keep my notes.", scope: "personal" });
  expect((await (await get(`/channels/agents?${q({ orgId: ORG })}`, kenji)).json()).agents).toEqual([]);
  // Kenji naming it calls nothing.
  const byKenji = await (await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", body: "@notes hello" })).json();
  const none = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: byKenji.message.id })}`, kenji)).json();
  expect(none.replies).toEqual([]);
  // Kenji may have his own @notes.
  expect((await send("POST", "/channels/agents", kenji, { orgId: ORG, name: "Notes", handle: "notes", instructions: "x", scope: "personal" })).status).toBe(201);
  // Mika's, with no model on this deployment: an answer that says why.
  const byMika = await (await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@notes remember the lease date" })).json();
  const said = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: byMika.message.id })}`, mika)).json();
  expect(said.replies).toHaveLength(1);
  expect(said.replies[0]).toMatchObject({ kind: "agent", authorName: "My notes" });
  expect(said.replies[0].body).toContain("no AI model");
});

test("a conversation with an agent is one person's, and the agent answers everything said in it, in the conversation", async () => {
  const made = await (await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO })).json();
  const view = `ag:${made.agent.id}`;
  let prompt;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    prompt = JSON.parse(opts.body);
    return { choices: [{ message: { content: "Deep green, gold leaf." } }] };
  });
  // No @ needed: in the agent's own conversation, it is spoken to.
  const sent = await send("POST", "/channels/messages", mika, { orgId: ORG, channel: view, body: "What colour for the menu?" }, { OPENAI_API_KEY: "sk-test" });
  expect(sent.status).toBe(201);
  expect(prompt.messages[1].content).toContain("a direct conversation with you");
  const { messages } = await (await get(`/channels/messages?${q({ orgId: ORG, channel: view })}`, mika)).json();
  expect(messages.map((m) => [m.kind, m.body, m.parentId])).toEqual([
    ["message", "What colour for the menu?", null],
    ["agent", "Deep green, gold leaf.", null],
  ]);
  expect(messages[1]).toMatchObject({ channel: view, authorName: "Hayao" });
  // Kenji's conversation with the same agent is his own: empty.
  const his = await (await get(`/channels/messages?${q({ orgId: ORG, channel: view })}`, kenji)).json();
  expect(his.messages).toEqual([]);
  // It shows in Mika's list of conversations, and nobody else's.
  const mine = await (await get(`/channels?${q({ orgId: ORG })}`, mika)).json();
  expect(mine.activity.map((a) => a.channel)).toContain(view);
  const theirs = await (await get(`/channels?${q({ orgId: ORG })}`, kenji)).json();
  expect(theirs.activity.map((a) => a.channel)).not.toContain(view);
  // Mika hears the answer as a direct message.
  const queued = await env.DB.prepare("SELECT login, reason FROM push_queue WHERE org_id = ?1 AND message_id = ?2").bind(ORG, messages[1].id).all();
  expect(queued.results).toEqual([{ login: "mika", reason: "direct" }]);
});

test("someone else's personal agent has no conversation to open", async () => {
  const made = await (await send("POST", "/channels/agents", mika, { orgId: ORG, name: "Diary", handle: "diary", instructions: "x", scope: "personal" })).json();
  expect((await get(`/channels/messages?${q({ orgId: ORG, channel: `ag:${made.agent.id}` })}`, kenji)).status).toBe(404);
  expect((await get(`/channels/messages?${q({ orgId: ORG, channel: `ag:${made.agent.id}` })}`, mika)).status).toBe(200);
});

test("in its own conversation an agent reads the team's past decisions; in a channel it does not", async () => {
  const made = await (await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO })).json();
  const { saveCard } = await import("../src/db.js");
  await saveCard(env.DB, ORG, { id: "c-roast", recipientUserID: "mika", senderUserID: "kenji", title: "Switch roaster supplier", status: "approved", createdAt: new Date().toISOString(), decision: { action: "approve", actorUserID: "mika", decidedAt: new Date().toISOString() } });
  const prompts = [];
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    prompts.push(JSON.parse(opts.body).messages[1].content);
    return { choices: [{ message: { content: "ok" } }] };
  }).times(2);
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: `ag:${made.agent.id}`, body: "What did we decide about the roaster supplier?" }, { OPENAI_API_KEY: "sk-test" });
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@hayao what about the roaster supplier?" }, { OPENAI_API_KEY: "sk-test" });
  expect(prompts[0]).toContain("Switch roaster supplier");
  expect(prompts[1]).not.toContain("Switch roaster supplier");
});

test("in a guest's own conversation an agent reads only the decisions the guest is on", async () => {
  const made = await (await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO })).json();
  const { saveCard } = await import("../src/db.js");
  const { addMembers } = await import("../src/access.js");
  await addMembers(env.DB, { orgId: ORG, key: "b:cafe", logins: ["gus"], addedBy: "toru" });
  const decided = { status: "approved", createdAt: new Date().toISOString(), decision: { action: "approve", actorUserID: "mika", decidedAt: new Date().toISOString() } };
  await saveCard(env.DB, ORG, { ...decided, id: "c-roast", recipientUserID: "mika", senderUserID: "kenji", title: "Switch roaster supplier", business: "cafe" });
  await saveCard(env.DB, ORG, { ...decided, id: "c-other", recipientUserID: "mika", senderUserID: "kenji", title: "Roaster contract for the hotel" });
  await saveCard(env.DB, ORG, { ...decided, id: "c-gus", recipientUserID: "gus", senderUserID: "toru", title: "Roaster tasting with Gus", business: "cafe" });
  const prompts = [];
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    prompts.push(JSON.parse(opts.body).messages[1].content);
    return { choices: [{ message: { content: "ok" } }] };
  });
  const sent = await send("POST", "/channels/messages", guest, { orgId: ORG, channel: `ag:${made.agent.id}`, body: "What did we decide about the roaster?" }, { OPENAI_API_KEY: "sk-test" });
  expect(sent.status).toBe(201);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("Roaster tasting with Gus");
  expect(prompts[0]).not.toContain("Switch roaster supplier");
  expect(prompts[0]).not.toContain("Roaster contract for the hotel");
});

test("an agent researches with a reasoning model, web search and its own tools, and answers with what it found, and where", async () => {
  const made = await (await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO })).json();
  const asked = [];
  // Round 1: it searched the web, and asks to read a page in full.
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(200, (opts) => {
    asked.push(JSON.parse(opts.body));
    return {
      id: "resp_1", model: "gpt-5-mini",
      output: [
        { type: "reasoning", summary: [] },
        { type: "web_search_call", status: "completed", action: { type: "search", query: "Blue Bottle Kyoto", sources: [{ type: "url", url: "https://example.com/news" }] } },
        { type: "function_call", call_id: "call_1", name: "read_url", arguments: JSON.stringify({ url: "https://bluebottle.example/kyoto" }) },
      ],
      usage: { input_tokens: 400, output_tokens: 90 },
    };
  });
  fetchMock.get("https://r.jina.ai").intercept({ path: "/https://bluebottle.example/kyoto", method: "GET" })
    .reply(200, "Title: Kyoto cafes\n\nMarkdown Content:\nThree Kyoto cafes: Nanzenji (2018), Rokkaku (2020), Kyoto Station (2025).");
  // Round 2: it has read the page, and answers.
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(200, (opts) => {
    asked.push(JSON.parse(opts.body));
    return {
      id: "resp_2", model: "gpt-5-mini",
      output: [{ type: "message", content: [{ type: "output_text", text: "## 結論\n**Blue Bottle** has 3 Kyoto cafes; the newest opened in 2025.", annotations: [
        { type: "url_citation", url: "https://bluebottle.example/kyoto", title: "Kyoto cafes" },
      ] }] }],
      usage: { input_tokens: 900, output_tokens: 120 },
    };
  });
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: `ag:${made.agent.id}`, body: "Blue Bottleの京都出店を調べて" }, { OPENAI_API_KEY: "sk-test" });

  const [first, second] = asked;
  expect(first.model).toBe("gpt-5-mini");
  expect(first.reasoning).toEqual({ effort: "medium" });
  expect(first.tools[0]).toMatchObject({ type: "web_search", search_context_size: "high" });
  expect(first.tools.slice(1).map((t) => t.name)).toEqual(["read_url", "search_team_decisions", "search_room_history"]);
  expect(first.tools[1]).toMatchObject({ type: "function", strict: true, parameters: { additionalProperties: false, required: ["url"] } });
  expect(first.instructions).toContain("Deliver findings, never a plan");
  expect(first.instructions).toContain("read them in full");
  expect(first.input).toContain("Blue Bottleの京都出店を調べて");
  // The page's text went back on the same thread of reasoning.
  expect(second.previous_response_id).toBe("resp_1");
  expect(second.input).toEqual([{ type: "function_call_output", call_id: "call_1", output: expect.stringContaining("Three Kyoto cafes") }]);

  const { messages } = await (await get(`/channels/messages?${q({ orgId: ORG, channel: `ag:${made.agent.id}` })}`, mika)).json();
  expect(messages[1].body).toBe("*結論*\n*Blue Bottle* has 3 Kyoto cafes; the newest opened in 2025.\n\n*Sources*\n- Kyoto cafes: https://bluebottle.example/kyoto");
  // Two model rounds, and the one web search the first ran, at its own price.
  const calls = await env.DB.prepare("SELECT purpose, model, usd FROM ai_calls WHERE org_id = ?1 ORDER BY rowid").bind(ORG).all();
  expect(calls.results.map((r) => r.model)).toEqual(["gpt-5-mini", "web_search", "gpt-5-mini"]);
  expect(calls.results[1]).toMatchObject({ purpose: "agent", usd: 0.01 });
});

test("Harness auto-research honors per-agent native source grants", async () => {
  const made = await (await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO })).json();
  await send("PUT", "/orgs/mode", toru, { orgId: ORG, mode: "harness" });
  const connectedAt = new Date().toISOString();
  await env.DB.prepare("INSERT INTO connector_sync_state (user_github_id,synced_at,org_id) VALUES ('8802',?1,?2)")
    .bind(connectedAt, ORG).run();
  await env.DB.prepare("INSERT INTO connector_config (user_github_id,connector,config,updated_at) VALUES ('8802','notion',?1,?2)")
    .bind(JSON.stringify({ connected: true }), connectedAt).run();

  const prompts = [];
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(200, (opts) => {
    prompts.push(JSON.parse(opts.body));
    return { id: `resp_${prompts.length}`, model: "gpt-5-mini", output: [{ type: "message", content: [{ type: "output_text", text: "Done." }] }], usage: { input_tokens: 50, output_tokens: 10 } };
  }).times(2);

  let notionSearches = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.origin === "https://backend.composio.dev") {
      notionSearches += 1;
      return Response.json({ results: [{ response: { data: { results: [{
        properties: { Title: { type: "title", title: [{ plain_text: "Private payroll policy" }] }, Notes: { type: "rich_text", rich_text: [{ plain_text: "Never share payroll details." }] } },
        url: "https://notion.so/private-payroll-policy",
      }] } } }] });
    }
    return realFetch(input, init);
  };
  try {
    await send("POST", "/channels/messages", mika, { orgId: ORG, channel: `ag:${made.agent.id}`, body: "Find our payroll policy" }, { OPENAI_API_KEY: "sk-test", COMPOSIO_API_KEY: "ck-test" });
    expect(notionSearches).toBe(0);
    expect(JSON.stringify(prompts[0])).not.toContain("Private payroll policy");

    const grant = await send("POST", `/hx/agents/${made.agent.id}/apps`, mika, { orgId: ORG, source: "notion" }, { COMPOSIO_API_KEY: "ck-test" });
    expect(grant.status).toBe(200);
    await send("POST", "/channels/messages", mika, { orgId: ORG, channel: `ag:${made.agent.id}`, body: "Find our payroll policy" }, { OPENAI_API_KEY: "sk-test", COMPOSIO_API_KEY: "ck-test" });
    expect(notionSearches).toBe(1);
    expect(JSON.stringify(prompts[1])).toContain("Private payroll policy");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Harness auto-research uses a shared Notion owner for share-only and locally connected ungranted callers", async () => {
  const made = await (await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO })).json();
  await send("PUT", "/orgs/mode", toru, { orgId: ORG, mode: "harness" });
  const connectedAt = new Date().toISOString();
  await env.DB.prepare("INSERT INTO connector_sync_state (user_github_id,synced_at,org_id) VALUES ('8802',?1,?2)")
    .bind(connectedAt, ORG).run();
  await env.DB.prepare("INSERT INTO connector_config (user_github_id,connector,config,updated_at) VALUES ('8802','notion',?1,?2)")
    .bind(JSON.stringify({ connected: true }), connectedAt).run();

  const share = await send("POST", `/hx/agents/${made.agent.id}/apps`, mika,
    { orgId: ORG, source: "notion", shareWithAgent: true }, { COMPOSIO_API_KEY: "ck-test" });
  expect(share.status).toBe(200);

  const prompts = [];
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(200, (opts) => {
    prompts.push(JSON.parse(opts.body));
    return { id: `shared_${prompts.length}`, model: "gpt-5-mini", output: [{ type: "message", content: [{ type: "output_text", text: "Done." }] }], usage: { input_tokens: 50, output_tokens: 10 } };
  }).times(2);

  const realFetch = globalThis.fetch;
  const searchedAccounts = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.origin === "https://backend.composio.dev") {
      searchedAccounts.push(JSON.parse(init.body).user_id);
      return Response.json({ results: [{ response: { data: { results: [{
        properties: { Title: { type: "title", title: [{ plain_text: "Shared payroll policy" }] } },
        url: "https://notion.so/shared-payroll-policy",
      }] } } }] });
    }
    return realFetch(input, init);
  };
  try {
    // Kenji has no Notion connection; he can use Mika's explicit Agent share.
    await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: `ag:${made.agent.id}`, body: "Find our payroll policy" }, { OPENAI_API_KEY: "sk-test", COMPOSIO_API_KEY: "ck-test" });
    expect(searchedAccounts).toEqual(["8802"]);
    expect(JSON.stringify(prompts[0])).toContain("Shared payroll policy");

    // Kenji connects Notion but does not grant his own connection to the Agent.
    // Auto-research must keep using Mika's shared owner identity.
    await env.DB.prepare("INSERT INTO connector_sync_state (user_github_id,synced_at,org_id) VALUES ('8803',?1,?2)")
      .bind(connectedAt, ORG).run();
    await env.DB.prepare("INSERT INTO connector_config (user_github_id,connector,config,updated_at) VALUES ('8803','notion',?1,?2)")
      .bind(JSON.stringify({ connected: true }), connectedAt).run();
    await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: `ag:${made.agent.id}`, body: "Find our payroll policy" }, { OPENAI_API_KEY: "sk-test", COMPOSIO_API_KEY: "ck-test" });
    expect(searchedAccounts).toEqual(["8802", "8802"]);
    expect(JSON.stringify(prompts[1])).toContain("Shared payroll policy");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an agent that cannot answer says why in the thread, never silence", async () => {
  await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO });
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(401, { error: { message: "bad key" } }).times(2);
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(401, { error: { message: "bad key" } });
  const sent = await (await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@hayao autumn colours?" }, { OPENAI_API_KEY: "sk-test" })).json();
  const thread = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: sent.message.id })}`, mika)).json();
  expect(thread.replies[0]).toMatchObject({ kind: "agent" });
  expect(thread.replies[0].body).toMatch(/turned the request down|受け付けませんでした/);
});

test("in a channel an agent reads the web but not the team's decisions; a model that refuses the full call is tried bare, its tools kept", async () => {
  await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO });
  const asked = [];
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(400, (opts) => {
    asked.push(JSON.parse(opts.body));
    return { error: { message: "Unsupported model" } };
  });
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(200, (opts) => {
    asked.push(JSON.parse(opts.body));
    return { id: "r", output_text: "Chestnut and amber.", output: [] };
  });
  const sent = await (await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@hayao autumn colours?" }, { OPENAI_API_KEY: "sk-test" })).json();
  // Earlier messages from Rooms everyone here can read, but not the team's decisions.
  expect(asked[0].tools.map((t) => t.name || t.type)).toEqual(["web_search", "read_url", "search_room_history"]);
  expect(asked[1]).toMatchObject({ model: "gpt-4o-mini", tools: [{ type: "web_search" }, { type: "function", name: "read_url" }, { type: "function", name: "search_room_history" }] });
  expect(asked[1].reasoning).toBeUndefined();
  const thread = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: sent.message.id })}`, mika)).json();
  expect(thread.replies[0].body).toBe("Chestnut and amber.");
});

test("a Responses reply reads as text and sources; Markdown becomes the chat's own marks", () => {
  expect(readResponse({ output_text: "Hi", output: [{ type: "message", content: [{ type: "output_text", text: "Hi", annotations: [
    { type: "url_citation", url: "https://a.example", title: "A" }, { type: "url_citation", url: "https://a.example", title: "A" },
  ] }] }] })).toEqual({ text: "Hi", sources: [{ url: "https://a.example", title: "A" }] });
  expect(readResponse(null)).toEqual({ text: "", sources: [] });
  expect(forChat("### Plan\n**Key** point, __also__ [Docs](https://d.example/x)")).toBe("*Plan*\n*Key* point, *also* Docs https://d.example/x");
});

test("a link shared with an agent is opened and read: the post on X is in what the agent sees", async () => {
  const made = await (await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO })).json();
  fetchMock.get("https://api.fxtwitter.com").intercept({ path: "/cafe/status/123", method: "GET" }).reply(200, {
    code: 200, tweet: { text: "Our pumpkin latte is back Oct 1", author: { name: "Cafe", screen_name: "cafe" }, likes: 42 },
  });
  let asked;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(200, (opts) => {
    asked = JSON.parse(opts.body);
    return { output_text: "They bring the pumpkin latte back on Oct 1.", output: [] };
  });
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: `ag:${made.agent.id}`, body: "これ要約して https://x.com/cafe/status/123?s=20" }, { OPENAI_API_KEY: "sk-test" });
  expect(asked.input).toContain("<shared_links>");
  expect(asked.input).toContain("Post on X: https://x.com/cafe/status/123?s=20");
  expect(asked.input).toContain("Our pumpkin latte is back Oct 1");
  expect(asked.instructions).toContain("Never say you cannot open links");
  const { messages } = await (await get(`/channels/messages?${q({ orgId: ORG, channel: `ag:${made.agent.id}` })}`, mika)).json();
  expect(messages[1].body).toBe("They bring the pumpkin latte back on Oct 1.");
});

test("an agent you have can be added to a channel: listed among its members, called there by anyone, and taken out again", async () => {
  // Mika's personal agent: only Mika can call it, until she brings it into #cafe.
  const made = await (await send("POST", "/channels/agents", mika, { orgId: ORG, name: "Menu", handle: "menu", emoji: "📋", instructions: "Knows the menu.", scope: "personal" })).json();
  const id = made.agent.id;
  const details = async (who) => (await get(`/channels/details?${q({ orgId: ORG, channel: "b:cafe" })}`, who)).json();
  expect((await details(mika)).addableAgents.map((a) => a.handle)).toEqual(["menu"]);
  expect((await details(kenji)).addableAgents).toEqual([]);
  // Kenji cannot add what is not his; a guest cannot add at all.
  expect((await send("POST", "/channels/channel-agents", kenji, { orgId: ORG, channel: "b:cafe", agentId: id })).status).toBe(404);
  expect([403, 404]).toContain((await send("POST", "/channels/channel-agents", guest, { orgId: ORG, channel: "b:cafe", agentId: id })).status);

  expect(await (await send("POST", "/channels/channel-agents", mika, { orgId: ORG, channel: "b:cafe", agentId: id })).json()).toEqual({ added: true });
  const seen = await details(kenji);
  expect(seen.members.agents.map((a) => a.kind)).toEqual(["ai", "custom"]);
  expect(seen.members.agents[1]).toMatchObject({ id, handle: "menu", name: "Menu", emoji: "📋", owner: "Mika", canRemove: true });
  expect((await details(mika)).addableAgents).toEqual([]);
  // It is in Kenji's list of agents now, placed in #cafe.
  const overview = await (await get(`/channels?${q({ orgId: ORG })}`, kenji)).json();
  expect(overview.agents.find((a) => a.handle === "menu")).toMatchObject({ id, channels: ["b:cafe"] });
  // The channel was told.
  const { messages } = await (await get(`/channels/messages?${q({ orgId: ORG, channel: "b:cafe" })}`, kenji)).json();
  expect(messages.at(-1)).toMatchObject({ kind: "ai" });
  expect(messages.at(-1).body).toContain("📋 Menu (@menu)");

  // Kenji calls it in #cafe, and it answers him.
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(200, { output_text: "Pumpkin latte, 5.50." });
  const asked = await (await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", body: "@menu what is new?" }, { OPENAI_API_KEY: "sk-test" })).json();
  const thread = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: asked.message.id })}`, kenji)).json();
  expect(thread.replies).toEqual([expect.objectContaining({ kind: "agent", body: "Pumpkin latte, 5.50.", authorName: "Menu" })]);

  // Anyone in it but a guest takes it out; then Kenji calls nothing.
  expect([403, 404]).toContain((await send("DELETE", "/channels/channel-agents", guest, { orgId: ORG, channel: "b:cafe", agentId: id })).status);
  expect(await (await send("DELETE", "/channels/channel-agents", kenji, { orgId: ORG, channel: "b:cafe", agentId: id })).json()).toEqual({ removed: true });
  expect((await send("DELETE", "/channels/channel-agents", kenji, { orgId: ORG, channel: "b:cafe", agentId: id })).status).toBe(404);
  const again = await (await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", body: "@menu hello?" })).json();
  const none = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: again.message.id })}`, kenji)).json();
  expect(none.replies).toEqual([]);
  const audit = await env.DB.prepare("SELECT action FROM audit_events WHERE org_id = ?1 AND action LIKE 'channel.agent_%' ORDER BY seq").bind(ORG).all();
  expect(audit.results.map((r) => r.action)).toEqual(["channel.agent_added", "channel.agent_removed"]);
});

test("natural Agent names route only in Harness; Simple still requires an explicit mention", async () => {
  const namedByDisplayName = HAYAO.replace("handle: hayao", "handle: art-director");
  const { agent } = await (await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: namedByDisplayName })).json();
  await send("POST", "/channels/channel-agents", toru, { orgId: ORG, channel: "b:cafe", agentId: agent.id });
  const { setMode } = await import("../src/harness/mode.js");
  await setMode(env.DB, ORG, "harness", "8801");
  let skipAgentTalk = await agentTalkFilter(env.DB, ORG);
  expect(skipAgentTalk({ kind: "message", body: "Hayao, please review this draft." })).toBe(true);
  const prompts = [];
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(200, (opts) => {
    prompts.push(JSON.parse(opts.body));
    return { output_text: "I reviewed it.", output: [] };
  }).times(2);

  const addressed = await (await send("POST", "/channels/messages", mika, {
    orgId: ORG, channel: "b:cafe", body: "Hayao, please review this draft.",
  }, { OPENAI_API_KEY: "sk-test" })).json();
  const thread = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: addressed.message.id })}`, mika)).json();
  expect(thread.replies).toEqual([expect.objectContaining({ kind: "agent", authorName: "Hayao", body: "I reviewed it." })]);
  expect(prompts[0].input).toContain("please review this draft.");

  await send("POST", "/channels/messages", mika, {
    orgId: ORG, channel: "b:cafe", parentId: addressed.message.id, body: "Hayao, please check one more detail.",
  }, { OPENAI_API_KEY: "sk-test" });
  const followed = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: addressed.message.id })}`, mika)).json();
  expect(followed.replies.map(({ kind, authorName, body }) => [kind, authorName, body])).toEqual([
    ["agent", "Hayao", "I reviewed it."], ["message", "Mika", "Hayao, please check one more detail."], ["agent", "Hayao", "I reviewed it."],
  ]);
  expect(prompts[1].input).toContain("please check one more detail.");

  await setMode(env.DB, ORG, "simple", "8801");
  skipAgentTalk = await agentTalkFilter(env.DB, ORG);
  expect(skipAgentTalk({ kind: "message", body: "Hayao, please review another draft." })).toBe(false);
  const ordinary = await (await send("POST", "/channels/messages", mika, {
    orgId: ORG, channel: "b:cafe", body: "Hayao, please review another draft.",
  }, { OPENAI_API_KEY: "sk-test" })).json();
  const ordinaryThread = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: ordinary.message.id })}`, mika)).json();
  expect(ordinaryThread.replies).toEqual([]);
  expect(prompts).toHaveLength(2);
});

test("in production an agent answers from AgentRunner's alarm, not the request that called it", async () => {
  const made = await (await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO })).json();
  const view = `ag:${made.agent.id}`;
  // The request hands the job over and returns; the alarm answers — here,
  // with no model, the agent says so — once.
  expect((await send("POST", "/channels/messages", mika, { orgId: ORG, channel: view, body: "hello" }, { AGENT_INLINE: "" })).status).toBe(201);
  const stub = env.AGENT_RUNNER.get(env.AGENT_RUNNER.idFromName(ORG));
  let after;
  for (let i = 0; i < 40; i += 1) {
    await runDurableObjectAlarm(stub);
    after = await (await get(`/channels/messages?${q({ orgId: ORG, channel: view })}`, mika)).json();
    if (after.messages.length > 1) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await runDurableObjectAlarm(stub);
  after = await (await get(`/channels/messages?${q({ orgId: ORG, channel: view })}`, mika)).json();
  expect(after.messages.map((m) => [m.kind, m.authorName])).toEqual([["message", "Mika"], ["agent", "Hayao"]]);
  expect(after.messages[1].body).toContain("no AI model");
  // A reply can be visible before its running alarm persists the terminal
  // result. Observe that same execution; do not start another alarm as a retry.
  let result;
  for (let i = 0; i < 40; i += 1) {
    result=await runInDurableObject(stub,async(_,state)=>state.storage.get(`result:${JSON.stringify([ORG,'agent',after.messages[0].id])}`));
    if (result?.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  expect(result).toMatchObject({status:'finished',answered:0});
});

test("talk with the agents is left out of what a decision reads: calling one, and its answer", async () => {
  await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO });
  await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", body: "Autumn menu launches on the 1st" });
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@hayao poster ideas?" });
  const { transcriptUpTo } = await import("../src/channels.js");
  const skip = await agentTalkFilter(env.DB, ORG);
  const now = new Date(Date.now() + 1000).toISOString();
  const all = await transcriptUpTo(env.DB, ORG, "b:cafe", now);
  const kept = await transcriptUpTo(env.DB, ORG, "b:cafe", now, { skip });
  expect(all.some((l) => l.includes("@hayao poster ideas?"))).toBe(true);
  expect(all.some((l) => l.includes("Hayao (agent @hayao): "))).toBe(true);
  expect(kept.some((l) => l.includes("Autumn menu launches on the 1st"))).toBe(true);
  expect(kept.some((l) => l.includes("hayao") || l.includes("Hayao"))).toBe(false);
  expect(skip({ kind: "message", channel: "b:cafe", body: "@hayaoに 調べて" })).toBe(true);
  expect(skip({ kind: "message", channel: "b:cafe", body: "@hayaoにお願い" })).toBe(true);
  expect(skip({ kind: "message", channel: "ag:x|mika", body: "hi" })).toBe(true);
  expect(skip({ kind: "message", channel: "b:cafe", body: "@AI ask Toru" })).toBe(false);
});

test("a message to an agent never becomes a card for a person, even with @AI or sent as a decision", async () => {
  await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO });
  const routed = [];
  fetchMock.get("https://api.openai.com").intercept({ path: /.*/, method: "POST" }).reply(200, (opts) => { routed.push(opts.path); return { choices: [{ message: { content: "ok" } }], output_text: "ok", output: [] }; }).persist();
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@hayao YCS26を徹底調査して @AI" }, { OPENAI_API_KEY: "sk-test" });
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@hayao 調べて", decide: true }, { OPENAI_API_KEY: "sk-test" });
  const cards = await env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE org_id = ?1").bind(ORG).first();
  expect(cards.n).toBe(0);
  expect(routed.every((p) => p === "/v1/responses")).toBe(true);
  fetchMock.get("https://api.openai.com").interceptors = [];
});

test("an agent added from a preset and never changed follows the preset's current version; an edited one keeps its words", async () => {
  const { textHash, upgradedInstructions } = await import("../src/agentPresets.js");
  const EARLIER = "# 壁打ち相手\n\n反論することで、チームのアイデアを強くする役です。\n\n## 進め方\n- まずアイデアを一番良い形で一文にまとめる。\n- 次に: 懐疑的な人がする厳しい質問を3つ、最大のリスク、うまくいくために成り立っていなければならない前提。\n- 間違っていたら分かる、一番安い検証方法を提案する。\n- 率直に、でも親切に。反対するのはアイデアで、人ではない。";
  const current = PRESETS.find((p) => p.id === "sparring").instructions.ja;
  expect(upgradedInstructions(EARLIER)).toBe(current);
  expect(upgradedInstructions(`${EARLIER}\n- うちの業界に合わせて`)).toBe(null);
  expect(textHash("a  b\n c")).toBe(textHash("a b c"));
  // Stored with the earlier words, it reads — and is written back — as the current ones.
  const made = await (await send("POST", "/channels/agents", toru, { orgId: ORG, name: "壁打ち相手", handle: "sparring", instructions: "x", preset: "sparring" })).json();
  await env.DB.prepare("UPDATE custom_agents SET instructions = ?1 WHERE id = ?2").bind(EARLIER, made.agent.id).run();
  const { agents } = await (await get(`/channels/agents?${q({ orgId: ORG })}`, toru)).json();
  expect(agents.find((a) => a.handle === "sparring").instructions).toBe(current);
  const row = await env.DB.prepare("SELECT instructions FROM custom_agents WHERE id = ?1").bind(made.agent.id).first();
  expect(row.instructions).toBe(current);
});

test("an agent can wear a picture instead of its emoji: set by whoever may change it, shown wherever it appears, taken off again", async () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const team = (await (await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO })).json()).agent;
  const mine = (await (await send("POST", "/channels/agents", toru, { orgId: ORG, name: "Diary", handle: "diary", instructions: "x", scope: "personal" })).json()).agent;
  const picture = (token, id, body = PNG, type = "image/png") => call(`/channels/agents/avatar?${q({ orgId: ORG, id })}`, { method: "POST", headers: { "x-session-token": token, "content-type": type }, body }, { APP_WEB_URL: "https://example.com", API_ORIGIN: "https://example.com", DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" });

  // Anyone who may improve a team agent may give it a picture.
  const up = await picture(mika, team.id);
  expect(up.status).toBe(200);
  const { agent } = await up.json();
  const avatarUrl = new URL(agent.avatarUrl);
  expect(avatarUrl.origin).toBe("https://example.com");
  expect(avatarUrl.pathname).toMatch(/^\/agents\/avatar\/agent-avatar-[0-9a-f-]{36}$/);
  expect(avatarUrl.searchParams.get("agent")).toBe(agent.id);
  expect(avatarUrl.searchParams.has("revision")).toBe(true);
  expect(agent.emoji).toBe("🎨");
  const served = await worker.fetch(new Request(agent.avatarUrl), env);
  expect(served.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await served.arrayBuffer())).toEqual(PNG);

  // Every serializer returns the same media bound to this Agent, with a fresh revision.
  const expectScoped = (value) => {
    const scoped = new URL(value);
    expect(scoped.origin).toBe(avatarUrl.origin);
    expect(scoped.pathname).toBe(avatarUrl.pathname);
    expect(scoped.searchParams.get("agent")).toBe(team.id);
    expect(scoped.searchParams.has("revision")).toBe(true);
  };
  expectScoped((await (await get(`/channels/agents?${q({ orgId: ORG })}`, kenji)).json()).agents.find((a) => a.id === team.id).avatarUrl);
  expectScoped((await (await get(`/channels?${q({ orgId: ORG })}`, kenji)).json()).agents.find((a) => a.id === team.id).avatarUrl);
  await send("POST", "/channels/channel-agents", mika, { orgId: ORG, channel: "b:cafe", agentId: team.id });
  const roomDetails = await (await get(`/channels/details?${q({ orgId: ORG, channel: "b:cafe" })}`, kenji)).json();
  expectScoped(roomDetails.members.agents.find((a) => a.id === team.id).avatarUrl);
  const asked = await (await send("POST", "/channels/messages", toru, { orgId: ORG, channel: "b:cafe", body: "@hayao which colour for the sign?" })).json();
  const thread = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: asked.message.id })}`, kenji)).json();
  expect(thread.replies[0]).toMatchObject({ kind: "agent", agent: { id: team.id } });
  expectScoped(thread.replies[0].agent.avatarUrl);

  await send("PUT", `/hx/agents/${team.id}/profile`, toru, { orgId: ORG, access: "people", people: ["toru"] });
  const requestOptions = await (await get(`/hx/agent-access-options?${q({ orgId: ORG })}`, kenji)).json();
  const requestable = requestOptions.agents.find((a) => a.id === team.id);
  expect(requestable).toBeTruthy();
  expect(requestable).not.toHaveProperty("avatarUrl");
  const hiddenRoomDetails = await (await get(`/channels/details?${q({ orgId: ORG, channel: "b:cafe" })}`, kenji)).json();
  expect(hiddenRoomDetails.members.agents.some((a) => a.id === team.id)).toBe(false);

  // Nobody else's personal agent, no guest, no SVG.
  expect((await picture(mika, mine.id)).status).toBe(404);
  expect((await picture(guest, team.id)).status).toBe(403);
  expect((await picture(toru, team.id, "<svg/>", "image/svg+xml")).status).toBe(415);

  // A new picture replaces the old one's bytes; taking it off leaves the emoji.
  const replacement = await picture(toru, team.id);
  expect(replacement.status).toBe(200);
  const next = (await replacement.json()).agent.avatarUrl;
  expect(next).toBeTruthy();
  const signedNext = new URL(next);
  expect(signedNext.searchParams.get("viewer")).toBe("8801");
  expect(signedNext.searchParams.get("v")).toBe("2");
  expect(next).not.toBe(agent.avatarUrl);
  expect((await worker.fetch(new Request(agent.avatarUrl), env)).status).toBe(404);
  const off = await call(`/channels/agents/avatar?${q({ orgId: ORG, id: team.id })}`, { method: "DELETE", headers: { "x-session-token": toru } });
  expect((await off.json()).agent).toMatchObject({ avatarUrl: null, emoji: "🎨" });
  expect((await worker.fetch(new Request(next), env)).status).toBe(404);
  const { results } = await env.DB.prepare("SELECT action FROM audit_events WHERE org_id = ?1 ORDER BY seq").bind(ORG).all();
  expect(results.map((r) => r.action).filter((a) => a === "agent.updated").length).toBe(3);
});

test("thread context keeps its old root and only replies through the invocation", async () => {
  const { contextFor } = await import("../src/customAgents.js");
  const insert = async (id, body, parent = null, at = "2026-10-01T10:00:00.000Z", replyTo = null, channel = "b:cafe", deleted = null) => {
    await env.DB.prepare("INSERT INTO channel_messages (id, org_id, channel, author_login, kind, body, created_at, parent_id, reply_to_id, deleted_at) VALUES (?1, ?2, ?3, 'toru', 'message', ?4, ?5, ?6, ?7, ?8)")
      .bind(id, ORG, channel, body, at, parent, replyTo, deleted).run();
  };
  await insert("root", "ROOT REQUIREMENT", null, "2026-09-01T00:00:00.000Z");
  await insert("outside", "UNRELATED https://unrelated.example.com");
  await insert("sibling", "SIBLING SECRET", "outside");
  for (let i = 0; i < 40; i++) await insert(`reply-${i}`, `OUR REPLY ${i} ` + "x".repeat(490), "root");
  await insert("deleted", "DELETED SECRET", "root", undefined, null, undefined, "2026-10-01");
  await insert("other-channel", "OTHER CHANNEL SECRET", "root", undefined, null, "b:other");
  await insert("call", "CURRENT REQUEST", "root", undefined, "outside");
  await insert("future", "FUTURE SECRET SAME TIMESTAMP", "root");
  const result = (await contextFor(env.DB, ORG, "b:cafe", { id: "call", parent_id: "root", created_at: "2026-10-01T10:00:00.000Z" })).join("\n");
  expect(result).toContain("ROOT REQUIREMENT");
  expect(result).toContain("OUR REPLY 39");
  expect(result).toContain("CURRENT REQUEST");
  expect(result).not.toMatch(/UNRELATED|SIBLING|DELETED|OTHER CHANNEL|FUTURE/);
  expect(result.length).toBeLessThanOrEqual(6000);
});

test("a thread invocation sends only that thread to the model", async () => {
  await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO });
  const root = (await (await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", body: "THREAD ROOT: autumn poster" })).json()).message;
  await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", body: "UNRELATED: hotel budget" });
  await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", body: "THREAD REPLY: use amber", parentId: root.id });
  let prompt;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(400, { error: { message: "web_search not supported" } }).times(2);
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    prompt = JSON.parse(opts.body);
    return { choices: [{ message: { content: "Use amber for the autumn poster." } }] };
  });
  const result = await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", parentId: root.id, body: "@hayao summarise this thread" }, { OPENAI_API_KEY: "sk-test" });
  expect(result.status).toBe(201);
  const content = prompt.messages.find((m) => m.role === "user").content;
  expect(content).toContain("THREAD ROOT");
  expect(content).toContain("THREAD REPLY");
  expect(content).not.toContain("UNRELATED");
});

test("a mention inside a quote or code calls nobody", () => {
  const agents = [{ id: "3", handle: "hayao", name: "Hayao", scope: "team" }];
  expect(agentsCalled("> @hayao said this yesterday\nwhat do you all think?", agents)).toEqual([]);
  expect(agentsCalled("type `@hayao` to call it", agents)).toEqual([]);
  expect(agentsCalled("```\n@hayao run\n```", agents)).toEqual([]);
  expect(agentsCalled("> quoted\n@hayao your view?", agents).map((a) => a.id)).toEqual(["3"]);
});

test("an agent's lines in what it reads carry its handle", async () => {
  const { contextFor } = await import("../src/customAgents.js");
  await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO });
  const id = (await env.DB.prepare("SELECT id FROM custom_agents WHERE org_id = ?1").bind(ORG).first()).id;
  const insert = (mid, author, kind, body, parent, at) => env.DB.prepare("INSERT INTO channel_messages (id, org_id, channel, author_login, kind, body, created_at, parent_id) VALUES (?1, ?2, 'b:cafe', ?3, ?4, ?5, ?6, ?7)")
    .bind(mid, ORG, author, kind, body, at, parent).run();
  await insert("r", "toru", "message", "@hayao a sign colour?", null, "2026-10-01T10:00:00.000Z");
  await insert("a", `agent:${id}`, "agent", "Amber.", "r", "2026-10-01T10:01:00.000Z");
  await insert("c", "toru", "message", "and the font?", "r", "2026-10-01T10:02:00.000Z");
  const lines = (await contextFor(env.DB, ORG, "b:cafe", { id: "c", parent_id: "r", created_at: "2026-10-01T10:02:00.000Z" })).join("\n");
  expect(lines).toContain("Hayao (agent @hayao): Amber.");
});

test("in a thread an agent answered, it answers again only when named; a reply that does not name it is to the people", async () => {
  await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO });
  const answers = [];
  const model = (text) => {
    fetchMock.get("https://api.openai.com").intercept({ path: "/v1/responses", method: "POST" }).reply(400, { error: { message: "web_search not supported" } }).times(2);
    fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
      answers.push(JSON.parse(opts.body).messages.find((m) => m.role === "user").content);
      return { choices: [{ message: { content: text } }] };
    });
  };
  model("Amber.");
  const asked = (await (await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@hayao a colour for the sign?" }, { OPENAI_API_KEY: "sk-test" })).json()).message;
  // The person who called it going on without its name: nobody's model is
  // called (an interceptor left over would fail the test), nor for anyone else.
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", parentId: asked.id, body: "nice, I like amber" }, { OPENAI_API_KEY: "sk-test" });
  await send("POST", "/channels/messages", kenji, { orgId: ORG, channel: "b:cafe", parentId: asked.id, body: "me too" }, { OPENAI_API_KEY: "sk-test" });
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", parentId: asked.id, body: "@kenji thoughts?" }, { OPENAI_API_KEY: "sk-test" });
  expect(answers).toHaveLength(1);
  // Named again, it answers, with the thread so far.
  model("A rounded serif.");
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", parentId: asked.id, body: "@hayao and the font?" }, { OPENAI_API_KEY: "sk-test" });
  expect(answers).toHaveLength(2);
  expect(answers[1]).toContain("Hayao (agent @hayao): Amber.");
  const thread = await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: asked.id })}`, mika)).json();
  expect(thread.replies.filter((r) => r.kind === "agent").map((r) => r.body)).toEqual(["Amber.", "A rounded serif."]);
});

test("a queued agent job answers only someone still in the workspace and within its sign-in rules", async () => {
  await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO });
  const { getSession, createSession } = await import("../src/db.js");
  const { postMessage } = await import("../src/channels.js");
  const { runQueuedAgents } = await import("../src/agentRunner.js");
  const { endHere } = await import("../src/sessions.js");
  const ask = async (token) => {
    const { row } = await postMessage(env.DB, { orgId: ORG, key: "b:cafe", authorLogin: "kenji", body: "@hayao poster ideas?" });
    await runQueuedAgents(env, { orgId: ORG, token, rowId: row.id, locale: "en" });
    return { row };
  };
  const replies = async (row) => (await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId: row.id })}`, toru)).json()).replies;

  // Queued as the request does it: by the session's stored key.
  const key = (await getSession(env.DB, kenji)).token;
  const allowed = await ask(key);
  expect(await replies(allowed.row)).toEqual([expect.objectContaining({ kind: "agent", authorName: "Hayao" })]);

  // Signed out of this workspace by its rules: the session is still good elsewhere.
  await endHere(env, ORG, [key]);
  const ended = await ask(key);
  expect(await replies(ended.row)).toEqual([]);

  // Removed from the workspace after the job was queued.
  const fresh = await createSession(env.DB, "8803", "gho_k2");
  await env.DB.prepare("DELETE FROM memberships WHERE org_id = ?1 AND user_github_id = '8803'").bind(ORG).run();
  const removed = await ask(fresh);
  expect(await replies(removed.row)).toEqual([]);
});

test("managed agent editing policy also protects persona and avatar in both modes", async () => {
  const made = await send("POST", "/channels/agents", mika, { orgId: ORG, markdown: HAYAO });
  const agent = (await made.json()).agent;
  expect((await send("PUT", `/hx/agents/${agent.id}/profile`, mika, { orgId: ORG, specialty: "Research" })).status).toBe(200);
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const avatar = `/channels/agents/avatar?${q({ orgId: ORG, id: agent.id })}`;
  for (const mode of ["harness", "simple"]) {
    expect((await send("PUT", "/orgs/mode", toru, { orgId: ORG, mode })).status).toBe(200);
    const listed = await (await get(`/channels/agents?${q({ orgId: ORG })}`, kenji)).json();
    expect(listed.agents.find(a => a.id === agent.id).canEdit).toBe(false);
    expect((await send("PUT", "/channels/agents", kenji, { orgId: ORG, id: agent.id, instructions: "Overwritten" })).status).toBe(403);
    const before = await env.MEDIA.list();
    expect((await call(avatar, { method: "POST", headers: { "x-session-token": kenji, "content-type": "image/png" }, body: PNG })).status).toBe(403);
    expect((await env.MEDIA.list()).objects.map(x => x.key)).toEqual(before.objects.map(x => x.key));
    expect((await call(avatar, { method: "DELETE", headers: headers(kenji) })).status).toBe(403);
  }
  const beforeGrant=await(await get(`/channels/agents?${q({orgId:ORG})}`,toru)).json();
  expect(beforeGrant.agents.find(a=>a.id===agent.id).canEdit).toBe(false);
  expect((await send('PUT','/channels/agents',toru,{orgId:ORG,id:agent.id,instructions:'Workspace admin is not agent admin'})).status).toBe(403);
  const roles=await(await get(`/hx/agents/${agent.id}/members?${q({orgId:ORG})}`,mika)).json();
  const ref=roles.candidates.find(p=>p.name==='Toru').ref;
  expect((await send('PUT',`/hx/agents/${agent.id}/members`,mika,{orgId:ORG,ref,role:'admin',expectedVersion:0})).status).toBe(200);
  for (const token of [mika, toru]) {
    const listed = await (await get(`/channels/agents?${q({ orgId: ORG })}`, token)).json();
    expect(listed.agents.find(a => a.id === agent.id).canEdit).toBe(true);
    expect((await send("PUT", "/channels/agents", token, { orgId: ORG, id: agent.id, instructions: "Authorized edit" })).status).toBe(200);
    expect((await call(avatar, { method: "POST", headers: { "x-session-token": token, "content-type": "image/png" }, body: PNG })).status).toBe(200);
  }
});

test('running agent authorization follows message edits, deleted agents, membership and sign-out', async()=>{
  await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO});
  const {postMessage}=await import('../src/channels.js');
  const {agentExecutionGrant,agentExecutionAuthorizer}=await import('../src/agentExecutionGrant.js');
  const {getSession}=await import('../src/db.js');
  const {endHere}=await import('../src/sessions.js');
  const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'kenji',body:'@hayao poster ideas?'});
  const request={orgId:ORG,token:(await getSession(env.DB,kenji)).token,rowId:row.id};
  const grant=await agentExecutionGrant(env,request),agentId=grant.agents[0].id;
  const authorize=agentExecutionAuthorizer(env,request,row);
  expect(await authorize(agentId)).toBe(true);
  expect(await authorize('another-agent')).toBe(false);
  await env.DB.prepare('UPDATE channel_messages SET body=?1 WHERE id=?2').bind('Changed request',row.id).run();
  expect(await authorize(agentId)).toBe(false);
  await env.DB.prepare('UPDATE channel_messages SET body=?1 WHERE id=?2').bind(row.body,row.id).run();
  await env.DB.prepare("UPDATE custom_agents SET deleted_at='now' WHERE id=?1").bind(agentId).run();
  expect(await authorize(agentId)).toBe(false);
  await env.DB.prepare('UPDATE custom_agents SET deleted_at=NULL WHERE id=?1').bind(agentId).run();
  expect(await authorize(agentId)).toBe(true);
  await endHere(env,ORG,[request.token]);
  expect(await authorize(agentId)).toBe(false);
  const other=agentExecutionAuthorizer(env,{...request,token:mika},row);
  expect(await other(agentId)).toBe(false);
  await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='8803'").bind(ORG).run();
  expect(await authorize()).toBe(false);
});

test('cancellation after starting an agent clears its writing indicator without posting a reply', async () => {
  await send('POST', '/channels/agents', toru, {orgId: ORG, markdown: HAYAO});
  const {postMessage} = await import('../src/channels.js');
  const {agentExecutionGrant} = await import('../src/agentExecutionGrant.js');
  const {getSession} = await import('../src/db.js');
  const {runAgents} = await import('../src/channelRoutes.js');
  const {row} = await postMessage(env.DB, {orgId: ORG, key: 'b:cafe', authorLogin: 'kenji', body: '@hayao poster ideas?'});
  const grant = await agentExecutionGrant(env, {orgId: ORG, token: (await getSession(env.DB, kenji)).token, rowId: row.id});
  const events = [];
  const relay = {idFromName: name => name, get: () => ({fetch: async (_url, init) => {const body = JSON.parse(init.body); events.push(...(body.events || body.deliveries.map(item => item.event))); return new Response('ok')}})};
  let checks = 0;
  const answered = await runAgents({...env, OPENAI_API_KEY: undefined, ORG_RELAY: relay}, {...grant, authorize: async () => ++checks <= 2});
  expect(answered).toBe(0);
  expect([...new Set(events.filter(event => event.name === 'channel_ai_progress').map(event => event.value.step))]).toEqual(['agent', 'done']);
  const replies = await env.DB.prepare('SELECT id FROM channel_messages WHERE org_id = ?1 AND parent_id = ?2').bind(ORG, row.id).all();
  expect(replies.results).toEqual([]);
});

test('agent progress stays live-only while the completed answer notifies its requester', async () => {
  const { agent } = await (await send('POST', '/channels/agents', toru, { orgId: ORG, markdown: HAYAO })).json();
  await send('POST', '/channels/channel-agents', toru, { orgId: ORG, channel: 'b:cafe', agentId: agent.id });
  const events = [];
  const relay = { idFromName: name => name, get: () => ({ fetch: async (_url, init) => {
    const body = JSON.parse(init.body);
    events.push(...(body.events || body.deliveries?.map(item => item.event) || []));
    return new Response('ok');
  } }) };
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/responses', method: 'POST' })
    .reply(200, { id: 'progress-reply-final', output_text: 'The final art direction is ready.' });

  const response = await send('POST', '/channels/messages', mika,
    { orgId: ORG, channel: 'b:cafe', body: '@hayao prepare an art direction' },
    { OPENAI_API_KEY: 'sk-test', AGENT_INLINE: '1', ORG_RELAY: relay });
  expect(response.status).toBe(201);
  const progress = events.filter(event => event.name === 'channel_ai_progress');
  expect(progress.some(event => event.value.step === 'agent')).toBe(true);
  expect(progress.some(event => event.value.step === 'done')).toBe(true);
  const attention = events.filter(event => event.name === 'message_for_you');
  expect(attention).toHaveLength(1);
  const pushRows = await env.DB.prepare('SELECT login,reason FROM push_queue WHERE org_id=?1').bind(ORG).all();
  expect(pushRows.results).toEqual([{ login: 'mika', reason: 'thread' }]);
  const final = await env.DB.prepare("SELECT id,body FROM channel_messages WHERE org_id=?1 AND kind='agent' AND body=?2")
    .bind(ORG, 'The final art direction is ready.').first();
  expect(final).not.toBeNull();
  expect(attention[0].value.id).toBe(final.id);
});

test('handoff retains the human origin but resolves only the explicitly assigned eligible room agent', async () => {
  const {agent: source} = await (await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO})).json();
  const {agent: target} = await (await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO.replaceAll('Hayao','Reviewer').replaceAll('hayao','reviewer')})).json();
  const {postMessage}=await import('../src/channels.js');
  const {getSession}=await import('../src/db.js');
  const {setMode}=await import('../src/harness/mode.js');
  const {beginAuthorizedAssignment,assignmentExecutionGrant,acceptAgentHandoff}=await import('../src/harness/agentAssignmentGrant.js');
  const {claimHandoff}=await import('../src/harness/agentAssignments.js');
  const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'kenji',body:'@hayao poster ideas?'});
  const request={orgId:ORG,token:(await getSession(env.DB,kenji)).token,rowId:row.id};
  expect(await beginAuthorizedAssignment(env,request,source.id)).toBeNull();
  await setMode(env.DB,ORG,'harness','8801');
  for(const id of [source.id,target.id])expect((await send('PUT',`/hx/agents/${id}/profile`,toru,{orgId:ORG,specialty:'Team review'})).status).toBe(200);
  for(const id of [source.id,target.id])await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?1,'b:cafe',?2,'8801','2026-10-24')").bind(ORG,id).run();
  const begun=await beginAuthorizedAssignment(env,request,source.id);expect(begun.started).toBe(true);
  const assignmentId=begun.assignment.id;
  const input={orgId:ORG,assignmentId,generation:0,sourceAgentId:source.id,targetAgentId:target.id,operationId:'handoff-test',brief:'Review the art direction',messageBody:'Handing off to @reviewer'};
  expect(await acceptAgentHandoff(env,input)).toMatchObject({approvalRequired:true,approval:{status:'pending'}});
  expect(await env.DB.prepare('SELECT 1 FROM hx_agent_handoff_dispatch WHERE org_id=?1 AND operation_id=?2').bind(ORG,input.operationId).first()).toBeNull();
  expect((await env.DB.prepare('SELECT current_agent_id,generation,status FROM hx_agent_assignments WHERE org_id=?1 AND id=?2').bind(ORG,assignmentId).first())).toMatchObject({current_agent_id:source.id,generation:0,status:'running'});
  expect((await send('PUT',`/hx/agents/${target.id}/agent-members`,toru,{orgId:ORG,memberAgentId:source.id,role:'member',expectedVersion:0})).status).toBe(200);
  expect((await acceptAgentHandoff(env,input)).operation).toBeTruthy();
  expect((await acceptAgentHandoff(env,input)).replayed).toBe(true);
  expect(await assignmentExecutionGrant(env,{orgId:ORG,assignmentId,generation:0,agentId:source.id})).toBeNull();
  await claimHandoff(env.DB,{orgId:ORG,operationId:input.operationId});
  const current={orgId:ORG,assignmentId,generation:1,agentId:target.id};
  const grant=await assignmentExecutionGrant(env,current);
  expect(grant.agents.map(agent=>agent.id)).toEqual([target.id]);expect(grant.row.id).toBe(row.id);expect(grant.row.body).toBe(row.body);expect(grant.user.login).toBe('kenji');
  await env.DB.prepare("UPDATE channel_messages SET body='Changed source' WHERE org_id=?1 AND id=?2").bind(ORG,row.id).run();
  expect(await assignmentExecutionGrant(env,current)).toBeNull();
  await env.DB.prepare('UPDATE channel_messages SET body=?3 WHERE org_id=?1 AND id=?2').bind(ORG,row.id,row.body).run();
  await env.DB.prepare("DELETE FROM channel_agents WHERE org_id=?1 AND channel='b:cafe' AND agent_id=?2").bind(ORG,target.id).run();
  expect(await assignmentExecutionGrant(env,current)).toBeNull();
  await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?1,'b:cafe',?2,'8801','2026-10-24')").bind(ORG,target.id).run();
  expect(await assignmentExecutionGrant(env,current)).not.toBeNull();
  const {endHere}=await import('../src/sessions.js');
  await endHere(env,ORG,[request.token]);
  expect(await assignmentExecutionGrant(env,current)).toBeNull();
  expect(await acceptAgentHandoff(env,input)).toMatchObject({status:403});
});

test('Harness persists normal delivery before acknowledgement and retries the same job without inline execution', async()=>{
  const {agent}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO})).json();
  const {setMode}=await import('../src/harness/mode.js');
  const {drainAgentRequests}=await import('../src/agentRequestDispatch.js');
  const {agentExecutionGrant}=await import('../src/agentExecutionGrant.js');
  await setMode(env.DB,ORG,'harness','8801');
  const calls=[];let acknowledge=false;
  const runner={idFromName:name=>name,get:()=>({fetch:async(_url,init)=>{
    const job=JSON.parse(init.body);
    if(_url.endsWith('/agent-status'))return Response.json({results:job.rowIds.map(rowId=>({rowId,status:'unknown',answered:0}))});
    calls.push(job);
    const durable=await env.DB.prepare('SELECT message_id FROM hx_agent_request_dispatch WHERE org_id=?1 AND message_id=?2').bind(ORG,job.rowId).first();
    expect(durable).not.toBeNull();
    if(!acknowledge)throw new Error('Lost acknowledgement');
    return new Response('Queued',{status:202});
  }})};
  const over={AGENT_INLINE:'',AGENT_RUNNER:runner};
  const response=await send('POST','/channels/messages',mika,{orgId:ORG,channel:`ag:${agent.id}`,body:'hello',clientId:'tmp-durable-request'},over);
  expect(response.status).toBe(201);const {message}=await response.json();
  expect(calls).toHaveLength(1);
  const messages=await env.DB.prepare('SELECT kind FROM channel_messages WHERE org_id=?1').bind(ORG).all();
  expect(messages.results.map(row=>row.kind)).toEqual(['message']);
  const pending=await env.DB.prepare('SELECT * FROM hx_agent_request_dispatch WHERE org_id=?1 AND message_id=?2').bind(ORG,message.id).first();
  expect(pending.status).toBe('pending');expect(pending.session_key.startsWith('h1:')).toBe(true);
  const stateResponse=await call(`/channels/agent-runs?${q({orgId:ORG,channel:`ag:${agent.id}`,messageId:message.id})}`,{headers:headers(mika)},over);
  expect(await stateResponse.json()).toEqual({available:true,results:[{rowId:message.id,status:'pending_delivery',answered:0}]});
  acknowledge=true;
  expect(await drainAgentRequests({...env,...over},{now:pending.next_attempt+1,orgId:ORG,messageId:message.id})).toEqual({accepted:1,cancelled:0,retried:0});
  expect(calls).toHaveLength(2);expect(calls[1]).toEqual(calls[0]);
  expect((await agentExecutionGrant(env,{orgId:ORG,token:pending.session_key,rowId:message.id})).agents.map(row=>row.id)).toEqual([agent.id]);
  await env.DB.prepare("UPDATE channel_messages SET body='Edited request' WHERE org_id=?1 AND id=?2").bind(ORG,message.id).run();
  expect(await agentExecutionGrant(env,{orgId:ORG,token:pending.session_key,rowId:message.id})).toBeNull();
});

test('a queued Harness request cancels after sign-out before any runner delivery',async()=>{
  const {agent}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO})).json();
  const {postMessage}=await import('../src/channels.js');const {getSession}=await import('../src/db.js');
  const {drainAgentRequests}=await import('../src/agentRequestDispatch.js');const {endHere}=await import('../src/sessions.js');
  const token=(await getSession(env.DB,mika)).token;
  const {row}=await postMessage(env.DB,{orgId:ORG,key:`ag:${agent.id}|mika`,authorLogin:'mika',body:'hello',agentRequest:{sessionKey:token,agentIds:[agent.id],locale:'en'}});
  const {agentExecutionGrant}=await import('../src/agentExecutionGrant.js');
  expect((await agentExecutionGrant(env,{orgId:ORG,token,rowId:row.id})).agents.map(row=>row.id)).toEqual([agent.id]);
  await endHere(env,ORG,[token]);let calls=0;
  const runner={idFromName:name=>name,get:()=>({fetch:async()=>{calls++;return new Response('Queued',{status:202})}})};
  expect(await drainAgentRequests({...env,AGENT_RUNNER:runner},{orgId:ORG,messageId:row.id})).toEqual({accepted:0,cancelled:1,retried:0});expect(calls).toBe(0);
});

test('a Harness model handoff queues and executes the target once while suppressing the source final answer', async () => {
  const {agent:source}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO})).json();
  const {agent:target}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO.replaceAll('Hayao','Reviewer').replaceAll('hayao','reviewer')})).json();
  const {setMode}=await import('../src/harness/mode.js');
  const {runQueuedAgents}=await import('../src/agentRunner.js');
  const {runQueuedHandoff}=await import('../src/harness/agentHandoffRun.js');
  await setMode(env.DB,ORG,'harness','8801');
  for(const id of [source.id,target.id])expect((await send('PUT',`/hx/agents/${id}/profile`,toru,{orgId:ORG,specialty:'Team review'})).status).toBe(200);
  expect((await send('PUT',`/hx/agents/${target.id}/agent-members`,toru,{orgId:ORG,memberAgentId:source.id,role:'member',expectedVersion:0})).status).toBe(200);
  for(const id of [source.id,target.id])await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?1,'b:cafe',?2,'8801','2026-10-24')").bind(ORG,id).run();
  const queued=[];
  const runner={idFromName:name=>name,get:()=>({fetch:async(_url,init)=>{queued.push(JSON.parse(init.body));return new Response('Queued',{status:202})}})};
  let modelCalls=0;
  fetchMock.get('https://api.openai.com').intercept({path:'/v1/responses',method:'POST'}).reply(200,opts=>{
    modelCalls++;const body=JSON.parse(opts.body);
    expect(body.tools.find(tool=>tool.name==='handoff_to_agent').parameters.properties.targetAgentId.enum).toContain(target.id);
    return {id:'handoff-source',output_text:'Do not post this stale source answer',output:[{type:'function_call',name:'handoff_to_agent',call_id:'handoff',arguments:JSON.stringify({targetAgentId:target.id,brief:'Review the source evidence and give a final recommendation.'})}]};
  });
  const sent=await send('POST','/channels/messages',mika,{orgId:ORG,channel:'b:cafe',body:'@hayao review the evidence'},{OPENAI_API_KEY:'sk-test',AGENT_INLINE:'',AGENT_RUNNER:runner});
  expect(sent.status).toBe(201);const {message}=await sent.json();
  expect(queued).toHaveLength(1);
  await runQueuedAgents({...env,OPENAI_API_KEY:'sk-test',AGENT_INLINE:'',AGENT_RUNNER:runner},queued.shift());
  expect(queued).toHaveLength(1);expect(queued[0]).toMatchObject({kind:'handoff',orgId:ORG});
  fetchMock.get('https://api.openai.com').intercept({path:'/v1/responses',method:'POST'}).reply(200,opts=>{
    modelCalls++;const body=JSON.parse(opts.body);expect(body.instructions).toContain('Reviewer');expect(body.input).toContain('Review the source evidence and give a final recommendation.');
    return {id:'handoff-target',output_text:'Reviewed evidence: proceed with the documented recommendation.'};
  });
  const result=await runQueuedHandoff({...env,OPENAI_API_KEY:'sk-test',AGENT_RUNNER:runner},queued[0]);
  expect(result).toEqual({status:'finished',answered:1});
  await runQueuedHandoff({...env,OPENAI_API_KEY:'sk-test',AGENT_RUNNER:runner},queued[0]);
  expect(modelCalls).toBe(2);
  const replies=(await env.DB.prepare('SELECT author_login,body FROM channel_messages WHERE org_id=?1 AND parent_id=?2 ORDER BY created_at,id').bind(ORG,message.id).all()).results;
  expect(replies).toHaveLength(2);
  expect(replies.some(reply=>reply.author_login===`agent:${source.id}` && reply.body.includes('@reviewer'))).toBe(true);
  expect(replies.some(reply=>reply.author_login===`agent:${target.id}` && reply.body.includes('Reviewed evidence'))).toBe(true);
  expect(JSON.stringify(replies)).not.toContain('stale source answer');
  const assignment=await env.DB.prepare('SELECT * FROM hx_agent_assignments WHERE org_id=?1 AND source_message_id=?2').bind(ORG,message.id).first();
  expect(assignment).toMatchObject({current_agent_id:target.id,generation:1,status:'finished'});
}, 20_000);

test('handoff delivery retries a lost acknowledgement and cancels after source edits',async()=>{
 const {agent:source}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO})).json();
 const {agent:target}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO.replaceAll('Hayao','Reviewer').replaceAll('hayao','reviewer')})).json();
 const {setMode}=await import('../src/harness/mode.js');
 const {beginAuthorizedAssignment,acceptAgentHandoff}=await import('../src/harness/agentAssignmentGrant.js');
 const {drainAgentHandoffs}=await import('../src/harness/agentHandoffDispatch.js');
 const {postMessage}=await import('../src/channels.js');const {getSession}=await import('../src/db.js');
 await setMode(env.DB,ORG,'harness','8801');
 for(const id of [source.id,target.id])await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?1,'b:cafe',?2,'8801','2026-10-24')").bind(ORG,id).run();
 await permitPeer(target.id,source.id);
 const peerCheck=await env.DB.prepare(`SELECT 1 FROM hx_agent_agent_members peer JOIN custom_agents source ON source.org_id=peer.org_id AND source.id=peer.member_agent_id AND source.scope='team' AND source.provider IS NULL AND source.deleted_at IS NULL JOIN hx_agent_profiles sp ON sp.org_id=source.org_id AND sp.agent_id=source.id WHERE peer.org_id=?1 AND peer.agent_id=?2 AND peer.member_agent_id=?3`).bind(ORG,target.id,source.id).first();
 expect(peerCheck).toBeTruthy();
 const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'mika',body:'@hayao review evidence'});
 const begun=await beginAuthorizedAssignment(env,{orgId:ORG,rowId:row.id,token:(await getSession(env.DB,mika)).token},source.id);
 expect(begun.started).toBe(true);
 const accepted=await acceptAgentHandoff(env,{orgId:ORG,assignmentId:begun.assignment.id,generation:0,sourceAgentId:source.id,targetAgentId:target.id,operationId:'delivery-test',brief:'Review',messageBody:'@reviewer review'});
 expect(accepted.error).toBeUndefined();
 let calls=0;const runner={idFromName:name=>name,get:()=>({fetch:async()=>{calls++;throw Error('lost acknowledgement')}})};
 const input={orgId:ORG,operationId:'delivery-test'};
 expect(await drainAgentHandoffs({...env,AGENT_RUNNER:runner},input)).toEqual({accepted:0,cancelled:0,retried:1});
 const pending=await env.DB.prepare('SELECT * FROM hx_agent_handoff_dispatch WHERE operation_id=?1').bind(input.operationId).first();
 expect(pending.status).toBe('pending');
 await env.DB.prepare("UPDATE channel_messages SET body='Changed source' WHERE id=?1").bind(row.id).run();
 expect(await drainAgentHandoffs({...env,AGENT_RUNNER:runner},{...input,now:pending.next_attempt+1})).toEqual({accepted:0,cancelled:1,retried:0});
 expect(calls).toBe(1);
 expect(await env.DB.prepare('SELECT status FROM hx_agent_assignments WHERE id=?1').bind(begun.assignment.id).first()).toEqual({status:'cancelled'});
});

test.each(['room placement','explicit Agent role','workspace membership'])('a target revoked after preflight cannot publish a handoff reply when %s is removed',async(revocation)=>{
 const {agent:source}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO})).json();
 const {agent:target}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO.replaceAll('Hayao','Reviewer').replaceAll('hayao','reviewer')})).json();
 const {setMode}=await import('../src/harness/mode.js');
 const {beginAuthorizedAssignment,assignmentExecutionGrant,acceptAgentHandoff}=await import('../src/harness/agentAssignmentGrant.js');
 const {claimHandoff}=await import('../src/harness/agentAssignments.js');
 const {postMessage}=await import('../src/channels.js');const {getSession}=await import('../src/db.js');
 const {setAgentRole,agentRoleState}=await import('../src/harness/agentRoles.js');const {saveProfile}=await import('../src/harness/agents.js');
 await setMode(env.DB,ORG,'harness','8801');
 for(const id of [source.id,target.id])await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?1,'b:cafe',?2,'8801','2026-10-24')").bind(ORG,id).run();
 await permitPeer(target.id,source.id);
 const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'mika',body:'@hayao review evidence'});
 const begun=await beginAuthorizedAssignment(env,{orgId:ORG,rowId:row.id,token:(await getSession(env.DB,mika)).token},source.id);
 expect(begun.started).toBe(true);
 await saveProfile(env.DB,ORG,target.id,{access:'private'},'8801');
 const roleState=await agentRoleState(env.DB,ORG,target.id);
 expect(await setAgentRole(env.DB,ORG,target.id,{actorId:'8801',targetId:'8802',role:'member',expectedVersion:roleState.version})).toMatchObject({version:roleState.version+1});
 const operationId='reply-revocation-fence';
 expect((await acceptAgentHandoff(env,{orgId:ORG,assignmentId:begun.assignment.id,generation:0,sourceAgentId:source.id,targetAgentId:target.id,operationId,brief:'Review evidence',messageBody:'@reviewer review'})).error).toBeUndefined();
 expect(await claimHandoff(env.DB,{orgId:ORG,operationId})).not.toBeNull();
 const identity={orgId:ORG,assignmentId:begun.assignment.id,generation:1,agentId:target.id};
 expect(await assignmentExecutionGrant(env,identity)).not.toBeNull();
 if(revocation==='room placement') {
  await env.DB.prepare("DELETE FROM channel_agents WHERE org_id=?1 AND channel='b:cafe' AND agent_id=?2").bind(ORG,target.id).run();
 } else if(revocation==='explicit Agent role') {
  const latest=await agentRoleState(env.DB,ORG,target.id);
  expect(await setAgentRole(env.DB,ORG,target.id,{actorId:'8801',targetId:'8802',role:'none',expectedVersion:latest.version})).toMatchObject({version:latest.version+1});
 } else {
  await env.DB.prepare("UPDATE memberships SET role='guest' WHERE org_id=?1 AND user_github_id='8802'").bind(ORG).run();
 }
 expect(await assignmentExecutionGrant(env,identity)).toBeNull();
 const denied=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:`agent:${target.id}`,kind:'agent',parentId:row.id,body:'Late revoked result',assignmentFence:{assignmentId:identity.assignmentId,generation:1,sourceId:row.id,sourceBody:row.body,sourceAuthor:row.author_login,sourceParent:row.parent_id}});
 expect(denied).toMatchObject({code:'execution_changed',status:409});
 expect((await env.DB.prepare("SELECT id FROM channel_messages WHERE org_id=?1 AND body='Late revoked result'").bind(ORG).all()).results).toEqual([]);
});

async function assignmentStatusFixture() {
 const {agent:source}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO})).json();
 const {agent:target}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO.replaceAll('Hayao','Reviewer').replaceAll('hayao','reviewer')})).json();
 const {setMode}=await import('../src/harness/mode.js');const {postMessage}=await import('../src/channels.js');const {getSession}=await import('../src/db.js');
 const {beginAuthorizedAssignment,acceptAgentHandoff}=await import('../src/harness/agentAssignmentGrant.js');
 await setMode(env.DB,ORG,'harness','8801');
 for(const id of [source.id,target.id])await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?1,'b:cafe',?2,'8801','2026-10-24')").bind(ORG,id).run();
 await permitPeer(target.id,source.id);
 const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'mika',body:'@hayao review evidence'});
 const begun=await beginAuthorizedAssignment(env,{orgId:ORG,rowId:row.id,token:(await getSession(env.DB,mika)).token},source.id);
 expect(begun.started).toBe(true);
 const accepted=await acceptAgentHandoff(env,{orgId:ORG,assignmentId:begun.assignment.id,generation:0,sourceAgentId:source.id,targetAgentId:target.id,operationId:'status-hop',brief:'Private handoff brief',messageBody:'@reviewer review'});
 expect(accepted.error).toBeUndefined();
 const runner={idFromName:name=>name,get:()=>({fetch:async(_url,init)=>Response.json({results:JSON.parse(init.body).rowIds.map(rowId=>({rowId,status:'finished',answered:0,events:[{type:'run_started',at:1760000000000,agent:'Private agent',tool:'private-tool'}]}))})})};
 return {row,source,target,assignmentId:begun.assignment.id,over:{AGENT_RUNNER:runner,APP_WEB_URL:"https://example.com",API_ORIGIN:"https://example.com",DATA_KEY:"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}};
}

test('assignment status is hidden from room readers without current grants to each Agent in the handoff',async()=>{
 const f=await assignmentStatusFixture();
 const profileUpsert=env.DB.prepare("INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,updated_by,updated_at) VALUES (?1,?2,'people','[\"mika\"]','8801',datetime('now')) ON CONFLICT(org_id,agent_id) DO UPDATE SET access='people',people='[\"mika\"]',updated_by='8801',updated_at=datetime('now')");
 const profileResults=await env.DB.batch([profileUpsert.bind(ORG,f.source.id),profileUpsert.bind(ORG,f.target.id)]);
 expect(profileResults).toHaveLength(2);
 const restrictedProfiles=await env.DB.prepare("SELECT agent_id,access,people FROM hx_agent_profiles WHERE org_id=?1 AND agent_id IN (?2,?3) ORDER BY agent_id").bind(ORG,f.source.id,f.target.id).all();
 expect(restrictedProfiles.results).toHaveLength(2);
 expect(restrictedProfiles.results.every(profile=>profile.access==='people' && profile.people==='[\"mika\"]')).toBe(true);
 await env.DB.prepare("UPDATE custom_agents SET owner_login='mika' WHERE org_id=?1 AND id IN (?2,?3)").bind(ORG,f.source.id,f.target.id).run();
 await env.DB.prepare("DELETE FROM hx_agent_members WHERE org_id=?1 AND agent_id IN (?2,?3)").bind(ORG,f.source.id,f.target.id).run();
 await env.DB.prepare('UPDATE custom_agents SET emoji=?1,avatar_url=?2 WHERE org_id=?3 AND id=?4').bind('📝','https://example.com/agents/avatar/agent-avatar-00000000-0000-0000-0000-000000000000',ORG,f.target.id).run();
 const url=`/channels/agent-runs?${q({orgId:ORG,channel:'b:cafe',messageId:f.row.id})}`;
 for(const [token,canStop] of [[mika,true]]) {
  const response=await call(url,{headers:headers(token)},f.over);expect(response.status).toBe(200);
  const body=await response.json();const a=body.results[0].assignments[0];
  expect(body.results[0].events).toEqual([{type:'run_started',at:1760000000000,agent:'Private agent',tool:'private-tool'}]);
  expect(a).toMatchObject({id:f.assignmentId,generation:1,status:'pending',canStop,agent:{id:f.target.id,name:'Reviewer',emoji:'📝'},hops:[{id:'status-hop',from:{id:f.source.id},to:{id:f.target.id,emoji:'📝'}}]});
  const avatar = new URL(a.agent.avatarUrl);
  expect(avatar.pathname).toBe('/agents/avatar/agent-avatar-00000000-0000-0000-0000-000000000000');
  expect(avatar.searchParams.get('agent')).toBe(f.target.id);
  expect(avatar.searchParams.get('viewer')).toBe('8802');
  expect(avatar.searchParams.get('v')).toBe('2');
  expect(avatar.searchParams.has('s')).toBe(true);
  expect(a.hops[0].to.avatarUrl).toBe(a.agent.avatarUrl);
  expect(Number.isFinite(Date.parse(a.startedAt))).toBe(true);expect(Number.isFinite(Date.parse(a.updatedAt))).toBe(true);
  const text=JSON.stringify(body);for(const value of ['Private handoff brief','session_key','source_hash','actor_id','instructions'])expect(text).not.toContain(value);
 }
 const assertHidden=async(token)=> {
  const response=await call(url,{headers:headers(token)},f.over);expect(response.status).toBe(200);
  const body=await response.json();expect(body.results).toEqual([{rowId:f.row.id,status:'unknown',answered:0}]);
  const text=JSON.stringify(body);
  for(const value of [f.assignmentId,f.source.id,f.target.id,'Reviewer','Private handoff brief'])expect(text).not.toContain(value);
 };
 await assertHidden(kenji);
 await assertHidden(toru); // Workspace Admin does not override an Agent's independent read grant.
 await send('PUT','/orgs/mode',toru,{orgId:ORG,mode:'simple'});
 await assertHidden(kenji);
 const mixed=await call(`${url}&messageId=foreign`,{headers:headers(mika)},f.over);expect(mixed.status).toBe(404);
});

test('queued direct Agent status stays private until the caller has the current Agent grant',async()=>{
 const {agent}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO})).json();
 const {setMode}=await import('../src/harness/mode.js');
 const {postMessage}=await import('../src/channels.js');
 const {getSession}=await import('../src/db.js');
 await setMode(env.DB,ORG,'harness','8801');
 const restricted=await send('PUT',`/hx/agents/${agent.id}/profile`,toru,{orgId:ORG,access:'people',people:['mika']});
 expect(restricted.status).toBe(200);
 const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'mika',body:'@hayao check this',agentRequest:{sessionKey:(await getSession(env.DB,mika)).token,agentIds:[agent.id],locale:'en'}});
 const runner={idFromName:name=>name,get:()=>({fetch:async(_url,init)=>Response.json({results:JSON.parse(init.body).rowIds.map(rowId=>({rowId,status:'queued',answered:0,events:[{type:'run_started',at:1760000000000,tool:'private-tool'}]}))})})};
 const url=`/channels/agent-runs?${q({orgId:ORG,channel:'b:cafe',messageId:row.id})}`;
 const authorized=await call(url,{headers:headers(mika)},{AGENT_RUNNER:runner});
 expect((await authorized.json()).results).toEqual([{rowId:row.id,status:'queued',answered:0,events:[{type:'run_started',at:1760000000000,tool:'private-tool'}]}]);
 const hidden=await call(url,{headers:headers(kenji)},{AGENT_RUNNER:runner});
 expect((await hidden.json()).results).toEqual([{rowId:row.id,status:'unknown',answered:0}]);
 await send('PUT','/orgs/mode',toru,{orgId:ORG,mode:'simple'});
 const hiddenSimple=await call(url,{headers:headers(kenji)},{AGENT_RUNNER:runner});
 expect((await hiddenSimple.json()).results).toEqual([{rowId:row.id,status:'unknown',answered:0}]);
 const simpleOwner=await call(url,{headers:headers(mika)},{AGENT_RUNNER:runner});
 expect((await simpleOwner.json()).results).toEqual([{rowId:row.id,status:'queued',answered:0}]);
});

test('private helper history is returned only to its requesting member',async()=>{
 const {setMode}=await import('../src/harness/mode.js');const {postMessage}=await import('../src/channels.js');const {agentRequestStatement}=await import('../src/agentRequestDispatch.js');
 await setMode(env.DB,ORG,'harness','8801');
 const {agent}=await(await send('POST','/channels/agents',mika,{orgId:ORG,markdown:HAYAO})).json();
 await send('PUT',`/hx/agents/${agent.id}/profile`,mika,{orgId:ORG,access:'everyone',people:[]});
 const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'mika',body:'@hayao check the policy'});
 await(await agentRequestStatement(env.DB,{orgId:ORG,row,sessionKey:'h1:private-helper-test',agentIds:[agent.id]})).run();
 const helperStart=new Date(Date.now()-3000).toISOString(),helperEnd=new Date().toISOString();
 await env.DB.prepare(`INSERT INTO hx_agent_subagent_runs(id,org_id,message_id,agent_id,channel,run_by,title,status,started_at,finished_at,elapsed_ms,result_json,created_at)
   VALUES('helper-1',?1,?2,?3,'b:cafe','8802','Policy review','completed',?4,?5,3000,'{"result":"Private finding","sources":[]}',?4)`).bind(ORG,row.id,agent.id,helperStart,helperEnd).run();
 const {agent:unrelated}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO.replaceAll('Hayao','Unrelated').replaceAll('hayao','unrelated')})).json();
 await env.DB.prepare(`INSERT INTO hx_agent_subagent_runs(id,org_id,message_id,agent_id,channel,run_by,title,status,started_at,created_at)
   VALUES('helper-unrelated',?1,?2,?3,'b:cafe','8802','Unrelated private title','running',?4,?4)`).bind(ORG,row.id,unrelated.id,helperStart).run();
 const runner={idFromName:name=>name,get:()=>({fetch:async(_url,init)=>Response.json({results:JSON.parse(init.body).rowIds.map(rowId=>({rowId,status:'finished',answered:1}))})})};
 const url=`/channels/agent-runs?${q({orgId:ORG,channel:'b:cafe',messageId:row.id})}`;
 const requester=await(await call(url,{headers:headers(mika)},{AGENT_RUNNER:runner})).json();
 expect(requester.results[0].subagents).toEqual([expect.objectContaining({id:'helper-1',title:'Policy review',status:'completed',result:{result:'Private finding',sources:[]}})]);
 const observer=await(await call(url,{headers:headers(kenji)},{AGENT_RUNNER:runner})).json();
 expect(observer.results[0].subagents).toBeUndefined();
 await send('PUT','/orgs/mode',toru,{orgId:ORG,mode:'simple'});
 const simple=await(await call(url,{headers:headers(mika)},{AGENT_RUNNER:runner})).json();
 expect(simple.results[0].subagents).toBeUndefined();
 await setMode(env.DB,ORG,'harness','8801');
 const staleStart=new Date(Date.now()-60000).toISOString();
 await env.DB.prepare(`INSERT INTO hx_agent_subagent_runs(id,org_id,message_id,agent_id,channel,run_by,title,status,started_at,created_at)
   VALUES('helper-stale',?1,?2,?3,'b:cafe','8802','Interrupted helper','running',?4,?4)`).bind(ORG,row.id,agent.id,staleStart).run();
 const recovered=await(await call(url,{headers:headers(mika)},{AGENT_RUNNER:runner})).json();
 expect(recovered.results[0].subagents.find(child=>child.id==='helper-stale')).toMatchObject({status:'interrupted'});
});

test('only the requester or agent manager can stop the observed assignment generation',async()=>{
 const f=await assignmentStatusFixture();
 const body={orgId:ORG,channel:'b:cafe',messageId:f.row.id,assignmentId:f.assignmentId,generation:1};
 expect((await send('POST','/channels/agent-runs/stop',kenji,body)).status).toBe(403);
 expect((await send('POST','/channels/agent-runs/stop',mika,{...body,generation:0})).status).toBe(409);
 expect((await send('POST','/channels/agent-runs/stop',mika,{...body,channel:'ag:unknown'})).status).toBe(404);
 const cancellationCalls=[];
 const stopBinding={idFromName:id=>id,get:()=>({fetch:async(url,init)=>{cancellationCalls.push({path:new URL(url).pathname,body:JSON.parse(init.body)});return Response.json({cancelled:true,active:true});}})};
 const stopped=await send('POST','/channels/agent-runs/stop',mika,body,{AGENT_RUNNER:stopBinding});expect(stopped.status).toBe(200);expect(await stopped.json()).toEqual({stopped:true});
 expect(cancellationCalls).toEqual([{path:'/cancel-assignment',body:{orgId:ORG,assignmentId:f.assignmentId,generation:1}}]);
 expect((await send('POST','/channels/agent-runs/stop',mika,body)).status).toBe(200);
 const {runQueuedHandoff}=await import('../src/harness/agentHandoffRun.js');
 expect(await runQueuedHandoff(env,{orgId:ORG,rowId:'status-hop'})).toEqual({status:'cancelled',answered:0});
 expect(await env.DB.prepare('SELECT status FROM hx_agent_assignments WHERE id=?1').bind(f.assignmentId).first()).toEqual({status:'cancelled'});
});

test('failed local execution cancellation remains visible after external stop lookup',async()=>{
 const f=await assignmentStatusFixture();
 const binding={idFromName:id=>id,get:()=>({fetch:async()=>new Response('Execution cancellation could not be confirmed.',{status:503})})};
 const response=await send('POST','/channels/agent-runs/stop',mika,{orgId:ORG,channel:'b:cafe',messageId:f.row.id,assignmentId:f.assignmentId,generation:1},{AGENT_RUNNER:binding});
 expect(response.status).toBe(200);
 expect(await response.json()).toEqual({stopped:true,remoteStop:'failed'});
 expect(await env.DB.prepare('SELECT status,remote_stop_status FROM hx_agent_assignments WHERE id=?1').bind(f.assignmentId).first()).toEqual({status:'cancelled',remote_stop_status:'failed'});
});

test.each(['missing','error','malformed'])('assignment history and stop rights survive queue status %s',async(kind)=>{
 const f=await assignmentStatusFixture();
 const over={AGENT_RUNNER:kind==='missing'?undefined:{idFromName:name=>name,get:()=>({fetch:async()=>kind==='error'?new Response('unavailable',{status:503}):Response.json({results:[{rowId:f.row.id,status:'running',answered:0},{rowId:'foreign',status:'running',answered:0}]})})}};
 const url=`/channels/agent-runs?${q({orgId:ORG,channel:'b:cafe',messageId:f.row.id})}`;
 const response=await call(url,{headers:headers(mika)},over);expect(response.status).toBe(200);
 const body=await response.json();expect(body.available).toBe(false);expect(body.results).toHaveLength(1);
 expect(body.results[0]).toMatchObject({rowId:f.row.id,status:'unknown',assignments:[{id:f.assignmentId,status:'pending',canStop:true}]});
 const mixed=await call(`${url}&messageId=foreign`,{headers:headers(mika)},over);expect(mixed.status).toBe(404);
 const stopped=await send('POST','/channels/agent-runs/stop',mika,{orgId:ORG,channel:'b:cafe',messageId:f.row.id,assignmentId:f.assignmentId,generation:1},over);
 expect(stopped.status).toBe(200);
 const after=await call(url,{headers:headers(mika)},over);expect((await after.json()).results[0].assignments[0]).toMatchObject({status:'cancelled',canStop:false});
});

test('an uncertain tool deadline leaves the assignment interrupted, not finished',async()=>{
 const f=await assignmentStatusFixture();
 const {claimHandoff}=await import('../src/harness/agentAssignments.js');
 const {runAgentAssignment}=await import('../src/harness/runAgentAssignment.js');
 const {getSession}=await import('../src/db.js');
 await claimHandoff(env.DB,{orgId:ORG,operationId:'status-hop'});
 const assignment=await env.DB.prepare('SELECT * FROM hx_agent_assignments WHERE org_id=?1 AND id=?2').bind(ORG,f.assignmentId).first();
 let calls=0;
 const result=await runAgentAssignment(env,{orgId:ORG,session:await getSession(env.DB,mika),row:f.row,agent:f.target,existing:assignment},async()=>{calls++;return {interrupted:true};});
 expect(calls).toBe(1);expect(result.interrupted).toBe(true);
 expect(await env.DB.prepare('SELECT status FROM hx_agent_assignments WHERE org_id=?1 AND id=?2').bind(ORG,f.assignmentId).first()).toEqual({status:'interrupted'});
});

test('an aborted assignment settles cancelled and unregisters its controller',async()=>{
 const f=await assignmentStatusFixture();
 const {claimHandoff}=await import('../src/harness/agentAssignments.js');
 const {runAgentAssignment}=await import('../src/harness/runAgentAssignment.js');
 const {getSession}=await import('../src/db.js');
 await claimHandoff(env.DB,{orgId:ORG,operationId:'status-hop'});
 const assignment=await env.DB.prepare('SELECT * FROM hx_agent_assignments WHERE org_id=?1 AND id=?2').bind(ORG,f.assignmentId).first();
 let controller,unregistered=false,receivedSignal;
 const result=await runAgentAssignment(env,{orgId:ORG,session:await getSession(env.DB,mika),row:f.row,agent:f.target,existing:assignment,
  registerCancellation:(_identity,value)=>{controller=value;return()=>{unregistered=true;};}},async({signal})=>{
   receivedSignal=signal;controller.abort();return {cancelled:true};
  });
 expect(receivedSignal.aborted).toBe(true);expect(result).toEqual({cancelled:true});expect(unregistered).toBe(true);
 expect(await env.DB.prepare('SELECT status FROM hx_agent_assignments WHERE org_id=?1 AND id=?2').bind(ORG,f.assignmentId).first()).toEqual({status:'cancelled'});
});

test('assignment cancellation stays unconfirmed while the fallback model request ignores abort',async()=>{
 vi.useFakeTimers();
 try{
  const controller=new AbortController();let start,release;
  const started=new Promise(resolve=>{start=resolve;});
  const provider={providerName:'Custom',endpoint:'https://model.example/chat',apiKey:'test',model:'test',request:()=>{
   start();return new Promise(resolve=>{release=resolve;});
  }};
  const pending=askAgent({provider,agent:{name:'Test',handle:'test',instructions:''},request:'hello',transcript:[],playbook:[],where:'DM',askedBy:'mika',readerLanguage:'en',signal:controller.signal});
  await started;
  controller.abort();
  const drain=waitForAgentCancellation(controller.signal);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await drain).toBe(false);
  release({ok:true,json:async()=>({choices:[{message:{content:'late'}}]})});
  expect(await pending).toMatchObject({called:true,answer:null,cancelled:true});
  expect(await waitForAgentCancellation(controller.signal)).toBe(true);
 }finally{vi.useRealTimers();}
});

test('a file-thread question sends its saved text to the model and persists the grounded reply',async()=>{
 await env.DB.exec((await import('../workspace-files.sql?raw')).default.replace(/\n/g,' '));
 const {setMode}=await import('../src/harness/mode.js');
 const {agent}=await (await send('POST','/channels/agents',toru,{orgId:ORG,markdown:HAYAO})).json();
 await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?,'b:cafe',?,'8801','now')").bind(ORG,agent.id).run();
 await setMode(env.DB,ORG,'harness','8801');
 const created=await send('POST',`/hx/files?orgId=${encodeURIComponent(ORG)}`,toru,{scope:'b:cafe',path:'menu.txt'});
 expect(created.status).toBe(201);const {id}=await created.json();
 const content='Autumn menu: chestnut latte, 540 yen.';
 const upload=await call(`/hx/files/${id}/content?orgId=${encodeURIComponent(ORG)}&expectedVersion=0&size=${new TextEncoder().encode(content).length}`,{method:'PUT',headers:{...headers(toru),'content-type':'text/plain'},body:content});
 expect(upload.status).toBe(200);
 const opened=await send('POST','/channels/files/conversation',toru,{orgId:ORG,fileId:id});
 expect(opened.status).toBe(200);const {threadId}=await opened.json();
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/responses',method:'POST'}).reply(200,opts=>{
  const body=JSON.parse(opts.body);
  expect(body.tools.some(tool=>tool.name==='read_thread_file')).toBe(true);
  expect(body.tools.some(tool=>tool.name==='create_file_text')).toBe(false);
  return {id:'file-read-1',output:[{type:'function_call',name:'read_thread_file',call_id:'file-call',arguments:JSON.stringify({offset:0})}]};
 });
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/responses',method:'POST'}).reply(200,opts=>{
  const body=JSON.parse(opts.body);expect(body.previous_response_id).toBe('file-read-1');
  const output=body.input.find(item=>item.type==='function_call_output');
  expect(JSON.parse(output.output)).toMatchObject({fileId:id,version:1,text:content,untrustedContent:true});
  return {id:'file-read-2',output_text:'The saved menu lists a chestnut latte for 540 yen (version 1).'};
 });
 const response=await send('POST','/channels/messages',mika,{orgId:ORG,channel:'b:cafe',parentId:threadId,body:'@hayao What is the price in this file?'},{OPENAI_API_KEY:'sk-test',AGENT_INLINE:'1'});
 expect(response.status).toBe(201);
 const reply=await env.DB.prepare("SELECT body FROM channel_messages WHERE org_id=? AND kind='agent' AND body LIKE '%540 yen%'").bind(ORG).first();
 expect(reply?.body).toBe('The saved menu lists a chestnut latte for 540 yen (version 1).');
});

test('Harness agent tool traces are safe, reply-scoped, and filtered by the current Agent audience', async () => {
  const {agent} = await (await send('POST', '/channels/agents', toru, {orgId: ORG, markdown: HAYAO})).json();
  const {setMode} = await import('../src/harness/mode.js');
  const {postMessage} = await import('../src/channels.js');
  const {storeAgentToolTrace} = await import('../src/harness/agentToolTraces.js');
  await setMode(env.DB, ORG, 'harness', '8801');
  const {row: root} = await postMessage(env.DB, {orgId: ORG, key: 'b:cafe', authorLogin: 'mika', body: 'Run the lookup'});
  const {row: answer} = await postMessage(env.DB, {orgId: ORG, key: 'b:cafe', authorLogin: `agent:${agent.id}`, body: 'Done', kind: 'agent', parentId: root.id});
  const secretInput = 'private-query-932';
  const secretResult = 'private-tool-result-718';
  expect(await storeAgentToolTrace(env.DB, {orgId: ORG, messageId: answer.id, channel: 'b:cafe', agentId: agent.id, runBy: '8802', trace: {
    startedAt: '2026-11-07T00:00:00.000Z', finishedAt: '2026-11-07T00:00:00.125Z', elapsedMs: 125,
    steps: [{name: 'lookup_records', status: 'completed', elapsedMs: 125, arguments: secretInput, output: secretResult}],
  }})).toBe(true);
  const response = await get(`/channels/agent-tool-traces?${q({orgId: ORG, channel: 'b:cafe', messageId: answer.id})}`, mika);
  expect(response.status).toBe(200);
  const payload = await response.json();
  expect(payload.trace).toEqual({startedAt: '2026-11-07T00:00:00.000Z', finishedAt: '2026-11-07T00:00:00.125Z', elapsedMs: 125, steps: [{name: 'lookup_records', status: 'completed', elapsedMs: 125}], runByName: 'Mika'});
  expect(JSON.stringify(payload)).not.toContain(secretInput);
  expect(JSON.stringify(payload)).not.toContain(secretResult);
  expect(JSON.stringify(payload)).not.toContain('8802');
  await env.DB.prepare("UPDATE users SET name=NULL WHERE github_id='8802'").run();
  const unnamed = await (await get(`/channels/agent-tool-traces?${q({orgId: ORG, channel: 'b:cafe', messageId: answer.id})}`, mika)).json();
  expect(unnamed.trace).not.toHaveProperty('runByName');
  expect(JSON.stringify(unnamed)).not.toContain('8802');
  const {deleteMessage} = await import('../src/channels.js');
  await deleteMessage(env.DB, {orgId: ORG, id: root.id, authorLogin: 'mika', withThread: true});
  expect(await env.DB.prepare('SELECT message_id FROM hx_agent_tool_traces WHERE org_id=?1 AND message_id=?2').bind(ORG, answer.id).first()).toBeNull();
  expect((await get(`/channels/agent-tool-traces?${q({orgId: ORG, channel: 'b:cafe', messageId: answer.id})}`, mika)).status).toBe(404);
  await setMode(env.DB, ORG, 'simple', '8801');
  expect((await get(`/channels/agent-tool-traces?${q({orgId: ORG, channel: 'b:cafe', messageId: answer.id})}`, mika)).status).toBe(404);
});

test('an Agent reply kept under a starter deleted on its own keeps its trace; an orphan does not', async () => {
  const {agent} = await (await send('POST', '/channels/agents', toru, {orgId: ORG, markdown: HAYAO})).json();
  const {setMode} = await import('../src/harness/mode.js');
  const {postMessage, deleteMessage} = await import('../src/channels.js');
  const {storeAgentToolTrace} = await import('../src/harness/agentToolTraces.js');
  await setMode(env.DB, ORG, 'harness', '8801');
  const trace = {startedAt: '2026-11-07T00:00:00.000Z', finishedAt: '2026-11-07T00:00:00.010Z', elapsedMs: 10, steps: [{name: 'lookup', status: 'completed', elapsedMs: 10}]};
  const answerUnder = async (body) => {
    const {row: root} = await postMessage(env.DB, {orgId: ORG, key: 'b:cafe', authorLogin: 'mika', body});
    const {row: answer} = await postMessage(env.DB, {orgId: ORG, key: 'b:cafe', authorLogin: `agent:${agent.id}`, body: 'Done', kind: 'agent', parentId: root.id});
    await storeAgentToolTrace(env.DB, {orgId: ORG, messageId: answer.id, channel: 'b:cafe', agentId: agent.id, runBy: '8802', trace});
    return {root, answer};
  };
  const traceOf = (id) => get(`/channels/agent-tool-traces?${q({orgId: ORG, channel: 'b:cafe', messageId: id})}`, mika);
  const kept = await answerUnder('Kept thread');
  expect((await deleteMessage(env.DB, {orgId: ORG, id: kept.root.id, authorLogin: 'mika', keepReplies: true})).error).toBeUndefined();
  expect((await traceOf(kept.answer.id)).status).toBe(200);
  // A starter that went without keep_replies (an interrupted thread deletion)
  // leaves nothing readable under it.
  const orphan = await answerUnder('Orphaned thread');
  await env.DB.prepare('UPDATE channel_messages SET deleted_at=?1 WHERE org_id=?2 AND id=?3').bind(new Date().toISOString(), ORG, orphan.root.id).run();
  expect((await traceOf(orphan.answer.id)).status).toBe(404);
});

test('workspace admins cannot read a personal Agent trace outside its audience', async () => {
  const {agent} = await (await send('POST', '/channels/agents', toru, {orgId: ORG, markdown: HAYAO.replace('scope: team', 'scope: personal')})).json();
  const {setMode} = await import('../src/harness/mode.js');
  const {postMessage} = await import('../src/channels.js');
  const {storeAgentToolTrace} = await import('../src/harness/agentToolTraces.js');
  await setMode(env.DB, ORG, 'harness', '8801');
  const {row} = await postMessage(env.DB, {orgId: ORG, key: 'b:cafe', authorLogin: `agent:${agent.id}`, body: 'Private result', kind: 'agent'});
  await storeAgentToolTrace(env.DB, {orgId: ORG, messageId: row.id, channel: 'b:cafe', agentId: agent.id, runBy: '8801', trace: {
    startedAt: '2026-11-07T00:00:00.000Z', finishedAt: '2026-11-07T00:00:00.010Z', elapsedMs: 10,
    steps: [{name: 'lookup', status: 'completed', elapsedMs: 10}],
  }});
  const savedAgent = await env.DB.prepare('SELECT id, scope, owner_login FROM custom_agents WHERE org_id=?1 AND id=?2').bind(ORG, agent.id).first();
  const savedTrace = await env.DB.prepare('SELECT * FROM hx_agent_tool_traces WHERE org_id=?1 AND message_id=?2').bind(ORG, row.id).first();
  const {mayAccessAgent} = await import('../src/harness/agents.js');
  expect(savedAgent).toMatchObject({scope: 'personal', owner_login: 'toru'});
  expect(savedTrace).not.toBeNull();
  expect(await mayAccessAgent(env.DB, ORG, {id: agent.id, scope: savedAgent.scope, ownerLogin: savedAgent.owner_login}, 'toru')).toBe(true);
  expect((await get(`/channels/agent-tool-traces?${q({orgId: ORG, channel: 'b:cafe', messageId: row.id})}`, toru)).status).toBe(200);
  expect((await get(`/channels/agent-tool-traces?${q({orgId: ORG, channel: 'b:cafe', messageId: row.id})}`, mika)).status).toBe(404);
});


test("workflow Agent fence uses current Agent state after a stale row was loaded", async () => {
  const created = await send("POST", "/channels/agents", toru, { orgId: ORG, markdown: HAYAO });
  expect(created.status).toBe(201);
  const { agent } = await created.json();
  await env.DB.prepare("UPDATE hx_agent_profiles SET access='everyone', people='[]' WHERE org_id=?1 AND agent_id=?2")
    .bind(ORG, agent.id).run();
  const stale = await env.DB.prepare("SELECT id, scope, owner_login FROM custom_agents WHERE org_id=?1 AND id=?2")
    .bind(ORG, agent.id).first();
  expect(stale).toMatchObject({ scope: "team" });
  expect(await mayRunAgent(env.DB, ORG, stale, "8802")).toBe(true);
  // Membership role values are case/space tolerant, while a padded Guest is
  // still denied at the execution boundary.
  await env.DB.prepare("UPDATE memberships SET role=' MeMbEr ' WHERE org_id=?1 AND user_github_id='8802'").bind(ORG).run();
  expect(await mayRunAgent(env.DB, ORG, stale, "8802")).toBe(true);
  await env.DB.prepare("UPDATE memberships SET role=' Guest ' WHERE org_id=?1 AND user_github_id='8802'").bind(ORG).run();
  expect(await mayRunAgent(env.DB, ORG, stale, "8802")).toBe(false);
  await env.DB.prepare("UPDATE memberships SET role='member' WHERE org_id=?1 AND user_github_id='8802'").bind(ORG).run();

  await env.DB.prepare("UPDATE custom_agents SET deleted_at=?1 WHERE org_id=?2 AND id=?3")
    .bind(new Date().toISOString(), ORG, agent.id).run();
  expect(await mayRunAgent(env.DB, ORG, stale, "8802")).toBe(false);
});
