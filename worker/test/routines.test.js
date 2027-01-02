import { env } from "cloudflare:test";
import { fetchMock } from "./helpers/fetch-mock.js";
import { beforeEach, afterEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { runDueRoutines, digestReport, writeReport } from "../src/routines.js";
import { runAutomations } from "../src/scheduled.js";

// Routines: the AI does work on a schedule and the result arrives in the
// feed as a report card. Made from a sentence, owned by one person, run by
// the cron in the owner's time zone.

const ORG = "personal:routines";
let toru;
let mika;
let outsider;
const ENV = (over = {}) => ({ ...env, ...over });
const call = (path, init, over) => worker.fetch(new Request("https://example.com" + path, init), ENV(over));
const headers = (token) => ({ "content-type": "application/json", "x-session-token": token });
const post = (path, token, body, over) => call(path, { method: "POST", headers: headers(token), body: JSON.stringify(body) }, over);

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const { createSession, upsertUser, upsertMembership, saveCard } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "8401", login: "toru", name: "Toru", avatarUrl: null, locale: "ja" });
  await upsertUser(env.DB, { githubId: "8402", login: "mika", name: "Mika", avatarUrl: null, locale: "en" });
  await upsertUser(env.DB, { githubId: "8403", login: "nobody", name: "Nobody", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, ORG, "8401", "admin");
  await upsertMembership(env.DB, ORG, "8402", "member");
  await upsertMembership(env.DB, "personal:other", "8403", "admin");
  toru = await createSession(env.DB, "8401", "gho_toru");
  mika = await createSession(env.DB, "8402", "gho_mika");
  outsider = await createSession(env.DB, "8403", "gho_nobody");
  const now = Date.now();
  await saveCard(env.DB, ORG, {
    id: "w-1", recipientUserID: "toru", senderUserID: "mika", type: "approval", title: "Approve the autumn menu",
    status: "pending", priority: "urgent", createdAt: new Date(now - 3 * 86400000).toISOString(),
  });
  await saveCard(env.DB, ORG, {
    id: "d-1", recipientUserID: "mika", senderUserID: "toru", type: "approval", title: "Hire a part-timer for weekends",
    status: "approved", priority: "high", createdAt: new Date(now - 2 * 86400000).toISOString(),
    decision: { action: "approve", actorUserID: "mika", decidedAt: new Date(now - 12 * 3600000).toISOString(), note: "Up to 20 hours a week" },
  });
});
afterEach(() => fetchMock.deactivate?.());

test("one sentence is read into a schedule without a model", async () => {
  const res = await post("/routines/parse", toru, { text: "毎週月曜9時に先週の決定をまとめて", locale: "ja" });
  const { parsed } = await res.json();
  expect(parsed).toMatchObject({ cadence: "weekly", weekday: 1, hour: 9, instruction: "先週の決定をまとめて", schedule: "毎週月曜 09:00" });
});

test("a routine is made, listed only to its owner, changed and deleted", async () => {
  const made = await post("/routines", toru, {
    orgId: ORG, instruction: "先週の決定と滞留をまとめて", cadence: "weekly", weekday: 1, hour: 9, timezone: "Asia/Tokyo",
  });
  expect(made.status).toBe(201);
  const { routine } = await made.json();
  expect(routine).toMatchObject({ cadence: "weekly", weekday: 1, hour: 9, enabled: true, schedule: "毎週月曜 09:00", title: "先週の決定と滞留をまとめて" });
  expect(Date.parse(routine.nextRunAt)).toBeGreaterThan(Date.now());
  expect(routine.recipient).toMatchObject({ self: true, name: "Toru" });

  // Mika is on the team and still does not see Toru's routines.
  const theirs = await call(`/routines?orgId=${encodeURIComponent(ORG)}`, { headers: headers(mika) });
  expect((await theirs.json()).routines).toEqual([]);
  // Nor change or delete one.
  const hijack = await call(`/routines/${routine.id}`, { method: "PUT", headers: headers(mika), body: JSON.stringify({ orgId: ORG, enabled: false }) });
  expect(hijack.status).toBe(404);
  // Nobody outside the workspace reaches it at all.
  const outside = await call(`/routines?orgId=${encodeURIComponent(ORG)}`, { headers: headers(outsider) });
  expect(outside.status).toBe(403);

  const paused = await call(`/routines/${routine.id}`, { method: "PUT", headers: headers(toru), body: JSON.stringify({ orgId: ORG, enabled: false, cadence: "daily" }) });
  const pausedBody = await paused.json();
  expect(pausedBody.routine).toMatchObject({ enabled: false, nextRunAt: null, cadence: "daily", weekday: null });

  const gone = await call(`/routines/${routine.id}?orgId=${encodeURIComponent(ORG)}`, { method: "DELETE", headers: headers(toru) });
  expect(gone.status).toBe(200);
  const list = await call(`/routines?orgId=${encodeURIComponent(ORG)}`, { headers: headers(toru) });
  expect((await list.json()).routines).toEqual([]);
});

test("bad input is refused with the reason", async () => {
  expect((await post("/routines", toru, { orgId: ORG, instruction: "x", cadence: "hourly", hour: 9 })).status).toBe(400);
  expect((await post("/routines", toru, { orgId: ORG, instruction: "x", cadence: "daily", hour: 24 })).status).toBe(400);
  expect((await post("/routines", toru, { orgId: ORG, instruction: "", cadence: "daily", hour: 9 })).status).toBe(400);
  const stranger = await post("/routines", toru, { orgId: ORG, instruction: "x", cadence: "daily", hour: 9, recipient: "member:ffffffffffffffff" });
  expect(stranger.status).toBe(400);
});

test("a brief needs no instruction, and a teammate can be the recipient", async () => {
  const members = await (await call(`/members?orgId=${encodeURIComponent(ORG)}`, { headers: headers(toru) })).json();
  const mikaRef = members.members.find((m) => m.name === "Mika").ref;
  const res = await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "weekdays", hour: 8, recipient: `member:${mikaRef}` });
  expect(res.status).toBe(201);
  const { routine } = await res.json();
  expect(routine.title).toBe("朝のブリーフ");
  expect(routine.instruction).toContain("自分待ち");
  expect(routine.recipient).toMatchObject({ self: false, name: "Mika", ref: `member:${mikaRef}` });
});

test("run now, with no model, delivers a digest report card to the recipient", async () => {
  const { routine } = await (await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "daily", hour: 9, timezone: "Asia/Tokyo" })).json();
  const before = routine.nextRunAt;
  const res = await post(`/routines/${routine.id}/run`, toru, { orgId: ORG }, { OPENAI_API_KEY: undefined });
  expect(res.status).toBe(200);
  const body = await res.json();
  const { getCard } = await import("../src/db.js");
  const card = await getCard(env.DB, ORG, body.cardId);
  expect(card).toMatchObject({ recipientUserID: "toru", senderUserID: "toru", type: "notification", format: "fyi", sourceApp: "Routine", status: "pending" });
  expect(card.report.by).toBe("digest");
  expect(card.report.markdown).toContain("Approve the autumn menu");
  expect(card.report.markdown).toContain("Hire a part-timer for weekends");
  expect(card.summary).toContain("1件");
  // Run now does not move the schedule.
  expect(body.routine.nextRunAt).toBe(before);
  expect(body.routine.runs).toBe(1);
  expect(body.routine.lastCardId).toBe(body.cardId);
});

test("with a model, the report is written from the team's material and its cost recorded", async () => {
  const { routine } = await (await post("/routines", toru, { orgId: ORG, instruction: "Summarise what we decided", cadence: "daily", hour: 9 })).json();
  fetchMock.activate();
  let prompt;
  fetchMock.get("https://api.openai.com")
    .intercept({ path: "/v1/chat/completions", method: "POST" })
    .reply(200, (opts) => {
      prompt = JSON.parse(opts.body);
      return {
        model: "gpt-4o-mini",
        usage: { prompt_tokens: 1000, completion_tokens: 200 },
        choices: [{ message: { content: JSON.stringify({ title: "This week", summary: "One hire approved.", markdown: "## Decided\n- **Hire a part-timer** — Mika" }) } }],
      };
    });
  const res = await post(`/routines/${routine.id}/run`, toru, { orgId: ORG }, { OPENAI_API_KEY: "sk-test" });
  const body = await res.json();
  const { getCard } = await import("../src/db.js");
  const card = await getCard(env.DB, ORG, body.cardId);
  expect(card.report).toMatchObject({ by: "model", markdown: "## Decided\n- **Hire a part-timer** — Mika" });
  expect(card.title).toBe("This week");
  const user = prompt.messages[1].content;
  expect(user).toContain("Summarise what we decided");
  expect(user).toContain("Hire a part-timer for weekends");
  expect(user).toContain("Reader language: ja");
  expect(body.routine.lastUsd).toBeGreaterThan(0);
  const ledger = await env.DB.prepare("SELECT purpose FROM ai_calls WHERE org_id = ?1").bind(ORG).all();
  expect(ledger.results.map((r) => r.purpose)).toContain("routine");
});

test("team reports exclude private rooms and look them up by workspace and slug", async () => {
  const since = "2026-12-01T00:00:00.000Z";
  const latest = "2026-12-01T00:01:00.000Z";
  const until = "2026-12-02T00:00:00.000Z";
  const db = env.DB;
  const room = db.prepare(`INSERT INTO businesses (org_id, slug, name, created_at, private)
    VALUES (?1, ?2, 'Fixture room', ?3, ?4)`);
  await db.batch([
    room.bind(ORG, "計画", since, 0),
    room.bind(ORG, "財務", since, 1),
    room.bind("personal:other", "計画", since, 1),
    db.prepare(`INSERT INTO businesses (org_id, slug, name, created_at, private) VALUES
      (?1, '計画' || char(0) || '非公開', 'NUL room', ?2, 1),
      (?1, CAST('binary-room' AS BLOB), 'Blob room', ?2, 1)`).bind(ORG, since),
  ]);

  const message = db.prepare(`INSERT INTO channel_messages (id, org_id, channel, kind, body, created_at, deleted_at)
    VALUES (?1, ?2, ?3, ?4, ?1, ?5, ?6)`);
  await db.batch([
    message.bind("public update", ORG, "b:計画", "message", since, null),
    message.bind("legacy channel update", ORG, "b:former-room", "message", latest, null),
    message.bind("private update", ORG, "b:財務", "message", latest, null),
    message.bind("blob room update", ORG, "b:binary-room", "message", latest, null),
    message.bind("direct message", ORG, "dm:mika|toru", "message", latest, null),
    message.bind("deleted update", ORG, "b:計画", "message", latest, until),
    message.bind("agent update", ORG, "b:計画", "agent", latest, null),
    message.bind("other workspace update", "personal:other", "b:計画", "message", latest, null),
    message.bind("older update", ORG, "b:計画", "message", "2026-11-30T23:59:59.000Z", null),
    db.prepare(`INSERT INTO channel_messages (id, org_id, channel, body, created_at)
      VALUES ('nul-room-message', ?1, 'b:計画' || char(0) || '非公開', 'NUL room update', ?2)`).bind(ORG, latest),
  ]);

  let prompt;
  let teamQuery;
  const reportDb = { prepare(sql) {
    if (sql.includes("SELECT m.channel, m.kind, m.body")) teamQuery = sql;
    return db.prepare(sql);
  } };
  const provider = {
    request: async (_, init) => {
      prompt = JSON.parse(init.body).messages[1].content;
      return Response.json({ choices: [{ message: { content: '{"markdown":"Team report"}' } }] });
    },
  };
  const routine = { org_id: ORG, owner_github_id: "8401", title: "Team report", instruction: "Summarise room updates" };
  const material = { since, until, waiting: [], stuck: [], decided: [], created: 0 };
  const result = await writeReport({ DB: reportDb }, routine, material, { provider, locale: "en" });
  expect(result.byModel).toBe(true);
  expect(JSON.parse(prompt.split("<material>\n")[1].split("\n</material>")[0]).teamConversation).toEqual([
    { channel: "#計画", who: "someone", text: "public update", when: since },
    { channel: "#former-room", who: "someone", text: "legacy channel update", when: latest },
  ]);
  const plan = await db.prepare(`EXPLAIN QUERY PLAN ${teamQuery}`).bind(ORG, since).all();
  expect(plan.results.map(({ detail }) => detail)).toContainEqual(expect.stringMatching(/SEARCH b .*\(org_id=\? AND slug=\?\)/));
});

test("the cron runs what is due, advances it, and leaves the rest", async () => {
  const due = (await (await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "daily", hour: 9 })).json()).routine;
  const later = (await (await post("/routines", toru, { orgId: ORG, instruction: "later", cadence: "daily", hour: 9 })).json()).routine;
  await env.DB.prepare("UPDATE routines SET next_run_at = ?2 WHERE id = ?1").bind(due.id, "2026-01-01T00:00:00.000Z").run();
  // A tick at a quarter past one, before today's nine o'clock.
  const tickAt = new Date(Date.parse(later.nextRunAt) - 60000);
  const out = await runDueRoutines(ENV({ OPENAI_API_KEY: undefined }), { now: tickAt });
  expect(out).toEqual({ due: 1, delivered: 1 });
  const row = await env.DB.prepare("SELECT runs, next_run_at, last_run_at FROM routines WHERE id = ?1").bind(due.id).first();
  expect(row.runs).toBe(1);
  // Moved to its next nine o'clock, which is the one the other is waiting for.
  expect(row.next_run_at).toBe(later.nextRunAt);
  const untouched = await env.DB.prepare("SELECT runs FROM routines WHERE id = ?1").bind(later.id).first();
  expect(untouched.runs).toBe(0);
  // And the scheduled handler reaches them, at nine, off the proposal tick.
  const nine = new Date(later.nextRunAt);
  const tick = await runAutomations(ENV({ OPENAI_API_KEY: undefined }), null, nine);
  expect(tick.routines).toEqual({ due: 2, delivered: 2 });
  expect(tick.proposals).toBeNull();
});

test("two ticks that read the same due routine run it once", async () => {
  const { routine } = await (await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "daily", hour: 9 })).json();
  await env.DB.prepare("UPDATE routines SET next_run_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1").bind(routine.id).run();
  const quiet = ENV({ OPENAI_API_KEY: undefined });
  const now = new Date();
  // The first tick reads the due row, and the second runs it start to end
  // before the first goes on: both at the same instant.
  const realPrepare = env.DB.prepare.bind(env.DB);
  let second;
  const db = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql) => {
          const stmt = realPrepare(sql);
          if (second || !/^SELECT \* FROM routines WHERE enabled = 1/.test(sql)) return stmt;
          return { bind: (...args) => ({ all: async () => {
            const read = await stmt.bind(...args).all();
            second = await runDueRoutines(quiet, { now });
            return read;
          } }) };
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const first = await runDueRoutines({ ...quiet, DB: db }, { now });
  expect(second).toEqual({ due: 1, delivered: 1 });
  expect(first).toEqual({ due: 1, delivered: 0 });
  const row = await env.DB.prepare("SELECT runs, next_run_at FROM routines WHERE id = ?1").bind(routine.id).first();
  expect(row.runs).toBe(1);
  expect(Date.parse(row.next_run_at)).toBeGreaterThan(now.getTime());
  const cards = await env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE card_id LIKE 'routine-%'").first();
  expect(cards.n).toBe(1);
});

test("a tick that dies mid-run leaves the routine to run when its claim runs out", async () => {
  const { routine } = await (await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "daily", hour: 9 })).json();
  await env.DB.prepare("UPDATE routines SET next_run_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1").bind(routine.id).run();
  const quiet = ENV({ OPENAI_API_KEY: undefined });
  const now = new Date("2026-01-01T00:05:00.000Z");
  // Claimed, then the invocation is gone before the report is written: the
  // claim is all it left.
  const realPrepare = env.DB.prepare.bind(env.DB);
  const db = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql) => {
          const stmt = realPrepare(sql);
          if (!/^UPDATE routines SET next_run_at = \?3, run_occurrence/.test(sql)) return stmt;
          return { bind: (...args) => ({ run: async () => { await stmt.bind(...args).run(); throw new Error("evicted"); } }) };
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  await runDueRoutines({ ...quiet, DB: db }, { now }).catch(() => {});
  const claimed = await env.DB.prepare("SELECT runs, next_run_at FROM routines WHERE id = ?1").bind(routine.id).first();
  expect(claimed.runs).toBe(0);
  expect(Date.parse(claimed.next_run_at)).toBeGreaterThan(now.getTime());
  // The next tick leaves it alone; the one after the claim runs out runs it.
  expect(await runDueRoutines(quiet, { now: new Date(now.getTime() + 15 * 60_000) })).toEqual({ due: 0, delivered: 0 });
  expect(await runDueRoutines(quiet, { now: new Date(now.getTime() + 45 * 60_000) })).toEqual({ due: 1, delivered: 1 });
  expect((await env.DB.prepare("SELECT runs FROM routines WHERE id = ?1").bind(routine.id).first()).runs).toBe(1);
});

test("a schedule changed while a run is under way keeps its new next run", async () => {
  const { runRoutine } = await import("../src/routines.js");
  const { routine } = await (await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "weekly", weekday: 1, hour: 9 })).json();
  const read = () => env.DB.prepare("SELECT * FROM routines WHERE id = ?1").bind(routine.id).first();
  const put = async (body) => (await (await call(`/routines/${routine.id}`, { method: "PUT", headers: headers(toru), body: JSON.stringify({ orgId: ORG, ...body }) })).json()).routine;
  const quiet = ENV({ OPENAI_API_KEY: undefined });

  // Run now, read before the change to Friday and finished after it.
  let running = await read();
  const friday = await put({ weekday: 5 });
  expect(friday.nextRunAt).not.toBe(running.next_run_at);
  expect((await runRoutine(quiet, running, { manual: true })).card).toBeTruthy();
  expect(await read()).toMatchObject({ weekday: 5, next_run_at: friday.nextRunAt, runs: 1 });

  // A scheduled run of a due Monday, the same way: Friday stands.
  await env.DB.prepare("UPDATE routines SET weekday = 1, next_run_at = '2026-01-05T09:00:00.000Z' WHERE id = ?1").bind(routine.id).run();
  running = await read();
  const again = await put({ weekday: 5 });
  expect((await runRoutine(quiet, running, { now: new Date() })).card).toBeTruthy();
  expect(await read()).toMatchObject({ weekday: 5, next_run_at: again.nextRunAt, runs: 2 });

  // Paused meantime: it stays paused.
  await env.DB.prepare("UPDATE routines SET weekday = 1, next_run_at = '2026-01-05T09:00:00.000Z' WHERE id = ?1").bind(routine.id).run();
  running = await read();
  await put({ enabled: false });
  await runRoutine(quiet, running, { now: new Date() });
  expect(await read()).toMatchObject({ enabled: 0, next_run_at: null, runs: 3 });

  // Run now never puts back a time a scheduled run has moved on from.
  await env.DB.prepare("UPDATE routines SET enabled = 1, next_run_at = '2026-01-05T09:00:00.000Z' WHERE id = ?1").bind(routine.id).run();
  running = await read();
  await env.DB.prepare("UPDATE routines SET next_run_at = '2026-01-12T09:00:00.000Z' WHERE id = ?1").bind(routine.id).run();
  await runRoutine(quiet, running, { manual: true });
  expect((await read()).next_run_at).toBe("2026-01-12T09:00:00.000Z");
});

test("a routine whose recipient left the workspace pauses instead of reporting into it", async () => {
  const members = await (await call(`/members?orgId=${encodeURIComponent(ORG)}`, { headers: headers(toru) })).json();
  const mikaRef = members.members.find((m) => m.name === "Mika").ref;
  const { routine } = await (await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "daily", hour: 9, recipient: `member:${mikaRef}` })).json();
  await env.DB.prepare("DELETE FROM memberships WHERE org_id = ?1 AND user_github_id = '8402'").bind(ORG).run();
  await env.DB.prepare("UPDATE routines SET next_run_at = ?2 WHERE id = ?1").bind(routine.id, "2026-01-01T00:00:00.000Z").run();
  const out = await runDueRoutines(ENV({ OPENAI_API_KEY: undefined }), { now: new Date("2026-09-24T09:05:00Z") });
  expect(out.delivered).toBe(0);
  const row = await env.DB.prepare("SELECT enabled, next_run_at, last_error FROM routines WHERE id = ?1").bind(routine.id).first();
  expect(row).toMatchObject({ enabled: 0, next_run_at: null });
  expect(row.last_error).toContain("no longer");
  const cards = await env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE recipient_user_id = 'mika' AND card_id LIKE 'routine-%'").first();
  expect(cards.n).toBe(0);
});

test("the digest is honest when there is nothing", () => {
  const out = digestReport({ title: "Brief" }, { since: "2026-09-23T00:00:00Z", until: "2026-09-24T00:00:00Z", decided: [], waiting: [], stuck: [], created: 0 }, "en");
  expect(out.summary).toBe("Nothing is waiting on you · 0 decided · 0 stuck");
  expect(out.markdown).toContain("## Waiting on you (0)\n\n- Nothing.");
});

test("a report names people, never their logins, and says what was done in words", async () => {
  const { upsertUser, upsertMembership, saveCard, getCard } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "email:aya@example.com", login: "u:aya@example.com", name: "Aya", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, ORG, "email:aya@example.com", "member");
  await saveCard(env.DB, ORG, {
    id: "d-aya", recipientUserID: "u:aya@example.com", senderUserID: "toru", type: "approval", title: "Order the new cups",
    status: "approved", createdAt: new Date(Date.now() - 3600000).toISOString(),
    decision: { action: "approve", actorUserID: "u:aya@example.com", decidedAt: new Date().toISOString() },
  });
  const { routine } = await (await post("/routines", toru, { orgId: ORG, instruction: "summarise the week", cadence: "daily", hour: 9 })).json();
  expect(routine.title).toBe("Summarise the week");
  const { cardId } = await (await post(`/routines/${routine.id}/run`, toru, { orgId: ORG }, { OPENAI_API_KEY: undefined })).json();
  const card = await getCard(env.DB, ORG, cardId);
  expect(card.report.markdown).toContain("Order the new cups — Aya · 承認");
  expect(JSON.stringify(card)).not.toContain("aya@example.com");
  expect(card.requestedBy).toEqual({ login: "toru", name: "Toru" });
});

test("a month of unread reports does not hide what is really waiting", async () => {
  const { saveCard, getCard } = await import("../src/db.js");
  for (let i = 0; i < 25; i++) {
    await saveCard(env.DB, ORG, {
      id: `old-report-${i}`, recipientUserID: "toru", senderUserID: "toru", type: "notification", format: "fyi", title: `Brief ${i}`,
      status: "pending", createdAt: new Date(Date.now() - (40 - i) * 86400000).toISOString(), report: { markdown: "x" },
    });
  }
  const { routine } = await (await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "daily", hour: 9 })).json();
  const { cardId } = await (await post(`/routines/${routine.id}/run`, toru, { orgId: ORG }, { OPENAI_API_KEY: undefined })).json();
  const card = await getCard(env.DB, ORG, cardId);
  expect(card.report.markdown).toContain("Approve the autumn menu");
  expect(card.report.markdown).not.toContain("Brief 3");
});

test("turning a paused routine back on clears what paused it", async () => {
  const { routine } = await (await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "daily", hour: 9 })).json();
  await env.DB.prepare("UPDATE routines SET enabled = 0, last_error = 'Paused: gone' WHERE id = ?1").bind(routine.id).run();
  const res = await call(`/routines/${routine.id}`, { method: "PUT", headers: headers(toru), body: JSON.stringify({ orgId: ORG, enabled: true }) });
  expect((await res.json()).routine).toMatchObject({ enabled: true, lastError: null });
});

test("a routine that throws moves on and does not hold up the rest", async () => {
  const bad = (await (await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "daily", hour: 9 })).json()).routine;
  const good = (await (await post("/routines", toru, { orgId: ORG, instruction: "the other one", cadence: "daily", hour: 9 })).json()).routine;
  await env.DB.prepare("UPDATE routines SET next_run_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1").bind(bad.id).run();
  await env.DB.prepare("UPDATE routines SET next_run_at = '2026-01-02T00:00:00.000Z' WHERE id = ?1").bind(good.id).run();
  // The first routine's owner lookup throws; the second's does not.
  const realPrepare = env.DB.prepare.bind(env.DB);
  let thrown = false;
  const db = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql) => {
          if (!thrown && /FROM memberships/.test(sql)) { thrown = true; throw new Error("D1 hiccup"); }
          return realPrepare(sql);
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const out = await runDueRoutines({ ...env, DB: db, OPENAI_API_KEY: undefined }, { now: new Date() });
  expect(out).toEqual({ due: 2, delivered: 1 });
  const row = await env.DB.prepare("SELECT next_run_at, last_error FROM routines WHERE id = ?1").bind(bad.id).first();
  expect(Date.parse(row.next_run_at)).toBeGreaterThan(Date.now());
  expect(row.last_error).toContain("D1 hiccup");
});

const addAgent = (id, { scope = "team", owner = "toru", name = "Marketing Scout", instructions = "Write as Marketing Scout: lead with campaigns, end with one next step." } = {}) =>
  env.DB.prepare(`INSERT INTO custom_agents(org_id,id,handle,name,instructions,scope,owner_login,created_at,updated_at)
    VALUES(?1,?2,?3,?4,?5,?6,?7,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`)
    .bind(ORG, id, id.replace(/[^a-z]/g, ""), name, instructions, scope, owner).run();

test("a routine done by one of the team's agents is written in its voice and delivered privately", async () => {
  await addAgent("agent-scout");
  const made = await post("/routines", toru, { orgId: ORG, instruction: "Prepare a marketing update for me", cadence: "weekdays", hour: 7, timezone: "Asia/Tokyo", agentId: "agent-scout" });
  expect(made.status).toBe(201);
  const { routine } = await made.json();
  expect(routine.agent).toEqual({ id: "agent-scout", name: "Marketing Scout" });
  expect(routine.schedule).toContain("07:00");
  fetchMock.activate();
  let prompt;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    prompt = JSON.parse(opts.body);
    return { model: "gpt-4o-mini", usage: { prompt_tokens: 100, completion_tokens: 50 }, choices: [{ message: { content: JSON.stringify({ title: "Marketing update", summary: "Two campaigns live.", markdown: "## Campaigns\n- Autumn menu" }) } }] };
  });
  const body = await (await post(`/routines/${routine.id}/run`, toru, { orgId: ORG }, { OPENAI_API_KEY: "sk-test" })).json();
  expect(prompt.messages[0].content).toContain("Marketing Scout");
  expect(prompt.messages[0].content).toContain("lead with campaigns");
  const { getCard } = await import("../src/db.js");
  const card = await getCard(env.DB, ORG, body.cardId);
  // To its owner's own feed, not said in any channel.
  expect(card).toMatchObject({ recipientUserID: "toru", sourceDetail: "Marketing Scout · Prepare a marketing update for me" });
  expect(card.visibility).toBeUndefined();
  expect(card.report.agent).toEqual({ id: "agent-scout", name: "Marketing Scout" });
  const posted = await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_messages WHERE org_id = ?1").bind(ORG).first();
  expect(posted.n).toBe(0);
  // Handed back to the workspace's AI.
  const cleared = await call(`/routines/${routine.id}`, { method: "PUT", headers: headers(toru), body: JSON.stringify({ orgId: ORG, agentId: null }) });
  expect((await cleared.json()).routine.agent).toBeNull();
});

test("only an agent its owner may run can do a routine, and never a daily report", async () => {
  await addAgent("agent-mine", { scope: "personal", owner: "mika", name: "Mika's helper" });
  const theirs = await post("/routines", toru, { orgId: ORG, instruction: "Summarise", cadence: "daily", hour: 9, agentId: "agent-mine" });
  expect(theirs.status).toBe(404);
  const missing = await post("/routines", toru, { orgId: ORG, instruction: "Summarise", cadence: "daily", hour: 9, agentId: "agent-none" });
  expect(missing.status).toBe(404);
  await addAgent("agent-scout");
  const daily = await post("/routines", toru, { orgId: ORG, kind: "daily_report", cadence: "weekdays", hour: 18, channel: "b:cafe", agentId: "agent-scout" });
  expect(daily.status).toBe(400);
  expect((await daily.json()).message).toContain("not an agent");
  const { routine } = await (await post("/routines", toru, { orgId: ORG, instruction: "Summarise", cadence: "daily", hour: 9 })).json();
  const swap = await call(`/routines/${routine.id}`, { method: "PUT", headers: headers(toru), body: JSON.stringify({ orgId: ORG, agentId: "agent-mine" }) });
  expect(swap.status).toBe(404);
  expect((await env.DB.prepare("SELECT agent_id FROM routines WHERE id = ?1").bind(routine.id).first()).agent_id).toBeNull();
});

test("a routine whose agent is gone pauses and says why instead of running as someone else", async () => {
  await addAgent("agent-scout");
  const { routine } = await (await post("/routines", toru, { orgId: ORG, instruction: "Prepare a marketing update", cadence: "daily", hour: 9, agentId: "agent-scout" })).json();
  await env.DB.prepare("UPDATE custom_agents SET deleted_at = '2026-02-01T00:00:00.000Z' WHERE org_id = ?1 AND id = 'agent-scout'").bind(ORG).run();
  await env.DB.prepare("UPDATE routines SET next_run_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1").bind(routine.id).run();
  expect(await runDueRoutines(ENV({ OPENAI_API_KEY: undefined }), { now: new Date("2026-01-01T00:05:00.000Z") })).toEqual({ due: 1, delivered: 0 });
  const row = await env.DB.prepare("SELECT enabled, next_run_at, last_error, runs FROM routines WHERE id = ?1").bind(routine.id).first();
  expect(row).toMatchObject({ enabled: 0, next_run_at: null, runs: 0 });
  expect(row.last_error).toContain("agent");
  const cards = await env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE org_id = ?1 AND card_id LIKE 'routine-%'").bind(ORG).first();
  expect(cards.n).toBe(0);
});

test("a run that dies after its card went out does not deliver that scheduled time again", async () => {
  const { routine } = await (await post("/routines", toru, { orgId: ORG, kind: "brief", cadence: "daily", hour: 9 })).json();
  await env.DB.prepare("UPDATE routines SET next_run_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1").bind(routine.id).run();
  const quiet = ENV({ OPENAI_API_KEY: undefined });
  const now = new Date("2026-01-01T00:05:00.000Z");
  // The card is saved, then the invocation is gone: nothing after it runs.
  const realPrepare = env.DB.prepare.bind(env.DB);
  let saved = false;
  const db = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql) => {
          if (saved) throw new Error("evicted");
          const stmt = realPrepare(sql);
          if (!/^\s*INSERT INTO cards/.test(sql)) return stmt;
          return { bind: (...args) => ({ run: async () => { const out = await stmt.bind(...args).run(); saved = true; return out; } }) };
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  await runDueRoutines({ ...quiet, DB: db }, { now }).catch(() => {});
  expect(saved).toBe(true);
  const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE org_id = ?1 AND card_id LIKE 'routine-%'").bind(ORG).first()).n;
  expect(await count()).toBe(1);
  // Taken up again once its claim runs out: finished, not sent twice.
  expect(await runDueRoutines(quiet, { now: new Date(now.getTime() + 45 * 60_000) })).toEqual({ due: 1, delivered: 0 });
  expect(await count()).toBe(1);
  const row = await env.DB.prepare("SELECT next_run_at, run_occurrence, runs FROM routines WHERE id = ?1").bind(routine.id).first();
  expect(row.run_occurrence).toBeNull();
  expect(row.runs).toBe(1);
  expect(Date.parse(row.next_run_at)).toBeGreaterThan(now.getTime() + 45 * 60_000);
  // The next scheduled time is its own delivery.
  await env.DB.prepare("UPDATE routines SET next_run_at = '2026-01-02T00:00:00.000Z' WHERE id = ?1").bind(routine.id).run();
  expect(await runDueRoutines(quiet, { now: new Date("2026-01-02T00:05:00.000Z") })).toEqual({ due: 1, delivered: 1 });
  expect(await count()).toBe(2);
});
