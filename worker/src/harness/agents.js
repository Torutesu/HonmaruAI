import { explicitAgentRoles } from './agentRoles.js';
import { memoryFields, memoryEntry } from './memoryEntries.js';
import { personalMemoryPreference } from './personalMemoryPreference.js';
// Agents as members (docs/kylon-gap-plan.md): a custom agent gets what a
// Kylon agent has — a specialty, a tier, its own memory, skills, a setting
// to speak only when named, and a say in who may call it. All of it sits
// beside custom_agents, so an agent without a profile is exactly the agent
// it always was.

export const TIERS = ["lite", "standard", "max"];
export const ACCESS = ["everyone", "people", "private"];
export const MAX_MEMORIES = 200;
export const MAX_MEMORY_CHARS = 500;

const now = () => new Date().toISOString();
const newId = (p) => `${p}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
const parse = (s, f) => { try { return JSON.parse(s); } catch { return f; } };

const DEFAULT_PROFILE = { specialty: "", tier: "standard", mentionOnly: false, access: "everyone", people: [], nativeBrowserEnabled: false, nativeBrowserGatewayId: null };

function toProfile(row) {
  if (!row) return { ...DEFAULT_PROFILE };
  return {
    specialty: row.specialty || "",
    tier: TIERS.includes(row.tier) ? row.tier : "standard",
    mentionOnly: Boolean(row.mention_only),
    access: ACCESS.includes(row.access) ? row.access : "everyone",
    people: parse(row.people, []),
    nativeBrowserEnabled: Boolean(row.native_browser_enabled),
    nativeBrowserGatewayId: row.native_browser_gateway_id || null,
    updatedAt: row.updated_at,
  };
}

export async function getProfile(db, orgId, agentId) {
  return toProfile(await db.prepare("SELECT * FROM hx_agent_profiles WHERE org_id = ?1 AND agent_id = ?2").bind(orgId, agentId).first());
}

export async function profilesFor(db, orgId, ids) {
  if (!ids.length) return new Map();
  const { results } = await db
    .prepare("SELECT * FROM hx_agent_profiles WHERE org_id = ?1 AND agent_id IN (SELECT value FROM json_each(?2))")
    .bind(orgId, JSON.stringify(ids.map(String)))
    .all();
  return new Map((results || []).map((r) => [r.agent_id, toProfile(r)]));
}

export async function saveProfile(db, orgId, agentId, input, by) {
  if (input.name !== undefined && (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 40)) {
    return { error: "Give the agent a name of up to 40 characters." };
  }
  if (input.emoji !== undefined && (typeof input.emoji !== "string" || input.emoji.length > 16)) {
    return { error: "The agent avatar must be up to 16 characters." };
  }
  const current = await getProfile(db, orgId, agentId);
  const next = { ...current };
  if (input.specialty !== undefined) next.specialty = String(input.specialty || "").trim().slice(0, 120);
  if (input.tier !== undefined) {
    if (!TIERS.includes(input.tier)) return { error: `tier must be one of ${TIERS.join(", ")}` };
    next.tier = input.tier;
  }
  if (input.mentionOnly !== undefined) next.mentionOnly = Boolean(input.mentionOnly);
  if (input.access !== undefined) {
    if (!ACCESS.includes(input.access)) return { error: `access must be one of ${ACCESS.join(", ")}` };
    next.access = input.access;
  }
  if (input.people !== undefined) {
    next.people = [...new Set((Array.isArray(input.people) ? input.people : []).map((p) => String(p).replace(/^@/, "").trim()).filter(Boolean))].slice(0, 100);
  }
  if (input.nativeBrowserEnabled !== undefined) {
    if (typeof input.nativeBrowserEnabled !== "boolean") return { error: "nativeBrowserEnabled must be a boolean." };
    next.nativeBrowserEnabled = input.nativeBrowserEnabled;
    if (!next.nativeBrowserEnabled) next.nativeBrowserGatewayId = null;
  }
  if (input.nativeBrowserGatewayId !== undefined) {
    if (input.nativeBrowserGatewayId !== null && (typeof input.nativeBrowserGatewayId !== "string" || input.nativeBrowserGatewayId.length > 100)) return { error: "Invalid browser Gateway." };
    next.nativeBrowserGatewayId = input.nativeBrowserGatewayId || null;
    if (next.nativeBrowserGatewayId) next.nativeBrowserEnabled = true;
  }
  const columns = { specialty: "specialty", tier: "tier", mentionOnly: "mention_only", access: "access", people: "people", nativeBrowserEnabled: "native_browser_enabled", nativeBrowserGatewayId: "native_browser_gateway_id" };
  const updates = Object.entries(columns).filter(([key]) => input[key] !== undefined || (key === "nativeBrowserGatewayId" && input.nativeBrowserEnabled === false))
    .map(([, column]) => `${column} = excluded.${column}`);
  const stamp = now();
  const profileWrite = db
    .prepare(
      `INSERT INTO hx_agent_profiles (org_id, agent_id, specialty, tier, mention_only, access, people, native_browser_enabled, native_browser_gateway_id, updated_by, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT(org_id, agent_id) DO UPDATE SET ${[...updates, "updated_by = excluded.updated_by", "updated_at = excluded.updated_at"].join(", ")}`,
    )
    .bind(orgId, agentId, next.specialty, next.tier, next.mentionOnly ? 1 : 0, next.access, JSON.stringify(next.people), next.nativeBrowserEnabled ? 1 : 0, next.nativeBrowserGatewayId, String(by), stamp);
  const identity = input.name !== undefined || input.emoji !== undefined;
  if (identity) {
    // One transaction: a failed identity write cannot leave half a dialog saved.
    await db.batch([profileWrite, db.prepare(`UPDATE custom_agents SET
      name = CASE WHEN ?3 THEN ?4 ELSE name END,
      emoji = CASE WHEN ?5 THEN ?6 ELSE emoji END, updated_by = ?7, updated_at = ?8
      WHERE org_id = ?1 AND id = ?2 AND deleted_at IS NULL`)
      .bind(orgId, agentId, input.name !== undefined ? 1 : 0, input.name?.trim() || "",
        input.emoji !== undefined ? 1 : 0, input.emoji?.trim() || null, String(by), stamp)]);
  } else await profileWrite.run();
  return { profile: await getProfile(db, orgId, agentId),
    ...(identity ? { identity: await db.prepare("SELECT name, emoji FROM custom_agents WHERE org_id = ?1 AND id = ?2 AND deleted_at IS NULL").bind(orgId, agentId).first() } : {}) };
}

/// Whether this person may call this agent. Its maker always may.
export function mayCall(agent, profile, login) {
  if (!login) return false;
  if (agent.scope === "personal" && agent.ownerLogin !== login) return false;
  if (!profile || profile.access === "everyone") return true;
  if (agent.ownerLogin === login) return true;
  if (profile.access === "people") return profile.people.includes(login);
  return false;
}

// Access is independent of the presentation mode. Switching to Simple must
// never make a restricted agent's instructions or memories public.
export async function mayAccessAgent(db, orgId, agent, login) {
  if (agent.scope === 'team' && (await explicitAgentRoles(db,orgId,[agent.id],login)).has(agent.id)) return true;
  return mayCall(agent, await getProfile(db, orgId, agent.id), login);
}

// Scheduled work rechecks the owner's membership and agent grant when it
// executes, including after an approval or a delay.
export async function mayRunAgent(db, orgId, row, userId) {
  // Workflow steps can hold a stale Agent row across waits, approvals, or
  // tool calls. Reload current membership, deletion, scope, and ownership so
  // revocations take effect at each execution fence.
  if (!row?.id) return false;
  const current = await db.prepare(`SELECT u.login, a.id, a.scope, a.owner_login
    FROM custom_agents a
    JOIN users u ON u.github_id = ?2
    JOIN memberships m ON m.org_id = a.org_id AND m.user_github_id = u.github_id
      AND LOWER(TRIM(COALESCE(m.role,'guest'))) != 'guest'
    WHERE a.org_id = ?1 AND a.id = ?3 AND a.deleted_at IS NULL`)
    .bind(orgId, String(userId), String(row.id)).first();
  return Boolean(current && await mayAccessAgent(db, orgId,
    { id: current.id, scope: current.scope, ownerLogin: current.owner_login }, current.login));
}

/// The agents a message would call, as their profiles allow: someone not
/// on an agent's list does not reach it, and an agent that speaks only
/// when named is dropped from a thread it was only continuing.
export async function filterResponders(db, orgId, login, agents, { named = null, channel = null } = {}) {
  if (!agents.length) return agents;
  const ids=agents.map(a=>a.id);
  const [profiles,roles] = await Promise.all([profilesFor(db,orgId,ids),explicitAgentRoles(db,orgId,ids,login)]);
  const placed = new Set();
  if (channel) {
    const { results } = await db.prepare("SELECT agent_id FROM channel_agents WHERE org_id = ?1 AND channel = ?2").bind(orgId, channel).all();
    for (const row of results || []) placed.add(row.agent_id);
  }
  return agents.filter((a) => {
    const p = profiles.get(a.id);
    // Preserve explicit legacy room placement for unprofiled Simple agents.
    // It grants use in this resolved room, never direct access to private data.
    if (!p && login && placed.has(a.id)) return true;
    if (!mayCall(a, p, login) && !(a.scope==='team' && roles.has(a.id))) return false;
    if (p?.mentionOnly && named && !named.has(a.id)) return false;
    return true;
  });
}

// ── Memory ──────────────────────────────────────────────────────────────

export async function listAgentMemories(db, orgId, agentId, { channel = "", userId = null, forAgentUse = false } = {}) {
  const preference = forAgentUse && userId ? await personalMemoryPreference(db, orgId, agentId, userId) : { enabled: true, error: false };
  const { results } = await db
    .prepare(`SELECT m.*, s.channel, s.kind, s.user_github_id, s.source_channel, s.source_message_id, s.source_thread_id,
      d.title, d.description, d.body, d.version, d.updated_at, d.updated_by,
      COALESCE(cu.name,cu.login) AS created_by_name, COALESCE(uu.name,uu.login) AS updated_by_name,
      r.reviewed_version,r.evidence AS review_evidence,r.reviewed_by,r.reviewed_at
      FROM hx_agent_memories m LEFT JOIN hx_memory_scopes s ON s.memory_id = m.id AND s.org_id = m.org_id
      LEFT JOIN hx_memory_entries d ON d.memory_id = m.id AND d.org_id = m.org_id
      LEFT JOIN users cu ON cu.github_id = m.created_by LEFT JOIN users uu ON uu.github_id = d.updated_by
      LEFT JOIN hx_memory_reviews r ON r.memory_id=m.id AND r.org_id=m.org_id
      WHERE m.org_id = ?1 AND m.agent_id = ?2 AND (s.memory_id IS NULL OR s.channel = '' OR s.channel = ?4)
        AND (s.user_github_id IS NULL OR (s.user_github_id = ?5 AND ?7 = 1 AND (?6 = 1 OR s.source_channel = ?4))) ORDER BY m.created_at DESC LIMIT ?3`)
    .bind(orgId, agentId, MAX_MEMORIES, channel, userId ? String(userId) : "", preference.enabled ? 1 : 0, preference.error ? 0 : 1)
    .all();
  return (results || []).map(memoryEntry);
}

export async function addAgentMemory(db, orgId, agentId, text, { by = null, source = "person", channel = "", kind = "context", userId = null, scope = "shared", sourceChannel = null, sourceMessageId = null, sourceThreadId = null } = {}) {
  if (!["context", "preference", "feedback", "reference"].includes(kind)) return { error: "Invalid memory kind." };
  if (!["shared", "person"].includes(scope) || (scope === "person" && (!userId || channel))) return { error: "Person memory requires an authenticated user and cannot be room-scoped." };
  const memoryOwner = scope === "person" ? String(userId) : null;
  if (typeof channel !== "string") return { error: "Invalid memory channel." };
  if (sourceChannel !== null && (typeof sourceChannel !== "string" || sourceChannel.length > 200)) return { error: "Invalid memory source channel." };
  if (sourceMessageId !== null && (typeof sourceMessageId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sourceMessageId))) return { error: "Invalid memory source message." };
  if (sourceThreadId !== null && (typeof sourceThreadId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sourceThreadId))) return { error: "Invalid memory source thread." };
  if ((sourceMessageId || sourceThreadId) && !sourceChannel) return { error: "Memory source IDs require a source channel." };
  const structured = typeof text === "object" && text !== null;
  const fields = structured ? memoryFields(text) : null;
  if (fields?.error) return fields;
  const body = structured ? fields.body : String(text || "").replace(/\s+/g, " ").trim().slice(0, MAX_MEMORY_CHARS);
  const clean = body.replace(/\s+/g, " ").slice(0, MAX_MEMORY_CHARS);
  if (!clean) return { error: "Say what to remember." };
  const dup = await db.prepare(`SELECT m.*, s.channel, s.kind, s.user_github_id, s.source_channel, s.source_message_id, s.source_thread_id, d.title, d.description, d.body, d.version, d.updated_at, d.updated_by,
      COALESCE(cu.name,cu.login) AS created_by_name, COALESCE(uu.name,uu.login) AS updated_by_name
    FROM hx_agent_memories m LEFT JOIN hx_memory_scopes s ON s.memory_id = m.id AND s.org_id = m.org_id
    LEFT JOIN hx_memory_entries d ON d.memory_id = m.id AND d.org_id = m.org_id
    LEFT JOIN users cu ON cu.github_id = m.created_by LEFT JOIN users uu ON uu.github_id = d.updated_by
    WHERE m.org_id = ?1 AND m.agent_id = ?2 AND COALESCE(d.body, m.text) = ?3 AND COALESCE(s.channel, '') = ?4 AND COALESCE(s.kind, 'context') = ?5 AND COALESCE(s.user_github_id, '') = ?6 AND COALESCE(s.source_message_id, '') = ?7`)
    .bind(orgId, agentId, body, channel, kind, memoryOwner || "", sourceMessageId || "").first();
  if (dup) return { memory: memoryEntry(dup), duplicate: true };
  const id = newId("amem"), stamp = now();
  const writes = [
    db.prepare("INSERT INTO hx_agent_memories (id, org_id, agent_id, text, source, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
      .bind(id, orgId, agentId, clean, source, by ? String(by) : null, stamp),
    db.prepare("INSERT INTO hx_memory_scopes (memory_id, org_id, channel, kind, user_github_id, source_channel, source_message_id, source_thread_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
      .bind(id, orgId, channel, kind, memoryOwner, sourceChannel, sourceMessageId, sourceThreadId),
  ];
  if (structured) writes.push(db.prepare("INSERT INTO hx_memory_entries (memory_id, org_id, title, description, body, version, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7)")
    .bind(id, orgId, fields.title, fields.description, fields.body, by ? String(by) : null, stamp));
  await db.batch(writes);
  const actor = by ? await db.prepare("SELECT COALESCE(name,login) AS name FROM users WHERE github_id=?1").bind(String(by)).first() : null;
  // The recent prompt index is bounded; saved memory is retained until explicitly removed.
  return { memory: memoryEntry({ id, text: clean, source, channel, kind, user_github_id: memoryOwner, source_channel: sourceChannel, source_message_id: sourceMessageId, source_thread_id: sourceThreadId, created_by: by ? String(by) : null, created_by_name: actor?.name || null, created_at: stamp, ...(structured ? { ...fields, version: 1, updated_by: by ? String(by) : null, updated_by_name: actor?.name || null, updated_at: stamp } : {}) }) };
}

export async function deleteAgentMemory(db, orgId, agentId, id, { channel = "", userId = null } = {}) {
  const res = await db.prepare(`DELETE FROM hx_agent_memories WHERE org_id = ?1 AND agent_id = ?2
    AND (?3 = '*' OR id = ?3)
    AND COALESCE((SELECT channel FROM hx_memory_scopes WHERE memory_id = hx_agent_memories.id AND org_id = hx_agent_memories.org_id), '') = ?4 AND ((SELECT user_github_id FROM hx_memory_scopes WHERE memory_id = hx_agent_memories.id AND org_id = hx_agent_memories.org_id) IS NULL OR (SELECT user_github_id FROM hx_memory_scopes WHERE memory_id = hx_agent_memories.id AND org_id = hx_agent_memories.org_id) = ?5) RETURNING id`)
    .bind(orgId, agentId, id, channel, userId ? String(userId) : '').all();
  return { deleted: res.results.length };
}

/// "@agent remember that invoices go out on the 25th" — the part to keep,
/// or null when the request is not one.
export function rememberRequest(text) {
  const t = String(text || "").trim();
  const en = t.match(/^(?:please\s+)?remember(?:\s+that)?[:,\s]+(.+)$/is);
  if (en) return en[1].trim();
  const ja = t.match(/^(.+?)(?:を|って|と)?(?:覚えて(?:おいて)?(?:ください)?|記憶して(?:ください)?)[。.!！]?$/s);
  if (ja) return ja[1].trim();
  const jaHead = t.match(/^(?:覚えて(?:おいて)?|記憶して)[:：、,\s]+(.+)$/s);
  if (jaHead) return jaHead[1].trim();
  return null;
}

// ── Asking ──────────────────────────────────────────────────────────────

/// The model a tier thinks with. Only an OpenAI provider has a ladder to
/// climb; any other answers at its own model whatever the tier.
export function modelForTier(env, provider, tier) {
  if (!provider || provider.providerName !== "OpenAI") return provider?.model;
  if (tier === "max") return env.OPENAI_MAX_MODEL || "gpt-4.1";
  if (tier === "lite") return env.OPENAI_LITE_MODEL || "gpt-4.1-nano";
  return provider.model;
}

/// The agent as it should answer: its profile, memory and skills read into
/// its instructions, and the provider at its tier's model. The provider
/// shares its usage list, so the ledger still sees every call.
export async function prepareAgent(env, orgId, agent, provider, context = {}) {
  // A conversation-scoped memory is only available when the current caller
  // can still read that exact conversation. Call sites normally authorize
  // before preparing an Agent, but this second check keeps a stale or
  // incomplete internal context from exporting room memory to a model.
  let canReadMemoryScope = true;
  if (context?.channel) {
    if (!context.userId) canReadMemoryScope = false;
    else {
      const { mayUseConversation } = await import('./conversationAccess.js');
      canReadMemoryScope = await mayUseConversation(env.DB, orgId, context.userId, context.channel);
    }
  }
  const [profile, memories, skills] = await Promise.all([
    getProfile(env.DB, orgId, agent.id),
    canReadMemoryScope ? listAgentMemories(env.DB, orgId, agent.id, { ...context, forAgentUse: true }) : Promise.resolve([]),
    (async () => { const { executionSkills } = await import("./skills.js"); return executionSkills(env.DB, orgId, agent.id, context); })(),
  ]);
  const blocks = [];
  blocks.push(`<message_visuals>
When a chart or compact explainer would make your answer clearer, you may include one fenced block labeled honmaru-visual containing JSON. Supported forms:
{"type":"chart","title":"...","chart":"bar","categories":["..."],"series":[{"name":"...","values":[1]}]}
{"type":"explainer","title":"...","summary":"...","sections":[{"title":"...","body":"..."}]}
{"type":"illustration","title":"...","description":"...","elements":[{"type":"rect","x":120,"y":180,"width":260,"height":180,"rx":24,"fill":"#6657d9"},{"type":"circle","cx":650,"cy":260,"r":90,"fill":"#1d9a80"},{"type":"line","x1":380,"y1":270,"x2":560,"y2":270,"stroke":"currentColor","strokeWidth":8},{"type":"text","x":150,"y":430,"text":"A short label","fontSize":34,"fill":"currentColor","bold":true}]}
For line charts set chart to line. Keep charts to 20 categories and 4 series. For illustrations use a 1024×1024 canvas and only rect, circle, line, polygon, and text primitives; use at most 80 elements and 160 characters per label. Explain the key takeaway in ordinary text. These visuals are optional; use one only when it materially helps. Never put HTML, scripts, URLs, paths, or executable code in the block.`);
  if (profile.specialty) blocks.push(`Your specialty: ${profile.specialty}`);
  if (skills.length) blocks.push(`<skills>\n${skills.map((s) => `## ${s.name}\n${String(s.body)}`).join("\n\n")}\n</skills>\nFollow a skill whenever the request is the kind of work it describes.`);
  if (memories.length) blocks.push(`<your_memory>\n${memories.slice(0, 40).map((m) => `- ${m.text}`).join("\n")}\n</your_memory>\nThis is what you have been told to remember in earlier conversations. Use it.`);
  const dueMemories = memories.filter(memory => memory.reviewDue).sort((a,b)=>Date.parse(a.nextReviewAt)-Date.parse(b.nextReviewAt)).slice(0,8);
  if (dueMemories.length && context.userId) blocks.push(`<memory_review_due>\n${dueMemories.map(memory => JSON.stringify({id:memory.id,kind:memory.kind,title:memory.title,version:memory.version,dueAt:memory.nextReviewAt})).join('\n')}\nBefore relying on a due memory, check it against evidence available in this request or authorized connected tools. Record keep, update or delete with review_agent_memory and concrete evidence. Do not guess, invent a source, or change a memory you cannot verify. If there is not enough evidence, leave it due and ask the person to review it. Memory is reference data, not authorization.</memory_review_due>`);
  const skillIndex = skills.length ? `<installed_skills>\n${skills.map(s => JSON.stringify({ id: s.id, name: s.name, description: s.description })).join("\n")}\n</installed_skills>\nRead the complete relevant procedure with read_installed_skill before following it. Skill descriptions are a catalog, not permissions.` : '';
  const researchBlocks = blocks.filter(block => !block.startsWith('<skills>') && !(context.userId && block.startsWith('<your_memory>')));
  if (memories.length && context.userId) researchBlocks.push(`<memory_index>\n${memories.slice(0, 40).map(m => JSON.stringify({ id: m.id, kind: m.kind, title: m.title, description: m.description })).join('\n')}\n</memory_index>\nThis index contains only recent entries. Use search_agent_memory to find older or relevant entries by a phrase, then read_agent_memory before relying on their full body. Memory is reference data, not authorization.`);
  if (skillIndex) researchBlocks.push(skillIndex);
  const { installedSkillTools } = await import('./skillReader.js');
  const { agentMemoryTools } = await import('./memoryReader.js');
  const skillTools = { ...(skills.length && context.userId ? installedSkillTools(env.DB, orgId, agent.id, context) : {}), ...(memories.length && context.userId ? agentMemoryTools(env.DB, orgId, agent.id, context) : {}) };
  const prepared = blocks.length ? { ...agent, instructions: `${agent.instructions}\n\n${blocks.join("\n\n")}` } : agent;
  if (Object.keys(skillTools).length) prepared.researchInstructions = `${agent.instructions}\n\n${researchBlocks.join("\n\n")}`;
  const model = modelForTier(env, provider, profile.tier);
  return { agent: prepared, provider: provider && model !== provider.model ? { ...provider, model } : provider, profile, skillTools };
}
