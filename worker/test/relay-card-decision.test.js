import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { getCard, saveCard, upsertMembership, upsertUser } from "../src/db.js";
import { OrgRelay } from "../src/relay.js";

const orgId = "example/workspace";
const card = {
  id: "123",
  title: "Approve the release",
  recipientUserID: "alice",
  senderUserID: "bob",
  createdAt: "2026-08-10T00:00:00Z",
  status: "pending",
};
const decidedAt = "2026-08-10T01:00:00Z";

function decisionRelay(failRead) {
  const messages = [];
  const jobs = [];
  const cardReads = [];
  const ws = {
    deserializeAttachment: () => ({ orgId, userId: "alice", githubId: "1234", authed: true }),
    send: (text) => messages.push(JSON.parse(text)),
  };
  const DB = {
    prepare(sql) {
      if (/^SELECT data FROM cards\b/i.test(sql)) cardReads.push(sql);
      if (failRead?.test(sql)) throw new Error("Database unavailable");
      return env.DB.prepare(sql);
    },
  };
  const relay = new OrgRelay({
    getWebSockets: () => [ws],
    waitUntil: (job) => jobs.push(job),
  }, { DB });
  return {
    messages, jobs, cardReads,
    act: (type, payload) => relay.webSocketMessage(ws, JSON.stringify({ type, payload })),
  };
}

async function history() {
  const { results } = await env.DB.prepare(
    "SELECT type, action, actor_user_id, snapshot FROM card_events WHERE org_id = ?1 ORDER BY rowid"
  ).bind(orgId).all();
  return results.map((row) => ({ ...row, snapshot: JSON.parse(row.snapshot) }));
}

test("submitting and undoing read only the target card and preserve the previous decision in history", async () => {
  const other = { ...card, title: "Decision in another workspace" };
  await saveCard(env.DB, orgId, card);
  await saveCard(env.DB, orgId, { ...card, id: "unrelated" });
  await saveCard(env.DB, "example/other", other);
  const { act, messages, jobs, cardReads } = decisionRelay();

  await act("tool_result", {
    toolCallId: "decision-tool",
    content: { cardId: card.id, action: "approve", actorUserID: "bob", decidedAt },
  });
  await Promise.all(jobs);
  const decided = {
    ...card,
    status: "approved",
    decision: { action: "approve", actorUserID: "alice", decidedAt },
  };
  expect(await getCard(env.DB, orgId, card.id)).toEqual(decided);
  expect(messages).toMatchObject([
    { type: "STATE_DELTA", delta: [{ op: "replace", path: "/cardsById/123", value: decided }] },
    { type: "TOOL_CALL_RESULT", toolCallId: "decision-tool", content: expect.any(String) },
  ]);
  expect(JSON.parse(messages[1].content)).toEqual(decided);

  messages.length = 0;
  await act("rollback", { cardId: card.id });
  expect(await getCard(env.DB, orgId, card.id)).toEqual(card);
  expect(await getCard(env.DB, "example/other", card.id)).toEqual(other);
  expect(await history()).toEqual([
    { type: "decided", action: "approve", actor_user_id: "alice", snapshot: decided },
    { type: "rolled_back", action: "approve", actor_user_id: "alice", snapshot: decided },
  ]);
  expect(messages).toMatchObject([
    { type: "CUSTOM", name: "decision_rolled_back", value: { cardId: card.id, actorUserID: "alice", previousAction: "approve", senderUserID: "bob" } },
    { type: "STATE_DELTA", delta: [{ op: "replace", path: "/cardsById/123", value: card }] },
  ]);
  expect(cardReads).toEqual([
    "SELECT data FROM cards WHERE org_id = ?1 AND card_id = ?2",
    "SELECT data FROM cards WHERE org_id = ?1 AND card_id = ?2",
  ]);
});

test("later returns the pending card without writing, and mute removes only the selected card", async () => {
  await saveCard(env.DB, orgId, card);
  await saveCard(env.DB, orgId, { ...card, id: "unrelated" });
  const { act, messages, jobs } = decisionRelay();
  await act("tool_result", { toolCallId: "later", content: { cardId: card.id, action: "later" } });
  expect(await getCard(env.DB, orgId, card.id)).toEqual(card);
  expect(await history()).toEqual([]);
  expect(messages).toMatchObject([{ type: "TOOL_CALL_RESULT", toolCallId: "later" }]);
  expect(JSON.parse(messages[0].content)).toEqual(card);

  messages.length = 0;
  await act("tool_result", { toolCallId: "mute", content: { cardId: card.id, action: "mute" } });
  expect(await getCard(env.DB, orgId, card.id)).toBeNull();
  expect(await getCard(env.DB, orgId, "unrelated")).toMatchObject({ status: "pending" });
  expect(await history()).toEqual([
    { type: "deleted", action: "mute", actor_user_id: "alice", snapshot: card },
  ]);
  expect(messages).toMatchObject([
    { type: "STATE_DELTA", delta: [{ op: "remove", path: "/cardsById/123" }] },
    { type: "TOOL_CALL_RESULT", toolCallId: "mute" },
  ]);
  expect(jobs).toEqual([]);
});

test("decision and rollback errors leave cards and history intact", async () => {
  const recipientCard = { ...card, id: "for-bob", recipientUserID: "bob" };
  const workflow = { ...card, id: "workflow", workflowApproval: { runId: "run" } };
  const draft = { ...card, id: "draft", dailyReport: { status: "draft" } };
  const cards = [card, recipientCard, workflow, draft];
  for (const value of cards) await saveCard(env.DB, orgId, value);
  await saveCard(env.DB, "example/other", { ...card, id: "outside" });
  const { act, messages, jobs } = decisionRelay();
  const submit = (content) => act("tool_result", { toolCallId: "denied", content });

  await submit({ action: "approve" });
  await submit({ cardId: card.id });
  await submit({ cardId: card.id, action: "choose" });
  await submit({ cardId: card.id, action: "reply" });
  await submit({ cardId: "outside", action: "approve" });
  await submit({ cardId: Number(card.id), action: "approve" });
  await submit({ cardId: recipientCard.id, action: "approve" });
  await submit({ cardId: workflow.id, action: "approve" });
  await submit({ cardId: draft.id, action: "approve" });
  await act("rollback", { cardId: recipientCard.id });
  await act("rollback", { cardId: Number(card.id) });
  await act("rollback", { cardId: card.id });
  await act("rollback", { cardId: "outside" });

  expect(messages).toMatchObject([
    "submit_decision requires cardId and action",
    "submit_decision requires cardId and action",
    "choose requires optionId",
    "reply requires replyText",
    "Unknown card: outside",
    "Unknown card: 123",
    "Only the recipient can decide this card.",
    "Only a current workspace member can decide this workflow approval.",
    "This daily report is a draft: check it and post it to finish it.",
    "Only the recipient can undo this decision.",
    "Unknown card: 123",
    "Card is not decided: 123",
    "Unknown card: outside",
  ].map((message) => ({ type: "RUN_ERROR", message })));
  for (const value of cards) expect(await getCard(env.DB, orgId, value.id)).toEqual(value);
  expect(await history()).toEqual([]);
  expect(jobs).toEqual([]);
});

test("failed card and workflow membership lookups leave cards, history, and jobs untouched", async () => {
  const workflow = { ...card, id: "workflow", workflowApproval: { runId: "run" } };
  await saveCard(env.DB, orgId, workflow);
  await upsertUser(env.DB, { githubId: "1234", login: "alice", name: "Alice" });
  await upsertMembership(env.DB, orgId, "1234", "Engineer");
  const approved = { ...card, status: "approved", decision: { action: "approve", actorUserID: "alice", decidedAt } };
  await saveCard(env.DB, orgId, approved);

  const cardFailure = decisionRelay(/^SELECT data FROM cards\b/);
  const membershipFailure = decisionRelay(/FROM memberships m/);
  await cardFailure.act("rollback", { cardId: card.id });
  for (const relay of [cardFailure, membershipFailure]) {
    await relay.act("tool_result", { toolCallId: "failed", content: { cardId: workflow.id, action: "approve" } });
    expect(relay.messages).toHaveLength(relay === cardFailure ? 2 : 1);
    for (const event of relay.messages) {
      expect(event).toMatchObject({ type: "RUN_ERROR", message: "Database unavailable" });
    }
    expect(relay.jobs).toEqual([]);
  }
  expect(await getCard(env.DB, orgId, card.id)).toEqual(approved);
  expect(await getCard(env.DB, orgId, workflow.id)).toEqual(workflow);
  expect(await history()).toEqual([]);
});
