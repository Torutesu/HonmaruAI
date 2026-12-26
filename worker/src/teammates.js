import {assignmentExecutionGrant} from './harness/agentAssignmentGrant.js';
import { roomHookExecutionGrant } from './harness/roomHookExecutionGrant.js';
import { roomHookAgentAllowed } from './harness/roomHookAgentAccess.js';
import Anthropic from "@anthropic-ai/sdk";
import { withRoomGuidelinesRequest } from "./harness/guidelines.js";
import { handleTaken } from "./customAgents.js";
import { aad, openField, sealField, useSecretKey } from "./secrets.js";
import { enqueueAcpExecution } from "./harness/executions.js";
import { validEndpoint } from "./webhooks.js";
import { currentOrigin } from "./requestContext.js";
import { safe } from "./log.js";

// AI teammates: coding agents working in the workspace's channels the way
// Claude Tag works in Slack. An admin sets one up once, with an API key from
// an account made for it; anyone then writes "@claude" (or "@devin",
// "@cursor", "@codex") in a channel and it takes the thread as its task, works in a
// sandbox of its own on the team's repositories, and answers in the thread.
// Each is billed by its own company, to the workspace's own account; what it
// uses is counted here and capped by the month.
//
// Each service has an adapter below: how a key is checked (and, for Claude,
// what is made on Anthropic's side), how work starts, how a follow-up is
// handed on, and how a look at it reads. Everything else — setup, channels,
// the monthly limit, the runs and their posting — is shared.

export const PROVIDERS = {
  claude: {
    name: "Claude", handle: "claude", emoji: "✳️", company: "Anthropic",
    keyHint: "sk-ant-…", keySource: "the Claude Console",
    models: ["claude-opus-5-5", "claude-sonnet-5-5"], defaultModel: "claude-opus-5-5",
    // Its use in dollars (cents here); a task is not started with less than 50¢ left.
    unit: "usd", minLeft: 50, defaultLimit: 50000,
    githubToken: true, tools: true,
  },
  devin: {
    name: "Devin", handle: "devin", emoji: "🧑‍💻", company: "Devin",
    keyHint: "cog_…", keySource: "Devin's settings (a service user)",
    models: [], defaultModel: null,
    // Devin bills in ACUs (hundredths here); a task needs at least one.
    unit: "acu", minLeft: 100, defaultLimit: 10000,
    account: true,
  },
  cursor: {
    name: "Cursor", handle: "cursor", emoji: "🖱️", company: "Cursor",
    keyHint: "", keySource: "the Cursor dashboard",
    models: [], defaultModel: null, freeModel: true,
    // Cursor reports tokens, not money: its limit is a number of tasks.
    unit: "task", minLeft: 100, defaultLimit: 20000,
    reposRequired: true,
  },
  codex: {
    name: "Codex", handle: "codex", emoji: "🧩", company: "OpenAI",
    keyHint: "", keySource: "",
    models: [], defaultModel: null,
    // Codex runs on the team's ChatGPT plan; what is counted here is tasks.
    unit: "task", minLeft: 100, defaultLimit: 20000,
    // No key of its own: it is reached through GitHub, with a token that
    // may push to the repository Codex is connected to.
    keyless: true, githubToken: true, reposRequired: true,
  },
  acp: {
    name: "ACP agent", handle: "acp-agent", emoji: "⌘", company: "Local ACP agent",
    keyHint: "", keySource: "",
    models: [], defaultModel: null, unit: "task", minLeft: 100, defaultLimit: 20000,
    keyless: true, localGateway: true,
  },
  // Named ACP presets keep each local agent's handle, settings and run history
  // separate while reusing the same user-owned execution node and provider login.
  hermes: {
    name: "Hermes", handle: "hermes", emoji: "✦", company: "Nous Research",
    keyHint: "", keySource: "", models: [], defaultModel: null,
    unit: "task", minLeft: 100, defaultLimit: 20000, keyless: true, localGateway: true,
  },
  "grok-build": {
    name: "Grok Build", handle: "grok-build", emoji: "𝕏", company: "xAI",
    keyHint: "", keySource: "", models: [], defaultModel: null,
    unit: "task", minLeft: 100, defaultLimit: 20000, keyless: true, localGateway: true,
  },
  "antigravity-cli": {
    name: "Antigravity CLI", handle: "antigravity", emoji: "✧", company: "Google",
    keyHint: "", keySource: "", models: [], defaultModel: null,
    unit: "task", minLeft: 100, defaultLimit: 20000, keyless: true, localGateway: true,
  },
  "grok-bot": {
    name: "Grok Bot", handle: "grok-bot", emoji: "𝕏", company: "Grok Bot",
    keyHint: "", keySource: "",
    models: [], defaultModel: null, unit: "task", minLeft: 100, defaultLimit: 20000,
    keyless: true, webhookBot: true,
  },
};

const ENV_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
const HOST = /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ACCOUNT = /^[A-Za-z0-9_-]{3,80}$/;
const MODEL = /^[A-Za-z0-9._:-]{1,80}$/;
const MAX_TOOLS = 20;
const MAX_REPOS = 10;
/// A run that has said nothing for this long is given up on.
const STALE_MS = 6 * 60 * 60 * 1000;
/// How long a run being started holds its thread. Longer than any start
/// takes; a reservation whose request died before it was filled in or
/// cleaned up stops blocking the thread after this.
const START_HOLD_MS = 10 * 60 * 1000;

const parse = (text, fallback) => { try { return text ? JSON.parse(text) : fallback; } catch { return fallback; } };

export function agentFallbackPolicy(remote) {
  if (['ask', 'always', 'never'].includes(remote?.fallbackPolicy)) return remote.fallbackPolicy;
  if (remote?.fallbackToWorkspaceAIConfigured === true) return remote.fallbackToWorkspaceAI === true ? 'always' : 'never';
  return 'ask';
}

export async function loadTeammate(db, orgId, provider, env = null) {
  if (env) useSecretKey(env);
  const row = await db.prepare("SELECT * FROM ai_teammates WHERE org_id = ?1 AND provider = ?2").bind(orgId, provider).first().catch(() => null);
  if (!row) return null;
  const remote = parse(row.remote, {});
  if (PROVIDERS[provider]?.webhookBot && remote.webhookUrl) {
    remote.webhookUrl = await openField(remote.webhookUrl, aad.teammate(orgId, provider, "webhook_url"), orgId);
  }
  return {
    orgId: row.org_id, provider: row.provider, enabled: Boolean(row.enabled),
    apiKey: (await openField(row.api_key, aad.teammate(orgId, provider, "api_key"), orgId)) || null,
    githubToken: (await openField(row.github_token, aad.teammate(orgId, provider, "github_token"), orgId)) || null,
    repos: parse(row.repos, []), model: row.model || PROVIDERS[provider]?.defaultModel || null,
    instructions: row.instructions || "", channels: parse(row.channels, null),
    monthlyLimitCents: row.monthly_limit_cents == null ? null : Number(row.monthly_limit_cents),
    tools: parse(row.tools, []), remote, agentId: row.agent_id || null,
    autoBuild: row.auto_build == null ? true : Boolean(row.auto_build),
    updatedBy: row.updated_by || null, updatedAt: row.updated_at || null,
  };
}

/// Whether it has what it signs in with: its key, or for Codex, GitHub's.
export const canSignIn = (t) => Boolean(t && (PROVIDERS[t.provider]?.localGateway ? t.remote?.gatewayId && t.remote?.agentKey : PROVIDERS[t.provider]?.webhookBot ? t.remote?.webhookUrl && t.apiKey : PROVIDERS[t.provider]?.keyless ? t.githubToken : t.apiKey));

/// What it has used this month (UTC), in hundredths of its unit: every run's.
/// A run still being started counts only while its hold lasts: one whose
/// request died before it was filled in started nothing, and must not keep
/// its placeholder cost in the month.
export async function spentThisMonth(db, orgId, provider, now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const row = await db.prepare(`SELECT COALESCE(SUM(cost_cents), 0) AS c FROM ai_teammate_runs WHERE org_id = ?1 AND provider = ?2 AND created_at >= ?3
      AND (status != 'starting' OR updated_at > ?4)`)
    .bind(orgId, provider, start, new Date(now.getTime() - START_HOLD_MS).toISOString()).first().catch(() => null);
  return Number(row?.c || 0);
}

/// A teammate as the setup screen sees it: never a key, only whether one is set.
export function toClientTeammate(t, provider, spentCents = 0, canRevealWebhookUrl = false, completionMcpUrl = "") {
  const p = PROVIDERS[provider];
  return {
    provider, name: p.name, handle: p.handle, emoji: p.emoji, company: p.company, keyHint: p.keyHint, keySource: p.keySource,
    models: p.models, freeModel: Boolean(p.freeModel), unit: p.unit,
    needs: { apiKey: !p.keyless, githubToken: Boolean(p.githubToken), tools: Boolean(p.tools), account: Boolean(p.account), repos: Boolean(p.reposRequired), gateway: Boolean(p.localGateway), agent: Boolean(p.localGateway), webhookBot: Boolean(p.webhookBot) },
    hasKey: Boolean(p.localGateway ? t?.remote?.gatewayId && t?.remote?.agentKey : p.webhookBot ? t?.remote?.webhookUrl && t?.apiKey : p.keyless ? t?.githubToken : t?.apiKey),
    enabled: Boolean(t?.enabled), hasApiKey: Boolean(t?.apiKey), hasGithubToken: Boolean(t?.githubToken),
    account: t?.remote?.account || "",
    gatewayId: t?.remote?.gatewayId || "", agentKey: t?.remote?.agentKey || "",
    webhookUrl: canRevealWebhookUrl ? (t?.remote?.webhookUrl || "") : "",
    completionMcpUrl: p.webhookBot && canRevealWebhookUrl ? completionMcpUrl : "",
    workspaceTools: Boolean(t?.remote?.workspaceTools),
    browserTools: Boolean(t?.remote?.browserTools),
    fallbackPolicy: p.localGateway ? agentFallbackPolicy(t?.remote) : null,
    fallbackToWorkspaceAI: Boolean(p.localGateway && agentFallbackPolicy(t?.remote) === 'always'),
    repos: t?.repos || [], model: t?.model || p.defaultModel || "", instructions: t?.instructions || "",
    channels: t?.channels ?? null,
    autoBuild: t ? t.autoBuild !== false : true,
    monthlyLimit: t ? (t.monthlyLimitCents == null ? null : t.monthlyLimitCents / 100) : p.defaultLimit / 100,
    spentThisMonth: spentCents / 100,
    tools: (t?.tools || []).map((x) => ({ name: x.name, secretName: x.secretName, host: x.host })),
    ready: Boolean(t?.enabled && t?.agentId),
    updatedAt: t?.updatedAt || null,
  };
}

/// What the admin sent, checked; secrets passed through untouched.
function cleanInput(input, current, provider) {
  const p = PROVIDERS[provider];
  const out = {};
  if (p.localGateway) {
    const gatewayId = String(input.gatewayId ?? current?.remote?.gatewayId ?? "").trim();
    const agentKey = String(input.agentKey ?? current?.remote?.agentKey ?? "").trim();
    if (input.workspaceTools !== undefined && typeof input.workspaceTools !== "boolean") return { error: "Workspace MCP access must be enabled or disabled." };
    if (input.browserTools !== undefined && typeof input.browserTools !== "boolean") return { error: "Isolated browser access must be enabled or disabled." };
    if (input.fallbackToWorkspaceAI !== undefined && typeof input.fallbackToWorkspaceAI !== "boolean") return { error: "Workspace AI fallback must be enabled or disabled." };
    if (input.fallbackPolicy !== undefined && !['ask', 'always', 'never'].includes(input.fallbackPolicy)) return { error: "Choose Ask me, Always allow, or Never allow for Workspace AI fallback." };
    if (gatewayId && !/^[A-Za-z0-9_-]{8,80}$/.test(gatewayId)) return { error: "Choose a registered execution node." };
    if (agentKey && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(agentKey)) return { error: "Write the local ACP agent key configured on the node." };
    out.gatewayId = gatewayId || null;
    out.agentKey = agentKey || null;
    out.workspaceTools = input.workspaceTools === undefined ? Boolean(current?.remote?.workspaceTools) : input.workspaceTools;
    out.browserTools = input.browserTools === undefined ? Boolean(current?.remote?.browserTools) : input.browserTools;
    out.fallbackPolicy = input.fallbackPolicy !== undefined ? input.fallbackPolicy
      : input.fallbackToWorkspaceAI !== undefined ? input.fallbackToWorkspaceAI ? 'always' : 'never'
      : agentFallbackPolicy(current?.remote);
    out.fallbackToWorkspaceAI = out.fallbackPolicy === 'always';
    out.fallbackToWorkspaceAIConfigured = input.fallbackPolicy !== undefined || input.fallbackToWorkspaceAI !== undefined
      ? true : current?.remote?.fallbackToWorkspaceAIConfigured === true;
  }
  if (p.webhookBot && input.webhookUrl !== undefined) {
    const raw = String(input.webhookUrl || "").trim();
    const endpoint = raw ? validEndpoint(raw) : null;
    if (raw && !endpoint) return { error: "Use the public HTTPS webhook URL shown by your Grok Bot routine." };
    out.webhookUrl = endpoint;
  }
  if ((!p.keyless || p.webhookBot) && typeof input.apiKey === "string") out.apiKey = input.apiKey.trim() || null;
  if (p.githubToken && typeof input.githubToken === "string") out.githubToken = input.githubToken.trim() || null;
  if (p.account && typeof input.account === "string") {
    const account = input.account.trim();
    if (account && !ACCOUNT.test(account)) return { error: `That does not look like a ${p.company} organization ID.` };
    out.account = account || null;
  }
  if (input.model !== undefined && input.model !== null) {
    if (p.freeModel) {
      const model = String(input.model).trim();
      if (model && !MODEL.test(model)) return { error: "Write a model's ID, or leave it blank for the default." };
      out.model = model || null;
    } else if (p.models.length) {
      if (!p.models.includes(input.model)) return { error: "Pick one of the models offered." };
      out.model = input.model;
    }
  }
  if (typeof input.instructions === "string") out.instructions = input.instructions.slice(0, 8000);
  if (input.repos !== undefined) {
    if (!Array.isArray(input.repos) || input.repos.length > MAX_REPOS) return { error: `Up to ${MAX_REPOS} repositories.` };
    const repos = [...new Set(input.repos.map((r) => String(r).trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "")).filter(Boolean))];
    if (repos.some((r) => !REPO.test(r))) return { error: "Write each repository as owner/name." };
    out.repos = repos;
  }
  if (input.channels !== undefined) {
    if (input.channels === null) out.channels = null;
    else if (Array.isArray(input.channels)) out.channels = [...new Set(input.channels.map(String).filter((c) => /^[bg]:/.test(c)))].slice(0, 200);
    else return { error: "Channels are a list, or everywhere." };
  }
  // The limit, in the teammate's own unit (dollars, ACUs or tasks).
  const limit = input.monthlyLimit !== undefined ? input.monthlyLimit : input.monthlyLimitUsd;
  if (limit !== undefined) {
    if (limit === null) out.monthlyLimitCents = null;
    else {
      const n = Number(limit);
      if (!Number.isFinite(n) || n < 1 || n > 1000000) return { error: "A monthly limit is between 1 and 1,000,000, or none." };
      out.monthlyLimitCents = Math.round(n * 100);
    }
  }
  if (p.tools && input.tools !== undefined) {
    if (!Array.isArray(input.tools) || input.tools.length > MAX_TOOLS) return { error: `Up to ${MAX_TOOLS} tools.` };
    const tools = [];
    for (const t of input.tools) {
      const name = String(t?.name || "").trim().slice(0, 60);
      const secretName = String(t?.secretName || "").trim().toUpperCase();
      const host = String(t?.host || "").trim().toLowerCase();
      if (!name || !ENV_NAME.test(secretName) || !HOST.test(host)) return { error: "Each tool needs a name, a variable name like LINEAR_API_KEY and the host it is sent to, like api.linear.app." };
      const before = (current?.tools || []).find((x) => x.secretName === secretName);
      const secretValue = typeof t.secretValue === "string" && t.secretValue.trim() ? t.secretValue.trim() : null;
      if (!before && !secretValue) return { error: `Paste the key for ${name}.` };
      tools.push({ name, secretName, host, secretValue, credentialId: before?.credentialId || null, before });
    }
    if (new Set(tools.map((t) => t.secretName)).size !== tools.length) return { error: "Each tool needs its own variable name." };
    out.tools = tools;
  }
  if (input.enabled !== undefined) out.enabled = Boolean(input.enabled);
  if (input.autoBuild !== undefined) out.autoBuild = Boolean(input.autoBuild);
  return { out };
}

/// What the thread says, for new work: where, who asked, what came before.
function taskText({ where, askedBy, transcript, request }) {
  return [
    `Where: ${where}`,
    `Asked by: ${askedBy}`,
    transcript.length ? `The conversation so far:\n${transcript.join("\n")}` : "",
    `The request:\n${request}`,
  ].filter(Boolean).join("\n\n");
}

/// A service that is not Claude has no system prompt of ours: what it needs
/// to know about HonmaruAI comes first in the task itself.
function briefing(t) {
  const repos = (t.repos || []).length ? `The team's repositories: ${t.repos.join(", ")}.` : "";
  return [
    `You were handed this in HonmaruAI, a team chat; your final reply is posted into the thread it came from. Do the work, then say briefly what you did or found, and link any pull request you opened. Write in the language the request was written in, in plain chat text. Never push to a default branch.`,
    repos,
    t.instructions ? `The workspace's own instructions:\n${t.instructions}` : "",
  ].filter(Boolean).join("\n\n");
}

/// A service answered with an error: its status, and what it said.
class ServiceError extends Error {
  constructor(status, message, code = null) { super(message); this.status = status; this.code = code; }
}

async function call(url, { key, method = "GET", body, signal = null } = {}) {
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${key}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...(signal ? {signal} : {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = data?.detail?.message || data?.message || data?.error?.message || (typeof data?.detail === "string" ? data.detail : null) || `HTTP ${res.status}`;
    throw new ServiceError(res.status, String(message), data?.code || data?.error?.code || data?.error || null);
  }
  return data;
}

// ---- Claude: Anthropic's Managed Agents -----------------------------------
// One agent, one environment and one vault per workspace, made at launch;
// one session per thread. Tools' keys live in the vault.

const anthropic = (apiKey) => new Anthropic({ apiKey, maxRetries: 1 });

function systemPrompt(t, workspaceName) {
  const tools = (t.tools || []).map((x) => `- ${x.name}: $${x.secretName} (for ${x.host})`).join("\n");
  const repos = (t.repos || []).map((r) => `- ${r} at /workspace/${r.split("/")[1]}`).join("\n");
  return [
    `You are Claude, a teammate in the "${workspaceName}" workspace of HonmaruAI, a team chat. People write @claude in a channel or a thread to hand you work, and what you write back is posted into that thread.`,
    "You work in a sandbox of your own. Do the work, then answer: say briefly what you did or found, and link anything you made. Write in the language the request was written in, in plain chat text: short paragraphs or a few bullets, no headings.",
    "Sound like a colleague who works here, not a tool: talk to the person who asked, match how they wrote (casual or polite), and skip assistant phrases (\"Sure!\", \"I hope this helps\", closing offers of more help).",
    repos ? `The team's repositories are cloned here:\n${repos}\nFor a code change, work on a new branch, push it, and open a pull request with the GitHub REST API; git and GitHub API calls to these repositories are already authorised. Never push to the default branch.` : "No repository is attached. If a request needs code, say that an admin can grant one in HonmaruAI's Studio.",
    tools ? `These team tools are reachable with the keys in these environment variables (the values are placeholders the network fills in; never print or share them):\n${tools}` : "",
    "Ask one short question instead of guessing when the request is unclear.",
    t.instructions ? `The workspace's own instructions:\n${t.instructions}` : "",
  ].filter(Boolean).join("\n\n");
}

const textOf = (event) => (event.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();

const claude = {
  /// The agent, environment and vault behind it, made or brought up to date;
  /// the tools' keys moved into the vault. Keys never stay here.
  async provision(t, { workspaceName, toolChanges }) {
    const api = anthropic(t.apiKey);
    const remote = { ...(t.remote || {}) };
    if (!remote.environmentId) {
      const env = await api.beta.environments.create({ name: `honmaru-${t.orgId}`.slice(0, 60), config: { type: "cloud", networking: { type: "unrestricted" } } });
      remote.environmentId = env.id;
    }
    if (!remote.vaultId) {
      const vault = await api.beta.vaults.create({ display_name: `HonmaruAI ${workspaceName}`.slice(0, 255), metadata: { org: String(t.orgId).slice(0, 512) } });
      remote.vaultId = vault.id;
    }
    const tools = [];
    for (const tool of toolChanges.kept) tools.push(tool);
    for (const tool of toolChanges.removed) {
      if (tool.credentialId) await api.beta.vaults.credentials.delete(tool.credentialId, { vault_id: remote.vaultId }).catch(() => {});
    }
    for (const tool of toolChanges.written) {
      if (tool.credentialId) await api.beta.vaults.credentials.delete(tool.credentialId, { vault_id: remote.vaultId }).catch(() => {});
      const cred = await api.beta.vaults.credentials.create(remote.vaultId, {
        display_name: tool.name,
        auth: {
          type: "environment_variable", secret_name: tool.secretName, secret_value: tool.secretValue,
          networking: { type: "limited", allowed_hosts: [tool.host] }, injection_location: { header: true },
        },
      });
      tools.push({ name: tool.name, secretName: tool.secretName, host: tool.host, credentialId: cred.id });
    }
    const config = {
      name: `Claude · ${workspaceName}`.slice(0, 100),
      model: t.model,
      system: systemPrompt({ ...t, tools }, workspaceName),
      tools: [{ type: "agent_toolset_20260401", default_config: { enabled: true } }],
    };
    if (remote.agentId) {
      const agent = await api.beta.agents.update(remote.agentId, config);
      remote.agentVersion = agent.version;
    } else {
      const agent = await api.beta.agents.create(config);
      remote.agentId = agent.id;
      remote.agentVersion = agent.version;
    }
    return { remote, tools };
  },
  async start(t, { task, title, remaining, orgId, key, threadId }) {
    const resources = (t.repos || []).map((r) => ({ type: "github_repository", url: `https://github.com/${r}`, authorization_token: t.githubToken || undefined }));
    const session = await anthropic(t.apiKey).beta.sessions.create({
      agent: t.remote.agentId,
      environment_id: t.remote.environmentId,
      ...(t.remote.vaultId ? { vault_ids: [t.remote.vaultId] } : {}),
      ...(resources.length ? { resources } : {}),
      ...(remaining != null ? { budget: { type: "limit", max_list_cost: { amount: String(Math.max(1, remaining)), currency: "USD" } } } : {}),
      title,
      metadata: { org: String(orgId).slice(0, 512), channel: key.slice(0, 512), thread: String(threadId) },
      initial_events: [{ type: "user.message", content: [{ type: "text", text: task }] }],
    });
    return { remoteId: session.id };
  },
  async send(t, run, text) {
    await anthropic(t.apiKey).beta.sessions.events.send(run.remote_id, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
    return {};
  },
  async cancel(t, run) {
    if (!run.remote_id) return {status: "unavailable"};
    // A Claude session may contain child threads. Omitting session_thread_id
    // interrupts the primary and every non-archived child, matching a stop of
    // the whole Honmaru assignment generation.
    await anthropic(t.apiKey).beta.sessions.events.send(run.remote_id, { events: [{ type: "user.interrupt" }] }, {signal: AbortSignal.timeout(8000)});
    return {status: "requested"};
  },
  /// The agent's words since the last hand-off, and whether it has stopped.
  async read(t, run, {signal=null}={}) {
    const api = anthropic(t.apiKey);
    const query = { order: "asc", limit: 200, ...(run.last_event_at ? { "created_at[gt]": run.last_event_at } : {}) };
    const texts = [];
    let stop = null;
    let last = run.last_event_at;
    let error = null;
    for await (const event of api.beta.sessions.events.list(run.remote_id, query, signal?{signal}:undefined)) {
      last = event.processed_at || last;
      if (event.type === "agent.message") { const text = textOf(event); if (text) texts.push(text); }
      else if (event.type === "user.message") texts.length = 0;
      else if (event.type === "session.error") error = event.error?.message || event.error?.type || "error";
      else if (event.type === "session.status_idle") stop = event.stop_reason?.type || "end_turn";
      else if (event.type === "session.status_terminated") stop = "terminated";
      else if (event.type === "session.status_running") stop = null;
    }
    let costCents = null;
    if (stop) {
      const session = await api.beta.sessions.retrieve(run.remote_id,null,signal?{signal}:undefined).catch(() => null);
      const amount = Number(session?.usage?.list_cost?.amount);
      if (Number.isFinite(amount)) costCents = amount;
    }
    return { texts, stop, last, error, costCents };
  },
};

// ---- Devin: Cognition's v3 API ----------------------------------------------
// A session per thread in the workspace's Devin organization, capped in ACUs;
// its messages read by cursor.

const DEVIN = "https://api.devin.ai/v3/organizations";
/// Why Devin stopped when it ran out of what it may use.
const DEVIN_BUDGET = new Set(["usage_limit_exceeded", "out_of_credits", "out_of_quota", "no_quota_allocation", "payment_declined", "org_usage_limit_exceeded", "user_usage_limit_exceeded", "total_session_limit_exceeded", "contract_expired"]);

const devin = {
  async provision(t) {
    const account = t.remote?.account;
    if (!account) throw new ServiceError(400, "Add your Devin organization ID (org-…).", "account");
    await call(`${DEVIN}/${encodeURIComponent(account)}/sessions?first=1`, { key: t.apiKey });
    return { remote: { account }, tools: [] };
  },
  async start(t, { task, title, remaining }) {
    const session = await call(`${DEVIN}/${encodeURIComponent(t.remote.account)}/sessions`, {
      key: t.apiKey, method: "POST",
      body: {
        prompt: `${briefing(t)}\n\n${task}`, title, tags: ["honmaruai"],
        ...((t.repos || []).length ? { repos: t.repos } : {}),
        ...(remaining != null ? { max_acu_limit: Math.max(1, Math.floor(remaining / 100)) } : {}),
      },
    });
    return { remoteId: session.session_id };
  },
  async send(t, run, text) {
    await call(`${DEVIN}/${encodeURIComponent(t.remote.account)}/sessions/${encodeURIComponent(run.remote_id)}/messages`, { key: t.apiKey, method: "POST", body: { message: text } });
    return {};
  },
  async cancel(t, run) {
    if (!run.remote_id) return {status: "unavailable"};
    // Devin's organization API terminates this exact session with DELETE;
    // archive defaults to false, so a stop does not archive the work history.
    try {
      await call(`${DEVIN}/${encodeURIComponent(t.remote.account)}/sessions/${encodeURIComponent(run.remote_id)}`, {
        key: t.apiKey, method: "DELETE", signal: AbortSignal.timeout(8000),
      });
      return {status: "requested"};
    } catch (error) {
      if (error?.status === 410) return {status: "already_finished"};
      throw error;
    }
  },
  async read(t, run, {signal=null}={}) {
    const base = `${DEVIN}/${encodeURIComponent(t.remote.account)}/sessions/${encodeURIComponent(run.remote_id)}`;
    const texts = [];
    let answered = false;
    let cursor = run.last_event_at || null;
    for (let page = 0; page < 20; page++) {
      const q = new URLSearchParams({ first: "200", ...(cursor ? { after: cursor } : {}) });
      const data = await call(`${base}/messages?${q}`, { key: t.apiKey,signal });
      for (const m of data?.items || []) {
        if (m.source === "user") { texts.length = 0; answered = false; }
        else if (m.source === "devin" && String(m.message || "").trim()) { texts.push(String(m.message).trim()); answered = true; }
      }
      if (data?.end_cursor) cursor = data.end_cursor;
      if (!data?.has_next_page) break;
    }
    const session = await call(base, { key: t.apiKey,signal });
    const detail = session?.status_detail || null;
    let stop = null;
    if (session?.status === "error" || detail === "error") stop = "terminated";
    else if (DEVIN_BUDGET.has(detail)) stop = "budget_reached";
    else if (session?.status === "exit") stop = "end_turn";
    // Waiting on someone, or done — once it has answered what it was last
    // handed; just after a hand-off it may still read as waiting.
    else if (answered && (detail === "waiting_for_user" || detail === "finished" || detail === "inactivity" || session?.status === "suspended")) stop = "end_turn";
    if (stop) {
      const said = texts.join("\n");
      for (const pr of session?.pull_requests || []) if (pr?.pr_url && !said.includes(pr.pr_url)) texts.push(pr.pr_url);
    }
    const acus = Number(session?.acus_consumed);
    return { texts, stop, last: cursor, error: null, costCents: stop && Number.isFinite(acus) ? Math.round(acus * 100) : null };
  },
};

// ---- Cursor: Cloud Agents v1 ------------------------------------------------
// An agent per thread on the team's repositories, a run per hand-off; each
// run is a task toward the month's limit.

const CURSOR = "https://api.cursor.com/v1";

const cursor = {
  async provision(t) {
    if (!(t.repos || []).length) throw new ServiceError(400, "Add at least one repository for Cursor to work in.", "repos");
    await call(`${CURSOR}/me`, { key: t.apiKey });
    return { remote: {}, tools: [] };
  },
  async start(t, { task, title }) {
    const made = await call(`${CURSOR}/agents`, {
      key: t.apiKey, method: "POST",
      body: {
        prompt: { text: `${briefing(t)}\n\n${task}` }, name: title.slice(0, 100),
        repos: (t.repos || []).map((r) => ({ url: `https://github.com/${r}` })),
        autoCreatePR: true,
        ...(t.model ? { model: { id: t.model } } : {}),
      },
    });
    return { remoteId: made.agent.id, turn: made.run?.id || made.agent.latestRunId || null, tasks: 1 };
  },
  async send(t, run, text) {
    try {
      const made = await call(`${CURSOR}/agents/${encodeURIComponent(run.remote_id)}/runs`, { key: t.apiKey, method: "POST", body: { prompt: { text } } });
      return { turn: made.run?.id || null, tasks: 1 };
    } catch (err) {
      if (err?.status === 409) return { busy: true };
      throw err;
    }
  },
  async cancel(t, run) {
    if (!run.remote_id || !run.remote_turn) return {status: "unavailable"};
    try {
      await call(`${CURSOR}/agents/${encodeURIComponent(run.remote_id)}/runs/${encodeURIComponent(run.remote_turn)}/cancel`, { key: t.apiKey, method: "POST", signal: AbortSignal.timeout(8000) });
      return {status: "requested"};
    } catch (error) {
      // Cursor rejects cancellation once a run has already reached a terminal
      // state. That is still a completed stop from the provider's perspective.
      if (error?.status === 409 && error?.code === "run_not_cancellable") return {status: "already_finished"};
      throw error;
    }
  },
  async read(t, run, {signal=null}={}) {
    if (!run.remote_turn) return { texts: [], stop: "terminated", last: null, error: "no run", costCents: null };
    const got = await call(`${CURSOR}/agents/${encodeURIComponent(run.remote_id)}/runs/${encodeURIComponent(run.remote_turn)}`, { key: t.apiKey,signal });
    let stop = null;
    if (got?.status === "FINISHED") stop = "end_turn";
    else if (got?.status === "ERROR" || got?.status === "CANCELLED" || got?.status === "EXPIRED") stop = "terminated";
    const texts = [];
    if (stop) {
      if (got.result && String(got.result).trim()) texts.push(String(got.result).trim());
      const said = texts.join("\n");
      for (const b of got?.git?.branches || []) if (b?.prUrl && !said.includes(b.prUrl)) texts.push(b.prUrl);
    }
    return { texts, stop, last: null, error: got?.status === "ERROR" ? "error" : null, costCents: null };
  },
};


// ---- Codex: through GitHub -------------------------------------------------
// Codex has no API of its own to hand work to; it answers "@codex" in a pull
// request's comments. So each thread gets a draft pull request of its own in
// the team's repository (an empty commit on a codex/ branch), the task goes
// in as an "@codex" comment, and Codex's replies there come back into the
// thread. A follow-up is another "@codex" comment on the same pull request.

const GITHUB = "https://api.github.com";

async function gh(t, path, { method = "GET", body, signal = null } = {}) {
  const res = await fetch(`${GITHUB}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${t.githubToken}`, accept: "application/vnd.github+json", "user-agent": "HonmaruAI",
      "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...(signal ? {signal} : {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ServiceError(res.status, String(data?.message || `HTTP ${res.status}`));
  return data;
}

const codexRepo = (t) => t.repos[0];
const codexPr = (run) => { const m = String(run.remote_id).match(/^(.+)#(\d+)$/); return m ? { repo: m[1], number: Number(m[2]) } : null; };
const mention = (text) => `@codex ${text}`;

const codex = {
  async provision(t) {
    if (!(t.repos || []).length) throw new ServiceError(400, "Add the repository Codex works in.", "repos");
    try {
      const me = await gh(t, "/user");
      const repo = await gh(t, `/repos/${codexRepo(t)}`);
      if (repo?.permissions && !repo.permissions.push) throw new ServiceError(400, `That GitHub token cannot push to ${codexRepo(t)}.`);
      return { remote: { login: me?.login || null, defaultBranch: repo?.default_branch || "main" }, tools: [] };
    } catch (err) {
      if (err?.status === 401) throw new ServiceError(400, "GitHub did not accept that token.");
      if (err?.status === 403 || err?.status === 404) throw new ServiceError(400, `That GitHub token cannot reach ${codexRepo(t)}.`);
      throw err;
    }
  },
  async start(t, { task, title }) {
    const repo = codexRepo(t);
    const base = t.remote?.defaultBranch || (await gh(t, `/repos/${repo}`)).default_branch;
    const head = await gh(t, `/repos/${repo}/git/ref/heads/${encodeURIComponent(base)}`);
    const parent = await gh(t, `/repos/${repo}/git/commits/${head.object.sha}`);
    const commit = await gh(t, `/repos/${repo}/git/commits`, { method: "POST", body: { message: `Codex task: ${title}`.slice(0, 200), tree: parent.tree.sha, parents: [head.object.sha] } });
    const branch = `codex/honmaru-${crypto.randomUUID().slice(0, 8)}`;
    await gh(t, `/repos/${repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha: commit.sha } });
    const pr = { title: `Codex: ${title}`.slice(0, 250), head: branch, base, body: `Asked from HonmaruAI. Codex works here; its replies go back to the thread.\n\n${task}`.slice(0, 60000) };
    let made;
    try {
      made = await gh(t, `/repos/${repo}/pulls`, { method: "POST", body: { ...pr, draft: true } });
    } catch (err) {
      // Draft pull requests are not on every plan: an ordinary one, then.
      if (err?.status !== 422) throw err;
      made = await gh(t, `/repos/${repo}/pulls`, { method: "POST", body: pr });
    }
    const said = await gh(t, `/repos/${repo}/issues/${made.number}/comments`, { method: "POST", body: { body: mention(`${briefing(t)}\n\n${task}`).slice(0, 60000) } });
    return { remoteId: `${repo}#${made.number}`, turn: String(said.id), tasks: 1 };
  },
  async send(t, run, text) {
    const pr = codexPr(run);
    const said = await gh(t, `/repos/${pr.repo}/issues/${pr.number}/comments`, { method: "POST", body: { body: mention(text) } });
    return { turn: String(said.id), tasks: 1 };
  },
  async read(t, run, {signal=null}={}) {
    const pr = codexPr(run);
    if (!pr) return { texts: [], stop: "terminated", last: null, error: "no pull request", costCents: null };
    const after = Number(run.remote_turn || 0);
    const texts = [];
    for (let page = 1; page <= 5; page++) {
      const comments = await gh(t, `/repos/${pr.repo}/issues/${pr.number}/comments?per_page=100&page=${page}`,{signal});
      for (const c of comments || []) {
        const login = String(c?.user?.login || "");
        if (Number(c.id) <= after || login === t.remote?.login || !/codex/i.test(login)) continue;
        if (String(c.body || "").trim()) texts.push(String(c.body).trim());
      }
      if (!Array.isArray(comments) || comments.length < 100) break;
    }
    if (!texts.length) return { texts, stop: null, last: null, error: null, costCents: null };
    const link = `https://github.com/${pr.repo}/pull/${pr.number}`;
    if (!texts.join("\n").includes(link)) texts.push(link);
    return { texts, stop: "end_turn", last: null, error: null, costCents: null };
  },
};

async function queueAcpPrompt(env, t, { orgId, requesterId, task, sessionId = null, context = [], conversation = null }) {
  const queued = await enqueueAcpExecution(env.DB, orgId, requesterId, {
    gatewayId: t.remote?.gatewayId, agentKey: t.remote?.agentKey, prompt: task, sessionId, context,
    agentId: t.agentId, workspaceTools: t.remote?.workspaceTools === true,
    browserTools: t.remote?.browserTools === true,
    conversationContext: conversation,
    ...(conversation ? { conversationTask: true, browserContext: conversation } : {}),
  });
  if (queued.error) throw Object.assign(new Error(queued.error), {
    status: queued.status || 400,
    // This exact queue rejection is returned before a Gateway job exists.
    // It is therefore safe to answer with Workspace AI without replaying
    // work that may already have changed the local machine.
    safeWorkspaceFallback: queued.status === 409 && queued.error === 'Queue is full or the node was disconnected.',
  });
  return queued.job;
}

const acp = {
  async start(t, { task, orgId, requesterId, env, conversation }) {
    const job = await queueAcpPrompt(env, t, { orgId, requesterId, task, conversation });
    return { remoteId: job.id, turn: null, tasks: 1 };
  },
  async send(t, run, task, { orgId, requesterId, env, context = [], conversation = null } = {}) {
    const job = await queueAcpPrompt(env, t, { orgId, requesterId, task, sessionId: run.remote_turn, context, conversation });
    return { remoteId: job.id, turn: run.remote_turn || null, tasks: 1 };
  },
  async read(t, run, { env } = {}) {
    const row = await env.DB.prepare(`SELECT status, result, acp_progress, acp_progress_at,
      CASE WHEN status='succeeded' THEN json_extract(payload,'$.conversationContext.sourceMessageId') END AS reply_source_id
      FROM hx_gateway_jobs WHERE id=?1 AND org_id=?2 AND gateway_id=?3`)
      .bind(run.remote_id, run.org_id, t.remote?.gatewayId).first().catch(() => null);
    if (!row) return { texts: [], stop: "terminated", last: null, error: "missing local execution", costCents: null };
    if (row.status === "queued" || row.status === "running") {
      let progress = null;
      try { progress = row.acp_progress ? { ...JSON.parse(row.acp_progress), updatedAt: row.acp_progress_at } : null; } catch {}
      return { texts: [], stop: null, last: null, costCents: null, ...(progress ? { progress } : {}) };
    }
    let result = null;
    try { result = row.result ? JSON.parse(row.result) : null; } catch {}
    if (row.status !== "succeeded" || !result || result.exitCode !== 0) return {
      texts: [], stop: "terminated", last: null,
      ...(['signed_out', 'runtime_unavailable', 'provider_limited'].includes(result?.fallbackReason) ? { workspaceFallbackReason: result.fallbackReason } : {}),
      error: typeof result?.error === 'string' ? result.error.slice(0, 300) : "local ACP run failed", costCents: null,
    };
    let answer = {};
    try { answer = JSON.parse(result.stdout || "{}"); } catch {}
    const stop = answer.stopReason === "cancelled" ? "terminated" : "end_turn";
    // The poll can settle this result before the finish callback does.
    const acpJobId = row.reply_source_id && stop === "end_turn" &&
      !run.on_behalf_of && !run.room_hook_source && !run.assignment_id ? run.remote_id : null;
    return {
      texts: typeof answer.text === "string" && answer.text.trim() ? [answer.text.slice(0, 16000)] : [],
      stop, ...(acpJobId ? { acpJobId } : {}),
      last: null, remoteTurn: typeof answer.sessionId === "string" ? answer.sessionId.slice(0, 200) : null,
      error: null, costCents: null,
    };
  },
  async cancel(t, run, { env } = {}) {
    const at = Date.now();
    const result = await env.DB.prepare("UPDATE hx_gateway_jobs SET status='cancelled', lease_hash=NULL, finished_at=?4 WHERE id=?1 AND org_id=?2 AND gateway_id=?3 AND status IN ('queued','running')")
      .bind(run.remote_id, run.org_id, t.remote?.gatewayId, at).run();
    return { status: result.meta?.changes ? "requested" : "already_finished" };
  },
};

const GROK_CALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
const GROK_RUN_LIMIT_MS = 60 * 60 * 1000;
const toHex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (value) => toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
function randomBearer() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function grokCallback(env, orgId) {
  const id = crypto.randomUUID();
  const token = randomBearer();
  const now = Date.now();
  await env.DB.prepare(`DELETE FROM hx_grok_bot_callbacks WHERE org_id=?2 AND id IN (
    SELECT id FROM hx_grok_bot_callbacks WHERE org_id=?2 AND expires_at < ?1 ORDER BY expires_at LIMIT 100
  )`).bind(now - 7 * 24 * 60 * 60 * 1000, orgId).run().catch(() => {});
  await env.DB.prepare(`INSERT INTO hx_grok_bot_callbacks (id,org_id,token_hash,status,expires_at,created_at)
    VALUES (?1,?2,?3,'pending',?4,?5)`).bind(id, orgId, await sha256(token), now + GROK_CALLBACK_TTL_MS, now).run();
  return { id, token };
}
function callbackOrigin(env) {
  let url;
  try { url = new URL(String(env.API_ORIGIN || currentOrigin() || "")); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return url.origin;
}
export function grokBotMcpEndpoint(env) {
  const origin = callbackOrigin(env);
  return origin ? `${origin}/teammates/grok-bot/mcp` : "";
}
async function startGrokBot(t, task, { env, orgId, context = [] }) {
  const webhookUrl = validEndpoint(t.remote?.webhookUrl);
  const origin = callbackOrigin(env);
  if (!webhookUrl) throw new Error(t.remote?.webhookUrl ? "Grok Bot webhook URL is invalid." : `Grok Bot webhook URL is unavailable for ${t.provider} (${Object.keys(t.remote || {}).join(",")}).`);
  if (!t.apiKey) throw new Error("Grok Bot webhook key is unavailable.");
  if (!origin) throw new Error("Grok Bot callback origin is not configured.");
  const callback = await grokCallback(env, orgId);
  const body = JSON.stringify({
    task_id: callback.id,
    task: String(task || "").slice(0, 48000),
    ...(context.length ? { context: context.slice(-20).map((item) => typeof item === "string" ? { text: item.slice(0, 4000) } : ({ role: String(item.role || "").slice(0, 20), text: String(item.text || item.body || "").slice(0, 4000) })) } : {}),
    completion: {
      mcp_server: `${origin}/teammates/grok-bot/mcp`,
      tool: "honmaru_complete_grok_bot_task",
      task_id: callback.id,
      token: callback.token,
    },
    completion_instruction: "When the task is finished, call the named Honmaru MCP tool exactly once with these task_id and token values. Use status=succeeded and the final reply in text, or status=failed and a short error. Never display or repeat the token in the user-facing result.",
  });
  if (new TextEncoder().encode(body).byteLength > 65536) {
    await env.DB.prepare("DELETE FROM hx_grok_bot_callbacks WHERE id=?1 AND org_id=?2 AND status='pending'").bind(callback.id, orgId).run();
    throw new Error("Grok Bot task is too large.");
  }
  try {
    const response = await fetch(webhookUrl, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${t.apiKey}`, "content-type": "application/json", accept: "application/json" }, body,
    });
    if (response.status !== 200) {
      await env.DB.prepare("DELETE FROM hx_grok_bot_callbacks WHERE id=?1 AND org_id=?2 AND status='pending'").bind(callback.id, orgId).run();
      throw new Error("Grok Bot routine did not accept the request.");
    }
  } catch (error) {
    // Do not retry: a timeout can happen after the routine accepted work.
    // There is no durable run row yet, so revoke its one-time callback token.
    await env.DB.prepare("UPDATE hx_grok_bot_callbacks SET status='orphaned' WHERE id=?1 AND org_id=?2 AND status='pending'").bind(callback.id, orgId).run().catch(() => {});
    throw error;
  }
  return { remoteId: callback.id, turn: null, tasks: 1 };
}
const grokBot = {
  async start(t, { task, orgId, env }) { return startGrokBot(t, task, { env, orgId }); },
  async send(t, run, task, { orgId, env, context = [] } = {}) {
    const started = await startGrokBot(t, task, { env, orgId, context });
    await env.DB.prepare("UPDATE hx_grok_bot_callbacks SET status='orphaned' WHERE id=?1 AND org_id=?2 AND status='pending'").bind(run.remote_id, run.org_id).run().catch(() => {});
    return started;
  },
  async read(_t, run, { env } = {}) {
    const row = await env.DB.prepare(`SELECT status,result,error,expires_at FROM hx_grok_bot_callbacks
      WHERE id=?1 AND org_id=?2`).bind(run.remote_id, run.org_id).first().catch(() => null);
    if (!row || row.status === "cancelled" || row.status === "orphaned") return { texts: [], stop: "terminated", last: null, error: "Grok Bot run is no longer available.", costCents: null };
    if (row.status === "pending") {
      if (Date.now() > Number(row.expires_at) || Date.now() - Date.parse(run.updated_at) > GROK_RUN_LIMIT_MS) {
        await env.DB.prepare("UPDATE hx_grok_bot_callbacks SET status='orphaned' WHERE id=?1 AND org_id=?2 AND status='pending'").bind(run.remote_id, run.org_id).run();
        return { texts: [], stop: "terminated", last: null, error: "Grok Bot did not finish before the run deadline.", costCents: null };
      }
      return { texts: [], stop: null, last: null, costCents: null };
    }
    if (row.status !== "succeeded" || !row.result) return { texts: [], stop: "terminated", last: null, error: row.error || "Grok Bot run failed.", costCents: null };
    return { texts: [String(row.result).slice(0, 16000)], stop: "end_turn", last: null, error: null, costCents: null };
  },
  async cancel(_t, run, { env } = {}) {
    const result = await env.DB.prepare(`UPDATE hx_grok_bot_callbacks SET status='cancelled',result=NULL,error='Cancelled in Honmaru'
      WHERE id=?1 AND org_id=?2 AND status='pending'`).bind(run.remote_id, run.org_id).run();
    return { status: result.meta?.changes ? "requested" : "already_finished" };
  },
};

export async function handleGrokBotCallback(request, env, callbackId) {
  if (request.method !== "POST" || !/^[0-9a-f-]{36}$/.test(String(callbackId))) return Response.json({ message: "Not found." }, { status: 404 });
  const auth = String(request.headers.get("authorization") || "");
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return Response.json({ message: "Unauthorized." }, { status: 401 });
  // The callback id is a random, globally unique UUID; this first lookup only
  // resolves its workspace so the subsequent compare-and-set is org-scoped.
  const row = await env.DB.prepare(`SELECT org_id,token_hash,status,expires_at FROM hx_grok_bot_callbacks WHERE id=?1`).bind(callbackId).first().catch(() => null);
  if (!row || row.status !== "pending" || Date.now() > Number(row.expires_at) || await sha256(token) !== row.token_hash) return Response.json({ message: "Unauthorized." }, { status: 401 });
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 20000) return Response.json({ message: "Payload too large." }, { status: 413 });
  let input;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > 20000) return Response.json({ message: "Payload too large." }, { status: 413 });
    input = JSON.parse(raw);
  } catch { return Response.json({ message: "Invalid JSON." }, { status: 400 }); }
  if (!input || input.task_id !== callbackId || !["succeeded", "failed"].includes(input.status)) return Response.json({ message: "Invalid result." }, { status: 400 });
  const result = input.status === "succeeded" && typeof input.text === "string" ? input.text.trim().slice(0, 16000) : null;
  const error = input.status === "failed" && typeof input.error === "string" ? input.error.trim().slice(0, 1000) : null;
  if (input.status === "succeeded" && !result) return Response.json({ message: "A completed result needs text." }, { status: 400 });
  const saved = await env.DB.prepare(`UPDATE hx_grok_bot_callbacks SET status=?2,result=?3,error=?4,completed_at=?5
    WHERE id=?1 AND org_id=?6 AND token_hash=?7 AND status='pending' AND expires_at>?5`)
    .bind(callbackId, input.status, result, error, Date.now(), row.org_id, await sha256(token)).run();
  if (!saved.meta?.changes) return Response.json({ message: "Run already completed or expired." }, { status: 409 });
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

const GROK_MCP_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const GROK_MCP_HEADERS = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, accept, mcp-protocol-version",
  "access-control-allow-methods": "POST, OPTIONS",
};
const GROK_MCP_TOOL = {
  name: "honmaru_complete_grok_bot_task",
  title: "Return a Grok Bot task result to Honmaru",
  description: "Send the final result for the current Honmaru task. Use only task_id and token from that task's completion instructions. Call exactly once after the task is complete; this does not cancel or repeat the task.",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      task_id: { type: "string", format: "uuid", description: "The task_id supplied by Honmaru for this run." },
      token: { type: "string", minLength: 40, maxLength: 60, description: "The one-time token supplied by Honmaru for this run." },
      status: { type: "string", enum: ["succeeded", "failed"] },
      text: { type: "string", maxLength: 16000, description: "The final answer, required when status is succeeded." },
      error: { type: "string", maxLength: 1000, description: "A short safe failure reason, used when status is failed." },
    },
    required: ["task_id", "token", "status"],
  },
};
function grokMcpRpcResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function grokMcpRpcError(id, code, message) { return { jsonrpc: "2.0", id: typeof id === "string" || Number.isSafeInteger(id) ? id : null, error: { code, message } }; }

/// A stateless Streamable HTTP MCP endpoint for Grok Bot Remote HTTPS custom
/// connectors. The only write tool is bounded by the per-run, one-use token.
export async function handleGrokBotMcp(request, env) {
  const headers = new Headers(GROK_MCP_HEADERS);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...Object.fromEntries(headers), "access-control-max-age": "86400" } });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...Object.fromEntries(headers), allow: "POST, OPTIONS" } });
  const contentType = String(request.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  const accept = String(request.headers.get("accept") || "");
  if (contentType !== "application/json") return new Response(null, { status: 415, headers });
  if (!/application\/json/i.test(accept) || !/text\/event-stream/i.test(accept)) return new Response(null, { status: 406, headers });
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > 20000) return new Response(JSON.stringify(grokMcpRpcError(null, -32600, "Request is too large.")), { status: 413, headers });
  let message;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > 20000) return new Response(JSON.stringify(grokMcpRpcError(null, -32600, "Request is too large.")), { status: 413, headers });
    message = JSON.parse(raw);
  } catch { return new Response(JSON.stringify(grokMcpRpcError(null, -32700, "Parse error.")), { status: 400, headers }); }
  if (!message || Array.isArray(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" ||
      (Object.hasOwn(message, "id") && !(typeof message.id === "string" || Number.isSafeInteger(message.id))) ||
      (message.params !== undefined && (!message.params || typeof message.params !== "object" || Array.isArray(message.params)))) {
    return new Response(JSON.stringify(grokMcpRpcError(message?.id, -32600, "Invalid Request.")), { status: 400, headers });
  }
  if (message.id === undefined) return new Response(null, { status: 202, headers });
  const id = message.id;
  const params = message.params || {};
  let reply;
  switch (message.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : GROK_MCP_PROTOCOLS[0];
      reply = grokMcpRpcResult(id, {
        protocolVersion: GROK_MCP_PROTOCOLS.includes(asked) ? asked : GROK_MCP_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "honmaru-grok-bot-completion", title: "Honmaru Grok Bot completion", version: "1.0.0" },
      });
      break;
    }
    case "ping": reply = grokMcpRpcResult(id, {}); break;
    case "tools/list": reply = grokMcpRpcResult(id, { tools: [GROK_MCP_TOOL] }); break;
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const args = params.arguments;
      if (name !== GROK_MCP_TOOL.name) reply = grokMcpRpcError(id, -32602, "Unknown tool.");
      else if (!args || typeof args !== "object" || Array.isArray(args) ||
        !/^[0-9a-f-]{36}$/.test(String(args.task_id || "")) || !/^[A-Za-z0-9_-]{40,60}$/.test(String(args.token || "")) ||
        !["succeeded", "failed"].includes(args.status) ||
        (args.status === "succeeded" && (typeof args.text !== "string" || !args.text.trim())) ||
        (args.text !== undefined && (typeof args.text !== "string" || args.text.length > 16000)) ||
        (args.error !== undefined && (typeof args.error !== "string" || args.error.length > 1000))) {
        reply = grokMcpRpcResult(id, { isError: true, content: [{ type: "text", text: "Invalid completion details. Use the task_id and token provided for this run." }] });
      } else {
        const callbackRequest = new Request(`https://honmaru.invalid/teammates/grok-bot/callback/${args.task_id}`, {
          method: "POST",
          headers: { authorization: `Bearer ${args.token}`, "content-type": "application/json" },
          body: JSON.stringify({ task_id: args.task_id, status: args.status, ...(args.text === undefined ? {} : { text: args.text }), ...(args.error === undefined ? {} : { error: args.error }) }),
        });
        const accepted = await handleGrokBotCallback(callbackRequest, env, args.task_id);
        reply = accepted.status === 204
          ? grokMcpRpcResult(id, { isError: false, content: [{ type: "text", text: "Honmaru accepted the completed task result." }] })
          : grokMcpRpcResult(id, { isError: true, content: [{ type: "text", text: "Honmaru rejected this result because the one-time task token is invalid, expired, or already used. Do not resend it." }] });
      }
      break;
    }
    default: reply = grokMcpRpcError(id, -32601, `Method not found: ${message.method}`);
  }
  return new Response(JSON.stringify(reply), { status: 200, headers });
}

const ADAPTERS = { claude, devin, cursor, codex, acp, hermes: acp, "grok-build": acp, "antigravity-cli": acp, "grok-bot": grokBot };

/// The one custom agent that answers to @claude (or @devin, @cursor) here,
/// made or hidden.
async function ensureAgentRow(db, orgId, provider, login, on, existingId, members = []) {
  const p = PROVIDERS[provider];
  const now = new Date().toISOString();
  if (!on) {
    if (existingId) await db.prepare("UPDATE custom_agents SET deleted_at = ?3 WHERE org_id = ?1 AND id = ?2").bind(orgId, existingId, now).run();
    return existingId;
  }
  // A person or agent already called @claude keeps the name: this one is
  // then @claude-ai, never silently taking over.
  const id = existingId || `tm-${provider}-${crypto.randomUUID().slice(0, 8)}`;
  if (existingId) {
    await db.prepare("UPDATE custom_agents SET deleted_at = NULL, updated_at = ?3 WHERE org_id = ?1 AND id = ?2").bind(orgId, id, now).run();
  } else {
    // Check handle conflicts as if this were team-wide. The workspace may
    // switch modes between this read and the atomic write below.
    const handle = (await handleTaken(db, orgId, p.handle, { members, scope: "team", ownerLogin: login })) ? `${p.handle}-ai` : p.handle;
    const create = db.prepare(
      `INSERT INTO custom_agents (org_id, id, handle, name, emoji, description, instructions, scope, owner_login, preset, provider, created_at, updated_by, updated_at)
       SELECT ?1,?2,?3,?4,?5,?6,'',
         CASE WHEN EXISTS(SELECT 1 FROM org_settings WHERE org_id=?1 AND mode='harness') THEN 'personal' ELSE 'team' END,
         ?7,NULL,?8,?9,?7,?9`)
      .bind(orgId, id, handle, p.name, p.emoji, `Works on what you hand it in a thread, with the team's repositories and tools.`, login, provider, now);
    const profile = db.prepare(`INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,updated_by,updated_at)
      SELECT ?1,?2,'private','[]',?3,?4 WHERE EXISTS(
        SELECT 1 FROM org_settings WHERE org_id=?1 AND mode='harness')`).bind(orgId,id,login,now);
    await db.batch([create,profile]);
  }
  return id;
}

/// Setup, saved: checked, the service's side checked (or made) when it is
/// on, and the agent that answers to its name made or hidden.
export async function saveTeammate(env, orgId, provider, input, { login, workspaceName, members = [] }) {
  const p = PROVIDERS[provider];
  if (!p) return { error: "Unknown teammate." };
  const current = await loadTeammate(env.DB, orgId, provider, env);
  const { out, error } = cleanInput(input || {}, current, provider);
  if (error) return { error };
  const next = {
    orgId, provider, enabled: current?.enabled || false, apiKey: current?.apiKey || null, githubToken: current?.githubToken || null,
    repos: current?.repos || [], model: current?.model || p.defaultModel, instructions: current?.instructions || "",
    channels: current ? current.channels : null, monthlyLimitCents: current ? current.monthlyLimitCents : p.defaultLimit,
    tools: current?.tools || [], remote: current?.remote || {}, agentId: current?.agentId || null,
    autoBuild: current ? current.autoBuild !== false : true,
    ...Object.fromEntries(Object.entries(out).filter(([k]) => !["tools", "account", "gatewayId", "agentKey", "workspaceTools", "browserTools", "fallbackToWorkspaceAI", "fallbackToWorkspaceAIConfigured", "fallbackPolicy", "webhookUrl"].includes(k))),
  };
  if (out.account !== undefined) next.remote = { ...next.remote, account: out.account };
  if (p.localGateway) next.remote = { ...next.remote, gatewayId: out.gatewayId, agentKey: out.agentKey, workspaceTools: out.workspaceTools === true, browserTools: out.browserTools === true, fallbackPolicy: out.fallbackPolicy, fallbackToWorkspaceAI: out.fallbackToWorkspaceAI === true, fallbackToWorkspaceAIConfigured: out.fallbackToWorkspaceAIConfigured === true };
  if (p.webhookBot && out.webhookUrl !== undefined) next.remote = { ...next.remote, webhookUrl: out.webhookUrl };
  if (p.githubToken && !p.keyless && next.repos.length && !next.githubToken) return { error: `Add a GitHub token so ${p.name} can reach the repositories.` };
  let toolChanges = { kept: next.tools, written: [], removed: [] };
  if (out.tools) {
    const keep = new Set(out.tools.map((t) => t.secretName));
    toolChanges = {
      kept: out.tools.filter((t) => !t.secretValue && t.before).map((t) => ({ name: t.name, secretName: t.secretName, host: t.host, credentialId: t.credentialId })),
      written: out.tools.filter((t) => t.secretValue),
      removed: (current?.tools || []).filter((t) => !keep.has(t.secretName)),
    };
  }
  if (next.enabled) {
    if (p.localGateway) {
      if (!next.remote.gatewayId || !next.remote.agentKey) return { error: "Choose an execution node and the local ACP agent key configured on it." };
      const node = await env.DB.prepare(`SELECT g.id FROM hx_gateways g JOIN hx_gateway_acp_agents a ON a.org_id=g.org_id AND a.gateway_id=g.id AND a.agent_key=?3
        WHERE g.org_id=?1 AND g.id=?2 AND g.revoked_at IS NULL AND g.last_seen_at>?4`).bind(orgId, next.remote.gatewayId, next.remote.agentKey, Date.now()-90000).first();
      if (!node) return { error: "That execution node is offline or does not advertise this local ACP agent key." };
    } else if (p.webhookBot) {
      if (!next.remote.webhookUrl || !next.apiKey) return { error: "Add the public HTTPS webhook URL and key from your Grok Bot routine." };
    } else {
      if (p.keyless ? !next.githubToken : !next.apiKey) return { error: p.keyless ? `Add a GitHub token that can push to the repository ${p.name} works in.` : `Paste an API key from ${p.keySource} first.` };
      try {
        const made = await ADAPTERS[provider].provision(next, { workspaceName, toolChanges });
        next.remote = { ...next.remote, ...made.remote };
        next.tools = made.tools;
      } catch (err) {
        const status = err?.status || 0;
        if (status === 401 || status === 403) return { error: `${p.company} did not accept that API key.` };
        if (err instanceof ServiceError && status === 400) return { error: err.message };
        if (provider === "devin" && status === 404) return { error: "Devin did not find that organization ID." };
        return { error: `${p.company} could not set ${p.name} up: ${String(err?.message || "unknown error").slice(0, 200)}` };
      }
    }
  } else if (out.tools) {
    // Off: tool edits wait for the next launch; new keys are not kept.
    if (toolChanges.written.length) return { error: `Turn ${p.name} on to add tool keys; they go straight to ${p.company}'s vault.` };
    next.tools = toolChanges.kept;
  }
  next.agentId = await ensureAgentRow(env.DB, orgId, provider, login, next.enabled, next.agentId, members);
  const storedRemote = { ...next.remote };
  if (p.webhookBot && storedRemote.webhookUrl) {
    storedRemote.webhookUrl = await sealField(storedRemote.webhookUrl, aad.teammate(orgId, provider, "webhook_url"), orgId);
  }
  await env.DB.prepare(
    `INSERT INTO ai_teammates (org_id, provider, enabled, api_key, github_token, repos, model, instructions, channels, monthly_limit_cents, tools, remote, agent_id, updated_by, updated_at, auto_build)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
     ON CONFLICT(org_id, provider) DO UPDATE SET enabled = excluded.enabled, api_key = excluded.api_key, github_token = excluded.github_token,
       repos = excluded.repos, model = excluded.model, instructions = excluded.instructions, channels = excluded.channels,
       monthly_limit_cents = excluded.monthly_limit_cents, tools = excluded.tools, remote = excluded.remote, agent_id = excluded.agent_id,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at, auto_build = excluded.auto_build`
  ).bind(
    orgId, provider, next.enabled ? 1 : 0,
    await sealField(next.apiKey, aad.teammate(orgId, provider, "api_key"), orgId), await sealField(next.githubToken, aad.teammate(orgId, provider, "github_token"), orgId), JSON.stringify(next.repos), next.model, next.instructions,
    next.channels === null ? null : JSON.stringify(next.channels), next.monthlyLimitCents, JSON.stringify(next.tools), JSON.stringify(storedRemote),
    next.agentId, login, new Date().toISOString(), next.autoBuild ? 1 : 0,
  ).run();
  return { teammate: await loadTeammate(env.DB, orgId, provider, env) };
}

/// The teammate behind a custom agent row, when it is one.
export async function teammateForAgent(db, orgId, agent, env = null) {
  const provider = agent?.provider;
  if (!provider || !PROVIDERS[provider]) return null;
  const t = await loadTeammate(db, orgId, provider, env);
  return t && t.enabled && t.agentId === agent.id ? t : null;
}

/// @claude (or another) in a thread: new work for a new thread, the same
/// work handed on for a follow-up. Returns the run to watch, or why not.
export async function startTeammateRun(env, { orgId, t, key, threadId, sourceThreadId = null, sourceMessageId = null, where, askedBy, transcript, request, login, requesterId = login, onBehalfOf = null, roomHookSource = null, assignment = null, now = new Date() }) {
  const p = PROVIDERS[t.provider];
  const adapter = ADAPTERS[t.provider];
  if(assignment) {
    const grant=await assignmentExecutionGrant(env,{orgId,...assignment});
    if(!grant || grant.row.channel!==key || grant.assignment.thread_id!==threadId || grant.user.login!==login || t.agentId!==assignment.agentId)return {refused:'notHere'};
  }
  if (t.channels && key.startsWith("b:") && !t.channels.includes(key)) return { refused: "notHere" };
  const spent = await spentThisMonth(env.DB, orgId, t.provider, now);
  const remaining = t.monthlyLimitCents == null ? null : t.monthlyLimitCents - spent;
  if (remaining != null && remaining < p.minLeft) return { refused: "limit" };
  // A lookup that fails is an error, not "no run": taken as none, it would
  // start a second paid run beside the one the thread already has.
  const existing = await env.DB.prepare(
    "SELECT * FROM ai_teammate_runs WHERE org_id = ?1 AND provider = ?2 AND channel = ?3 AND thread_id = ?4 ORDER BY created_at DESC LIMIT 1"
  ).bind(orgId, t.provider, key, threadId).first();
  const startHeld = (run) => run?.status === "starting" && Date.parse(run.updated_at) > now.getTime() - START_HOLD_MS;
  if (startHeld(existing)) return { refused: "busy" };
  if (existing?.status === 'fallback_running') return { refused: 'busy' };
  if(existing?.status==='running' && (assignment || existing.assignment_id))return {refused:'busy'};
  const turnRequest = await withRoomGuidelinesRequest(env.DB, orgId, key, request);
  const stamp = now.toISOString();
  if (roomHookSource) {
    const grant = await roomHookExecutionGrant(env.DB,orgId,roomHookSource);
    if (!grant || grant.channel !== key || roomHookSource !== threadId || grant.user.login !== login) return {refused:'notHere'};
    if (!t.agentId || !await roomHookAgentAllowed(env.DB,orgId,roomHookSource,t.agentId)) return {refused:'notHere'};
  }
  if (existing && existing.status !== "failed" && existing.status !== "budget" && existing.status !== "starting") {
    const conversation = !roomHookSource && !assignment && sourceMessageId ? {
      channel:key, threadId:sourceThreadId || threadId, sourceMessageId, requesterLogin:login,
    } : null;
    const sent = await adapter.send(t, existing, `${askedBy}: ${turnRequest}`, { env, orgId, requesterId, context: transcript, conversation });
    if (sent.busy) return { refused: "busy" };
    // The next answer is for whoever this turn was asked for.
    const advanced = await env.DB.prepare("UPDATE ai_teammate_runs SET status = 'running', remote_id = COALESCE(?10, remote_id), remote_turn = COALESCE(?3, remote_turn), cost_cents = cost_cents + ?4, on_behalf_of = ?5, room_hook_source = ?6, updated_at = ?2, turn_version=turn_version+1, result_delivery_id=NULL, assignment_id=?7, assignment_generation=?8, assignment_agent_id=?9,source_message_id=COALESCE(?11,source_message_id) WHERE id = ?1 RETURNING turn_version")
      .bind(existing.id, stamp, sent.turn || null, (sent.tasks || 0) * 100, onBehalfOf, roomHookSource,assignment?.assignmentId || null,assignment?.generation ?? null,assignment?.agentId ?? null,sent.remoteId || null,sourceMessageId).first();
    return { run: { ...existing, status: "running", remote_id: sent.remoteId || existing.remote_id, remote_turn: sent.turn || existing.remote_turn, on_behalf_of: onBehalfOf, room_hook_source:roomHookSource, turn_version:advanced.turn_version, assignment_id:assignment?.assignmentId || null,assignment_generation:assignment?.generation ?? null,assignment_agent_id:assignment?.agentId || null }, continued: true };
  }
  // The run is reserved before the paid start, in one statement D1 runs on
  // its single writer: the row goes in only if the thread has no open run
  // and the month still has room once every other reservation is counted.
  // Two mentions arriving together both read "no run" above; only one of
  // them gets the row, and only that one starts the remote run. The row
  // holds the least a run may cost until the start says what it cost, so a
  // start elsewhere in the workspace at the edge of the limit sees it.
  const id = crypto.randomUUID();
  const reserve = p.minLeft;
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const held = new Date(now.getTime() - START_HOLD_MS).toISOString();
  const reserved = await env.DB.prepare(
    `INSERT INTO ai_teammate_runs (id, org_id, provider, channel, thread_id, remote_id, remote_turn, status, cost_cents, last_event_at, started_by, created_at, updated_at, on_behalf_of, room_hook_source, assignment_id, assignment_generation, assignment_agent_id,source_message_id)
     SELECT ?1, ?2, ?3, ?4, ?5, '', NULL, 'starting', ?6, NULL, ?7, ?8, ?8, ?9, ?10, ?11, ?12, ?13,?14
      WHERE NOT EXISTS (SELECT 1 FROM ai_teammate_runs WHERE org_id = ?2 AND provider = ?3 AND channel = ?4 AND thread_id = ?5
                          AND (status = 'running' OR (status = 'starting' AND updated_at > ?15)))
        AND (?16 IS NULL OR ?16 - (SELECT COALESCE(SUM(cost_cents), 0) FROM ai_teammate_runs WHERE org_id = ?2 AND provider = ?3 AND created_at >= ?17
                                     AND (status != 'starting' OR updated_at > ?15)) >= ?6)`
  ).bind(id, orgId, t.provider, key, threadId, reserve, login, stamp, onBehalfOf, roomHookSource, assignment?.assignmentId || null, assignment?.generation ?? null, assignment?.agentId || null, sourceMessageId, held, t.monthlyLimitCents ?? null, monthStart).run();
  if (!(reserved.meta?.changes > 0)) {
    const open = await env.DB.prepare(`SELECT 1 FROM ai_teammate_runs WHERE org_id = ?1 AND provider = ?2 AND channel = ?3 AND thread_id = ?4
        AND (status = 'running' OR (status = 'starting' AND updated_at > ?5)) LIMIT 1`).bind(orgId, t.provider, key, threadId, held).first();
    return { refused: open ? "busy" : "limit" };
  }
  let started;
  try {
    started = await adapter.start(t, {
      task: taskText({ where, askedBy, transcript, request: turnRequest }), title: `${where}: ${request}`.slice(0, 200),
      remaining, orgId, key, threadId, env, requesterId,
      conversation: !roomHookSource && !assignment && sourceMessageId ? { channel:key, threadId:sourceThreadId || threadId, sourceMessageId, requesterLogin:login } : null,
    });
  } catch (err) {
    // Nothing started: the reservation goes, so the next mention can start one.
    await env.DB.prepare("DELETE FROM ai_teammate_runs WHERE id = ?1 AND org_id = ?2 AND status = 'starting'").bind(id, orgId).run()
      .catch((e) => console.error("teammate reservation cleanup failed", safe(e?.message)));
    if (assignment) await env.DB.prepare(`UPDATE hx_agent_assignments SET remote_stop_status='no_remote_run',remote_stop_updated_at=?4
      WHERE org_id=?1 AND id=?2 AND generation=?3 AND status='cancelled' AND remote_stop_status IN ('pending','requesting','failed','partial','unavailable')`)
      .bind(orgId,assignment.assignmentId,assignment.generation,new Date().toISOString()).run()
      .catch(e=>console.error('failed external-start cancellation reconciliation',safe(e?.message)));
    throw err;
  }
  const run = { id, org_id: orgId, provider: t.provider, channel: key, thread_id: threadId, remote_id: started.remoteId, remote_turn: started.turn || null, status: "running", last_event_at: null, on_behalf_of: onBehalfOf, room_hook_source:roomHookSource, source_message_id: sourceMessageId, turn_version:0, assignment_id:assignment?.assignmentId || null,assignment_generation:assignment?.generation ?? null,assignment_agent_id:assignment?.agentId || null };
  await env.DB.prepare("UPDATE ai_teammate_runs SET remote_id = ?3, remote_turn = ?4, status = 'running', cost_cents = ?5, updated_at = ?6 WHERE id = ?1 AND org_id = ?2 AND status = 'starting'")
    .bind(id, orgId, started.remoteId, started.turn || null, (started.tasks || 0) * 100, stamp).run();
  // Stop can win while the provider's start request is in flight. Once the
  // exact remote ID exists, reconcile that late start against the same
  // assignment generation; never leave provider work running after the local
  // assignment was cancelled just because the stop lookup saw `starting`.
  if (assignment) await cancelLateAssignmentStart(env, t, run, assignment);
  return { run };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const settledProviderStops = new Set(['requested','already_finished','unsupported']);

async function cancelLateAssignmentStart(env, teammate, run, identity) {
  // A stop request may currently be cancelling the run through the normal
  // path. Let that request record its outcome before deciding whether this
  // late-start path must make the provider call itself.
  for (let attempt=0; attempt<180; attempt++) {
    const assignment = await env.DB.prepare(`SELECT status,remote_stop_status FROM hx_agent_assignments
      WHERE org_id=?1 AND id=?2 AND generation=?3`).bind(run.org_id,identity.assignmentId,identity.generation).first();
    if (!assignment || assignment.status !== 'cancelled' || settledProviderStops.has(assignment.remote_stop_status)) return;
    const previous = assignment.remote_stop_status || 'pending';
    if (previous === 'requesting') { await sleep(50); continue; }
    const claimed = await env.DB.prepare(`UPDATE hx_agent_assignments SET remote_stop_status='requesting',remote_stop_updated_at=?5
      WHERE org_id=?1 AND id=?2 AND generation=?3 AND status='cancelled' AND remote_stop_status IS ?4`)
      .bind(run.org_id,identity.assignmentId,identity.generation,assignment.remote_stop_status,new Date().toISOString()).run();
    if (!claimed.meta?.changes) continue;
    let status = 'failed';
    try { status = (await ADAPTERS[teammate.provider]?.cancel?.(teammate,run,{env}))?.status || 'unavailable'; }
    catch (error) { console.error('late external agent cancellation failed',teammate.provider,error?.status || 'network'); }
    await env.DB.prepare(`UPDATE hx_agent_assignments SET remote_stop_status=?4,remote_stop_updated_at=?5
      WHERE org_id=?1 AND id=?2 AND generation=?3 AND status='cancelled' AND remote_stop_status='requesting'`)
      .bind(run.org_id,identity.assignmentId,identity.generation,status,new Date().toISOString()).run();
    return;
  }
  // If another stop request is still in flight, leave its visible `requesting`
  // state intact. The retry control can safely recheck it after the lease age.
  console.warn('late external agent cancellation is awaiting the active stop request');
}

/// What a run has done since it was last looked at: its words since the last
/// hand-off, and whether it has stopped, and why.
export async function readRun(env, t, run, options = {}) {
  return ADAPTERS[t.provider].read(t, run, { ...options, env });
}

/// Best-effort provider stop for the exact external run owned by this
/// assignment generation. Local cancellation remains authoritative even when
/// the provider is unavailable or has no cancellation API.
export async function cancelAssignedTeammateRuns(env, {orgId, assignmentId, generation}) {
  const held = new Date(Date.now() - START_HOLD_MS).toISOString();
  const {results = []} = await env.DB.prepare(`SELECT * FROM ai_teammate_runs
    WHERE org_id=?1 AND assignment_id=?2 AND assignment_generation=?3
      AND (status='running' OR (status='starting' AND updated_at>?4))
    ORDER BY updated_at DESC LIMIT 8`).bind(orgId, assignmentId, generation, held).all();
  if (!results.length) return {status: "no_remote_run"};
  const starting = results.some(run => run.status === 'starting');
  const outcomes = [];
  for (const run of results) {
    if (run.status === 'starting') { outcomes.push('pending'); continue; }
    const adapter = ADAPTERS[run.provider];
    if (!adapter?.cancel) { outcomes.push("unsupported"); continue; }
    const teammate = await loadTeammate(env.DB, orgId, run.provider, env).catch(() => null);
    if (!teammate || !canSignIn(teammate)) { outcomes.push("unavailable"); continue; }
    try {
      outcomes.push((await adapter.cancel(teammate, run,{env})).status);
    } catch (error) {
      // Keep provider details and credentials out of the response and logs.
      console.error("external agent cancellation request failed", run.provider, error?.status || "network");
      outcomes.push("failed");
    }
  }
  if (starting) {
    // Release the route's short request lease so the start path can claim and
    // cancel the exact run as soon as the provider returns its remote ID.
    await env.DB.prepare(`UPDATE hx_agent_assignments SET remote_stop_status='pending',remote_stop_updated_at=?4
      WHERE org_id=?1 AND id=?2 AND generation=?3 AND status='cancelled' AND remote_stop_status='requesting'`)
      .bind(orgId,assignmentId,generation,new Date().toISOString()).run();
    return {status:'pending'};
  }
  const status = outcomes.includes("failed") || outcomes.includes("unsupported") || outcomes.includes("unavailable")
    ? (outcomes.some(value => value === "requested" || value === "already_finished") ? "partial" : "failed")
    : outcomes.every(value => value === "already_finished") ? "already_finished" : "requested";
  return {status};
}

/// Runs still working, least recently looked at first: what the minute cron
/// looks in on. A look that finds a run still working writes nothing to it,
/// so ordering by `updated_at` read the same oldest runs every minute and
/// never reached the rest. Each run read here is stamped `checked_at` in
/// the same statement, so the next minute starts after it and every
/// running run is read within (running runs / limit) minutes, whichever
/// workspace it is in. Across every workspace on purpose: it is the
/// platform's sweep, not a person's read.
export async function openRuns(db, { limit = 25, ids = null, now = new Date() } = {}) {
  if (ids) {
    if (!ids.length) return [];
    const marks = ids.map((_, i) => `?${i + 1}`).join(",");
    const { results } = await db.prepare(`SELECT * FROM ai_teammate_runs WHERE id IN (${marks}) AND status IN ('running','fallback_running')`).bind(...ids).all();
    return results || [];
  }
  const { results } = await db.prepare(`UPDATE ai_teammate_runs SET checked_at = ?2 WHERE id IN (
      SELECT id FROM ai_teammate_runs WHERE status IN ('running','fallback_running') ORDER BY checked_at, updated_at LIMIT ?1) RETURNING *`).bind(limit, now.toISOString()).all();
  return (results || []).sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)));
}

/// A run's state after a look. While it works nothing moves: the next look
/// reads from the same place, so nothing it said is lost. When it stops, the
/// one look that marks it so creates its reply delivery atomically. A stale
/// turn or concurrent second settlement changes nothing. Non-proxy replies
/// retry local publication from that outbox; remote work is never replayed.
/// Returns the new status, or null when there is nothing new to publish.
export async function settleRun(db, run, read, now = new Date(), {deliveryAgentId=null,expectedStatus=run.status==='fallback_running'?'fallback_running':'running'}={}) {
  let status = null;
  if (read.stop === "end_turn" || read.stop === "requires_action" || read.stop === "retries_exhausted") status = "idle";
  else if (read.stop === "budget_reached") status = "budget";
  else if (read.stop === "terminated") status = "failed";
  else if (!read.stop && now - new Date(run.updated_at) > STALE_MS) status = "failed";
  if (!status) return null;
  // Proxy proposals can contain external actions and retain their existing
  // path until their own idempotency contract covers replay.
  const deliveryId=deliveryAgentId && !run.on_behalf_of?crypto.randomUUID():null;
  const update=db.prepare("UPDATE ai_teammate_runs SET status = ?2, last_event_at = COALESCE(?3, last_event_at), cost_cents = COALESCE(?4, cost_cents), result_delivery_id=?7, remote_turn=COALESCE(?8,remote_turn) WHERE id = ?1 AND status = ?9 AND org_id=?5 AND turn_version=?6")
    .bind(run.id,status,read.last || null,read.costCents ?? null,run.org_id,run.turn_version ?? 0,deliveryId,read.remoteTurn || null,expectedStatus);
  let out;
  if(deliveryId) {
    const snapshot={id:run.id,org_id:run.org_id,provider:run.provider,channel:run.channel,thread_id:run.thread_id,started_by:run.started_by || null,room_hook_source:run.room_hook_source || null,turn_version:run.turn_version ?? 0,assignment_id:run.assignment_id || null,assignment_generation:run.assignment_generation ?? null,assignment_agent_id:run.assignment_agent_id || null};
    // Retain the committed ACP job so a later reply attempt checks the same source.
    const {acpJobId}=read;
    const payload=JSON.stringify({run:snapshot,read:{texts:[(read.texts || []).join('\n\n').slice(0,16000)],stop:read.stop || null,error:Boolean(read.error)},status,...(acpJobId?{acpJobId}:{})});
    [out]=await db.batch([update,db.prepare(`INSERT INTO ai_teammate_result_dispatch(id,org_id,run_id,turn_version,agent_id,assignment_id,assignment_generation,assignment_agent_id,payload,updated_at)
      SELECT ?1,org_id,id,turn_version,?2,assignment_id,assignment_generation,assignment_agent_id,?3,?4 FROM ai_teammate_runs WHERE id=?5 AND result_delivery_id=?1`)
      .bind(deliveryId,deliveryAgentId,payload,now.toISOString(),run.id)]);
  } else out=await update.run();
  return Number(out?.meta?.changes || 0)>0?status:null;
}
