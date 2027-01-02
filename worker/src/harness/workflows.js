import {normalizeWorkflowCondition,checkpointWorkflowCondition} from './workflowConditions.js';
import {enqueueWorkflowProgram,settleWorkflowProgram} from './workflowCodeJobs.js';
import {recordWorkflowUsage,workflowRunUsage} from './workflowUsage.js';
import {workflowSourceMayRun} from './workflowSourceAuthority.js';
import {clearScheduledBudgetSkip,recordScheduledBudgetSkip,tryWorkflowNotice} from './workflowNoticeDelivery.js';
import {ensureWorkflowSafety,readWorkflowSafety,workflowSafetyColumns,workflowBudgetStatus,workflowBudgetWindows,workflowAiBudgetWindows,workflowBudgetReason,recoverWorkflowBudgetPause,pauseWorkflowForBudget,workflowSettlementStatements} from './workflowSafety.js';
import {managedAutomationGuard,managedAutomationRelease,managedAutomationMayRun} from './appAutomationGuard.js';
import {workflowApprovalClaimAuthority,workflowEffectAuthority} from './workflowEffectAuthority.js';
import { mayUseApp, mayUseTable, mayWriteTableRecords } from './resourceAccess.js';
import { ROLE_RANK } from '../auth.js';
import { allowed } from '../permissions.js';
import { appConnectionsForViewer,invokeAppConnection } from './appConnectionGrants.js';
import { holdWorkflowEvent } from './workflowHeld.js';
import { WORKFLOW_WEBHOOK_REPLAY_TTL_MS, verifyWorkflowWebhook } from './workflowWebhookSignature.js';
import { mayUseConversation } from './conversationAccess.js';
import { conversationWriteAuthority } from './conversationWriteAuthority.js';
import { getMode } from './mode.js';
import { enforce } from '../ratelimit.js';
import { callRemoteMcpTool, remoteMcpTools } from './remoteMcp.js';
import { workflowAgentRemoteTools, workflowRemoteToolAllowed, workflowRemoteToolAuthorizationStamp, workflowRemoteToolsStillAuthorized, workflowRemoteToolCheckpointFence } from './workflowAgentRemoteTools.js';
import { workflowRemoteMcpAllowed, workflowRemoteMcpAuthorizationStamp, workflowRemoteMcpCheckpointFence, workflowRemoteMcpStepDeclarations } from './workflowRemoteMcp.js';
import { mayUseAgentRemoteMcp } from './agentRemoteMcp.js';
import { searchNotion, searchGithubIssues, formatSourcesForModel } from '../context.js';
import { agentSourceCredential, hasAgentSourceGrant } from './agentConnections.js';
import { createWorkflowAuthorizationTrace, publicWorkflowAuthorizationEvents } from './workflowAuthorizationTrace.js';
import { workspaceBudgetAdmission } from '../workspaceAIBudget.js';
import { workflowCredentialSource } from '../orgAI.js';
import { cancelDeploymentBudgetWorkflowRuns } from '../workspaceBudgetStop.js';
import { claimWorkflowNode, finishWorkflowNode, markWorkflowNodeUnknown, renewWorkflowNode, commitWorkflowNodeEffects } from './workflowCheckpoints.js';
import { prepareWorkflowRowEvent, drainWorkflowRowEvents } from './workflowRowEventDispatch.js';
import { auditAppRowChange } from './appRowAudit.js';
import { rowEventFingerprint } from './workflowRowEventFingerprint.js';
import { workflowProgramSources } from './workflowProgramSources.js';
import { workflowStepInputPreview, workflowPreviewBytes, publicWorkflowInputPreview, MAX_RUN_PREVIEW_BYTES } from './workflowInputPreview.js';
// Workflows (docs/kylon-gap-plan.md): a saved piece of work with a trigger
// and steps, and every run kept where anyone can read what it did.
//
// Triggers: by hand, on a schedule (the routines' calendar), a webhook
// someone outside calls, or a row added to or changed in a table. Steps:
// post in a room, ask an agent, add or change a row, wait for a person's
// approval, schedule a follow-up. Steps read what started them through
// {{placeholders}}: {{row.Company}}, {{input.text}}, {{steps.1.output}}.
//
// An approval is a decision card. The run stops there; the person's swipe
// is what carries it on (or ends it) — afterDecision in relay.js calls
// settleWorkflowApproval.

import { businessSlug, getUserByLogin, getUserByGithubId, isMember } from "../db.js";
import { postMessage } from "../channels.js";
import { nextRunAt, nextScheduledRunAt, CADENCES, isTimeZone, isIsoInstant, MIN_SCHEDULE_INTERVAL_MS, MAX_SCHEDULE_INTERVAL_MS, validateCronExpression } from "../schedule.js";
import { appendCardEvent } from "../events.js";
import { announceCards } from "../announce.js";
import { localizeForRecipient } from "../localize.js";
import { notifyCard, anyChannelConfigured } from "../notify.js";
import { addRow, updateRow, getRow, getTable } from "./tables.js";
import { completer } from "./model.js";
import { prepareAgent, mayRunAgent } from "./agents.js";
import { scheduleFollowup } from "./followups.js";
import { withRoomGuidelines } from "./guidelines.js";
import { workflowAgentRunTools } from './workflowAgentInvoke.js';
import { agentAppConnectionTools, agentAppConnectionAllowed } from './agentAppConnectionGrants.js';

export const TRIGGERS = ["manual", "schedule", "webhook", "row", "app_record_change"];
export const STEP_TYPES = ["post", "agent", "connection", "add_row", "update_row", "approval", "followup", "code"];
export const MAX_STEPS = 12;
export const MAX_WORKFLOWS = 100;
/// A step that changes a row may start another workflow; a chain longer
/// than this is a loop, and stops.
export const MAX_DEPTH = 3;
/// The most a run keeps of what started it, as JSON: room for a webhook's
/// whole 64,000-character body even where escaping makes it longer.
export const MAX_INPUT = 200000;
const ROW_EVENT_DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const now = () => new Date().toISOString();
const newId = (p) => `${p}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
const parse = (s, f) => { try { return JSON.parse(s); } catch { return f; } };
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// A webhook credential is kept only as a SHA-256 digest, as Room webhook
// credentials are, so a database reader cannot start runs with it. The bearer
// value is returned once, when it is created or rotated. Rows written before
// this kept the value in clear; each is hashed the first time it is read or
// used, which needs no change from the senders that hold it.
// Those legacy digests carry their own prefix: the old UI handed their secret
// out inside the webhook URL, so they alone may still send it as a query
// parameter until rotated. New and rotated secrets are "sha256:".
const HOOK_DIGEST = /^sha256l?:[0-9a-f]{64}$/;
const LEGACY_HOOK_PREFIX = "sha256l:";
const hookDigest = async (value, prefix = "sha256:") => prefix + hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
export async function mintHookSecret() {
  const secret = hex(crypto.getRandomValues(new Uint8Array(24)));
  return { secret, stored: await hookDigest(secret) };
}
async function sealLegacyHookSecret(db, row) {
  if (!row?.hook_secret || HOOK_DIGEST.test(row.hook_secret)) return row;
  const stored = await hookDigest(row.hook_secret, LEGACY_HOOK_PREFIX);
  // Compare-and-swap on the clear value, so a rotation that lands first wins.
  // updated_at is left alone: it is the edit token clients hold.
  await db.prepare("UPDATE hx_workflows SET hook_secret=?1 WHERE org_id=?2 AND id=?3 AND hook_secret=?4").bind(stored, row.org_id, row.id, row.hook_secret).run();
  return { ...row, hook_secret: stored };
}

async function stopDeploymentRunsIfBudgetPaused(db, orgId, budget, runId = null) {
  if (budget?.reason !== 'workspace_ai_budget') return 0;
  try { return await cancelDeploymentBudgetWorkflowRuns(db, orgId, undefined, runId); }
  catch (err) { console.error('workspace budget workflow stop failed', err?.message || err); return 0; }
}

// ── Definitions ─────────────────────────────────────────────────────────

export function normalizeTrigger(raw) {
  const type = TRIGGERS.includes(raw?.type) ? raw.type : null;
  if (!type) return { error: `trigger.type must be one of ${TRIGGERS.join(", ")}` };
  if (type === "schedule") {
    if (raw.kind === "cron") {
      const parsed = validateCronExpression(raw.expr);
      if (parsed.error) return parsed;
      if (raw.timezone !== undefined && !isTimeZone(raw.timezone)) return { error: "Invalid schedule timezone." };
      return { trigger: { type, kind: "cron", expr: raw.expr.trim(), timezone: isTimeZone(raw.timezone) ? raw.timezone : "UTC" } };
    }
    if (raw.kind === "every") {
      if (!Number.isSafeInteger(raw.everyMs) || raw.everyMs < MIN_SCHEDULE_INTERVAL_MS || raw.everyMs > MAX_SCHEDULE_INTERVAL_MS - Date.now()) return { error: "An interval schedule must be at least 10 minutes and fit in the supported date range." };
      return { trigger: { type, kind: "every", everyMs: raw.everyMs } };
    }
    if (raw.kind === "at") {
      if (!isIsoInstant(raw.at)) return { error: "A one-time schedule needs an ISO timestamp with a timezone." };
      return { trigger: { type, kind: "at", at: new Date(raw.at).toISOString() } };
    }
    if (raw.kind !== undefined) return { error: "A schedule kind is cron, every, or at." };
    if (!CADENCES.includes(raw.cadence)) return { error: `A schedule needs a cadence: ${CADENCES.join(", ")}` };
    for (const [key,min,max] of [['hour',0,23],['minute',0,59],...(raw.cadence==='weekly'?[['weekday',0,6]]:[]),...(raw.cadence==='monthly'?[['monthday',1,31]]:[])]) {
      if (raw[key] !== undefined && (!Number.isInteger(raw[key]) || raw[key]<min || raw[key]>max)) return {error:`Invalid schedule ${key}.`};
    }
    if (raw.timezone !== undefined && !isTimeZone(raw.timezone)) return {error:'Invalid schedule timezone.'};
    const t = { type, cadence: raw.cadence, hour: Number.isInteger(raw.hour) ? raw.hour : 9, minute: Number.isInteger(raw.minute) ? raw.minute : 0, timezone: isTimeZone(raw.timezone) ? raw.timezone : "UTC" };
    if (raw.cadence === "weekly") t.weekday = Number.isInteger(raw.weekday) ? raw.weekday : 1;
    if (raw.cadence === "monthly") t.monthday = Number.isInteger(raw.monthday) ? raw.monthday : 1;
    return { trigger: t };
  }
  if (type === "row") {
    if (!raw.tableId) return { error: "A row trigger names its table." };
    const on = ["added", "changed", "deleted", "any"].includes(raw.on) ? raw.on : "any";
    if (on === "deleted" && (raw.where !== undefined || raw.column)) return { error: "A delete trigger has no field data; remove its field filter and watched column." };
    const t = { type, tableId: String(raw.tableId), on };
    if (raw.where !== undefined) {
      if (!raw.where || typeof raw.where !== "object" || Array.isArray(raw.where) || Object.keys(raw.where).length > 40) return { error: "A row filter must be a flat object with at most 40 fields." };
      const where = {};
      for (const [key, condition] of Object.entries(raw.where)) {
        if (!key || key.length > 80) return { error: "A row filter field name is invalid." };
        const scalar = (value) => value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
        if (Array.isArray(condition)) {
          if (condition.length > 100 || condition.some((value) => !scalar(value))) return { error: "A row filter value must be a scalar or an array of at most 100 scalar candidates." };
        } else if (!scalar(condition)) return { error: "A row filter value must be a scalar or an array of scalar candidates." };
        Object.defineProperty(where, key, { value: condition, enumerable: true, configurable: true, writable: true });
      }
      t.where = where;
    }
    if (raw.column) t.column = String(raw.column);
    return { trigger: t };
  }
  if (type === "app_record_change") {
    if (typeof raw.appId !== 'string' || !raw.appId.trim() || raw.appId.length > 64) return { error: "An app record trigger names its app." };
    if (typeof raw.entityId !== 'string' || !raw.entityId.trim() || raw.entityId.length > 64) return { error: "An app record trigger names its entity." };
    if (!Array.isArray(raw.events) || raw.events.length < 1 || raw.events.length > 3 || raw.events.some(event => !['insert','update','delete'].includes(event)) || new Set(raw.events).size !== raw.events.length) return { error: "Choose one or more app record events: insert, update, or delete." };
    const t = { type, appId: raw.appId, entityId: raw.entityId, events: [...raw.events].sort() };
    if (raw.when !== undefined) {
      if (!raw.when || typeof raw.when !== 'object' || Array.isArray(raw.when) || Object.keys(raw.when).some(key => key !== 'where') || !raw.when.where || typeof raw.when.where !== 'object' || Array.isArray(raw.when.where) || Object.keys(raw.when.where).length > 40) return { error: "An app record condition contains a flat where object with at most 40 fields." };
      const where = {};
      for (const [key, condition] of Object.entries(raw.when.where)) {
        if (!key || key.length > 80) return { error: "An app record condition field name is invalid." };
        const scalar = value => value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
        if (Array.isArray(condition)) {
          if (condition.length > 100 || condition.some(value => !scalar(value))) return { error: "An app record condition must use scalar values or an array of at most 100 scalar candidates." };
        } else if (!scalar(condition)) return { error: "An app record condition must use scalar values or an array of scalar candidates." };
        Object.defineProperty(where, key, { value: condition, enumerable: true, configurable: true, writable: true });
      }
      if (Object.keys(where).length) t.when = { where };
    }
    return { trigger: t };
  }
  return { trigger: { type } };
}

function normalizeRemoteMcpArguments(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const visit = (item, depth = 0) => {
    if (depth > 6) throw new TypeError('Remote MCP arguments are nested too deeply.');
    if (item === null || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return item;
    if (typeof item === 'string') {
      if (item.length > 4000) throw new TypeError('A Remote MCP argument is too long.');
      return item;
    }
    if (Array.isArray(item)) {
      if (item.length > 100) throw new TypeError('A Remote MCP argument list may contain at most 100 items.');
      return item.map(value => visit(value, depth + 1));
    }
    if (!item || typeof item !== 'object' || Object.getPrototypeOf(item) !== Object.prototype || Object.keys(item).length > 80) throw new TypeError('Remote MCP arguments must be JSON objects with bounded fields.');
    const output = {};
    for (const [key, child] of Object.entries(item)) {
      if (!/^[A-Za-z0-9_.-]{1,100}$/.test(key) || /(?:password|secret|token|authorization|api[_-]?key)/i.test(key)) throw new TypeError('Remote MCP workflow arguments cannot store credential fields.');
      Object.defineProperty(output, key, { value: visit(child, depth + 1), enumerable: true, configurable: true, writable: true });
    }
    return output;
  };
  try {
    const args = visit(value);
    return new TextEncoder().encode(JSON.stringify(args)).length <= 12000 ? args : null;
  } catch { return null; }
}

function validRemoteMcpArguments(schema, args) {
  const matches = (rule, value, depth = 0) => {
    if (!rule || typeof rule !== 'object' || depth > 6) return false;
    const type = Array.isArray(value) ? 'array' : value === null ? 'null'
      : typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value;
    const declared = Array.isArray(rule.type) ? rule.type : rule.type ? [rule.type] : [];
    if (declared.length && !declared.some(item => item === type || item === 'number' && type === 'integer')) return false;
    if (Array.isArray(rule.enum) && !rule.enum.some(candidate => JSON.stringify(candidate) === JSON.stringify(value))) return false;
    if (type === 'object' && value && !Array.isArray(value)) {
      const properties = rule.properties && typeof rule.properties === 'object' ? rule.properties : {};
      if (rule.additionalProperties === false && Object.keys(value).some(key => !Object.hasOwn(properties, key))) return false;
      if (Array.isArray(rule.required) && rule.required.some(key => !Object.hasOwn(value, key))) return false;
      return Object.entries(value).every(([key, child]) => !Object.hasOwn(properties, key)
        ? rule.additionalProperties !== false
        : matches(properties[key], child, depth + 1));
    }
    if (type === 'array') return value.length <= (rule.maxItems ?? 100)
      && value.length >= (rule.minItems ?? 0)
      && (!rule.items || value.every(item => matches(rule.items, item, depth + 1)));
    if (type === 'string') return value.length >= (rule.minLength ?? 0)
      && value.length <= (rule.maxLength ?? 12000);
    if (type === 'number' || type === 'integer') return Number.isFinite(value)
      && value >= (rule.minimum ?? -Infinity) && value <= (rule.maximum ?? Infinity);
    return true;
  };
  return Boolean(schema?.type === 'object' && args && typeof args === 'object' && !Array.isArray(args) && matches(schema, args));
}

const renderRemoteMcpArguments = (value, scope) => Object.fromEntries(Object.entries(value || {}).map(([key, item]) => [key,
  typeof item === 'string' ? render(item, scope) : Array.isArray(item) ? item.map(child => typeof child === 'string' ? render(child, scope) : child)
    : item && typeof item === 'object' ? renderRemoteMcpArguments(item, scope) : item]));

async function remoteMcpArgumentsHash(args) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(args)))));
}

// Approval covers what the reviewer saw as well as what the tool will receive.
// Servers can rediscover a same-name tool with a changed description or schema
// while a run is waiting; an old approval must not authorize that definition.
async function remoteMcpToolDescriptorHash(tool) {
  const descriptor = {
    name: tool?.name ?? null,
    title: tool?.title ?? null,
    description: tool?.description ?? null,
    inputSchema: tool?.inputSchema ?? null,
    annotations: tool?.annotations ?? null,
    remote: {
      serverId: tool?._remote?.serverId ?? null,
      toolName: tool?._remote?.toolName ?? null,
      connectionOwnerId: tool?._remote?.connectionOwnerId ?? null,
      requiresApproval: Boolean(tool?._remote?.requiresApproval),
    },
  };
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(descriptor)))));
}

function workflowRemoteMcpPrincipalTool(tool, step, actorId) {
  const ownerId = String(step?.connectionOwnerId || actorId || '');
  if (!ownerId || ownerId === String(actorId || '')) return tool;
  return { ...tool, name: `${tool.name}__owner_${ownerId}`.slice(0, 120),
    _remote: { ...tool._remote, connectionOwnerId: ownerId } };
}

async function appEntityTable(db, orgId, appId, entityId) {
  if (entityId === 'primary') return (await db.prepare('SELECT table_id FROM hx_apps WHERE org_id=?1 AND id=?2').bind(orgId, appId).first())?.table_id || null;
  return (await db.prepare('SELECT table_id FROM hx_app_entities WHERE org_id=?1 AND app_id=?2 AND entity_key=?3').bind(orgId, appId, entityId).first())?.table_id || null;
}

async function validProgramTableSource(db,orgId,step,viewerId) {
  const sources=workflowProgramSources(step);
  const hasSource=Boolean(step?.sourceAppId||step?.sourceEntityId||step?.sourceTableId||step?.sourceTables!==undefined);
  if(!hasSource)return true;
  if(!sources.length||sources.length>20
    ||new Set(sources.map(source=>`${source.appId}\0${source.entityId}`)).size!==sources.length
    ||sources.some(source=>!source.appId||!source.entityId||!source.tableId))return false;
  for(const source of sources){
    const mapped=await appEntityTable(db,orgId,source.appId,source.entityId);
    if(mapped!==source.tableId||!await mayUseApp(db,orgId,source.appId,viewerId)||!await getTable(db,orgId,source.tableId)||!await mayUseTable(db,orgId,source.tableId,viewerId))return false;
  }
  return true;
}

async function validProgramAgentSources(db,orgId,step,viewerId) {
  if(step?.sourceAgents===undefined)return true;
  if(!Array.isArray(step.sourceAgents)||step.sourceAgents.length<1||step.sourceAgents.length>20
    ||step.sourceAgents.some(id=>typeof id!=='string'||!id.trim()||id.length>200)||new Set(step.sourceAgents).size!==step.sourceAgents.length)return false;
  for(const id of step.sourceAgents){
    const agent=await db.prepare('SELECT id,scope,owner_login FROM custom_agents WHERE org_id=?1 AND id=?2 AND deleted_at IS NULL').bind(orgId,id).first();
    if(!agent||!await mayRunAgent(db,orgId,agent,viewerId))return false;
  }
  return true;
}

async function bindProgramConnectionSources(db,orgId,step,viewerId) {
  if(step?.sourceConnections===undefined)return {sources:[]};
  if(!Array.isArray(step.sourceConnections)||step.sourceConnections.length<1||step.sourceConnections.length>20
    ||step.sourceConnections.some(source=>!source||typeof source!=='object'||Array.isArray(source)
      ||Object.keys(source).some(key=>!['appId','name','ownerId','version','method','write'].includes(key))
      ||typeof source.appId!=='string'||!source.appId.trim()||source.appId.length>200
      ||typeof source.name!=='string'||!/^([a-z][a-z0-9_]{0,39})$/.test(source.name)
      ||source.ownerId!==undefined&&(typeof source.ownerId!=='string'||!source.ownerId||source.ownerId.length>200)
      ||source.version!==undefined&&(!Number.isSafeInteger(source.version)||source.version<1)
      ||source.method!==undefined&&!['GET','POST','PUT','PATCH','DELETE'].includes(source.method)
      ||source.write!==undefined&&typeof source.write!=='boolean'
      ||(source.method??'GET')==='GET'&&source.write===true
      ||(source.method??'GET')!=='GET'&&source.write!==true)
    ||new Set(step.sourceConnections.map(source=>`${source.appId}\0${source.name}`)).size!==step.sourceConnections.length)return {error:'Choose between 1 and 20 distinct App connections.'};
  const catalogs=new Map();
  const sources=[];
  for(const reference of step.sourceConnections){
    if(!catalogs.has(reference.appId))catalogs.set(reference.appId,await appConnectionsForViewer(db,orgId,reference.appId,viewerId));
    const catalog=catalogs.get(reference.appId);
    const method=reference.method??'GET';
    const live=!catalog.error&&(catalog.connections||[]).find(item=>item.name===reference.name&&Number(item.enabled)===1&&item.method===method
      &&(reference.ownerId===undefined||String(item.ownerId)===reference.ownerId)
      &&(reference.version===undefined||Number(item.version)===reference.version));
    if(!live)return {error:'Choose an enabled App connection you can access. Re-select any connection that changed.'};
    sources.push({appId:reference.appId,name:reference.name,ownerId:String(live.ownerId),version:Number(live.version),method,...(method!=='GET'?{write:true}:{})});
  }
  return {sources};
}

async function validAppRecordTrigger(db, orgId, trigger, expectedTableId = undefined) {
  if (trigger.type !== 'app_record_change') return true;
  const tableId=await appEntityTable(db, orgId, trigger.appId, trigger.entityId);
  if(!tableId || (expectedTableId !== undefined && tableId !== expectedTableId))return false;
  const table=await getTable(db,orgId,tableId);
  return Boolean(table&&Object.keys(trigger.when?.where||{}).every(key=>table.columns.some(column=>column.id===key||column.name.toLowerCase()===key.toLowerCase())));
}

export function normalizeSteps(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return { error: "A workflow needs at least one step." };
  if (raw.length > MAX_STEPS) return { error: `A workflow has at most ${MAX_STEPS} steps.` };
  const steps = [];
  for (const s of raw) {
    if (!STEP_TYPES.includes(s?.type)) return { error: `Each step's type is one of ${STEP_TYPES.join(", ")}` };
    const text = (k, max = 4000) => String(s[k] ?? "").slice(0, max);
    switch (s.type) {
      case 'code':
        if(raw.length!==1)return {error:'A TypeScript program is a whole workflow and cannot be mixed with form steps.'};
        if(typeof s.code!=='string'||!s.code.trim()||new TextEncoder().encode(s.code).length>48000)return {error:'A TypeScript program needs source code of at most 48 KB.'};
        if(typeof s.gatewayId!=='string'||!s.gatewayId.trim()||s.gatewayId.length>200)return {error:'Choose an execution node for the TypeScript program.'};
        {
          const sourceFields=['sourceEntityId','sourceTableId'];
          if(s.sourceAgents!==undefined&&(!Array.isArray(s.sourceAgents)||s.sourceAgents.length<1||s.sourceAgents.length>20||s.sourceAgents.some(id=>typeof id!=='string'||!id.trim()||id.length>200)||new Set(s.sourceAgents).size!==s.sourceAgents.length))return {error:'Choose between 1 and 20 distinct Agents for the TypeScript program.'};
          const sourceAgents=s.sourceAgents===undefined?{}:{sourceAgents:[...s.sourceAgents]};
          let sourceConnections={};
          if(s.sourceConnections!==undefined){
            if(!Array.isArray(s.sourceConnections)||s.sourceConnections.length<1||s.sourceConnections.length>20
              ||s.sourceConnections.some(source=>!source||typeof source!=='object'||Array.isArray(source)
                ||Object.keys(source).some(key=>!['appId','name','ownerId','version','method','write'].includes(key))
                ||typeof source.appId!=='string'||!source.appId.trim()||source.appId.length>200
                ||typeof source.name!=='string'||!/^([a-z][a-z0-9_]{0,39})$/.test(source.name)
                ||source.ownerId!==undefined&&(typeof source.ownerId!=='string'||!source.ownerId||source.ownerId.length>200)
                ||source.version!==undefined&&(!Number.isSafeInteger(source.version)||source.version<1)
                ||source.method!==undefined&&!['GET','POST','PUT','PATCH','DELETE'].includes(source.method)
                ||source.write!==undefined&&typeof source.write!=='boolean'
                ||(source.method??'GET')==='GET'&&source.write===true
                ||(source.method??'GET')!=='GET'&&source.write!==true)
              ||new Set(s.sourceConnections.map(source=>`${source.appId}\0${source.name}`)).size!==s.sourceConnections.length)return {error:'Choose between 1 and 20 distinct enabled App connections; non-GET connections require explicit write permission.'};
              sourceConnections={sourceConnections:s.sourceConnections.map(source=>({appId:source.appId,name:source.name,...(source.ownerId!==undefined?{ownerId:source.ownerId}:{}),...(source.version!==undefined?{version:source.version}:{}),...(source.method!==undefined?{method:source.method}:{}),...(source.write===true?{write:true}:{})}))};
          }
          const hasLegacySource=sourceFields.some(key=>s[key]!==undefined&&s[key]!==null&&s[key]!=='');
          const hasSourceTables=s.sourceTables!==undefined;
          const hasSource=Boolean(s.sourceAppId)||hasLegacySource||hasSourceTables;
          if(s.sourceAppId!==undefined&&(typeof s.sourceAppId!=='string'||!s.sourceAppId.trim()||s.sourceAppId.length>200))return {error:'Choose a valid App for the TypeScript program sources.'};
          if(hasLegacySource&&(!s.sourceAppId||typeof s.sourceAppId!=='string'||!s.sourceAppId.trim()||s.sourceAppId.length>200))return {error:'Choose an App for the TypeScript program sources.'};
          if(hasSource&&!hasLegacySource&&!hasSourceTables)return {error:'Choose one or more explicit App entities for the TypeScript program.'};
          if(hasSourceTables){
            if(hasLegacySource||!Array.isArray(s.sourceTables)||s.sourceTables.length<1||s.sourceTables.length>20)return {error:'Choose between 1 and 20 explicit App entities for the TypeScript program.'};
            const seen=new Set();
            for(const source of s.sourceTables){
              if(!source||typeof source!=='object'||Array.isArray(source)||Object.keys(source).some(key=>!['appId','entityId','tableId','write','mutate'].includes(key))
                ||typeof (source.appId??s.sourceAppId)!=='string'||!(source.appId??s.sourceAppId).trim()||(source.appId??s.sourceAppId).length>200
                ||typeof source.entityId!=='string'||!/^([a-z][a-z0-9_]{0,39})$/.test(source.entityId)
                ||typeof source.tableId!=='string'||!source.tableId.trim()||source.tableId.length>200||source.write!==undefined&&typeof source.write!=='boolean'||source.mutate!==undefined&&typeof source.mutate!=='boolean'||seen.has(`${source.appId??s.sourceAppId}\0${source.entityId}`))return {error:'Choose distinct, complete App entities for the TypeScript program.'};
              seen.add(`${source.appId??s.sourceAppId}\0${source.entityId}`);
            }
            const boundSources=s.sourceTables.map(source=>({appId:source.appId??s.sourceAppId,entityId:source.entityId,tableId:source.tableId,...(source.write?{write:true}:{}),...(source.mutate?{mutate:true}:{})}));
            const appIds=new Set(boundSources.map(source=>source.appId));
            const sourceTables=appIds.size===1?boundSources.map(({appId,...source})=>source):boundSources;
            steps.push({type:'code',code:s.code,gatewayId:s.gatewayId,...(appIds.size===1?{sourceAppId:boundSources[0].appId}:{}),sourceTables,...sourceAgents,...sourceConnections});
          }else{
            if(hasLegacySource&&sourceFields.some(key=>typeof s[key]!=='string'||!s[key].trim()||s[key].length>200))return {error:'Choose one complete App/Table source for the TypeScript program.'};
            if(hasLegacySource&&!/^([a-z][a-z0-9_]{0,39})$/.test(s.sourceEntityId))return {error:'Choose a valid App entity for the TypeScript program.'};
            steps.push({type:'code',code:s.code,gatewayId:s.gatewayId,...(hasLegacySource?{sourceAppId:text('sourceAppId',200),sourceEntityId:text('sourceEntityId',40),sourceTableId:text('sourceTableId',200)}:{}),...sourceAgents,...sourceConnections});
          }
        }
        break;
      case "post":
        if (!s.channel || !s.text) return { error: "A post step names a channel and its text." };
        steps.push({ type: "post", channel: text("channel", 200), text: text("text") });
        break;
      case "agent":
        if (!s.agentId || !s.prompt) return { error: "An agent step names the agent and what to ask it." };
        steps.push({ type: "agent", agentId: text("agentId", 64), prompt: text("prompt"), ...(s.channel ? { channel: text("channel", 200) } : {}) });
        break;
      case "connection":
        if (s.source === 'remote_mcp') {
          const args = normalizeRemoteMcpArguments(s.args === undefined ? {} : s.args);
          const connectionOwnerId = s.connectionOwnerId == null ? null : text('connectionOwnerId', 200);
          if (s.agentId != null && (typeof s.agentId !== 'string' || !s.agentId.trim()) || typeof s.serverId !== 'string' || !s.serverId.trim() || s.serverId.length > 200
            || typeof s.toolName !== 'string' || !s.toolName.trim() || s.toolName.length > 200
            || s.connectionOwnerId != null && (!connectionOwnerId || connectionOwnerId !== s.connectionOwnerId || !s.agentId) || !args) {
            return { error: 'A Remote MCP connection step needs one enabled tool and bounded JSON arguments without credentials.' };
          }
          steps.push({ type: 'connection', ...(s.agentId ? { agentId: text('agentId', 64) } : {}), source: 'remote_mcp',
            serverId: text('serverId', 200), toolName: text('toolName', 200), ...(connectionOwnerId ? { connectionOwnerId } : {}), args });
          break;
        }
        if (!s.agentId || !['notion', 'github'].includes(s.source) || s.action !== 'search' || typeof s.query !== 'string' || !s.query.trim()) {
          return { error: "A connection step needs an Agent, a connected Notion or GitHub source, and a search query." };
        }
        steps.push({ type: 'connection', agentId: text('agentId', 64), source: s.source, action: 'search', query: text('query', 200) });
        break;
      case "add_row":
        if (!s.tableId) return { error: "An add_row step names its table." };
        steps.push({ type: "add_row", tableId: text("tableId", 64), values: s.values && typeof s.values === "object" ? s.values : {} });
        break;
      case "update_row":
        steps.push({ type: "update_row", values: s.values && typeof s.values === "object" ? s.values : {}, ...(s.tableId ? { tableId: text("tableId", 64) } : {}), ...(s.rowId ? { rowId: text("rowId", 64) } : {}) });
        break;
      case "approval":
        if (!s.to || !s.title) return { error: "An approval step names who approves and what." };
        steps.push({ type: "approval", to: text("to", 64).replace(/^@/, ""), title: text("title", 200), summary: text("summary", 1000) });
        break;
      case "followup": {
        const minutes = Number(s.minutes);
        if (!s.channel || !s.text || !Number.isFinite(minutes) || minutes < 1) return { error: "A follow-up step names a channel, its text, and minutes from now." };
        steps.push({ type: "followup", channel: text("channel", 200), text: text("text"), minutes: Math.min(minutes, 60 * 24 * 90), ...(s.agentId ? { agentId: text("agentId", 64) } : {}) });
        break;
      }
    }
    if (Object.hasOwn(s, 'when')) {
      const condition = normalizeWorkflowCondition(s.when);
      if (condition.error) return { error: `Invalid step condition: ${condition.error}` };
      const validReferences = node => {
        if (node.all || node.any) return (node.all || node.any).every(validReferences);
        if (node.not) return validReferences(node.not);
        if (node.path[0] !== 'steps') return true;
        return /^[1-9][0-9]*$/.test(node.path[1] || '') && Number(node.path[1]) < steps.length;
      };
      if (!validReferences(condition.condition)) return {error:'A step condition can only reference earlier steps by their one-based number.'};
      steps[steps.length - 1].when = condition.condition;
    }
  }
  return { steps };
}

const publicWorkflow = (r) => r && ({
  id: r.id, orgId: r.org_id, name: r.name, enabled: Boolean(r.enabled),
  archivedAt: r.archived_at || null, archivedPreviousEnabled: r.archived_enabled == null ? null : Boolean(r.archived_enabled),
  trigger: parse(r.trigger, {}), steps: parse(r.steps, []),
  webhookSignatureRequired: Boolean(r.webhook_signature_required),
  nextRunAt: r.next_run_at, lastRunAt: r.last_run_at,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
  // Whether a webhook credential is live. The credential itself is never read
  // back; only createWorkflow, updateWorkflow and changeWorkflowHook return a
  // freshly minted one, as hookSecret.
  ...(parse(r.trigger, {})?.type === "webhook" ? { webhookActive: Boolean(r.hook_secret) } : {}),
});

const comparableDefinition = (definition) => ({
  name: definition?.name,
  enabled: Boolean(definition?.enabled),
  trigger: definition?.trigger,
  steps: definition?.steps,
  createdBy: definition?.createdBy,
});
const workflowEffectKind = step => {
  if (step?.type === 'post') return { effect: 'local', target: 'conversation' };
  if (step?.type === 'agent') return { effect: step.channel ? 'local' : 'ai', target: step.channel ? 'conversation' : 'agent' };
  if (step?.type === 'connection') return { effect: 'external', target: 'connection' };
  if (step?.type === 'add_row' || step?.type === 'update_row') return { effect: 'local', target: 'table' };
  if (step?.type === 'approval') return { effect: 'local', target: 'approval' };
  if (step?.type === 'followup') return { effect: 'local', target: 'followup' };
  if (step?.type === 'code') return { effect: 'local', target: 'program' };
  return { effect: 'none', target: 'workflow' };
};
const workflowEffectReceipt = (step, entry) => {
  const kind = workflowEffectKind(step);
  const outcome = entry?.outcome === 'unknown' ? 'unknown'
    : entry?.status === 'ok' || entry?.status === 'done' ? 'completed'
      : entry?.status === 'waiting' || entry?.status === 'pending' ? 'pending'
        : entry?.status === 'skipped' ? 'skipped' : 'failed';
  return { operation: step?.type || 'unknown', ...kind, outcome };
};
const publicWorkflowEffectReceipt = receipt => {
  if (!receipt || typeof receipt !== 'object') return null;
  const operations = ['post','agent','connection','add_row','update_row','approval','followup','code'];
  const effects = ['none','local','external','ai'];
  const targets = ['workflow','conversation','agent','connection','table','approval','followup','program'];
  const outcomes = ['completed','pending','failed','unknown','skipped'];
  if (!operations.includes(receipt.operation) || !effects.includes(receipt.effect)
    || !targets.includes(receipt.target) || !outcomes.includes(receipt.outcome)) return null;
  return { operation: receipt.operation, effect: receipt.effect, target: receipt.target, outcome: receipt.outcome };
};
const matchingRevision = (snapshot, startedAt, revisions) => {
  if (!snapshot || !Array.isArray(revisions)) return null;
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return null;
  const candidate = canonicalJson(comparableDefinition(snapshot));
  for (const revision of revisions) {
    const recorded = Date.parse(revision.recorded_at);
    if (!Number.isFinite(recorded) || recorded > started) continue;
    try {
      if (canonicalJson(comparableDefinition(JSON.parse(revision.definition))) === candidate) return revision.revision;
    } catch { /* An invalid historical definition cannot establish provenance. */ }
  }
  return null;
};
const publicRun = (r, revisions) => {
  if (!r) return r;
  let snapshot = null;
  const definitionSnapshotAvailable = typeof r.definition_snapshot === 'string';
  if (definitionSnapshotAvailable) {
    try { snapshot = JSON.parse(r.definition_snapshot); } catch { /* Keep malformed legacy snapshots explicitly unverified. */ }
  }
  return {
  id: r.id, workflowId: r.workflow_id, definitionRevision: matchingRevision(snapshot, r.started_at, revisions), definitionSnapshotAvailable, trigger: r.trigger, status: r.status,
  credentialSource: ['deployment','workspace','none','unresolved'].includes(r.credential_source) ? r.credential_source : 'unknown',
  input: parse(r.input, null), log: parse(r.log, []).map(entry => {
    if (!entry || typeof entry !== 'object') return entry;
    const authorization = publicWorkflowAuthorizationEvents(entry.authorization);
    const externalWrites=Array.isArray(entry.externalWrites)?entry.externalWrites.filter(item=>item&&typeof item.appId==='string'&&typeof item.name==='string'&&typeof item.method==='string'&&typeof item.operationId==='string'&&['sent','unknown','not_sent'].includes(item.status)).map(({appId,name,method,operationId,status})=>({appId,name,method,operationId,status})):[];
    const externalWriteReconciliations=Array.isArray(entry.externalWriteReconciliations)?entry.externalWriteReconciliations.filter(item=>item&&typeof item.appId==='string'&&typeof item.name==='string'&&typeof item.method==='string'&&typeof item.operationId==='string'&&['sent','not_sent'].includes(item.outcome)&&isIsoInstant(item.checkedAt)).map(({appId,name,method,operationId,outcome,checkedAt})=>({appId,name,method,operationId,outcome,checkedAt})):[];
    const { authorization: _discarded, inputPreview: _discardedPreview, effectReceipt: _discardedReceipt, externalWrites: _discardedWrites, externalWriteReconciliations: _discardedWriteChecks, ...safeEntry } = entry;
    const inputPreview = publicWorkflowInputPreview(entry.inputPreview);
    const effectReceipt = publicWorkflowEffectReceipt(entry.effectReceipt);
    return { ...safeEntry, ...(inputPreview ? { inputPreview } : {}), ...(authorization.length ? { authorization } : {}), ...(effectReceipt ? { effectReceipt } : {}), ...(externalWrites.length?{externalWrites}:{}), ...(externalWriteReconciliations.length?{externalWriteReconciliations}:{}) };
  }), nextStep: r.next_step, cardId: r.card_id,
  startedBy: r.started_by, startedAt: r.started_at, finishedAt: r.finished_at,
  };
};

/// Who an approval goes to: a login is global, so it names someone only
/// while they belong to this workspace. Anyone else would be sent its title
/// and summary, and the run would wait on a decision they cannot reach.
async function approverIn(db, orgId, login) {
  const user = await getUserByLogin(db, login);
  return user && (await isMember(db, orgId, user.github_id)) ? user : null;
}

async function saveWorkflowApprovalCard(db, orgId, card, { runId, ownerId }) {
  const at = now();
  const authority = workflowEffectAuthority({ org: '?1', runId: '?11', ownerId: '?12', recipientLogin: '?13' });
  const result = await db.prepare(`INSERT INTO cards (org_id,card_id,recipient_user_id,sender_user_id,created_at,data,status,priority,decided_at,updated_at)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10 WHERE ${authority}
    ON CONFLICT(org_id,card_id) DO UPDATE SET recipient_user_id=excluded.recipient_user_id,
      sender_user_id=excluded.sender_user_id,data=excluded.data,status=excluded.status,priority=excluded.priority,
      decided_at=excluded.decided_at,updated_at=excluded.updated_at`)
    .bind(orgId,card.id,card.recipientUserID,card.senderUserID || null,card.createdAt,JSON.stringify(card),card.status || null,
      card.priority || null,card.decision?.decidedAt || null,at,runId,String(ownerId),card.recipientUserID).run();
  return Boolean(result.meta?.changes);
}

/// An approval written to a fixed login is checked when it is saved; one
/// written as a {{placeholder}} can only be checked when it runs.
export async function unknownApprover(db, orgId, steps) {
  for (const step of steps) {
    if (step.type !== "approval" || step.to.includes("{{")) continue;
    if (!(await approverIn(db, orgId, step.to))) return { error: `Nobody by that name here: @${step.to}` };
  }
  return null;
}

async function connectionStepsAvailable(db, orgId, steps, ownerId) {
  if (steps.some(step => step.type === 'connection') && await getMode(db, orgId).catch(() => null) !== 'harness') {
    return { error: 'Workflow Connection steps are available only in Harness mode.' };
  }
  const offeredTools = await remoteMcpTools(db, orgId, { workflowWritable: true }).catch(() => []);
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    if (step.type !== 'connection') continue;
    if (step.source === 'remote_mcp') {
      const tool = offeredTools.find(item => item?._remote?.serverId === step.serverId && item?._remote?.toolName === step.toolName);
      if (tool?._remote?.requiresApproval && steps[index - 1]?.type !== 'approval') return { error: 'A write-capable Remote MCP tool must immediately follow an approval step.' };
      if (!tool || !validRemoteMcpArguments(tool.inputSchema, step.args)) return { error: 'Choose an enabled Remote MCP tool and valid arguments.' };
      if (step.agentId && !await mayUseAgentRemoteMcp({ DB: db }, { orgId, agentId: step.agentId,
        session: { github_id: String(ownerId) }, serverId: step.serverId, toolName: step.toolName,
        connectionOwnerId: step.connectionOwnerId || null })) {
        return { error: 'Choose an Agent with a current exact grant for this Remote MCP tool.' };
      }
      if (!step.agentId) {
        const server = await db.prepare('SELECT auth_mode FROM hx_remote_mcp_servers WHERE org_id=?1 AND id=?2').bind(orgId, step.serverId).first();
        if (!server || server.auth_mode !== 'headers' || step.connectionOwnerId) return { error: 'Agentless Workflow tools currently require a workspace-approved server with header credentials.' };
      }
      continue;
    }
    const agent = await db.prepare("SELECT * FROM custom_agents WHERE org_id=?1 AND id=?2 AND deleted_at IS NULL").bind(orgId, step.agentId).first();
    if (!agent || !(await mayRunAgent(db, orgId, agent, ownerId))
      || !(await hasAgentSourceGrant(db, { orgId, agentId: step.agentId, githubId: ownerId, source: step.source }))) {
      return { error: 'Choose an Agent with an active grant for this connection.' };
    }
  }
  return null;
}

async function workflowConnectionPrincipal(env, { orgId, agentId, source, ownerId, actorId }) {
  const db = env.DB;
  if (await getMode(db, orgId).catch(() => null) !== 'harness') return null;
  const agent = await db.prepare("SELECT * FROM custom_agents WHERE org_id=?1 AND id=?2 AND deleted_at IS NULL").bind(orgId, agentId).first();
  if (!agent || !(await mayRunAgent(db, orgId, agent, ownerId))
    || !(await hasAgentSourceGrant(db, { orgId, agentId, githubId: ownerId, source }))) return null;
  const ownerUser = await getUserByGithubId(db, String(ownerId)).catch(() => null);
  if (!ownerUser) return null;
  const actor = await getUserByGithubId(db, String(actorId)).catch(() => null);
  if (!actor || !(await mayRunAgent(db, orgId, agent, actorId))) return null;
  const credentialSource = await agentSourceCredential(env, { orgId, agentId, session: { github_id: String(actor.github_id) }, source });
  if (!credentialSource) return null;
  return { agent, actor, credentialSource };
}

async function unavailableProgramNode(db,orgId,steps) {
  const step=steps.find(step=>step.type==='code');
  if(!step)return null;
  const node=await db.prepare(`SELECT 1 FROM hx_gateways g JOIN memberships m ON m.org_id=g.org_id AND m.user_github_id=g.created_by
    WHERE g.org_id=?1 AND g.id=?2 AND g.revoked_at IS NULL AND LOWER(TRIM(m.role)) IN ('owner','admin')`).bind(orgId,step.gatewayId).first();
  return node?null:{error:'Choose an available execution node in this workspace.'};
}

async function readableWorkflowSource(db, orgId, workflowId, viewerId) {
  if (!workflowId) return null;
  const source = await db.prepare('SELECT channel FROM hx_workflow_sources WHERE org_id=?1 AND workflow_id=?2').bind(orgId, workflowId).first();
  return source && !await mayUseConversation(db, orgId, viewerId, source.channel) ? false : source;
}

export async function mayViewWorkflow(db, orgId, workflow, viewerId) {
  if (!workflow || await readableWorkflowSource(db, orgId, workflow.id, viewerId) === false) return false;
  return mayViewWorkflowResources(db, orgId, workflow, viewerId);
}

async function mayViewWorkflowResources(db, orgId, workflow, viewerId) {
  if (workflow.trigger?.tableId && !(await mayUseTable(db, orgId, workflow.trigger.tableId, viewerId))) return false;
  if (workflow.trigger?.type === 'app_record_change' && !(await mayUseApp(db, orgId, workflow.trigger.appId, viewerId))) return false;
  for (const step of workflow.steps || []) {
    if (step.tableId && !(await mayUseTable(db, orgId, step.tableId, viewerId))) return false;
    if (step.type==='code' && (!(await validProgramTableSource(db,orgId,step,viewerId))||!(await validProgramAgentSources(db,orgId,step,viewerId))||(await bindProgramConnectionSources(db,orgId,step,viewerId)).error)) return false;
    if (step.channel && !(await mayUseConversation(db, orgId, viewerId, step.channel))) return false;
    if (step.agentId) {
      const agent = await db.prepare("SELECT * FROM custom_agents WHERE org_id = ?1 AND id = ?2 AND deleted_at IS NULL").bind(orgId, step.agentId).first();
      if (!agent || !(await mayRunAgent(db, orgId, agent, viewerId))) return false;
      if (step.type === 'connection' && !await hasAgentSourceGrant(db, { orgId, agentId: agent.id, githubId: viewerId, source: step.source })) return false;
    }
  }
  return true;
}

export async function getWorkflow(db, orgId, id, opts = {}) {
  const wf = publicWorkflow(await sealLegacyHookSecret(db, await db.prepare("SELECT * FROM hx_workflows WHERE id = ?1 AND org_id = ?2").bind(id, orgId).first()));
  if(!wf || (opts.viewerId && !(await mayViewWorkflow(db, orgId, wf, opts.viewerId))))return null;
  const safety=await readWorkflowSafety(db,orgId,id);
  return {...wf,safety:safety?{...safety,budget:await workflowBudgetStatus(db,orgId,id)}:null};
}

export async function listWorkflows(db, orgId, { viewerId } = {}) {
  const { results } = await db.prepare(`SELECT w.*, source.channel AS source_channel FROM hx_workflows w
    LEFT JOIN hx_workflow_sources source ON source.org_id=w.org_id AND source.workflow_id=w.id
    WHERE w.org_id=?1 ORDER BY w.created_at ASC`).bind(orgId).all();
  const entries = [];
  const roomCandidates = new Map();
  for (const row of results || []) {
    const wf = publicWorkflow(await sealLegacyHookSecret(db, row));
    const channel = viewerId && workflowListPostRoom(wf, row.source_channel);
    if (channel) {
      roomCandidates.set(wf.id, channel);
      entries.push({ wf, row });
      continue;
    }
    const source = viewerId ? await readableWorkflowSource(db, orgId, wf.id, viewerId) : null;
    if (source !== false && (!viewerId || await mayViewWorkflowResources(db, orgId, wf, viewerId))) {
      entries.push({ wf, sourceChannel: source?.channel });
    }
  }
  if (!entries.length) return [];

  const { results: safetyRows } = await db.prepare(`SELECT workflow_id,${workflowSafetyColumns}
    FROM hx_workflow_safety WHERE org_id=?1 AND workflow_id IN (SELECT value FROM json_each(?2))`)
    .bind(orgId, JSON.stringify(entries.map(({ wf }) => wf.id))).all();
  const safetyById = new Map(safetyRows.map(({ workflow_id, ...safety }) => [workflow_id, safety]));

  // Recheck membership for every entry after the per-workflow checks. When
  // there are Room candidates, read membership, Room access and sources in
  // the same statement so a demotion cannot leave fallback entries visible.
  const rooms = new Map();
  let viewerRole;
  if (roomCandidates.size) {
    const { success, results: readable } = await db.prepare(`WITH candidates AS (
        SELECT key AS workflow_id,value AS channel FROM json_each(?3)
      ), readable_rooms AS MATERIALIZED (
        SELECT candidate.channel FROM (SELECT DISTINCT channel FROM candidates) candidate
        WHERE ${conversationWriteAuthority('?1', 'candidate.channel', '?2')}
          AND NOT EXISTS(SELECT 1 FROM hx_room_access room
            WHERE room.org_id=?1 AND room.channel=candidate.channel AND room.deleted_at IS NOT NULL)
      ), readable_workflows AS (
        SELECT w.id,w.trigger,w.steps,source.channel AS sourceChannel
        FROM candidates candidate
        JOIN readable_rooms room ON room.channel=candidate.channel
        JOIN hx_workflows w ON w.org_id=?1 AND w.id=candidate.workflow_id
        LEFT JOIN hx_workflow_sources source ON source.org_id=w.org_id AND source.workflow_id=w.id
        WHERE source.workflow_id IS NULL OR source.channel=candidate.channel
      )
      SELECT member.role AS viewerRole,w.*
      FROM memberships member LEFT JOIN readable_workflows w ON 1
      WHERE member.org_id=?1 AND member.user_github_id=?2`)
      .bind(orgId, String(viewerId), JSON.stringify(Object.fromEntries(roomCandidates))).all();
    if (success === false || !Array.isArray(readable)) throw new Error('Could not read workflow listing permissions.');
    viewerRole = readable[0]?.viewerRole;
    for (const room of readable) {
      if (room.id != null) rooms.set(room.id, room);
    }
  } else if (viewerId) {
    const member = await db.prepare('SELECT role FROM memberships WHERE org_id=?1 AND user_github_id=?2')
      .bind(orgId, String(viewerId)).first();
    viewerRole = member?.role;
  }
  if (viewerId) {
    const role = typeof viewerRole === 'string' ? viewerRole.trim().toLowerCase() : null;
    if (role === 'guest' || !ROLE_RANK.has(role)) return [];
  }

  const visible = [];
  for (const { wf, row, sourceChannel } of entries) {
    const room = rooms.get(wf.id);
    if (row && (!room || row.trigger !== room.trigger || row.steps !== room.steps)) continue;
    const channel = row ? room.sourceChannel : sourceChannel;
    visible.push({ ...wf, ...(channel != null ? { sourceChannel: channel } : {}), safety: safetyById.get(wf.id) ?? null });
  }
  return visible;
}

// Only stored business rooms can use the SQL access check here. Workflows
// with other resource dependencies still use their normal visibility checks.
function workflowListPostRoom(workflow, sourceChannel) {
  if (!['manual', 'schedule'].includes(workflow.trigger?.type) || workflow.trigger.tableId) return null;
  if (!Array.isArray(workflow.steps)) return null;
  const channel = workflow.steps[0]?.channel;
  if (typeof channel !== 'string' || !channel.startsWith('b:') || businessSlug(channel.slice(2)) !== channel.slice(2)) return null;
  if (sourceChannel !== null && sourceChannel !== channel) return null;
  return workflow.steps.every(step => step?.type === 'post' && step.channel === channel && !step.tableId && !step.agentId) ? channel : null;
}

function workflowRemoteMcpGrantStatements(db, orgId, workflowId, steps, grantedBy, at, { removeUnused = false, requireUpdatedAt = null } = {}) {
  const declarations = workflowRemoteMcpStepDeclarations(steps);
  const statements = [];
  // INSERT OR IGNORE preserves the generation for unchanged grants.
  for (const item of declarations) statements.push(requireUpdatedAt
    ? db.prepare(`INSERT OR IGNORE INTO hx_workflow_remote_mcp_tool_grants
      (org_id,workflow_id,server_id,tool_name,granted_by,generation,created_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE EXISTS(SELECT 1 FROM hx_workflows w WHERE w.org_id=?1 AND w.id=?2 AND w.updated_at=?8)`)
      .bind(orgId, workflowId, item.serverId, item.toolName, String(grantedBy), crypto.randomUUID(), at, requireUpdatedAt)
    : db.prepare(`INSERT OR IGNORE INTO hx_workflow_remote_mcp_tool_grants
      (org_id,workflow_id,server_id,tool_name,granted_by,generation,created_at)
      VALUES(?1,?2,?3,?4,?5,?6,?7)`).bind(orgId, workflowId, item.serverId, item.toolName, String(grantedBy), crypto.randomUUID(), at));
  if (!removeUnused || !declarations.length) {
    if (removeUnused && !declarations.length) statements.push(db.prepare(`DELETE FROM hx_workflow_remote_mcp_tool_grants WHERE org_id=?1 AND workflow_id=?2
      ${requireUpdatedAt ? 'AND EXISTS(SELECT 1 FROM hx_workflows w WHERE w.org_id=?1 AND w.id=?2 AND w.updated_at=?3)' : ''}`)
      .bind(...(requireUpdatedAt ? [orgId, workflowId, requireUpdatedAt] : [orgId, workflowId])));
    return statements;
  }
  statements.push(db.prepare(`DELETE FROM hx_workflow_remote_mcp_tool_grants WHERE org_id=?1 AND workflow_id=?2
    ${requireUpdatedAt ? `AND EXISTS(SELECT 1 FROM hx_workflows w WHERE w.org_id=?1 AND w.id=?2 AND w.updated_at=?${declarations.length * 2 + 3})` : ''}
    AND NOT (${declarations.map((_, index) => `(server_id=?${index * 2 + 3} AND tool_name=?${index * 2 + 4})`).join(' OR ')})`)
    .bind(orgId, workflowId, ...declarations.flatMap(item => [item.serverId, item.toolName]), ...(requireUpdatedAt ? [requireUpdatedAt] : [])));
  return statements;
}

export async function createWorkflow(db, orgId, input, by, {commitGuard, source, announcementLocale} = {}) {
  const name = String(input?.name || "").trim().slice(0, 80);
  if (!name) return { error: "Give the workflow a name." };
  const t = normalizeTrigger(input?.trigger);
  if (t.error) return t;
  const s = normalizeSteps(input?.steps);
  if (s.error) return s;
  const unavailableConnection = await connectionStepsAvailable(db, orgId, s.steps, by);
  if (unavailableConnection) return unavailableConnection;
  const nobody = await unknownApprover(db, orgId, s.steps);
  if (nobody) return nobody;
  const unavailable=await unavailableProgramNode(db,orgId,s.steps);
  if(unavailable)return unavailable;
  const programSource=s.steps.find(step=>step.type==='code');
  if(programSource&&!await validProgramTableSource(db,orgId,programSource,by))return {error:'Choose an App/Table source you can access.'};
  if(programSource&&!await validProgramAgentSources(db,orgId,programSource,by))return {error:'Choose Agents you can access for this TypeScript program.'};
  if(programSource){const connections=await bindProgramConnectionSources(db,orgId,programSource,by);if(connections.error)return {error:connections.error};if(connections.sources.length)programSource.sourceConnections=connections.sources;}
  if (t.trigger.type === "row" && !(await getTable(db, orgId, t.trigger.tableId))) return { error: "No such table." };
  if (t.trigger.type === 'app_record_change' && (!(await validAppRecordTrigger(db, orgId, t.trigger)) || !(await mayUseApp(db, orgId, t.trigger.appId, by)))) return { error: "Choose an app and entity you can access." };
  const n = await db.prepare("SELECT COUNT(*) AS n FROM hx_workflows WHERE org_id = ?1").bind(orgId).first();
  if (Number(n?.n || 0) >= MAX_WORKFLOWS) return { error: "This workspace has as many workflows as it can hold." };
  const id = newId("wf");
  const at = now();
  const hook = t.trigger.type === "webhook" ? await mintHookSecret() : null;
  const next = t.trigger.type === "schedule" && input?.enabled !== false ? nextRunAt(t.trigger) : null;
  const insert = db
    .prepare(`INSERT INTO hx_workflows (id, org_id, name, enabled, trigger, steps, hook_secret, webhook_signature_required, next_run_at, created_by, created_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)`)
    .bind(id, orgId, name, input?.enabled === false ? 0 : 1, JSON.stringify(t.trigger), JSON.stringify(s.steps), hook?.stored ?? null, t.trigger.type === 'webhook' ? 1 : 0, next, String(by), at);
  const statements = [...(commitGuard ? [commitGuard(id)] : []), insert];
  statements.push(...workflowRemoteMcpGrantStatements(db, orgId, id, s.steps, by, at, { requireUpdatedAt: at }));
  if(source) statements.push(db.prepare(`INSERT INTO hx_workflow_sources(org_id,workflow_id,channel,thread_id,created_by)
    VALUES(?1,?2,?3,(SELECT id FROM channel_messages WHERE org_id=?1 AND id=?4 AND channel=?3 AND parent_id IS NULL AND deleted_at IS NULL AND body=?6 AND EXISTS(SELECT 1 FROM memberships WHERE org_id=?1 AND user_github_id=?5 AND LOWER(TRIM(COALESCE(role,'guest')))!='guest')),?5)`)
    .bind(orgId,id,source.channel,source.threadId,String(by),source.body));
  const announcementId=source&&announcementLocale!==undefined?`workflow-created-${id}`:null;
  if(announcementId){
    const label=name.replace(/[\\\[\]()*`]/g,'\\$&');
    const link=`[${label}](#/workflows/${encodeURIComponent(id)}/${encodeURIComponent(orgId)})`;
    const body=String(announcementLocale).startsWith('ja')
      ? input?.enabled ? `${link} を作成して有効にしました。初回の自動実行はスケジュールまたはイベントを待ちます。` : `${link} を作成しました。\n自動実行は停止中です。内容を確認してから有効にしてください。`
      : input?.enabled ? `Created and enabled ${link}. It will wait for its schedule or trigger; no run was started now.` : `Created ${link}.\nAutomatic triggers are paused. Review the workflow before enabling it.`;
    statements.push(db.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at,parent_id) VALUES(?,?,?,NULL,'ai',?,?,?)")
      .bind(announcementId,orgId,source.channel,body,at,source.threadId));
  }
  await db.batch(statements);
  return { workflow: { ...await getWorkflow(db, orgId, id), ...(hook ? { hookSecret: hook.secret } : {}) },...(announcementId?{announcementId}:{}) };
}

export async function updateWorkflow(db, orgId, id, input, changedBy = null) {
  const wf = await getWorkflow(db, orgId, id);
  if (!wf) return { error: "No such workflow.", status: 404 };
  if (wf.archivedAt) return { error: 'Restore this archived workflow before editing it.', status: 409 };
  if (input.expectedUpdatedAt !== undefined && (typeof input.expectedUpdatedAt !== 'string' || input.expectedUpdatedAt !== wf.updatedAt)) return { error: 'The workflow changed. Reload it before saving your changes.', status: 409 };
  const name = input.name !== undefined ? String(input.name).trim().slice(0, 80) || wf.name : wf.name;
  let trigger = wf.trigger;
  if (input.trigger !== undefined) {
    const t = normalizeTrigger(input.trigger);
    if (t.error) return t;
    trigger = t.trigger;
    if (trigger.type === 'app_record_change' && (!(await validAppRecordTrigger(db, orgId, trigger)) || !(await mayUseApp(db, orgId, trigger.appId, wf.createdBy)) || (changedBy !== null && !(await mayUseApp(db, orgId, trigger.appId, changedBy))))) return { error: "Choose an app and entity you can access." };
  }
  let steps = wf.steps;
  if (input.steps !== undefined) {
    const s = normalizeSteps(input.steps);
    if (s.error) return s;
    const nobody = await unknownApprover(db, orgId, s.steps);
    if (nobody) return nobody;
    const unavailable=await unavailableProgramNode(db,orgId,s.steps);
    if(unavailable)return unavailable;
    const programSource=s.steps.find(step=>step.type==='code');
    if(programSource&&(!await validProgramTableSource(db,orgId,programSource,wf.createdBy)||(changedBy!==null&&!await validProgramTableSource(db,orgId,programSource,changedBy))))return {error:'Choose an App/Table source you can access.'};
    if(programSource&&(!await validProgramAgentSources(db,orgId,programSource,wf.createdBy)||(changedBy!==null&&!await validProgramAgentSources(db,orgId,programSource,changedBy))))return {error:'Choose Agents you can access for this TypeScript program.'};
    if(programSource){const connections=await bindProgramConnectionSources(db,orgId,programSource,wf.createdBy);if(connections.error)return {error:connections.error};if(changedBy!==null&&(await bindProgramConnectionSources(db,orgId,{...programSource,sourceConnections:connections.sources},changedBy)).error)return {error:'Choose App connections you can access.'};if(connections.sources.length)programSource.sourceConnections=connections.sources;}
    const unavailableConnection=await connectionStepsAvailable(db,orgId,s.steps,wf.createdBy);
    if(unavailableConnection)return unavailableConnection;
    steps = s.steps;
  }
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : wf.enabled;
  const next = trigger.type === "schedule" && enabled ? nextRunAt(trigger) : null;
  // Change the credential with the trigger in one write. Leaving webhook mode
  // revokes its URL; returning creates a new one instead of reviving old senders.
  const hookCandidate = trigger.type === "webhook" ? await mintHookSecret() : null;
  // The write is fenced on updated_at, so the stored trigger is wf.trigger and
  // the candidate is used exactly when the trigger becomes a webhook.
  const mintsHook = trigger.type === "webhook" && wf.trigger.type !== "webhook";
  const updatedAt = new Date(Math.max(Date.now(), (Date.parse(wf.updatedAt) || 0) + 1)).toISOString();
  const grantStatements = workflowRemoteMcpGrantStatements(db, orgId, id, steps, changedBy ?? wf.createdBy, updatedAt, { removeUnused: true, requireUpdatedAt: updatedAt });
  const [result,revisionResult] = await db.batch([
    db.prepare(`UPDATE hx_workflows SET name = ?1, enabled = ?2, trigger = ?3, steps = ?4,
      next_run_at = CASE WHEN ?2=1 AND enabled=?2 AND trigger=?3 THEN next_run_at ELSE ?5 END, updated_at = ?6,
      hook_secret = CASE WHEN ?9 IS NULL THEN NULL WHEN json_extract(trigger, '$.type') = 'webhook' THEN hook_secret ELSE ?9 END,
      webhook_signature_required = CASE WHEN json_extract(?3,'$.type')='webhook' AND json_extract(trigger,'$.type')!='webhook' THEN 1 ELSE webhook_signature_required END
      WHERE id = ?7 AND org_id = ?8 AND updated_at = ?10`)
    .bind(name, enabled ? 1 : 0, JSON.stringify(trigger), JSON.stringify(steps), next, updatedAt, id, orgId, hookCandidate?.stored ?? null, wf.updatedAt),
    db.prepare('SELECT MAX(revision) AS revision FROM hx_workflow_revisions WHERE org_id=?1 AND workflow_id=?2').bind(orgId,id),
    ...grantStatements,
  ]);
  if (!result.meta?.changes) return { error: 'The workflow changed. Reload it before saving your changes.', status: 409 };
  return { workflow: { ...await getWorkflow(db, orgId, id), ...(mintsHook ? { hookSecret: hookCandidate.secret } : {}) }, revision: Number(revisionResult.results?.[0]?.revision)||null };
}

// Archive is reversible and keeps the definition, revisions, held webhook
// events and run history. It is deliberately separate from turning a trigger
// off or cancelling a run. Active runs must first reach a terminal state (or
// be explicitly cancelled, whose side-effect outcome remains unknown).
export async function setWorkflowArchived(db, orgId, id, { archived, expectedUpdatedAt } = {}) {
  if (typeof archived !== 'boolean' || typeof expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(expectedUpdatedAt))) {
    return { error: 'Reload the workflow before archiving or restoring it.', status: 400 };
  }
  const wf = await getWorkflow(db, orgId, id);
  if (!wf) return { error: 'No such workflow.', status: 404 };
  if (Boolean(wf.archivedAt) === archived) return { error: archived ? 'This workflow is already archived.' : 'This workflow is not archived.', status: 409 };
  const updatedAt = new Date(Math.max(Date.now(), Date.parse(expectedUpdatedAt) + 1)).toISOString();
  let result;
  if (archived) {
    result = await db.prepare(`UPDATE hx_workflows SET archived_at=?1,archived_enabled=enabled,enabled=0,next_run_at=NULL,updated_at=?2
      WHERE org_id=?3 AND id=?4 AND archived_at IS NULL AND updated_at=?5
      AND NOT EXISTS(SELECT 1 FROM hx_workflow_runs r WHERE r.org_id=?3 AND r.workflow_id=?4 AND r.status IN ('running','waiting'))`)
      .bind(updatedAt, updatedAt, orgId, id, expectedUpdatedAt).run();
  } else {
    const nextEnabled = wf.archivedPreviousEnabled == null ? wf.enabled : wf.archivedPreviousEnabled;
    const next = nextEnabled && wf.trigger.type === 'schedule' ? nextRunAt(wf.trigger) : null;
    result = await db.prepare(`UPDATE hx_workflows SET archived_at=NULL,enabled=?1,archived_enabled=NULL,next_run_at=?2,updated_at=?3
      WHERE org_id=?4 AND id=?5 AND archived_at IS NOT NULL AND updated_at=?6
      AND NOT EXISTS(SELECT 1 FROM hx_workflow_runs r WHERE r.org_id=?4 AND r.workflow_id=?5 AND r.status IN ('running','waiting'))`)
      .bind(nextEnabled ? 1 : 0, next, updatedAt, orgId, id, expectedUpdatedAt).run();
  }
  if (!result.meta?.changes) {
    const current = await db.prepare('SELECT archived_at AS archivedAt,updated_at AS updatedAt FROM hx_workflows WHERE org_id=?1 AND id=?2').bind(orgId, id).first();
    if (!current) return { error: 'No such workflow.', status: 404 };
    const active = await db.prepare("SELECT 1 FROM hx_workflow_runs WHERE org_id=?1 AND workflow_id=?2 AND status IN ('running','waiting') LIMIT 1").bind(orgId, id).first();
    if (active) return { error: 'Resolve or cancel the running or approval-waiting run before archiving this workflow.', status: 409 };
    return { error: 'The workflow changed. Reload it before archiving or restoring it.', status: 409 };
  }
  return { workflow: await getWorkflow(db, orgId, id) };
}

export async function changeWorkflowHook(db, orgId, id, input) {
  if (!['rotate', 'revoke'].includes(input?.action)) return { error: 'Choose rotate or revoke.', status: 400 };
  // The observed workflow revision is the compare-and-swap token: it changes
  // with every write that touches the credential, distinguishes successive
  // revoked states, and advances monotonically even within one ms. The secret
  // cannot be read back, so naming it is optional; a caller that still holds
  // it may pass it as an extra check, and null asserts nothing.
  if (input.expectedSecret !== undefined && !(input.expectedSecret === null ||
    (typeof input.expectedSecret === 'string' && /^[0-9a-f]{48}$/.test(input.expectedSecret)))) {
    return { error: 'Reload the workflow before changing its webhook.', status: 400 };
  }
  const observedAt = typeof input.expectedUpdatedAt === 'string' ? Date.parse(input.expectedUpdatedAt) : NaN;
  if (!Number.isFinite(observedAt)) return { error: 'Reload the workflow before changing its webhook.', status: 400 };
  const updatedAt = new Date(Math.max(Date.now(), observedAt + 1)).toISOString();
  const next = input.action === 'rotate' ? await mintHookSecret() : null;
  const expected = typeof input.expectedSecret === 'string' ? input.expectedSecret : null;
  // A named secret matches its digest, legacy or new, or the clear value of a
  // row not yet hashed.
  const result = await db.prepare(`UPDATE hx_workflows SET hook_secret=?1, webhook_signature_required=CASE WHEN ?1 IS NULL THEN webhook_signature_required ELSE 1 END, updated_at=?2
    WHERE org_id=?3 AND id=?4 AND json_extract(trigger,'$.type')='webhook' AND (?5 IS NULL OR hook_secret IN (?5, ?7, ?8)) AND updated_at=?6`)
    .bind(next?.stored ?? null, updatedAt, orgId, id, expected, input.expectedUpdatedAt, expected && await hookDigest(expected), expected && await hookDigest(expected, LEGACY_HOOK_PREFIX)).run();
  if (!result.meta?.changes) return { error: 'The webhook changed. Reload the workflow and try again.', status: 409 };
  return { workflow: { ...await getWorkflow(db, orgId, id), ...(next ? { hookSecret: next.secret } : {}) } };
}

export async function deleteWorkflow(db, orgId, id) {
  // Keep an active run attached to its definition until it reaches a terminal
  // state. The same guard is applied to both statements inside the D1 batch,
  // so a run admitted concurrently with deletion cannot be orphaned.
  const active = `NOT EXISTS(SELECT 1 FROM hx_workflow_runs active
    WHERE active.workflow_id=?1 AND active.org_id=?2 AND active.status IN ('running','waiting'))`;
  const [, history, workflow] = await db.batch([
    // Mark legacy App-record follow-ups before deleting the run logs that
    // provide their only remaining provenance.
    db.prepare(`UPDATE hx_followups SET source_authority_version = -1
      WHERE org_id = ?2 AND COALESCE(source_authority_version, 0) = 0
        AND id IN (
          SELECT json_extract(entry.value, '$.output')
          FROM hx_workflow_runs run
          JOIN hx_workflow_run_definitions definition
            ON definition.org_id = run.org_id AND definition.run_id = run.id
          JOIN json_each(run.log) entry
          WHERE run.org_id = ?2 AND run.workflow_id = ?1
            AND json_extract(definition.definition, '$.trigger.type') = 'app_record_change'
            AND json_extract(entry.value, '$.type') = 'followup'
        ) AND ${active}`).bind(id, orgId),
    db.prepare(`DELETE FROM hx_workflow_runs WHERE workflow_id=?1 AND org_id=?2 AND ${active}`).bind(id, orgId),
    db.prepare(`DELETE FROM hx_workflows WHERE id=?1 AND org_id=?2 AND ${active}`).bind(id, orgId),
  ]);
  if (!history.meta?.changes && !workflow.meta?.changes) {
    const pending = await db.prepare("SELECT 1 FROM hx_workflow_runs WHERE workflow_id=?1 AND org_id=?2 AND status IN ('running','waiting') LIMIT 1").bind(id, orgId).first();
    if (pending) return { error: 'This workflow has a running or approval-waiting run. Let it finish before deleting the workflow.', status: 409 };
  }
  return { deleted: true };
}

async function workflowRevisionRows(db, orgId, workflowId) {
  const { results } = await db.prepare('SELECT revision,definition,recorded_at FROM hx_workflow_revisions WHERE org_id=?1 AND workflow_id=?2 ORDER BY revision DESC')
    .bind(orgId, workflowId).all();
  return results || [];
}

export async function listRuns(db, orgId, workflowId, limit = 50, viewerId) {
  const { results } = await db
    .prepare("SELECT r.*,d.definition AS definition_snapshot FROM hx_workflow_runs r LEFT JOIN hx_workflow_run_definitions d ON d.run_id=r.id AND d.org_id=r.org_id WHERE r.org_id = ?1 AND r.workflow_id = ?2 ORDER BY r.started_at DESC LIMIT ?3")
    .bind(orgId, workflowId, Math.min(Number(limit) || 50, 200))
    .all();
  const revisions = await workflowRevisionRows(db, orgId, workflowId);
  const visible = [];
  for (const row of results || []) {
    const run = viewerId ? await getRun(db, orgId, row.id, { viewerId, revisions }) : publicRun(row, revisions);
    if (run) visible.push(run);
  }
  return visible;
}

const RUN_HISTORY_PAGE_SIZE = 200;
const RUN_HISTORY_STATUSES = new Set(['done','running','waiting','failed','declined','ok','cancelled','interrupted','no_agents','unknown']);
const encodeRunHistoryCursor = run => btoa(JSON.stringify({ startedAt: run.startedAt, id: run.id }))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

function decodeRunHistoryCursor(value) {
  if (value == null || value === '') return { value: null };
  if (typeof value !== 'string' || value.length > 2048) return { error: 'Invalid run-history cursor.' };
  try {
    const json = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
    const cursor = JSON.parse(json);
    if (!cursor || typeof cursor !== 'object' || typeof cursor.id !== 'string' || !cursor.id || cursor.id.length > 200 ||
        typeof cursor.startedAt !== 'string' || !Number.isFinite(Date.parse(cursor.startedAt)) || new Date(cursor.startedAt).toISOString() !== cursor.startedAt) {
      return { error: 'Invalid run-history cursor.' };
    }
    return { value: { id: cursor.id, startedAt: cursor.startedAt } };
  } catch { return { error: 'Invalid run-history cursor.' }; }
}

/**
 * Keyset-paged execution history. Hidden runs are scanned and ACL-checked but
 * never returned or used as the client cursor. The cursor always names the
 * last visible row, so paging cannot expose a private run identifier.
 */
export async function listRunHistoryPage(db, orgId, workflowId, { limit = 50, cursor: rawCursor = null, status = null, viewerId } = {}) {
  const pageSize = Number(limit);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return { error: 'Run-history page size must be between 1 and 100.', status: 400 };
  if (status != null && !RUN_HISTORY_STATUSES.has(status)) return { error: 'Unsupported run-history status filter.', status: 400 };
  const decoded = decodeRunHistoryCursor(rawCursor);
  if (decoded.error) return { error: decoded.error, status: 400 };
  let scanAfter = decoded.value;
  if (scanAfter) {
    const anchor = await getRun(db, orgId, scanAfter.id, { viewerId });
    if (!anchor || anchor.workflowId !== workflowId || anchor.startedAt !== scanAfter.startedAt) {
      return { error: 'Run-history cursor is no longer available. Refresh the history.', status: 409 };
    }
  }

  const revisions = await workflowRevisionRows(db, orgId, workflowId);
  const visible = [];
  let exhausted = false;
  while (visible.length <= pageSize && !exhausted) {
    const clauses = ['r.org_id=?1', 'r.workflow_id=?2'];
    const bindings = [orgId, workflowId];
    if (status != null) { bindings.push(status); clauses.push(`r.status=?${bindings.length}`); }
    if (scanAfter) {
      bindings.push(scanAfter.startedAt, scanAfter.id);
      clauses.push(`(r.started_at < ?${bindings.length - 1} OR (r.started_at = ?${bindings.length - 1} AND r.id < ?${bindings.length}))`);
    }
    bindings.push(RUN_HISTORY_PAGE_SIZE);
    const { results = [] } = await db.prepare(`SELECT r.*,d.definition AS definition_snapshot
      FROM hx_workflow_runs r LEFT JOIN hx_workflow_run_definitions d ON d.run_id=r.id AND d.org_id=r.org_id
      WHERE ${clauses.join(' AND ')} ORDER BY r.started_at DESC,r.id DESC LIMIT ?${bindings.length}`).bind(...bindings).all();
    if (!results.length) { exhausted = true; break; }
    for (const row of results) {
      scanAfter = { startedAt: row.started_at, id: row.id };
      const run = viewerId ? await getRun(db, orgId, row.id, { viewerId, revisions }) : publicRun(row, revisions);
      if (run) visible.push(run);
      if (visible.length > pageSize) break;
    }
    if (visible.length > pageSize) break;
    if (results.length < RUN_HISTORY_PAGE_SIZE) exhausted = true;
  }
  const runs = visible.slice(0, pageSize);
  const hasMore = visible.length > pageSize;
  return { runs, hasMore, nextCursor: hasMore ? encodeRunHistoryCursor(runs[runs.length - 1]) : null };
}


/**
 * Summary for the rolling 168-hour window ending at now (UTC instants).
 * Every candidate is passed through getRun's detail ACL before it can
 * contribute to any aggregate. Workspace administrators receive no bypass.
 */
function createRunAccessCache() {
  return { workflows: new Map(), tables: new Map(), apps: new Map() };
}

async function mayViewRunRecord(db, orgId, run, viewerId, cache = createRunAccessCache()) {
  let definition = null;
  if (typeof run.definition_snapshot === 'string') {
    try { definition = JSON.parse(run.definition_snapshot); } catch { return false; }
  } else {
    definition = await getWorkflow(db, orgId, run.workflow_id);
  }
  if (!definition) return false;
  const definitionKey = JSON.stringify(definition);
  if (!cache.workflows.has(definitionKey)) cache.workflows.set(definitionKey, await mayViewWorkflow(db, orgId, definition, viewerId));
  if (!cache.workflows.get(definitionKey)) return false;

  const input = parse(run.input, null);
  if (input?.tableId) {
    const key = String(input.tableId);
    if (!cache.tables.has(key)) cache.tables.set(key, await mayUseTable(db, orgId, input.tableId, viewerId));
    if (!cache.tables.get(key)) return false;
  }
  const inputAppId = input?.records?.find(record => record?.appId)?.appId;
  if (inputAppId) {
    const key = String(inputAppId);
    if (!cache.apps.has(key)) cache.apps.set(key, await mayUseApp(db, orgId, inputAppId, viewerId));
    if (!cache.apps.get(key)) return false;
  }
  return true;
}

/**
 * Summary for the rolling 168-hour window ending at now (UTC instants).
 * Every candidate is checked against the same per-run detail ACL before it
 * can contribute. Admins receive no bypass for private apps or other sources.
 */
export async function workflowRunSummary(db, orgId, workflowId, viewerId, { nowMs = Date.now(), maxRuns = 5000 } = {}) {
  if (!viewerId) throw new TypeError('A viewer is required to summarize workflow runs.');
  const windowEnd = new Date(nowMs).toISOString();
  const windowStart = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
  const pageSize = 200;
  const revisions = await workflowRevisionRows(db, orgId, workflowId);
  const accessCache = createRunAccessCache();
  const visibleRuns = [];
  let cursor = null;
  let truncated = false;

  // The limit applies to authorized records only. Hidden runs are checked but
  // do not affect any aggregate or the partial-summary indicator.
  while (true) {
    const cursorClause = cursor ? " AND (r.started_at < ?5 OR (r.started_at = ?5 AND r.id < ?6))" : "";
    const bindings = cursor
      ? [orgId, workflowId, windowStart, windowEnd, cursor.startedAt, cursor.id, pageSize]
      : [orgId, workflowId, windowStart, windowEnd, pageSize];
    const limitParameter = cursor ? "?7" : "?5";
    const { results = [] } = await db.prepare(`SELECT r.*,d.definition AS definition_snapshot
      FROM hx_workflow_runs r LEFT JOIN hx_workflow_run_definitions d
        ON d.run_id=r.id AND d.org_id=r.org_id
      WHERE r.org_id=?1 AND r.workflow_id=?2 AND r.started_at>=?3 AND r.started_at<=?4${cursorClause}
      ORDER BY r.started_at DESC,r.id DESC LIMIT ${limitParameter}`).bind(...bindings).all();
    if (!results.length) break;

    for (const row of results) {
      const run = publicRun(row, revisions);
      if (!(await mayViewRunRecord(db, orgId, row, viewerId, accessCache))) continue;
      if (visibleRuns.length === maxRuns) {
        truncated = true;
        break;
      }
      visibleRuns.push(run);
    }
    if (truncated || results.length < pageSize) break;
    const last = results[results.length - 1];
    cursor = { startedAt: last.started_at, id: last.id };
  }

  const durations = visibleRuns
    .filter(run => ['done', 'failed', 'declined', 'cancelled'].includes(run.status) && run.finishedAt)
    .map(run => Date.parse(run.finishedAt) - Date.parse(run.startedAt))
    .filter(value => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  const middle = Math.floor(durations.length / 2);
  const typicalDurationMs = durations.length
    ? durations.length % 2 ? durations[middle] : Math.round((durations[middle - 1] + durations[middle]) / 2)
    : null;

  const usageByRun = new Map();
  for (let offset = 0; offset < visibleRuns.length; offset += 80) {
    const ids = visibleRuns.slice(offset, offset + 80).map(run => run.id);
    if (!ids.length) continue;
    const placeholders = ids.map((_, index) => `?${index + 2}`).join(',');
    const { results = [] } = await db.prepare(`SELECT run_id AS runId,COUNT(*) AS calls,
      COALESCE(SUM(input_tokens),0) AS inputTokens,COALESCE(SUM(output_tokens),0) AS outputTokens,
      SUM(CASE WHEN input_tokens IS NULL OR output_tokens IS NULL THEN 1 ELSE 0 END) AS unknownCalls,
      COALESCE(SUM(estimated_micros),0) AS estimatedMicros,
      SUM(CASE WHEN estimated_micros IS NULL THEN 1 ELSE 0 END) AS unpricedCalls
      FROM hx_workflow_usage WHERE org_id=?1 AND run_id IN (${placeholders}) GROUP BY run_id`).bind(orgId, ...ids).all();
    for (const row of results) usageByRun.set(row.runId, row);
  }
  const usage = [...usageByRun.values()].reduce((total, value) => ({
    trackedRuns: total.trackedRuns + 1,
    calls: total.calls + value.calls,
    inputTokens: total.inputTokens + value.inputTokens,
    outputTokens: total.outputTokens + value.outputTokens,
    unknownCalls: total.unknownCalls + value.unknownCalls,
    unpricedCalls: total.unpricedCalls + value.unpricedCalls,
    estimatedMicros: total.estimatedMicros + value.estimatedMicros,
  }), { trackedRuns: 0, calls: 0, inputTokens: 0, outputTokens: 0, unknownCalls: 0, unpricedCalls: 0, estimatedMicros: 0 });

  return {
    windowStart, windowEnd, timezone: 'UTC', windowHours: 168,
    runCount: visibleRuns.length,
    failedCount: visibleRuns.filter(run => run.status === 'failed').length,
    completedDurationCount: durations.length, typicalDurationMs,
    usage, truncated,
  };
}

export async function getRun(db, orgId, runId, { viewerId, revisions } = {}) {
  const row = await db.prepare("SELECT r.*,d.definition AS definition_snapshot FROM hx_workflow_runs r LEFT JOIN hx_workflow_run_definitions d ON d.run_id=r.id AND d.org_id=r.org_id WHERE r.id = ?1 AND r.org_id = ?2").bind(runId, orgId).first();
  const run = row ? publicRun(row, revisions || await workflowRevisionRows(db, orgId, row.workflow_id)) : null;
  if (run && viewerId && !(await mayViewRunRecord(db, orgId, row, viewerId))) return null;
  if(run)run.usage=await workflowRunUsage(db,orgId,runId);
  return run;
}

// Reconcile a run whose execution stopped updating. Never replay its current
// step: ordinary workflow effects do not all have provider idempotency keys.
export async function recoverStalledRun(db, { orgId, workflowId, runId, expectedStartedAt, actorId, at = Date.now() }) {
  const staleBefore = new Date(at - 30 * 60 * 1000).toISOString();
  const row = await db.prepare(`SELECT id,started_at,log,next_step FROM hx_workflow_runs
    WHERE org_id=?1 AND workflow_id=?2 AND id=?3 AND status='running' AND started_at=?4 AND started_at<=?5`)
    .bind(orgId, workflowId, runId, expectedStartedAt, staleBefore).first();
  if (!row) return { error: 'This run is not stale anymore. Refresh its history before trying again.', status: 409 };
  const liveLease = await db.prepare(`SELECT 1 AS active FROM hx_workflow_node_checkpoints
    WHERE org_id=?1 AND run_id=?2 AND status='running' AND lease_until>?3 LIMIT 1`)
    .bind(orgId, runId, at).first();
  if (liveLease) return { error: 'A workflow step still has an active execution lease. Wait for it to expire before reconciling this run.', status: 409 };
  const log = parse(row.log, []);
  const step = Number(row.next_step) || 0;
  log[step] = {
    step: step + 1,
    type: log[step]?.type || 'unknown',
    at: new Date(at).toISOString(),
    status: 'interrupted',
    outcome: 'unknown',
    actorId: String(actorId),
    error: 'This run stopped responding. Its effects may have completed; the step was not replayed.',
  };
  const settled = await db.batch([db.prepare(`UPDATE hx_workflow_runs SET status='failed',log=?1,next_step=?2,finished_at=?3
    WHERE org_id=?4 AND workflow_id=?5 AND id=?6 AND status='running' AND started_at=?7 AND log=?8 AND next_step=?9
      AND NOT EXISTS(SELECT 1 FROM hx_workflow_node_checkpoints c WHERE c.org_id=?4 AND c.run_id=?6 AND c.status='running' AND c.lease_until>?10)`)
    .bind(JSON.stringify(log), step + 1, new Date(at).toISOString(), orgId, workflowId, runId,
      expectedStartedAt, row.log, row.next_step, at),
    ...workflowSettlementStatements(db, orgId, runId)]);
  if (!settled[0].meta?.changes) return { error: 'This run changed while it was being reconciled. Refresh its history.', status: 409 };
  return { run: await getRun(db, orgId, runId) };
}

// Record a maker's provider-side check for one uncertain external request.
// This adds an auditable note to history; it never dispatches or retries the request.
export async function reconcileWorkflowExternalWrite(db, { orgId, workflowId, runId, expectedStartedAt, operationId, outcome, actorId, at = Date.now() }) {
  if (typeof expectedStartedAt !== 'string' || !expectedStartedAt || typeof operationId !== 'string'
    || !/^[a-zA-Z0-9_-]{1,32}$/.test(operationId) || !['sent', 'not_sent'].includes(outcome)
    || typeof actorId !== 'string' || !actorId || !Number.isSafeInteger(at) || at < 0) {
    return { error: 'Confirm a provider-side check for a specific external request.', status: 400 };
  }
  const row = await db.prepare(`SELECT status,started_at,log FROM hx_workflow_runs
    WHERE org_id=?1 AND workflow_id=?2 AND id=?3`).bind(orgId, workflowId, runId).first();
  if (!row) return { error: 'No such workflow run.', status: 404 };
  if (row.status !== 'failed' || row.started_at !== expectedStartedAt) return { error: 'This run changed. Refresh its history before reconciling the external request.', status: 409 };
  let log;
  try { log = JSON.parse(row.log || '[]'); } catch { return { error: 'This run history cannot be reconciled safely.', status: 409 }; }
  if (!Array.isArray(log)) return { error: 'This run history cannot be reconciled safely.', status: 409 };
  const entry = log.find(item => item && typeof item === 'object' && Array.isArray(item.externalWrites)
    && item.externalWrites.some(write => write?.operationId === operationId && write.status === 'unknown'));
  if (!entry) return { error: 'No unresolved external request with that operation ID exists in this run.', status: 409 };
  const reconciliations = Array.isArray(entry.externalWriteReconciliations) ? entry.externalWriteReconciliations : [];
  if (reconciliations.some(item => item?.operationId === operationId)) return { error: 'This external request already has a provider-side check recorded.', status: 409 };
  const write = entry.externalWrites.find(item => item?.operationId === operationId && item.status === 'unknown');
  entry.externalWriteReconciliations = [...reconciliations, {
    appId: write.appId, name: write.name, method: write.method, operationId,
    outcome, checkedAt: new Date(at).toISOString(), checkedBy: actorId,
  }];
  const updatedLog = JSON.stringify(log);
  const result = await db.prepare(`UPDATE hx_workflow_runs SET log=?1
    WHERE org_id=?2 AND workflow_id=?3 AND id=?4 AND started_at=?5 AND status='failed' AND log=?6`)
    .bind(updatedLog, orgId, workflowId, runId, expectedStartedAt, row.log).run();
  if (!result.meta?.changes) return { error: 'This run changed while its external request was being reconciled. Refresh its history.', status: 409 };
  return { run: await getRun(db, orgId, runId) };
}

// A run waiting on approval blocks every later trigger of its workflow, so it
// must be possible to end it without the approver. Close it and its pending
// card together: the run's status fences a late decision, and the card stops
// being offered. Nothing after the approval step has run, so nothing is
// uncertain.
function closeWaitingRunStatements(db, { orgId, workflowId, runId, startedAt, row, at, entry, cardSummary }) {
  const log = parse(row.log, []);
  const index = Math.max(0, (Number(row.next_step) || 0) - 1);
  log[index] = { ...log[index], step: index + 1, type: log[index]?.type || 'approval', at, ...entry };
  return [
    db.prepare(`UPDATE hx_workflow_runs SET status='cancelled',log=?1,finished_at=?2
      WHERE org_id=?3 AND workflow_id=?4 AND id=?5 AND started_at=?6 AND status='waiting' AND log=?7 AND next_step=?8 AND card_id IS ?9`)
      .bind(JSON.stringify(log), at, orgId, workflowId, runId, startedAt, row.log, row.next_step, row.card_id ?? null),
    db.prepare(`UPDATE cards SET status='rejected',updated_at=?3,data=json_set(data,'$.status','rejected','$.summary',?4)
      WHERE org_id=?1 AND card_id=?2 AND status='pending'
        AND EXISTS(SELECT 1 FROM hx_workflow_runs r WHERE r.org_id=?1 AND r.id=?5 AND r.card_id=?2 AND r.status='cancelled')`)
      .bind(orgId, row.card_id ?? '', at, cardSummary, runId),
    ...workflowSettlementStatements(db, orgId, runId),
  ];
}

// An unanswered approval holds its workflow for at most this long.
export const WORKFLOW_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STALLED_RUN_MS = 30 * 60 * 1000;

// The cron's part. Close approvals nobody can or did answer, then reconcile
// running runs that stopped making progress, so neither blocks the triggers
// that start afterwards. Both settle as recoverStalledRun and cancel do: a
// terminal status, never a replayed step. These sweeps span workspaces; every
// write binds the selected run's own org_id.
export async function settleBlockedWorkflowRuns(db, { at = Date.now() } = {}) {
  const approvalCutoff = new Date(at - WORKFLOW_APPROVAL_TTL_MS).toISOString(), iso = new Date(at).toISOString();
  const { results: waiting = [] } = await db.prepare(`SELECT r.org_id,r.workflow_id,r.id,r.started_at,r.log,r.next_step,r.card_id,
      CASE WHEN c.card_id IS NOT NULL AND c.created_at>?1 THEN 1 ELSE 0 END AS approver_left
    FROM hx_workflow_runs r LEFT JOIN cards c ON c.org_id=r.org_id AND c.card_id=r.card_id
    WHERE r.status='waiting' AND (c.card_id IS NULL OR c.created_at<=?1 OR NOT EXISTS(
      SELECT 1 FROM users u JOIN memberships m ON m.user_github_id=u.github_id
      WHERE m.org_id=r.org_id AND u.login=c.recipient_user_id AND LOWER(TRIM(COALESCE(m.role,'guest')))!='guest'))
    ORDER BY r.started_at LIMIT 50`).bind(approvalCutoff).all();
  let closed = 0;
  for (const row of waiting) {
    const reason = row.approver_left
      ? 'The approver is no longer in this workspace, so the approval was closed. No later step ran.'
      : 'Nobody decided this approval within 7 days, so it was closed. No later step ran.';
    const result = await db.batch(closeWaitingRunStatements(db, { orgId: row.org_id, workflowId: row.workflow_id, runId: row.id,
      startedAt: row.started_at, row, at: iso, entry: { status: 'cancelled', error: reason }, cardSummary: reason })).catch(() => null);
    if (result?.[0].meta?.changes) closed += 1;
  }
  // Progress is read from the log: a run resumed after approval keeps its
  // original start time, but each step it completes is stamped. A step still
  // executing holds a checkpoint lease, and a code step a gateway job.
  const stalledCutoff = new Date(at - STALLED_RUN_MS).toISOString();
  const { results: stalled = [] } = await db.prepare(`SELECT r.org_id,r.workflow_id,r.id,r.started_at FROM hx_workflow_runs r
    WHERE r.status='running' AND r.started_at<=?1
      AND NOT EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(r.log) THEN r.log ELSE '[]' END) e
        WHERE json_extract(e.value,'$.at')>?1 OR json_extract(e.value,'$.startedAt')>?1 OR json_extract(e.value,'$.finishedAt')>?1)
      AND NOT EXISTS(SELECT 1 FROM hx_workflow_node_checkpoints c WHERE c.org_id=r.org_id AND c.run_id=r.id AND c.status='running' AND c.lease_until>?2)
      AND NOT EXISTS(SELECT 1 FROM hx_workflow_activations a JOIN hx_gateway_jobs j ON j.org_id=a.org_id AND j.id=a.job_id
        WHERE a.org_id=r.org_id AND a.run_id=r.id AND j.status IN ('queued','running'))
    ORDER BY r.started_at LIMIT 25`).bind(stalledCutoff, at).all();
  let recovered = 0;
  for (const row of stalled) {
    const result = await recoverStalledRun(db, { orgId: row.org_id, workflowId: row.workflow_id, runId: row.id,
      expectedStartedAt: row.started_at, actorId: 'system', at }).catch(() => null);
    if (result?.run) recovered += 1;
  }
  return { closed, recovered };
}

// A human can stop the remaining steps of a live run. The currently executing
// step may already have caused an external effect; record that uncertainty and
// atomically fence all later steps through the run's status. A run waiting on
// approval can be stopped too.
export async function cancelWorkflowRun(db, { orgId, workflowId, runId, expectedStartedAt, actorId, at = new Date().toISOString() }) {
  if (typeof expectedStartedAt !== 'string' || !Number.isFinite(Date.parse(expectedStartedAt))) {
    return { error: 'Reload the workflow run before cancelling it.', status: 400 };
  }
  const row = await db.prepare(`SELECT r.status,r.card_id,r.started_at,r.log,r.next_step,w.definition
    FROM hx_workflow_runs r JOIN hx_workflow_run_definitions w ON w.run_id=r.id AND w.org_id=r.org_id
    WHERE r.org_id=?1 AND r.workflow_id=?2 AND r.id=?3 AND r.status IN ('running','waiting') AND r.started_at=?4`)
    .bind(orgId, workflowId, runId, expectedStartedAt).first();
  if (!row) return { error: 'This run is no longer running. Refresh the workflow before cancelling it.', status: 409 };
  if (row.status === 'waiting') {
    const message = 'Cancelled while waiting for approval. No later step ran.';
    const result = await db.batch(closeWaitingRunStatements(db, { orgId, workflowId, runId, startedAt: expectedStartedAt, row, at,
      entry: { status: 'cancelled', actorId: String(actorId), error: message }, cardSummary: 'This workflow run was cancelled before a decision was made.' }));
    if (!result[0].meta?.changes) return { error: 'This run changed while it was being cancelled. Refresh the workflow.', status: 409 };
    return { run: await getRun(db, orgId, runId) };
  }
  const definition = parse(row.definition, {});
  const log = parse(row.log, []);
  const stepIndex = Number(row.next_step) || 0;
  const stepType = definition.steps?.[stepIndex]?.type || log[stepIndex]?.type || 'unknown';
  log[stepIndex] = {
    step: stepIndex + 1, type: stepType, at, status: 'cancelled', outcome: 'unknown', actorId: String(actorId),
    error: 'Cancellation stopped later steps. The current step may already have completed an external effect.',
  };
  const result = await db.batch([
    db.prepare(`UPDATE hx_workflow_runs SET status='cancelled',log=?1,finished_at=?2
      WHERE org_id=?3 AND workflow_id=?4 AND id=?5 AND started_at=?6 AND status='running' AND log=?7 AND next_step=?8`)
      .bind(JSON.stringify(log), at, orgId, workflowId, runId, expectedStartedAt, row.log, row.next_step),
    // A workflow-backed code step is also a live gateway job. Fencing the
    // run prevents further authorized node operations, and cancelling the
    // job releases its lease so the node stops polling/executing it promptly.
    db.prepare(`UPDATE hx_gateway_jobs SET status='cancelled',lease_hash=NULL,finished_at=?1
      WHERE org_id=?2 AND status IN ('queued','running')
        AND id IN (SELECT a.job_id FROM hx_workflow_activations a WHERE a.org_id=?2 AND a.run_id=?3)
        AND EXISTS(SELECT 1 FROM hx_workflow_runs r WHERE r.org_id=?2 AND r.id=?3 AND r.workflow_id=?4 AND r.started_at=?5 AND r.status='cancelled')`)
      .bind(Date.parse(at), orgId, runId, workflowId, expectedStartedAt),
    ...workflowSettlementStatements(db, orgId, runId),
  ]);
  if (!result[0].meta?.changes) return { error: 'This run changed while it was being cancelled. Refresh the workflow.', status: 409 };
  return { run: await getRun(db, orgId, runId) };
}

// ── Running ─────────────────────────────────────────────────────────────

/// "{{row.Company}} owes {{row.Amount}}" against what the run knows. A
/// name that is not there reads as nothing, never as the braces.
const templatePattern = () => /\{\{\s*([\p{L}\p{N}_.# -]+?)\s*\}\}/gu;
function resolveTemplatePath(scope, path) {
  let value = scope;
  const keys = [];
  for (const p of path.split('.')) {
    if (value == null) break;
    const key = typeof value !== 'object' ? null : p in value ? p
      : Object.keys(value).find(k => k.toLowerCase() === p.toLowerCase() || k === p.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_'));
    if (key == null) { value = undefined; break; }
    keys.push(key);
    value = value[key];
  }
  return { value, keys };
}
const templateValue = value => value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
export function render(template, scope) {
  return String(template ?? '').replace(templatePattern(), (_, path) => templateValue(resolveTemplatePath(scope, path).value));
}

// Snapshot both IDs and names that can alias the row's system ID. A column
// named "ID#", for example, has the column ID "id" after normalization.
const rowIdentityAliases = table => [...new Set(['id', ...(table?.columns || []).filter(c => c.id === 'id' || c.name.toLowerCase() === 'id').flatMap(c => [c.id, c.name])])];
const rowIdentityFields = (table, values = {}) => Object.fromEntries((table?.columns || []).filter(c => (c.id === 'id' || c.name.toLowerCase() === 'id') && Object.hasOwn(values, c.id)).map(c => [c.id, values[c.id]]));

const renderValues = (values, scope) => Object.fromEntries(Object.entries(values || {}).map(([k, v]) => [k, typeof v === "string" ? render(v, scope) : v]));

/// What a row looks like to a template: its values by column id and by
/// column name, so {{row.company}} and {{row.Company}} both work.
async function rowScope(db, orgId, tableId, row, tableSnapshot) {
  if (!row) return null;
  const table = tableSnapshot === undefined ? await getTable(db, orgId, tableId) : tableSnapshot;
  const out = { id: row.id, ...row.values };
  for (const c of table?.columns || []) out[c.name] = row.values[c.id];
  out.__rowId = row.id;
  out.updatedAt = row.updatedAt;
  return out;
}

/// Start a run. `input` is what started it: { text } by hand, the posted
/// JSON for a webhook, { row, before } for a row.
export async function startRun(env, { orgId, workflow, trigger, input = null, startedBy = null, depth = 0, heldEventId = null, incomingHookSecret = null, incomingHookEvent = null, rowEventHash = null, rowEventPersistent = false, scheduledOccurrence = null }) {
  let safety=await ensureWorkflowSafety(env.DB,orgId,workflow.id);
  if(!safety)return null;
  if(safety.pause_reason?.startsWith('budget_'))safety=await recoverWorkflowBudgetPause(env.DB,orgId,workflow.id,safety);
  if(safety?.paused_at)return {status:'paused',reason:safety.pause_reason};
  if (await getMode(env.DB, orgId) === 'harness') {
    const budget = await workspaceBudgetAdmission(env.DB, orgId);
    if (!budget.allowed) {
      await stopDeploymentRunsIfBudgetPaused(env.DB, orgId, budget);
      if(trigger==='schedule'){
        if(budget.reason==='workspace_ai_budget'){
          await recordScheduledBudgetSkip(env.DB,orgId,workflow,budget.reason);
          await tryWorkflowNotice(env,orgId,workflow.id);
        }
        return {status:'skipped',reason:budget.reason};
      }
      return { status: 'paused', reason: budget.reason };
    }
    if(trigger==='schedule')await clearScheduledBudgetSkip(env.DB,orgId,workflow.id);
  }
  const id = newId("run");
  const admittedAt=now(),windows=workflowBudgetWindows(Date.parse(admittedAt)),aiWindows=workflowAiBudgetWindows(Date.parse(admittedAt));
  const credentialSource = workflow.steps.some(step => step.type === 'agent')
    ? await workflowCredentialSource(env, orgId).catch(() => 'unresolved')
    : 'none';
  // Store the definition and the run atomically. An approval always resumes
  // the same steps that were presented when the run started.
  const automationReleaseId=await managedAutomationRelease(env.DB,orgId,workflow.id);
  const definition = { safetyGeneration:safety.generation, id: workflow.id, name: workflow.name, enabled: Boolean(workflow.enabled), steps: workflow.steps, trigger: workflow.trigger, createdBy: workflow.createdBy, ...(automationReleaseId?{automationReleaseId}:{}) };
  // Input is kept whole or the run fails before its first step: JSON cut
  // short is no longer JSON, and the steps would run on blanks.
  const stored = input ? JSON.stringify(input) : null;
  const tooLarge = stored !== null && stored.length > MAX_INPUT;
  const failed = tooLarge ? [{ step: 1, type: workflow.steps[0]?.type, at: now(), status: "failed", error: `What started this run is over ${MAX_INPUT} characters.` }] : [];
  const created = await env.DB.batch([
    env.DB.prepare(`INSERT INTO hx_workflow_runs (id, org_id, workflow_id, trigger, status, input, log, next_step, started_by, started_at, finished_at, credential_source, scheduled_for)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?30, ?32
      WHERE (?12 IS NULL OR EXISTS(SELECT 1 FROM hx_workflow_held_events h JOIN hx_workflows w ON w.id=h.workflow_id AND w.org_id=h.org_id
        WHERE h.id=?12 AND h.org_id=?2 AND h.workflow_id=?3 AND h.run_id IS NULL AND h.expires_at>?10 AND w.enabled=1 AND json_extract(w.trigger,'$.type')='webhook'))
      AND (?13 IS NULL OR EXISTS(SELECT 1 FROM hx_workflows WHERE id=?3 AND org_id=?2 AND enabled=1 AND hook_secret=?13 AND json_extract(trigger,'$.type')='webhook'))
      AND (?28 IS NULL OR NOT EXISTS(SELECT 1 FROM hx_workflow_webhook_receipts h WHERE h.org_id=?2 AND h.workflow_id=?3 AND h.event_id=?28 AND h.expires_at>?10))
      AND (?29 IS NULL OR NOT EXISTS(SELECT 1 FROM hx_workflow_row_receipts h WHERE h.org_id=?2 AND h.workflow_id=?3 AND h.event_hash=?29 AND (?31=1 OR h.expires_at>?10)))
      AND EXISTS(SELECT 1 FROM hx_workflows WHERE org_id=?2 AND id=?3 AND archived_at IS NULL)
      AND (?32 IS NULL OR (EXISTS(SELECT 1 FROM hx_workflows WHERE org_id=?2 AND id=?3 AND enabled=1)
        AND EXISTS(SELECT 1 FROM hx_workflow_schedule_occurrences o WHERE o.org_id=?2 AND o.workflow_id=?3 AND o.scheduled_for=?32
          AND o.status='processing' AND o.lease_owner=?33 AND o.lease_until>?10 AND o.run_id IS NULL)))
      AND (?32 IS NULL OR NOT EXISTS(SELECT 1 FROM hx_workflow_runs r WHERE r.org_id=?2 AND r.workflow_id=?3 AND r.scheduled_for=?32))
      AND NOT EXISTS(SELECT 1 FROM hx_workflow_runs WHERE org_id=?2 AND workflow_id=?3 AND status IN ('running','waiting'))
      AND EXISTS(SELECT 1 FROM hx_workflow_safety s WHERE s.org_id=?2 AND s.workflow_id=?3 AND s.generation=?19 AND s.paused_at IS NULL
        AND (s.daily_run_limit=0 OR (SELECT COUNT(*) FROM hx_workflow_runs r WHERE r.org_id=?2 AND r.workflow_id=?3 AND r.started_at>=?20 AND r.started_at<=?23)<s.daily_run_limit)
        AND (s.weekly_run_limit=0 OR (SELECT COUNT(*) FROM hx_workflow_runs r WHERE r.org_id=?2 AND r.workflow_id=?3 AND r.started_at>=?21 AND r.started_at<=?23)<s.weekly_run_limit)
        AND (s.monthly_run_limit=0 OR (SELECT COUNT(*) FROM hx_workflow_runs r WHERE r.org_id=?2 AND r.workflow_id=?3 AND r.started_at>=?22 AND r.started_at<=?23)<s.monthly_run_limit)
        AND (s.ai_budget_action!='pause' OR (
          (s.daily_ai_budget_micros=0 OR ((SELECT COALESCE(SUM(u.estimated_micros),0) FROM hx_workflow_usage u WHERE u.org_id=?2 AND u.workflow_id=?3 AND u.created_at>=?24 AND u.created_at<=?27)<s.daily_ai_budget_micros AND NOT EXISTS(SELECT 1 FROM hx_workflow_usage u WHERE u.org_id=?2 AND u.workflow_id=?3 AND u.created_at>=?24 AND u.created_at<=?27 AND u.estimated_micros IS NULL)))
          AND (s.weekly_ai_budget_micros=0 OR ((SELECT COALESCE(SUM(u.estimated_micros),0) FROM hx_workflow_usage u WHERE u.org_id=?2 AND u.workflow_id=?3 AND u.created_at>=?25 AND u.created_at<=?27)<s.weekly_ai_budget_micros AND NOT EXISTS(SELECT 1 FROM hx_workflow_usage u WHERE u.org_id=?2 AND u.workflow_id=?3 AND u.created_at>=?25 AND u.created_at<=?27 AND u.estimated_micros IS NULL)))
          AND (s.monthly_ai_budget_micros=0 OR ((SELECT COALESCE(SUM(u.estimated_micros),0) FROM hx_workflow_usage u WHERE u.org_id=?2 AND u.workflow_id=?3 AND u.created_at>=?26 AND u.created_at<=?27)<s.monthly_ai_budget_micros AND NOT EXISTS(SELECT 1 FROM hx_workflow_usage u WHERE u.org_id=?2 AND u.workflow_id=?3 AND u.created_at>=?26 AND u.created_at<=?27 AND u.estimated_micros IS NULL))))))
      AND ${managedAutomationGuard('?2','?3','?14')}
      AND (?14 IS NULL OR EXISTS(SELECT 1 FROM hx_workflows WHERE org_id=?2 AND id=?3 AND name=?15 AND json(trigger)=json(?16) AND json(steps)=json(?17) AND created_by=?18))`)
      .bind(id, orgId, workflow.id, trigger, tooLarge ? "failed" : "running", tooLarge ? null : stored, JSON.stringify(failed), failed.length, startedBy ? String(startedBy) : null, admittedAt, tooLarge ? admittedAt : null, heldEventId, incomingHookSecret, automationReleaseId, workflow.name, JSON.stringify(workflow.trigger), JSON.stringify(workflow.steps), String(workflow.createdBy),safety.generation,windows.dailyStart,windows.weeklyStart,windows.monthlyStart,admittedAt,aiWindows['24h'].start,aiWindows['7d'].start,aiWindows['30d'].start,admittedAt,incomingHookEvent?.eventId || null,rowEventHash,credentialSource,rowEventPersistent?1:0,scheduledOccurrence?.scheduledFor || null,scheduledOccurrence?.owner || null),
    env.DB.prepare(`INSERT INTO hx_workflow_run_definitions (run_id, org_id, definition, created_at)
      SELECT ?1,?2,json_set(?3,'$.definitionRevision',(
        SELECT MAX(h.revision) FROM hx_workflow_revisions h WHERE h.org_id=?2 AND h.workflow_id=json_extract(?3,'$.id')
        AND json_extract(h.definition,'$.name')=json_extract(?3,'$.name')
        AND json_extract(h.definition,'$.enabled')=json_extract(?3,'$.enabled')
        AND json_extract(h.definition,'$.trigger')=json_extract(?3,'$.trigger')
        AND json_extract(h.definition,'$.steps')=json_extract(?3,'$.steps')
        AND json_extract(h.definition,'$.createdBy')=json_extract(?3,'$.createdBy')
      )),?4 WHERE EXISTS(SELECT 1 FROM hx_workflow_runs WHERE id=?1 AND org_id=?2)`)
      .bind(id, orgId, JSON.stringify(definition), now()),
    // Read the admission outcome in the same transaction, before another
    // request can finish the active run. Skipped triggers create no run.
    env.DB.prepare("SELECT 1 AS busy WHERE NOT EXISTS(SELECT 1 FROM hx_workflow_runs WHERE id=?1 AND org_id=?2) AND EXISTS(SELECT 1 FROM hx_workflow_runs WHERE org_id=?2 AND workflow_id=?3 AND status IN ('running','waiting'))")
      .bind(id, orgId, workflow.id),
    ...(heldEventId ? [env.DB.prepare(`UPDATE hx_workflow_held_events SET run_id=?1 WHERE id=?2 AND org_id=?3 AND workflow_id=?4 AND run_id IS NULL
      AND EXISTS(SELECT 1 FROM hx_workflow_runs WHERE id=?1 AND org_id=?3)`).bind(id, heldEventId, orgId, workflow.id)] : []),
    ...workflowSettlementStatements(env.DB,orgId,id),
    ...(scheduledOccurrence ? [env.DB.prepare(`UPDATE hx_workflow_schedule_occurrences SET status='started',run_id=?1,lease_owner=NULL,lease_until=NULL,updated_at=?2
      WHERE org_id=?3 AND workflow_id=?4 AND scheduled_for=?5 AND status='processing' AND lease_owner=?6
      AND EXISTS(SELECT 1 FROM hx_workflow_runs WHERE org_id=?3 AND id=?1 AND scheduled_for=?5)`)
      .bind(id,admittedAt,orgId,workflow.id,scheduledOccurrence.scheduledFor,scheduledOccurrence.owner)] : []),
    ...(incomingHookEvent ? [env.DB.prepare(`INSERT INTO hx_workflow_webhook_receipts(org_id,workflow_id,event_id,payload_hash,received_at,expires_at,status,run_id)
      SELECT ?2,?3,?4,?5,?6,?7,'accepted',?1 FROM hx_workflow_runs WHERE id=?1 AND org_id=?2
      ON CONFLICT(org_id,workflow_id,event_id) DO UPDATE SET payload_hash=excluded.payload_hash,received_at=excluded.received_at,expires_at=excluded.expires_at,status='accepted',run_id=excluded.run_id,held_event_id=NULL
      WHERE hx_workflow_webhook_receipts.expires_at<=excluded.received_at`)
      .bind(id,orgId,workflow.id,incomingHookEvent.eventId,incomingHookEvent.payloadHash,admittedAt,new Date(Date.parse(admittedAt)+WORKFLOW_WEBHOOK_REPLAY_TTL_MS).toISOString())] : []),
    ...(rowEventHash ? [env.DB.prepare(`INSERT INTO hx_workflow_row_receipts(org_id,workflow_id,event_hash,received_at,expires_at,run_id)
      SELECT ?2,?3,?4,?5,?6,?1 FROM hx_workflow_runs WHERE id=?1 AND org_id=?2
      ON CONFLICT(org_id,workflow_id,event_hash) DO UPDATE SET received_at=excluded.received_at,expires_at=excluded.expires_at,run_id=excluded.run_id
      WHERE hx_workflow_row_receipts.expires_at<=excluded.received_at`)
      .bind(id,orgId,workflow.id,rowEventHash,admittedAt,new Date(Date.parse(admittedAt)+ROW_EVENT_DEDUPE_TTL_MS).toISOString())] : []),
    ...(rowEventHash && rowEventPersistent ? [env.DB.prepare(`UPDATE hx_workflow_row_receipts SET received_at=?4,expires_at=?5
      WHERE org_id=?1 AND workflow_id=?2 AND event_hash=?3`)
      .bind(orgId,workflow.id,rowEventHash,admittedAt,new Date(Date.parse(admittedAt)+ROW_EVENT_DEDUPE_TTL_MS).toISOString())] : []),
    ...(heldEventId ? [env.DB.prepare(`UPDATE hx_workflow_webhook_receipts SET status='replayed',run_id=?1
      WHERE org_id=?2 AND workflow_id=?3 AND held_event_id=?4 AND expires_at>?5
      AND EXISTS(SELECT 1 FROM hx_workflow_runs WHERE id=?1 AND org_id=?2)`)
      .bind(id,orgId,workflow.id,heldEventId,admittedAt)] : []),
  ]);
  if (!created[0].meta?.changes) {
    if (scheduledOccurrence) {
      const linked = await env.DB.prepare(`SELECT run_id FROM hx_workflow_schedule_occurrences
        WHERE org_id=?1 AND workflow_id=?2 AND scheduled_for=?3 AND status='started'`)
        .bind(orgId,workflow.id,scheduledOccurrence.scheduledFor).first();
      if (linked?.run_id) return getRun(env.DB,orgId,linked.run_id);
      await env.DB.prepare(`UPDATE hx_workflow_schedule_occurrences SET status='pending',lease_owner=NULL,lease_until=NULL,updated_at=?1
        WHERE org_id=?2 AND workflow_id=?3 AND scheduled_for=?4 AND status='processing' AND lease_owner=?5 AND run_id IS NULL`)
        .bind(admittedAt,orgId,workflow.id,scheduledOccurrence.scheduledFor,scheduledOccurrence.owner).run();
    }
    if (rowEventHash) {
      const receipt = await env.DB.prepare(`SELECT run_id FROM hx_workflow_row_receipts
        WHERE org_id=?1 AND workflow_id=?2 AND event_hash=?3 AND expires_at>?4`)
        .bind(orgId,workflow.id,rowEventHash,admittedAt).first();
      if (receipt) return { status: 'duplicate', duplicate: true, runId: receipt.run_id };
    }
    if (incomingHookEvent) {
      const receipt = await env.DB.prepare(`SELECT payload_hash,status,run_id,held_event_id FROM hx_workflow_webhook_receipts
        WHERE org_id=?1 AND workflow_id=?2 AND event_id=?3 AND expires_at>?4`)
        .bind(orgId,workflow.id,incomingHookEvent.eventId,admittedAt).first();
      if (receipt) return receipt.payload_hash === incomingHookEvent.payloadHash
        ? { status: 'duplicate', duplicate: true, runId: receipt.run_id, eventId: receipt.held_event_id }
        : { status: 'conflict', reason: 'event_id_reused' };
    }
    if(created[2].results?.length)return { status: 'skipped', reason: 'already_running' };
    const current=await readWorkflowSafety(env.DB,orgId,workflow.id);
    const reason=workflowBudgetReason(await workflowBudgetStatus(env.DB,orgId,workflow.id,Date.parse(admittedAt)));
    if(reason){await pauseWorkflowForBudget(env.DB,orgId,workflow.id,current,reason,admittedAt);return {status:'paused',reason};}
    return null;
  }
  await env.DB.prepare("UPDATE hx_workflows SET last_run_at = ?1 WHERE id = ?2 AND org_id = ?3").bind(now(), workflow.id, orgId).run();
  if (tooLarge) {await tryWorkflowNotice(env,orgId,workflow.id);return getRun(env.DB, orgId, id);}
  return continueRun(env, { orgId, runId: id, workflow, depth });
}

export async function replayWorkflowEvents(env, orgId, workflow, eventIds, startedBy) {
  if (workflow.archivedAt) return { error: 'Restore the archived workflow before replaying held events.', status: 409 };
  if (!workflow.enabled || workflow.trigger.type !== 'webhook') return { error: 'Resume the webhook workflow before replaying events.', status: 409 };
  if (!Array.isArray(eventIds) || !eventIds.length || eventIds.length > 100 || eventIds.some(id => typeof id !== 'string') || new Set(eventIds).size !== eventIds.length) {
    return { error: 'Select between 1 and 100 distinct held events.', status: 400 };
  }
  const { results } = await env.DB.prepare(`SELECT id,input FROM hx_workflow_held_events WHERE org_id=?1 AND workflow_id=?2 AND run_id IS NULL AND expires_at>?3 ORDER BY received_at,id`)
    .bind(orgId, workflow.id, now()).all();
  const wanted = new Set(eventIds);
  const runs = [];
  for (const event of results.filter(event => wanted.has(event.id))) {
    const run = await startRun(env, { orgId, workflow, trigger: 'webhook', input: JSON.parse(event.input), startedBy, heldEventId: event.id });
    if (run?.id) runs.push({ eventId: event.id, runId: run.id, status: run.status });
  }
  return { runs, skipped: eventIds.length - runs.length };
}

function workflowConnectionActorId(startedBy, workflowId, ownerId) {
  if (startedBy == null) return String(ownerId);
  const actor = String(startedBy);
  if (/^\d+$/.test(actor)) return actor;
  // A workflow's own row-write receipt is a system actor; it uses its maker's
  // grant. Other non-human workflow identities cannot inherit that authority.
  if (actor === `workflow:${workflowId}`) return String(ownerId);
  return null;
}

/// Run steps from where the run stands until it finishes, fails, or waits.
export async function continueRun(env, { orgId, runId, workflow, depth = 0 }) {
  const db = env.DB;
  const run = await getRun(db, orgId, runId);
  if (!run) return null;
  // Only a claimed running execution may advance. Approval settlement
  // transitions waiting runs first; terminal results must remain immutable.
  if (run.status !== 'running') return run;
  const frozen = await db.prepare("SELECT definition FROM hx_workflow_run_definitions WHERE run_id = ?1 AND org_id = ?2").bind(runId, orgId).first();
  // Runs created before this table existed retain their previous behavior.
  workflow = frozen ? JSON.parse(frozen.definition) : (workflow || await getWorkflow(db, orgId, run.workflowId));
  if (!workflow) return null;
  // Input that does not read back (cut short by an earlier version) is a
  // run that no longer knows what started it: it fails here, not on blanks.
  if (run.input === null && (await db.prepare("SELECT input FROM hx_workflow_runs WHERE id = ?1 AND org_id = ?2").bind(runId, orgId).first())?.input != null) {
    const log = [...run.log, { step: run.nextStep + 1, type: workflow.steps[run.nextStep]?.type, at: now(), status: "failed", error: "What started this run can no longer be read." }];
    await db.batch([db.prepare("UPDATE hx_workflow_runs SET status = 'failed', log = ?1, finished_at = ?2 WHERE id = ?3 AND org_id = ?4").bind(JSON.stringify(log), now(), runId, orgId),...workflowSettlementStatements(db,orgId,runId)]);
    await tryWorkflowNotice(env,orgId,workflow.id);
    return getRun(db, orgId, runId);
  }
  const sourceTable = workflow.trigger?.tableId || run.input?.tableId || (workflow.trigger?.type === 'app_record_change' ? await appEntityTable(db,orgId,workflow.trigger.appId,workflow.trigger.entityId) : null);
  const failPreflightAuthorization = async (resourceType, resourceId) => {
    const trace = createWorkflowAuthorizationTrace(workflow.createdBy);
    trace.record(resourceType, resourceId, false);
    const log = [...run.log];
    log[run.nextStep] = { step: run.nextStep + 1, type: workflow.steps[run.nextStep]?.type || 'unknown', at: now(), status: 'failed', error: 'A required resource is no longer accessible.', authorization: trace.events };
    await db.batch([db.prepare("UPDATE hx_workflow_runs SET status = 'failed', log = ?1, next_step = ?2, finished_at = ?3 WHERE id = ?4 AND org_id = ?5 AND status='running'")
      .bind(JSON.stringify(log), run.nextStep + 1, now(), runId, orgId),...workflowSettlementStatements(db,orgId,runId)]);
    await tryWorkflowNotice(env,orgId,workflow.id);
    return getRun(db, orgId, runId);
  };
  if (sourceTable && !(await mayUseTable(db, orgId, sourceTable, workflow.createdBy))) {
    return failPreflightAuthorization('table', sourceTable);
  }
  if (workflow.trigger?.type === 'app_record_change' &&
    (!(await validAppRecordTrigger(db, orgId, workflow.trigger, sourceTable)) || !(await mayUseApp(db, orgId, workflow.trigger.appId, workflow.createdBy)))) {
    return failPreflightAuthorization('app', workflow.trigger.appId);
  }
  const authorize = async authorizationTrace => {
    const activeRun = await db.prepare("SELECT 1 FROM hx_workflow_runs WHERE org_id=?1 AND id=?2 AND status='running'").bind(orgId, runId).first();
    if (!activeRun) return false;
    const workflowAllowed = await managedAutomationMayRun(db, orgId, workflow.id, workflow.automationReleaseId)
      && await workflowSourceMayRun(db, orgId, workflow.id, workflow.createdBy);
    authorizationTrace?.record('workflow', workflow.id, workflowAllowed);
    let allAllowed = workflowAllowed;
    // App/record triggers carry the maker's access into the run. Recheck that
    // live grant inside model/tool loops too, so an app made private while an
    // Agent is answering cannot publish data read under the old grant.
    if (sourceTable) {
      const tableAllowed = await mayUseTable(db, orgId, sourceTable, workflow.createdBy);
      authorizationTrace?.record('table', sourceTable, tableAllowed);
      allAllowed = allAllowed && tableAllowed;
    }
    if (workflow.trigger?.type === 'app_record_change') {
      const appAllowed = await validAppRecordTrigger(db, orgId, workflow.trigger, sourceTable)
        && await mayUseApp(db, orgId, workflow.trigger.appId, workflow.createdBy);
      authorizationTrace?.record('app', workflow.trigger.appId, appAllowed);
      allAllowed = allAllowed && appAllowed;
    }
    return allAllowed;
  };
  const log = run.log;
  const scope = { input: run.input || {}, steps: {}, workflow: { name: workflow.name } };
  let sourceScopeTable;
  if (run.input?.row) scope.row = run.input.row;
  else if (run.input?.records?.[0]) {
    const record=run.input.records[0];
    // Use the same schema snapshot to build the flattened scope and its ID
    // aliases; a concurrent rename must not make the guard use another schema.
    sourceScopeTable=await getTable(db,orgId,sourceTable);
    scope.row=await rowScope(db,orgId,sourceTable,{id:record.recordId,values:record.data||{}},sourceScopeTable);
  }
  if (run.input?.before) scope.before = run.input.before;
  // The row scope exposes column IDs and names, including a user column named
  // "id". Keep that legacy template behavior, but never use it as the
  // implicit update target for an automatic event.
  const implicitRowId = run.trigger === 'row'
    ? (typeof run.input?.recordId === 'string' && run.input.recordId ? run.input.recordId
      : run.input?.event === 'deleted' ? run.input?.row?.id : null)
    : run.trigger === 'app_record_change' ? run.input?.records?.[0]?.recordId : scope.row?.id;
  // App record scopes are reconstructed at resume using the current table
  // schema, so include aliases introduced since the event as well.
  const savedAliases = Array.isArray(run.input?.rowIdentityAliases) ? run.input.rowIdentityAliases : null;
  const identityAliases = savedAliases && run.trigger === 'app_record_change'
    ? [...new Set([...savedAliases, ...rowIdentityAliases(sourceScopeTable === undefined ? await getTable(db,orgId,sourceTable) : sourceScopeTable)])]
    : savedAliases;
  log.forEach((entry, i) => { scope.steps[i + 1] = entry; });
  let status = "done";
  let cardId = null;
  let index = run.nextStep;
  for (; index < workflow.steps.length; index += 1) {
    const step = workflow.steps[index];
    const retainedPreviewBytes = workflowPreviewBytes(log.filter((_, logIndex) => logIndex !== index));
    const inputPreview = workflowStepInputPreview(step, Math.max(0, MAX_RUN_PREVIEW_BYTES - retainedPreviewBytes));
    const startedAt = log[index]?.startedAt || now();
    const operationId = log[index]?.operationId || `workflow:${runId}:step:${index + 1}`;
    const authorizationTrace = createWorkflowAuthorizationTrace(workflow.createdBy);
    let entry;
    try {
      const workflowAllowed = await authorize(authorizationTrace);
      if (!workflowAllowed) entry = {status:'failed',error:'The automation was stopped, its release changed, or its source access was removed.'};
      else {
        if (step.when) {
          const decision = await checkpointWorkflowCondition(db, {orgId,runId,nodeId:`condition:${index + 1}`,condition:step.when,scope});
          if (decision.status === 'pending') return getRun(db,orgId,runId);
          if (!decision.matches) entry = {status:'skipped',output:'Condition did not match.'};
        }
        if (!entry && step.when) {
          const workflowStillAllowed = await authorize(authorizationTrace);
          if (!workflowStillAllowed) entry = {status:'failed',error:'The automation was stopped, its release changed, or its source access was removed.'};
        }
        // A preceding Agent step can record enough deployment-key usage to
        // cross the workspace pause threshold. Recheck immediately before
        // every next Harness step that could dispatch work or mutate data.
        if (!entry && await getMode(db, orgId) === 'harness') {
          const budget = await workspaceBudgetAdmission(db, orgId);
          if (!budget.allowed) {
            // Preserve completed step outcomes before the budget cancellation
            // appends its terminal audit event to the durable run history.
            await db.prepare("UPDATE hx_workflow_runs SET log=?1 WHERE org_id=?2 AND id=?3 AND status='running'")
              .bind(JSON.stringify(log), orgId, runId).run();
            await stopDeploymentRunsIfBudgetPaused(db, orgId, budget);
            entry = {status:'failed',error:budget.message,reason:budget.reason};
          }
        }
        if (!entry && step.type === 'code') entry = await enqueueWorkflowProgram(db,{orgId,runId});
        if (!entry && step.type !== 'code') {
          let remoteMcpResultFence = null, workflowRemoteMcpResultFence = null;
          const checkpoint = await executeCheckpointedWorkflowStep(db, {
            orgId, runId, stepNumber: index + 1, step, effect: true,
            authorizeResult: async result => {
              if (step.type !== 'connection' || result?.status !== 'ok') return true;
              const actorId = workflowConnectionActorId(run.startedBy, workflow.id, workflow.createdBy);
              if (!actorId || !await authorize(authorizationTrace)) return false;
              if (step.source === 'remote_mcp') {
                const currentTools = await remoteMcpTools(db, orgId, { workflowWritable: true }).catch(() => []);
                const currentTool = currentTools.find(tool => tool?._remote?.serverId === step.serverId && tool?._remote?.toolName === step.toolName);
                if (!step.agentId) {
                  if (!workflowRemoteMcpResultFence) return false;
                  const currentStamp = await workflowRemoteMcpAuthorizationStamp(env, { orgId, workflowId: workflow.id, actorId,
                    offered: currentTool, requiresApproval: Boolean(currentTool?._remote?.requiresApproval) });
                  return currentStamp === workflowRemoteMcpResultFence.stamp;
                }
                const principalTool = workflowRemoteMcpPrincipalTool(currentTool, step, actorId);
                if (!remoteMcpResultFence || !await workflowRemoteToolAllowed(env, orgId, step.agentId, actorId, principalTool,
                  { requiresApproval: Boolean(currentTool?._remote?.requiresApproval) })) return false;
                const currentStamp = await workflowRemoteToolAuthorizationStamp(env, orgId, step.agentId, actorId, principalTool,
                  { requiresApproval: Boolean(currentTool?._remote?.requiresApproval), workflowOwnerId: workflow.createdBy });
                return currentStamp === remoteMcpResultFence.stamp;
              }
              return Boolean(await workflowConnectionPrincipal(env, {
                orgId, agentId: step.agentId, source: step.source, ownerId: workflow.createdBy, actorId,
              }));
            },
            sourceGrantFence: step.type === 'connection' && ['notion', 'github'].includes(step.source)
              ? { orgId, agentId: step.agentId, ownerId: workflow.createdBy, source: step.source }
              : null,
            remoteMcpFence: () => remoteMcpResultFence?.sqlFence || null,
            workflowRemoteMcpFence: () => workflowRemoteMcpResultFence?.sqlFence || null,
            execute: async () => {
              const priorApproval = step.type === 'connection' && step.source === 'remote_mcp' && workflow.steps[index - 1]?.type === 'approval' && log[index - 1]?.status === 'ok'
                ? log[index - 1]?.remoteMcpApproval || null : null;
              const result = await runStep(env, { orgId, workflow, step, number: index + 1, scope, implicitRowId, identityAliases, runTrigger: run.trigger, runId, depth, owner: workflow.createdBy, runActor: run.startedBy, authorize, authorizationTrace, credentialSource: run.credentialSource, priorApproval,
                captureRemoteMcpFence: stamp => { remoteMcpResultFence = { stamp, sqlFence: workflowRemoteToolCheckpointFence(stamp, { workflowOwnerId: workflow.createdBy }) }; },
                captureWorkflowRemoteMcpFence: stamp => { workflowRemoteMcpResultFence = { stamp, sqlFence: workflowRemoteMcpCheckpointFence(stamp) }; } });
              return { ...result, ...(authorizationTrace.events.length ? { authorization: authorizationTrace.events } : {}) };
            },
          });
          if (checkpoint.state === 'done') entry = checkpoint.result;
          else if (checkpoint.state === 'unknown') entry = {status:'failed',outcome:'unknown',error:'The prior step may have completed an effect. It was not replayed; review the run before starting another one.'};
          else if (checkpoint.state === 'conflict') entry = {status:'failed',outcome:'unknown',error:'The saved step definition differs from its checkpoint. The step was not replayed.'};
          else entry = {status:'pending'};
        }
      }
    } catch (e) {
      entry = { status: "failed", error: String(e?.message || e).slice(0, 300) };
    }
    // Cancellation can arrive while a step is awaiting a model, provider, or
    // external API. Its terminal status is authoritative; never write a stale
    // result or dispatch the following step when that await resolves.
    const afterStep = await getRun(db, orgId, runId);
    if (afterStep?.status !== 'running') return afterStep;
    if (step.type === 'connection' && entry.status === 'ok') {
      const actorId = workflowConnectionActorId(run.startedBy, workflow.id, workflow.createdBy);
      let stillAllowed = false;
      if (actorId && await authorize(authorizationTrace)) {
        if (step.source === 'remote_mcp') {
          const currentTools = await remoteMcpTools(db, orgId, { workflowWritable: true }).catch(() => []);
          const currentTool = currentTools.find(tool => tool?._remote?.serverId === step.serverId && tool?._remote?.toolName === step.toolName);
          const principalTool = workflowRemoteMcpPrincipalTool(currentTool, step, actorId);
          stillAllowed = step.agentId
            ? await workflowRemoteToolAllowed(env, orgId, step.agentId, actorId, principalTool, { requiresApproval: Boolean(currentTool?._remote?.requiresApproval) })
            : await workflowRemoteMcpAllowed(env, { orgId, workflowId: workflow.id, actorId, offered: currentTool,
              requiresApproval: Boolean(currentTool?._remote?.requiresApproval) });
        } else {
          stillAllowed = Boolean(await workflowConnectionPrincipal(env, {
            orgId, agentId: step.agentId, source: step.source, ownerId: workflow.createdBy, actorId,
          }));
        }
      }
      if (!stillAllowed) entry = { status: 'failed', error: 'Connection access changed before the search result could be recorded; the result was discarded.' };
    }
    const finishedAt = entry.status === 'pending' ? null : now();
    entry = { step: index + 1, type: step.type, operationId, startedAt,
      ...(inputPreview ? { inputPreview } : {}),
      ...(finishedAt ? { finishedAt, durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) } : {}),
      at: finishedAt || now(), ...entry,
      effectReceipt: workflowEffectReceipt(step, entry),
      ...(authorizationTrace.events.length ? { authorization: authorizationTrace.events } : {}) };
    log[index] = entry;
    scope.steps[index + 1] = entry;
    if (await getMode(db, orgId) === 'harness') {
      const budgetAfterStep = await workspaceBudgetAdmission(db, orgId);
      if (!budgetAfterStep.allowed) {
        await db.prepare("UPDATE hx_workflow_runs SET log=?1,next_step=?2 WHERE org_id=?3 AND id=?4 AND status='running'")
          .bind(JSON.stringify(log), index + 1, orgId, runId).run();
        await stopDeploymentRunsIfBudgetPaused(db, orgId, budgetAfterStep);
        const currentRun = await getRun(db, orgId, runId);
        if (currentRun?.status !== 'running') return currentRun;
      }
    }
    if(entry.status==='pending') {
      // A fast node may have already committed a terminal result. Do not
      // replace that result with the older queued display state.
      await db.prepare("UPDATE hx_workflow_runs SET log=?1 WHERE org_id=?2 AND id=?3 AND status='running'").bind(JSON.stringify(log),orgId,runId).run();
      return getRun(db,orgId,runId);
    }
    if (entry.status === "failed") { status = "failed"; index += 1; break; }
    if (entry.status === "waiting") { status = "waiting"; cardId = entry.cardId; index += 1; break; }
    // Persist the completion and cursor together. Cancellation or stale-run
    // recovery must identify the actual next step instead of overwriting a
    // previously completed log entry with an unknown outcome.
    await db.prepare("UPDATE hx_workflow_runs SET log=?1,next_step=?2 WHERE org_id=?3 AND id=?4 AND status='running'")
      .bind(JSON.stringify(log), index + 1, orgId, runId).run();
  }
  await db.batch([db.prepare("UPDATE hx_workflow_runs SET status = ?1, log = ?2, next_step = ?3, card_id = COALESCE(?4, card_id), finished_at = ?5 WHERE id = ?6 AND org_id = ?7 AND status='running'")
    .bind(status, JSON.stringify(log), index, cardId, status === "waiting" ? null : now(), runId, orgId),
    ...workflowSettlementStatements(db,orgId,runId)]);
  await tryWorkflowNotice(env,orgId,workflow.id);
    return getRun(db, orgId, runId);
}

// Checkpoint ordinary steps so a redelivered continuation can recover a
// committed result without dispatching the effect again. Read-only connection
// searches can be reclaimed; every other step is conservatively effectful.
async function executeCheckpointedWorkflowStep(db,{orgId,runId,stepNumber,step,effect,execute,authorizeResult=async()=>true,sourceGrantFence=null,remoteMcpFence=()=>null,workflowRemoteMcpFence=()=>null}) {
 const nodeId=`step:${stepNumber}`,fingerprint=await workflowStepFingerprint(step),ttl=120_000;
 const identity={orgId,runId,nodeId,fingerprint,effect};
 const claim=await claimWorkflowNode(db,{...identity,at:Date.now(),ttl});
 if(claim.status==='done')return {state:'done',result:claim.result};
 if(claim.status==='unknown')return {state:'unknown'};
 if(claim.status==='conflict')return {state:'conflict'};
 if(claim.status!=='acquired')return {state:'pending'};
 let stopped=false,leaseLost=false,timer=null,pulse=Promise.resolve();
 const heartbeat=async()=>{
  if(stopped)return;
  try{if(!await renewWorkflowNode(db,{...identity,...claim,at:Date.now(),ttl}))leaseLost=true;}
  catch{leaseLost=true;}
  if(!stopped&&!leaseLost)timer=setTimeout(()=>{pulse=heartbeat();},30_000);
 };
 timer=setTimeout(()=>{pulse=heartbeat();},30_000);
 try{
  let result;
  try{result=await execute();}
  catch{
   stopped=true;clearTimeout(timer);await pulse;
   await markWorkflowNodeUnknown(db,{...identity,...claim,at:Date.now()});
   return {state:'unknown'};
  }
  stopped=true;clearTimeout(timer);await pulse;
  if(leaseLost){await markWorkflowNodeUnknown(db,{...identity,...claim,at:Date.now()});return {state:'unknown'};}
  if (!await authorizeResult(result).catch(() => false)) {
   result = { status: 'failed', error: 'Connection access changed before the result could be recorded; the result was discarded.' };
  }
  const localEffects=result?.__workflowLocalEffects;
  if(localEffects){
   const checkpointResult={...result};delete checkpointResult.__workflowLocalEffects;
   try{
    await commitWorkflowNodeEffects(db,{...identity,...claim,result:checkpointResult,statements:localEffects.statements,at:Date.now()});
   }catch{
    await markWorkflowNodeUnknown(db,{...identity,...claim,at:Date.now()});
    return {state:'unknown'};
   }
   try{await localEffects.afterCommit?.();}catch{}
   return {state:'done',result:checkpointResult};
  }
  const saved=await finishWorkflowNode(db,{...identity,...claim,result,sourceGrantFence:result?.status==='ok'?sourceGrantFence:null,
   remoteMcpFence:result?.status==='ok'?remoteMcpFence():null,workflowRemoteMcpFence:result?.status==='ok'?workflowRemoteMcpFence():null,at:Date.now()});
  if(saved)return {state:'done',result};
  await markWorkflowNodeUnknown(db,{...identity,...claim,at:Date.now()});
  return {state:'unknown'};
 }finally{stopped=true;clearTimeout(timer);await pulse;}
}

async function say(env, orgId, channel, body, { authorLogin = null, kind = "ai", parentId = null, workflowFence = null } = {}) {
  const out = await postMessage(env.DB, { orgId, key: channel, authorLogin, body: String(body).slice(0, 8000), kind, parentId, ...(workflowFence ? { workflowFence } : {}) });
  if (out?.row) {
    const { broadcastStored } = await import("../channelRoutes.js");
    await broadcastStored(env, orgId, channel, out.row).catch(() => {});
  }
  return out?.row || null;
}

// App-record data can be read during preflight and written later, when the
// checkpoint batch commits. Recheck that exact source snapshot in the row
// mutation itself so a revoked source grant cannot race add_row/update_row.
function workflowRowSourceWriteGuard({ orgId, runId, workflow, runTrigger, scope, owner }) {
  if (runTrigger !== 'app_record_change') return undefined;
  const trigger = workflow.trigger || {};
  const tableId = scope.input?.tableId;
  const appId = trigger.appId;
  const entityId = trigger.entityId;
  if (![tableId, appId, entityId, runId, orgId, owner].every(value => typeof value === 'string' && value)) {
    return { sql: () => '0', binds: [] };
  }
  return {
    sql: first => workflowEffectAuthority({
      org: `?${first}`, runId: `?${first + 1}`, ownerId: `?${first + 2}`,
      sourceSnapshot: { appId: `?${first + 3}`, entityId: `?${first + 4}`, tableId: `?${first + 5}` },
    }),
    binds: [orgId, runId, owner, appId, entityId, tableId],
  };
}

async function runStep(env, { orgId, workflow, step, number, scope, implicitRowId, identityAliases, runTrigger, runId, depth, owner, runActor, authorize, authorizationTrace, credentialSource, priorApproval = null, captureRemoteMcpFence = () => {}, captureWorkflowRemoteMcpFence = () => {} }) {
  const db = env.DB;
  if (step.channel) {
    const canUseConversation = await mayUseConversation(db, orgId, owner, step.channel);
    authorizationTrace.record('conversation', step.channel, canUseConversation);
    if (!canUseConversation) return { status: "failed", error: "Conversation access required." };
  }
  switch (step.type) {
    case "post": {
      const row = await say(env, orgId, step.channel, render(step.text, scope), { workflowFence: { runId, ownerId: owner } });
      return row ? { status: "ok", output: render(step.text, scope), messageId: row.id } : { status: "failed", error: "Could not post there." };
    }
    case "agent": {
      const agentRow = await db.prepare("SELECT * FROM custom_agents WHERE org_id = ?1 AND id = ?2 AND deleted_at IS NULL").bind(orgId, step.agentId).first();
      if (!agentRow) return { status: "failed", error: "That agent is gone." };
      const canRunAgent = await mayRunAgent(db, orgId, agentRow, owner);
      authorizationTrace.record('agent', agentRow.id, canRunAgent);
      if (!canRunAgent) return { status: "failed", error: "Agent access required." };
      const remoteToolsUsed = new Map();
      const appConnectionsUsed = new Map();
      const actorId = workflowConnectionActorId(runActor, workflow.id, owner);
      let budgetDeniedReason=null;
      // An Agent grant can change after the workflow step starts. Keep that
      // live grant in the model/tool-loop fence, alongside workflow/source
      // access, and check it again immediately before publishing the answer.
      const authorizeAgent = async () => {
        const workflowAllowed = await authorize(authorizationTrace);
        // A normal answer may finish its own read-only step after recording
        // usage; the loop gate blocks the following side-effect step. Once a
        // Remote MCP tool is in play, also fence the next tool/model round.
        const budget = (remoteToolsUsed.size > 0 || appConnectionsUsed.size > 0) && await getMode(env.DB, orgId) === 'harness'
          ? await workspaceBudgetAdmission(env.DB, orgId) : { allowed: true };
        const agentAllowed = await mayRunAgent(db, orgId, agentRow, owner);
        authorizationTrace.record('agent', agentRow.id, agentAllowed);
        const conversationAllowed = !step.channel || await mayUseConversation(db, orgId, owner, step.channel);
        if (step.channel) authorizationTrace.record('conversation', step.channel, conversationAllowed);
        const connectionsAllowed = await workflowRemoteToolsStillAuthorized(env, {
          orgId, agentId: agentRow.id, actorId: workflowConnectionActorId(runActor, workflow.id, owner), used: remoteToolsUsed,
        });
        const appConnectionsAllowed = await Promise.all([...appConnectionsUsed.values()].map(async grant => {
          const allowed = await agentAppConnectionAllowed(env, { orgId, agentId: agentRow.id,
            session: { github_id: actorId }, ...grant });
          authorizationTrace.record('connection', `${grant.appId}/${grant.connectionName}`, allowed);
          return allowed;
        }));
        return workflowAllowed && budget.allowed && agentAllowed && conversationAllowed
          && connectionsAllowed && appConnectionsAllowed.every(Boolean);
      };
      const complete = await completer(env, orgId, owner, "workflow_agent", { json: false, maxTokens: 1200, credentialSource,
        usageContext: { roomSlug: step.channel?.startsWith("b:") ? step.channel.slice(2) : null, agentId: agentRow.id, workflowId: workflow.id },
        budgetContext:{runId,stepNumber:number,onDenied:reason=>{
          budgetDeniedReason=reason;
          if (reason === 'workspace_ai_budget') return stopDeploymentRunsIfBudgetPaused(db, orgId, {reason}, runId);
        }} });
      if (!complete) return { status: "failed", error: "No AI model, or none left today." };
      const prepared = await prepareAgent(env, orgId, { id: agentRow.id, name: agentRow.name, handle: agentRow.handle, instructions: agentRow.instructions }, null, { channel: step.channel || "", userId: owner, allowPrivate: false });
      const tools = workflowAgentRunTools(prepared.skillTools);
      Object.assign(tools, await workflowAgentRemoteTools(env, {
        orgId, agentRow, owner, actorId, reservedNames: new Set(Object.keys(tools)), used: remoteToolsUsed, authorizationTrace, authorizeAgent,
        onBudgetDenied: reason => stopDeploymentRunsIfBudgetPaused(db, orgId, reason, runId),
      }));
      if (await getMode(env.DB, orgId) === 'harness') Object.assign(tools, await agentAppConnectionTools(env, {
        orgId, agentId: agentRow.id, session: { github_id: actorId },
        used: appConnectionsUsed, reservedNames: new Set(Object.keys(tools)),
      }));
      const agent = await withRoomGuidelines(db, orgId, step.channel, prepared.agent);
      const answer = await complete(
        `You are ${agent.name} (@${agent.handle}), doing one step of the workflow "${workflow.name}". Do what the step asks and answer with the result only.\n\n<agent_instructions>\n${agent.researchInstructions || String(agent.instructions).slice(0, 12000)}\n</agent_instructions>`,
        `${render(step.prompt, scope)}\n\n<context>\n${JSON.stringify({ input: scope.input, row: scope.row || null }).slice(0, 6000)}\n</context>`,
        { tools, authorize: authorizeAgent, recordUsage:(data,provider)=>recordWorkflowUsage(env.DB,{orgId,workflowId:workflow.id,runId,stepNumber:number,data,provider,reservationId:provider.reservationId}), fallbackSystem: `You are ${agent.name}, doing a step of "${workflow.name}". Answer with the result only.\n\n${agent.instructions}` },
      );
      if (!await authorizeAgent())return {status:'failed',error:'The workflow, source, agent, or conversation access changed while this step was running.'};
      if (!answer) return { status: "failed", error: budgetDeniedReason ? "The next AI request would exceed this workflow's estimated usage budget. The workflow is paused until the limit changes or the window resets." : "The agent gave no answer.", ...(budgetDeniedReason?{reason:budgetDeniedReason}:{}) };
      if (step.channel) {
        if (!await authorizeAgent())return {status:'failed',error:'The workflow, source, agent, or conversation access changed while this step was running.'};
        const budget = await getMode(env.DB, orgId) === 'harness'
          ? await workspaceBudgetAdmission(env.DB, orgId) : { allowed: true };
        if (!budget.allowed) return {status:'failed',error:budget.message,reason:budget.reason};
        const posted = await say(env, orgId, step.channel, answer, { authorLogin: `agent:${agentRow.id}`, kind: "agent", workflowFence: { runId, ownerId: owner, agentId: agentRow.id } });
        if (!posted) return { status: 'failed', error: 'The workflow, source, Agent, or conversation access changed before the Agent reply was posted.' };
      }
      return { status: "ok", output: String(answer).slice(0, 4000) };
    }
    case "connection": {
      const actorId = workflowConnectionActorId(runActor, workflow.id, owner);
      if (!actorId) return { status: 'failed', error: 'The Workflow run actor is not a human connection principal.' };
      if (step.source === 'remote_mcp') {
        const offered = await remoteMcpTools(db, orgId, { workflowWritable: true }).catch(() => []);
        const tool = offered.find(item => item?._remote?.serverId === step.serverId && item?._remote?.toolName === step.toolName);
        const principalTool = workflowRemoteMcpPrincipalTool(tool, step, actorId);
        const requiresApproval = Boolean(tool?._remote?.requiresApproval);
        const args = renderRemoteMcpArguments(step.args, scope);
        if (!tool || !validRemoteMcpArguments(tool.inputSchema, args)) return { status: 'failed', error: 'The saved Remote MCP tool or its arguments are no longer valid.' };
        if (requiresApproval && (!priorApproval || priorApproval.runId !== runId || priorApproval.workflowId !== workflow.id
          || priorApproval.approvalStep !== number - 1 || priorApproval.connectionStep !== number
          || priorApproval.serverId !== step.serverId || priorApproval.toolName !== step.toolName
          || (priorApproval.connectionOwnerId || null) !== (step.connectionOwnerId || null)
          || priorApproval.argsHash !== await remoteMcpArgumentsHash(args)
          || priorApproval.toolDescriptorHash !== await remoteMcpToolDescriptorHash(principalTool))) {
          return { status: 'failed', error: 'The write-capable Remote MCP action has no matching approval for this run, tool and exact arguments.' };
        }
        if (!step.agentId) {
          const identity = { orgId, workflowId: workflow.id, actorId, offered: principalTool, requiresApproval };
          if (!await authorize(authorizationTrace) || !await workflowRemoteMcpAllowed(env, identity))
            return { status: 'failed', error: 'The Workflow actor or exact Workflow tool grant is no longer available.' };
          authorizationTrace.record('connection', `${step.serverId}/${step.toolName}`, true);
          const actor = await getUserByGithubId(db, String(actorId));
          const authorizationStampBefore = await workflowRemoteMcpAuthorizationStamp(env, identity);
          if (!actor || !authorizationStampBefore || !await authorize(authorizationTrace)
            || !await workflowRemoteMcpAllowed(env, identity)) {
            authorizationTrace.record('connection', `${step.serverId}/${step.toolName}`, false);
            return { status: 'failed', error: 'Remote MCP access changed before dispatch; no request was sent.' };
          }
          const stampData = JSON.parse(authorizationStampBefore);
          const result = await callRemoteMcpTool(env, {
            orgId, githubId: String(actorId), login: actor.login, name: actor.name || actor.login,
            agentName: `Workflow ${workflow.name}`,
          }, principalTool, args, { readOnlyOnly: !requiresApproval, requiresApproval, authorization: {
            kind: 'workflow', workflowId: workflow.id, runId, actorId: String(actorId), toolName: step.toolName,
            grantGeneration: stampData.grantGeneration, workflowUpdatedAt: stampData.workflowUpdatedAt,
          } }).catch(() => null);
          const authorizationStampAfter = await workflowRemoteMcpAuthorizationStamp(env, identity);
          const allowedAfterCall = await authorize(authorizationTrace)
            && authorizationStampAfter !== null && authorizationStampAfter === authorizationStampBefore;
          authorizationTrace.record('connection', `${step.serverId}/${step.toolName}`, allowedAfterCall);
          if (!allowedAfterCall) return { status: 'failed', error: 'Remote MCP access changed while the request was running; the result was discarded.' };
          if (!result || result.isError) return { status: 'failed', error: 'The Remote MCP tool could not return a result.' };
          const output = (Array.isArray(result.content) ? result.content : []).filter(part => part?.type === 'text' && typeof part.text === 'string')
            .map(part => part.text.slice(0, 4000)).join('\n').slice(0, 4000);
          captureWorkflowRemoteMcpFence(authorizationStampAfter);
          return { status: 'ok', output: output || 'The Remote MCP tool returned no readable text.',
            connection: { source: 'remote_mcp', serverId: step.serverId, toolName: step.toolName, actorId } };
        }
        if (!await authorize(authorizationTrace) || !await workflowRemoteToolAllowed(env, orgId, step.agentId, actorId, principalTool, { requiresApproval }))
          return { status: 'failed', error: 'The Workflow actor or exact Remote MCP tool grant is no longer available.' };
        authorizationTrace.record('connection', `${step.serverId}/${step.toolName}`, true);
        const actor = await getUserByGithubId(db, String(actorId));
        const selectedAgent = await db.prepare("SELECT id,name,handle FROM custom_agents WHERE org_id=?1 AND id=?2 AND deleted_at IS NULL")
          .bind(orgId, step.agentId).first();
        if (!actor || !selectedAgent || !await authorize(authorizationTrace)
          || !await workflowRemoteToolAllowed(env, orgId, step.agentId, actorId, principalTool, { requiresApproval })) {
          authorizationTrace.record('connection', `${step.serverId}/${step.toolName}`, false);
          return { status: 'failed', error: 'Remote MCP access changed before dispatch; no request was sent.' };
        }
        const authorizationStampBefore = await workflowRemoteToolAuthorizationStamp(env, orgId, step.agentId, actorId, principalTool, { requiresApproval, workflowOwnerId: owner });
        if (!authorizationStampBefore) {
          authorizationTrace.record('connection', step.serverId + '/' + step.toolName, false);
          return { status: 'failed', error: 'Remote MCP access changed before dispatch; no request was sent.' };
        }
        const result = await callRemoteMcpTool(env, {
          orgId, githubId: String(actorId), login: actor.login, name: actor.name || actor.login,
          agentName: selectedAgent.handle || selectedAgent.name || 'Agent',
        }, principalTool, args, { readOnlyOnly: !requiresApproval, requiresApproval, authorization: {
          kind: 'agent', agentId: step.agentId, toolName: step.toolName,
          ...(step.connectionOwnerId ? { connectionOwnerId: step.connectionOwnerId } : {}),
        } }).catch(() => null);
        const authorizationStampAfter = await workflowRemoteToolAuthorizationStamp(env, orgId, step.agentId, actorId, principalTool, { requiresApproval, workflowOwnerId: owner });
        const allowedAfterCall = await authorize(authorizationTrace)
          && authorizationStampAfter !== null && authorizationStampAfter === authorizationStampBefore;
        authorizationTrace.record('connection', `${step.serverId}/${step.toolName}`, allowedAfterCall);
        if (!allowedAfterCall) return { status: 'failed', error: 'Remote MCP access changed while the read was running; the result was discarded.' };
        if (!result || result.isError) return { status: 'failed', error: 'The Remote MCP tool could not return a result.' };
        const output = (Array.isArray(result.content) ? result.content : []).filter(part => part?.type === 'text' && typeof part.text === 'string')
          .map(part => part.text.slice(0, 4000)).join('\n').slice(0, 4000);
        captureRemoteMcpFence(authorizationStampAfter);
        return { status: 'ok', output: output || 'The Remote MCP tool returned no readable text.',
          connection: { agentId: step.agentId, source: 'remote_mcp', serverId: step.serverId, toolName: step.toolName, actorId, ...(step.connectionOwnerId ? { connectionOwnerId: step.connectionOwnerId } : {}) } };
      }
      const allowed = async () => await authorize(authorizationTrace) && await workflowConnectionPrincipal(env, {
        orgId, agentId: step.agentId, source: step.source, ownerId: owner, actorId,
      });
      const principal = await allowed();
      if (!principal) return { status: 'failed', error: 'The workflow owner or run actor no longer has access to this Agent connection.' };
      const query = render(step.query, scope).slice(0, 200);
      if (!query.trim()) return { status: 'failed', error: 'The connection search query is empty.' };
      const found = step.source === 'notion'
        ? await searchNotion(env, principal.actor.github_id, query).catch(() => null)
        : await searchGithubIssues({ github_id: String(principal.actor.github_id) }, orgId, query, env, principal.credentialSource).catch(() => null);
      if (!await allowed()) return { status: 'failed', error: 'Connection access changed while the search was running; the result was discarded.' };
      if (!Array.isArray(found)) return { status: 'failed', error: 'The connected source could not return search results.' };
      const output = formatSourcesForModel(found).slice(0, 4000);
      return { status: 'ok', output, connection: { agentId: step.agentId, source: step.source, action: 'search', query, actorId } };
    }
    case "add_row": {
      const canUseTable = await mayWriteTableRecords(db, orgId, step.tableId, owner);
      authorizationTrace.record('table', step.tableId, canUseTable);
      if (!canUseTable) return { status: "failed", error: "Table access required." };
      const writeGuard = workflowRowSourceWriteGuard({ orgId, runId, workflow, runTrigger, scope, owner });
      const r = await addRow(db, orgId, step.tableId, renderValues(step.values, scope), `workflow:${workflow.id}`, undefined, owner, writeGuard, { deferWrite: true });
      if (r.error) return { status: "failed", error: r.error };
      const event=await prepareWorkflowRowEvent(db,{orgId,table:r.table,row:r.row,by:`workflow:${workflow.id}`,depth:depth+1});
      return { status: "ok", output: r.row.id, rowId: r.row.id,
        __workflowLocalEffects: { statements: [r.statement,event.statement], afterCommit: async () => {
          await auditAppRowChange(env,null,{orgId,tableId:r.table.id,table:r.table,rowId:r.row.id,action:'create',actor:{type:'user',id:String(owner)},after:r.row,source:'workflow'});
          await drainWorkflowRowEvents(env,{eventId:event.id,limit:1});
        } } };
    }
    case "update_row": {
      const tableId = step.tableId || scope.input?.tableId || (workflow.trigger?.type==='app_record_change'?await appEntityTable(db,orgId,workflow.trigger.appId,workflow.trigger.entityId):null);
      // Both aliases expose the same legacy flattened event input, where a
      // user field can replace the system ID. Never silently target another row.
      if (step.rowId && ['row', 'app_record_change'].includes(runTrigger)) {
        let ambiguous = false;
        String(step.rowId).replace(templatePattern(), (_, path) => {
          const { value, keys } = resolveTemplatePath(scope, path);
          const rowKey = ['row', 'before'].includes(keys[0]) ? keys[1]
            : keys[0] === 'input' && ['row', 'before'].includes(keys[1]) ? keys[2] : null;
          if (rowKey && (!identityAliases || identityAliases.includes(rowKey)) && (!implicitRowId || templateValue(value) !== implicitRowId)) ambiguous = true;
          return _;
        });
        if (ambiguous) return { status: 'failed', error: 'The row.id update target is ambiguous. Use the event record ID or an explicit user column value from input.rowFields, input.beforeFields or input.records.0.data.' };
      }
      const rowId = step.rowId ? render(step.rowId, scope) : implicitRowId;
      if (tableId) {
        const canUseTable = await mayWriteTableRecords(db, orgId, tableId, owner);
        authorizationTrace.record('table', tableId, canUseTable);
        if (!canUseTable) return { status: "failed", error: "Table access required." };
      }
      if (!step.rowId && runTrigger === 'row' && !rowId) return { status: "failed", error: "The source record ID was not preserved for this older run. Start a new run to update the intended record safely." };
      if (!tableId || !rowId) return { status: "failed", error: "No row to change." };
      const observedRowVersion = (String(scope.row?.__rowId || '') === String(rowId) ? scope.row?.updatedAt : null)
        || scope.input?.records?.find(record => String(record?.recordId || '') === String(rowId))?.updatedAt
        || (await getRow(db, orgId, tableId, rowId))?.updatedAt;
      if (!observedRowVersion) return { status: 'failed', error: 'The row version is unavailable. Reload the source record before updating it.' };
      const writeGuard = workflowRowSourceWriteGuard({ orgId, runId, workflow, runTrigger, scope, owner });
      const r = await updateRow(db, orgId, tableId, rowId, renderValues(step.values, scope), `workflow:${workflow.id}`, observedRowVersion, undefined, owner, writeGuard, { deferWrite: true });
      if (r.error) return { status: "failed", error: r.error };
      const event=await prepareWorkflowRowEvent(db,{orgId,table:r.table,before:r.before,row:r.row,by:`workflow:${workflow.id}`,depth:depth+1});
      return { status: "ok", output: rowId, rowId,
        __workflowLocalEffects: { statements: [r.statement,event.statement], afterCommit: async () => {
          await auditAppRowChange(env,null,{orgId,tableId:r.table.id,table:r.table,rowId:r.row.id,action:'update',actor:{type:'user',id:String(owner)},before:r.before,after:r.row,source:'workflow'});
          await drainWorkflowRowEvents(env,{eventId:event.id,limit:1});
        } } };
    }
    case "approval": {
      // Checked again here: a placeholder names someone only now, and a
      // fixed login may have left the workspace since the workflow was saved.
      const to = await approverIn(db, orgId, render(step.to, scope));
      if (!to) return { status: "failed", error: "Nobody by that name here." };
      // One card for each approval in the run, so a decision on an earlier
      // one can never be taken as the answer to a later one, and the earlier
      // card is kept as it was decided.
      let context = `Workflow: ${workflow.name}`;
      let remoteMcpApproval = null;
      const next = workflow.steps[number];
      if (next?.type === 'connection' && next.source === 'remote_mcp') {
        const tool = (await remoteMcpTools(db, orgId, { workflowWritable: true }).catch(() => []))
          .find(item => item?._remote?.serverId === next.serverId && item?._remote?.toolName === next.toolName);
        if (!tool) return { status: 'failed', error: 'The approved Remote MCP tool is no longer available. No request was sent.' };
        const connectionActorId = workflowConnectionActorId(runActor, workflow.id, workflow.createdBy) || workflow.createdBy;
        const principalTool = workflowRemoteMcpPrincipalTool(tool, next, connectionActorId);
        const args = renderRemoteMcpArguments(next.args, scope);
        const encodedArgs = JSON.stringify(args);
        if (new TextEncoder().encode(encodedArgs).length > 12_000)
          return { status: 'failed', error: 'The approved Remote MCP arguments are too large to show in full. No request was sent.' };
        if (tool._remote?.requiresApproval) remoteMcpApproval = {
          approvalStep: number,
          connectionStep: number + 1,
          serverId: next.serverId,
          toolName: next.toolName,
          ...(next.connectionOwnerId ? { connectionOwnerId: next.connectionOwnerId } : {}),
          argsHash: await remoteMcpArgumentsHash(args),
          toolDescriptorHash: await remoteMcpToolDescriptorHash(principalTool),
        };
        const connectionOwner = next.connectionOwnerId ? await getUserByGithubId(db, next.connectionOwnerId).catch(() => null) : null;
        const sharedLabel = next.connectionOwnerId ? ` · shared by ${connectionOwner?.name || connectionOwner?.login || 'another workspace member'}` : '';
        context = `Workflow: ${workflow.name}\nApproved next action: ${tool.title}${sharedLabel}\nArguments: ${encodedArgs}`;
      }
      const card = {
        id: `wf-${runId}-${number}`,
        recipientUserID: to.login,
        senderUserID: to.login,
        type: "approval",
        title: render(step.title, scope).slice(0, 120),
        summary: render(step.summary || "", scope).slice(0, 600),
        context,
        priority: "medium",
        status: "pending",
        createdAt: now(),
        sourceApp: "Workflow",
        sourceDetail: workflow.name,
        requestedBy: { login: to.login, name: workflow.name },
        workflowApproval: { runId, workflowId: workflow.id, step: number, ...(remoteMcpApproval ? { remoteMcp: remoteMcpApproval } : {}) },
      };
      if (!await saveWorkflowApprovalCard(db, orgId, card, { runId, ownerId: owner })) {
        return { status: "failed", error: "The workflow source or approver access changed before the approval was created." };
      }
      await appendCardEvent(db, orgId, { cardId: card.id, type: "created", actorUserId: to.login, note: "workflow", snapshot: card }).catch(() => {});
      const shown = await localizeForRecipient(env, orgId, card).catch(() => card);
      await announceCards(env, orgId, [shown]).catch(() => {});
      if (anyChannelConfigured(env)) await notifyCard(env, { card: shown, kind: "created", excludeLogin: null, orgId }).catch(() => {});
      return { status: "waiting", cardId: card.id, output: `Waiting for ${to.name || to.login}` };
    }
    case "followup": {
      // Scheduled as the workflow's maker, the person whose access it acts
      // with: the follow-up checks that access now and again when it is due,
      // and that person pays for its answer. The run's log is what says a
      // workflow made it.
      const r = await scheduleFollowup(db, {
        orgId, channel: step.channel, agentId: step.agentId || null, instruction: render(step.text, scope),
        dueAt: new Date(Date.now() + step.minutes * 60000).toISOString(), by: owner,
        workflowFence: { runId, ownerId: owner, agentId: step.agentId || null },
        ...(runTrigger === 'app_record_change' ? { sourceAppId: workflow.trigger.appId, sourceEntityId: workflow.trigger.entityId, sourceTableId: scope.input?.tableId || null } : {}),
        ...(workflow.automationReleaseId?{originWorkflowId:workflow.id,originReleaseId:workflow.automationReleaseId}:{}),
      });
      return r.error ? { status: "failed", error: r.error } : { status: "ok", output: r.followup.id };
    }
    default:
      return { status: "failed", error: "Unknown step." };
  }
}

/// A workflow's approval card, decided: approve carries the run on,
/// decline ends it. Once only, only by the person it was made to, and only
/// for the approval the run waits on now: an answer to an earlier one in the
/// same run settles nothing.
export async function settleWorkflowApproval(env, orgId, card) {
  const ref = card?.workflowApproval;
  if (!ref?.runId) return null;
  const action = card.decision?.action;
  const run = await getRun(env.DB, orgId, ref.runId);
  const codeWriteResume=Boolean(ref.codeWrite)&&run?.status==='running'&&run.cardId===card.id;
  if (!run || run.status !== "waiting"&&!codeWriteResume || run.cardId !== card.id) return null;
  if (ref.step !== undefined && ref.step !== run.nextStep) return null;
  if (card.decision?.actorUserID && card.decision.actorUserID !== card.recipientUserID) return null;
  const approved = action === "approve" || action === "choose";
  if (!approved && action !== "decline") return null;
  const claimed = codeWriteResume?{meta:{changes:1}}:await env.DB
    .prepare(`UPDATE hx_workflow_runs SET status = 'running'
      WHERE id = ?1 AND org_id = ?2 AND status = 'waiting' AND card_id = ?3
        AND ${workflowApprovalClaimAuthority({ org: '?2', runId: '?1', recipientLogin: '?4' })}`)
    .bind(run.id, orgId, card.id, card.recipientUserID)
    .run();
  if (!claimed.meta?.changes) return null;
  if(ref.codeWrite){
    const approvalAt=Date.now();
    const approvalLease=await env.DB.prepare(`UPDATE hx_workflow_node_checkpoints SET lease_until=?1 WHERE org_id=?2 AND run_id=?3 AND node_id='program'
      AND status='running' AND lease_until<=?4 AND EXISTS(SELECT 1 FROM hx_workflow_activations a JOIN hx_gateway_jobs j
        ON j.org_id=a.org_id AND j.id=a.job_id WHERE a.org_id=?2 AND a.run_id=?3 AND a.job_id=?5 AND a.node_id='program'
          AND a.node_owner=hx_workflow_node_checkpoints.owner AND a.node_attempt=hx_workflow_node_checkpoints.attempt AND j.status='succeeded')`)
      .bind(approvalAt+90000,orgId,run.id,approvalAt,ref.codeWrite.jobId).run();
    if(!approvalLease.meta?.changes)return getRun(env.DB,orgId,run.id);
    const saved=await env.DB.prepare(`SELECT d.definition,j.result FROM hx_workflow_activations a
      JOIN hx_workflow_run_definitions d ON d.org_id=a.org_id AND d.run_id=a.run_id
      JOIN hx_gateway_jobs j ON j.org_id=a.org_id AND j.id=a.job_id
      WHERE a.org_id=?1 AND a.run_id=?2 AND a.job_id=?3 AND a.node_id='program'`).bind(orgId,run.id,ref.codeWrite.jobId).first();
    let definition,programResult;try{definition=JSON.parse(saved?.definition||'null');programResult=JSON.parse(saved?.result||'{}')}catch{return null;}
    const staged=Array.isArray(programResult.connectionWrites)?programResult.connectionWrites:[];
    const write=ref.codeWrite,step=definition?.steps?.[0],writes=Array.isArray(write.writes)?write.writes:
      (typeof write.operationId==='string'&&Object.hasOwn(write,'body')?[{appId:write.appId,name:write.name,ownerId:write.ownerId,version:write.version,method:write.method,operationId:write.operationId,body:write.body}]:[]),sourceBindings=Array.isArray(write.sources)?write.sources:[write],boundSources=new Map();
    for(const binding of sourceBindings){
      const source=step?.sourceConnections?.find(item=>item.appId===binding.appId&&item.name===binding.name);
      if(!source||source.method==='GET'||source.write!==true||String(source.ownerId)!==String(write.ownerId)||String(source.ownerId)!==String(binding.ownerId)||source.version!==binding.version||source.method!==binding.method){
        await settleWorkflowProgram(env.DB,write.jobId,env,{writeDecision:true});return getRun(env.DB,orgId,run.id);
      }
      boundSources.set(`${source.appId}\0${source.name}`,source);
    }
    const sourceFor=item=>boundSources.get(`${item?.appId}\0${item?.name}`);
    if(!approved){await settleWorkflowProgram(env.DB,write.jobId,env,{writeDecision:true,declined:true});return getRun(env.DB,orgId,run.id);}
    if(!writes.length||writes.length>3||!boundSources.size||JSON.stringify(staged)!==JSON.stringify(writes)||new Set(writes.map(item=>item.operationId)).size!==writes.length
      ||writes.some(item=>{const source=sourceFor(item);return !source||item.ownerId!==source.ownerId||item.version!==source.version||item.method!==source.method||typeof item.operationId!=='string'||!item.body||typeof item.body!=='object'||Array.isArray(item.body)})){
      await settleWorkflowProgram(env.DB,write.jobId,env,{writeDecision:true});return getRun(env.DB,orgId,run.id);
    }
    for(const source of boundSources.values()){
      const current=await appConnectionsForViewer(env.DB,orgId,source.appId,definition.createdBy).catch(()=>({error:'unavailable'}));
      if(current.error||!current.connections?.some(item=>item.name===source.name&&String(item.ownerId)===String(source.ownerId)&&Number(item.version)===source.version&&item.method===source.method&&Number(item.enabled)===1)){
        await settleWorkflowProgram(env.DB,write.jobId,env,{writeDecision:true});return getRun(env.DB,orgId,run.id);
      }
    }
    let approvedWrite=true;const externalWriteResults=[];
    for(const [index,item] of writes.entries()){
      const source=sourceFor(item);
      const requestId='wf-'+hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`${run.id}\0${source.appId}\0${source.name}\0${item.operationId}`))));
      const bodyHash=hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(item.body)))));
      let dispatch;
      const prior=await env.DB.prepare(`SELECT body_hash,status FROM hx_app_connection_requests WHERE org_id=?1 AND app_id=?2 AND created_by=?3 AND request_id=?4`)
        .bind(orgId,source.appId,source.ownerId,requestId).first().catch(()=>null);
      if(prior){
        if(prior.body_hash===bodyHash&&prior.status==='succeeded'){externalWriteResults.push({appId:source.appId,name:source.name,method:source.method,operationId:item.operationId,status:'sent'});continue;}
        externalWriteResults.push({appId:source.appId,name:source.name,method:source.method,operationId:item.operationId,status:'unknown'});
        externalWriteResults.push(...writes.slice(index+1).map(pending=>{const bound=sourceFor(pending);return {appId:bound.appId,name:bound.name,method:bound.method,operationId:pending.operationId,status:'not_sent'}}));
        approvedWrite=false;break;
      } else {
      const authorize=async()=>{
        const live=await env.DB.prepare(`SELECT r.status,r.workflow_id,d.definition,w.enabled FROM hx_workflow_runs r
          JOIN hx_workflow_run_definitions d ON d.org_id=r.org_id AND d.run_id=r.id
          JOIN hx_workflows w ON w.org_id=r.org_id AND w.id=r.workflow_id WHERE r.org_id=?1 AND r.id=?2`)
          .bind(orgId,run.id).first().catch(()=>null);
        if(!live||live.status!=='running'||Number(live.enabled)!==1||live.workflow_id!==definition.id||live.definition!==saved.definition
          ||!await allowed(env.DB,orgId,definition.createdBy,'harness.build').catch(()=>false)
          ||!await workflowSourceMayRun(env.DB,orgId,run.workflowId,definition.createdBy).catch(()=>false))return false;
        const safety=await readWorkflowSafety(env.DB,orgId,run.workflowId).catch(()=>null);
        if(!safety||safety.paused_at||safety.generation!==definition.safetyGeneration)return false;
        if(await getMode(env.DB,orgId)==='harness'&&!await workspaceBudgetAdmission(env.DB,orgId).then(result=>result.allowed).catch(()=>false))return false;
        const bound=await appConnectionsForViewer(env.DB,orgId,source.appId,definition.createdBy).catch(()=>({error:'unavailable'}));
        return Boolean(!bound.error&&bound.connections.some(item=>item.name===source.name&&String(item.ownerId)===String(source.ownerId)&&Number(item.version)===source.version&&item.method===source.method&&Number(item.enabled)===1));
      };
      dispatch=await invokeAppConnection(env,orgId,source.appId,definition.createdBy,{name:source.name,version:source.version,expectedOwnerId:source.ownerId,body:item.body,requestId},{additionalAuthorize:authorize}).catch(()=>({error:'The external write failed.'}));
      if(dispatch?.error){
        const raced=await env.DB.prepare(`SELECT body_hash,status FROM hx_app_connection_requests WHERE org_id=?1 AND app_id=?2 AND created_by=?3 AND request_id=?4`)
          .bind(orgId,source.appId,source.ownerId,requestId).first().catch(()=>null);
        if(raced?.body_hash===bodyHash&&raced.status==='succeeded')externalWriteResults.push({appId:source.appId,name:source.name,method:source.method,operationId:item.operationId,status:'sent'});
        else{
          externalWriteResults.push({appId:source.appId,name:source.name,method:source.method,operationId:item.operationId,status:'unknown'});
          externalWriteResults.push(...writes.slice(index+1).map(pending=>{const bound=sourceFor(pending);return {appId:bound.appId,name:bound.name,method:bound.method,operationId:pending.operationId,status:'not_sent'}}));
          approvedWrite=false;break;
        }
      }else{
        externalWriteResults.push({appId:source.appId,name:source.name,method:source.method,operationId:item.operationId,status:'sent'});
      }
      }
    }
    await settleWorkflowProgram(env.DB,write.jobId,env,{approvedWrite,writeDecision:true,externalWriteResults});
    return getRun(env.DB,orgId,run.id);
  }
  const log = run.log;
  const last = log.length - 1;
  if (last >= 0) {
    const decidedAt = now();
    const startedAt = log[last].startedAt;
    log[last] = { ...log[last], operationId: log[last].operationId || `workflow:${run.id}:step:${log[last].step}`,
      ...(startedAt ? { finishedAt: decidedAt, durationMs: Math.max(0, Date.parse(decidedAt) - Date.parse(startedAt)) } : {}),
      at: decidedAt, status: approved ? "ok" : "declined",
      ...(approved && card.workflowApproval?.remoteMcp ? { remoteMcpApproval: {
        ...card.workflowApproval.remoteMcp, runId: run.id, workflowId: run.workflowId,
        approvedBy: card.decision?.actorUserID || card.recipientUserID, decidedAt,
      } } : {}),
      output: `${approved ? "Approved" : "Declined"} by ${(await getUserByLogin(env.DB, card.recipientUserID).catch(() => null))?.name || card.recipientUserID}${card.decision?.note ? `: ${card.decision.note}` : ""}` };
  }
  if (!approved) {
    await env.DB.batch([env.DB.prepare("UPDATE hx_workflow_runs SET status = 'declined', log = ?1, finished_at = ?2 WHERE id = ?3 AND org_id = ?4").bind(JSON.stringify(log), now(), run.id, orgId),...workflowSettlementStatements(env.DB,orgId,run.id)]);
    return getRun(env.DB, orgId, run.id);
  }
  await env.DB.prepare("UPDATE hx_workflow_runs SET log = ?1 WHERE id = ?2 AND org_id = ?3").bind(JSON.stringify(log), run.id, orgId).run();
  return continueRun(env, { orgId, runId: run.id });
}

// ── Triggers ────────────────────────────────────────────────────────────

const whereHolds = (where, values, columns) => {
  if (!where) return true;
  return Object.entries(where).every(([k, allowed]) => {
    const col = columns.find((c) => c.id === k || c.name.toLowerCase() === String(k).toLowerCase());
    const key = col?.id || k;
    if (!Object.hasOwn(values || {}, key)) return false;
    const value = values[key];
    return Array.isArray(allowed) ? allowed.includes(value) : value === allowed;
  });
};

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

export async function workflowStepFingerprint(step) {
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonicalJson(step)));
 return hex(new Uint8Array(digest));
}

async function appRecordWorkflows(db, orgId, tableId, {strict=false}={}) {
  let results;
  try { ({results}=await db.prepare(`SELECT w.* FROM hx_workflows w
    WHERE w.org_id=?1 AND w.enabled=1 AND json_extract(w.trigger,'$.type')='app_record_change'
      AND EXISTS(SELECT 1 FROM hx_apps a WHERE a.org_id=w.org_id AND a.id=json_extract(w.trigger,'$.appId')
        AND ((a.table_id=?2 AND json_extract(w.trigger,'$.entityId')='primary') OR EXISTS(
          SELECT 1 FROM hx_app_entities e WHERE e.org_id=a.org_id AND e.app_id=a.id AND e.table_id=?2
            AND e.entity_key=json_extract(w.trigger,'$.entityId'))))`).bind(orgId, tableId).all()); }
  catch(error) { if(strict)throw error; return []; }
  return results || [];
}

async function startAppRecordRuns(env, { orgId, table, before, row, by, depth, strict=false }) {
  const isDelete = row == null;
  const event = isDelete ? 'delete' : before ? 'update' : 'insert';
  if (!isDelete && before && !valuesChanged(before.values, row.values)) return 0;
  let started = 0;
  for (const record of await appRecordWorkflows(env.DB, orgId, table.id,{strict})) {
    const workflow = publicWorkflow(record), trigger = workflow.trigger;
    if (!trigger.events.includes(event) || (by === `workflow:${workflow.id}`)) continue;
    if (!(await mayUseApp(env.DB, orgId, trigger.appId, workflow.createdBy))) continue;
    // App predicates are flat AND conditions on the post-change fields. A
    // delete has no field payload by design, so a predicate never matches it.
    if (isDelete && trigger.when?.where) continue;
    if (!isDelete && !whereHolds(trigger.when?.where, row.values, table.columns)) continue;
    const appRecord = {
      event, appId: trigger.appId, entityId: trigger.entityId, recordId: (row || before).id,
      ...(!isDelete ? { updatedAt: row.updatedAt } : {}),
      ...(!isDelete ? { data: row.values || {} } : {}),
    };
    const rowEventHash = await rowEventFingerprint(table, before, row);
    const result = await startRun(env, {
      orgId, workflow, trigger: 'app_record_change', startedBy: by, depth,
      input: { tableId: table.id, rowIdentityAliases: isDelete ? ['id'] : rowIdentityAliases(table), records: [appRecord], totalCount: 1, truncated: false }, rowEventHash, rowEventPersistent:strict,
    });
    if (result?.id) started += 1;
  }
  return started;
}

/// A row added or changed: every enabled workflow watching that table runs,
/// when the change is the kind it watches and the row now matches. A
/// change that leaves the watched column as it was starts nothing.
export async function onRowChange(env, { orgId, table, before, row, by, depth = 0, strict=false }) {
  if (depth >= MAX_DEPTH) return 0;
  let results;
  try { ({results}=await env.DB
    .prepare("SELECT * FROM hx_workflows WHERE org_id = ?1 AND enabled = 1 AND json_extract(trigger, '$.type') = 'row' AND json_extract(trigger, '$.tableId') = ?2")
    .bind(orgId, table.id)
    .all()); }
  catch(error) { if(strict)throw error; results=[]; }
  let started = 0;
  for (const r of results || []) {
    const wf = publicWorkflow(r);
    const t = wf.trigger;
    if (!(await mayUseTable(env.DB, orgId, table.id, wf.createdBy))) continue;
    // A workflow's own change does not start the same workflow again.
    if (by === `workflow:${wf.id}`) continue;
    if (t.on === "deleted") continue;
    if (t.on === "added" && before) continue;
    if (t.on === "changed" && !before) continue;
    if (!whereHolds(t.where, row.values, table.columns)) continue;
    if (before && t.column) {
      const col = table.columns.find((c) => c.id === t.column || c.name.toLowerCase() === t.column.toLowerCase());
      if (!col) continue;
      const oldValue = Object.hasOwn(before.values || {}, col.id) ? before.values[col.id] : undefined;
      const newValue = Object.hasOwn(row.values || {}, col.id) ? row.values[col.id] : undefined;
      if (oldValue === newValue) continue;
    }
    // When the change already matched before, it is not news.
    if (before && t.where && whereHolds(t.where, before.values, table.columns) && !t.column) continue;
    // Ignore an update that changed only metadata. It is not a row-change
    // event and should not create a run (or make a retried no-op look new).
    if (before && !valuesChanged(before.values, row.values)) continue;
    const rowEventHash = await rowEventFingerprint(table, before, row);
    // Preserve only column values that can shadow row.id, including a column
    // renamed to ID. Other event inputs do not grow by a copy of their fields.
    const rowFields = rowIdentityFields(table, row.values), beforeFields = rowIdentityFields(table, before?.values);
    const run = await startRun(env, {
      orgId, workflow: wf, trigger: "row", startedBy: by, depth,
      input: { tableId: table.id, recordId: row.id, rowIdentityAliases: rowIdentityAliases(table), ...(Object.keys(rowFields).length ? { rowFields } : {}), ...(Object.keys(beforeFields).length ? { beforeFields } : {}), row: await rowScope(env.DB, orgId, table.id, row, table), before: before ? await rowScope(env.DB, orgId, table.id, before, table) : null },
      rowEventHash, rowEventPersistent:strict,
    });
    if (run?.id) started += 1;
  }
  started += await startAppRecordRuns(env, { orgId, table, before, row, by, depth, strict });
  return started;
}

/// A row deletion is an event without field data. Existing `any` triggers
/// keep their add/change meaning; deletion requires an explicit trigger.
export async function onRowDelete(env, { orgId, table, row, by, depth = 0, strict = false }) {
  if (depth >= MAX_DEPTH || !table?.id || !row?.id) return 0;
  let results;
  try { ({results}=await env.DB
    .prepare("SELECT * FROM hx_workflows WHERE org_id = ?1 AND enabled = 1 AND json_extract(trigger, '$.type') = 'row' AND json_extract(trigger, '$.tableId') = ?2")
    .bind(orgId, table.id)
    .all()); }
  catch(error) { if(strict)throw error; results=[]; }
  let started = 0;
  for (const r of results || []) {
    const wf = publicWorkflow(r);
    const t = wf.trigger;
    if (!(await mayUseTable(env.DB, orgId, table.id, wf.createdBy))) continue;
    if (by === `workflow:${wf.id}`) continue;
    if (t.on !== "deleted") continue;
    // Kylon's delete event omits record fields. Do not evaluate conditions
    // against the pre-delete row or expose that data to the run.
    if (t.where || t.column) continue;
    const rowEventHash = await rowEventFingerprint(table, row, null);
    const run = await startRun(env, {
      orgId, workflow: wf, trigger: "row", startedBy: by, depth,
      input: { tableId: table.id, event: "deleted", recordId: row.id, rowIdentityAliases: ['id'], row: { id: row.id } },
      rowEventHash, rowEventPersistent:strict,
    });
    if (run?.id) started += 1;
  }
  started += await startAppRecordRuns(env, { orgId, table, before: row, row: null, by, depth, strict });
  return started;
}

function valuesChanged(before = {}, after = {}) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const key of keys) {
    const hasBefore = Object.hasOwn(before || {}, key), hasAfter = Object.hasOwn(after || {}, key);
    if (hasBefore !== hasAfter) return true;
    const a = before[key], b = after[key];
    if (a && b && typeof a === "object" && typeof b === "object") {
      if (canonicalJson(a) !== canonicalJson(b)) return true;
    } else if (a !== b) return true;
  }
  return false;
}

/// The cron's part: scheduled workflows whose time has come.
export async function cleanupExpiredRowEventReceipts(db, at) {
  const timestamp = at instanceof Date ? at.toISOString() : at;
  const expiredRowReceiptOrgs = await db.prepare(`SELECT DISTINCT r.org_id FROM hx_workflow_row_receipts r
    WHERE r.expires_at<=?1 AND NOT EXISTS(SELECT 1 FROM hx_workflow_row_event_outbox o WHERE o.org_id=r.org_id AND o.status='pending' AND o.event_hash=r.event_hash) LIMIT 100`)
    .bind(timestamp).all();
  if (expiredRowReceiptOrgs.results.length) await db.batch(expiredRowReceiptOrgs.results.map(({ org_id }) =>
    db.prepare(`DELETE FROM hx_workflow_row_receipts WHERE org_id=?1 AND expires_at<=?2
      AND NOT EXISTS(SELECT 1 FROM hx_workflow_row_event_outbox o WHERE o.org_id=?1 AND o.status='pending' AND o.event_hash=hx_workflow_row_receipts.event_hash)`).bind(org_id, timestamp)));
}

export async function runDueWorkflows(env, { now: at = new Date(), limit = 25 } = {}) {
  await drainWorkflowRowEvents(env,{limit}).catch(error=>console.error('workflow row event drain failed',error?.message||error));
  // Before the scheduled starts below, so a workflow freed here runs this tick.
  await settleBlockedWorkflowRuns(env.DB,{at:at.getTime()}).catch(error=>console.error('blocked workflow run settlement failed',error?.message||error));
  // The scheduler enumerates workspaces globally; each payload deletion is
  // explicitly scoped to one workspace, like the runs started below.
  const expiredOrgs = await env.DB.prepare('SELECT DISTINCT org_id FROM hx_workflow_held_events WHERE expires_at<=?1 LIMIT 100')
    .bind(at.toISOString()).all();
  if (expiredOrgs.results.length) await env.DB.batch(expiredOrgs.results.map(({ org_id }) =>
    env.DB.prepare('DELETE FROM hx_workflow_held_events WHERE org_id=?1 AND expires_at<=?2').bind(org_id, at.toISOString())));
  const expiredReceiptOrgs = await env.DB.prepare('SELECT DISTINCT org_id FROM hx_workflow_webhook_receipts WHERE expires_at<=?1 LIMIT 100')
    .bind(at.toISOString()).all();
  if (expiredReceiptOrgs.results.length) await env.DB.batch(expiredReceiptOrgs.results.map(({ org_id }) =>
    env.DB.prepare('DELETE FROM hx_workflow_webhook_receipts WHERE org_id=?1 AND expires_at<=?2').bind(org_id, at.toISOString())));
  await cleanupExpiredRowEventReceipts(env.DB, at);
  const { results } = await env.DB
    // Every workspace's, by design: the cron's sweep. Each run then acts
    // only in its workflow's own org_id.
    .prepare("SELECT * FROM hx_workflows WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?1 ORDER BY next_run_at LIMIT ?2")
    .bind(at.toISOString(), limit)
    .all()
    .catch(() => ({ results: [] }));
  // Capture each occurrence in the same transaction that advances the next
  // tick. A later admission error can then retry this durable row.
  if (results?.length) {
    const capturedAt = at.toISOString();
    const statements = results.flatMap(r => {
      const wf = publicWorkflow(r);
      return [
        env.DB.prepare(`INSERT INTO hx_workflow_schedule_occurrences(org_id,workflow_id,scheduled_for,status,created_at,updated_at)
          SELECT ?1,?2,?3,'pending',?4,?4 WHERE EXISTS(SELECT 1 FROM hx_workflows WHERE org_id=?1 AND id=?2 AND enabled=1 AND next_run_at=?3)
          ON CONFLICT(org_id,workflow_id,scheduled_for) DO NOTHING`).bind(wf.orgId,wf.id,r.next_run_at,capturedAt),
        env.DB.prepare("UPDATE hx_workflows SET next_run_at=?1 WHERE id=?2 AND org_id=?4 AND enabled=1 AND next_run_at=?3")
          .bind(nextScheduledRunAt(wf.trigger,r.next_run_at,at),wf.id,r.next_run_at,wf.orgId),
      ];
    });
    await env.DB.batch(statements);
  }

  const pendingOccurrences = await env.DB.prepare(`SELECT o.org_id AS occurrence_org_id,o.workflow_id AS occurrence_workflow_id,
      o.scheduled_for,o.lease_owner,o.status AS occurrence_status,w.*
    FROM hx_workflow_schedule_occurrences o JOIN hx_workflows w ON w.org_id=o.org_id AND w.id=o.workflow_id
    WHERE w.enabled=1 AND w.archived_at IS NULL AND o.scheduled_for<=?1
      AND (o.status='pending' OR (o.status='processing' AND o.lease_until<=?1))
    ORDER BY o.scheduled_for,o.org_id,o.workflow_id LIMIT ?2`).bind(at.toISOString(),limit).all();
  let ran = 0;
  for (const occurrence of pendingOccurrences.results || []) {
    const owner = newId('schedule');
    const leaseUntil = new Date(at.getTime()+90_000).toISOString();
    const claimed = await env.DB.prepare(`UPDATE hx_workflow_schedule_occurrences SET status='processing',lease_owner=?1,lease_until=?2,updated_at=?3
      WHERE org_id=?4 AND workflow_id=?5 AND scheduled_for=?6 AND (status='pending' OR (status='processing' AND lease_until<=?3))`)
      .bind(owner,leaseUntil,at.toISOString(),occurrence.occurrence_org_id,occurrence.occurrence_workflow_id,occurrence.scheduled_for).run();
    if (!claimed.meta?.changes) continue;
    const wf = publicWorkflow(occurrence);
    try {
      const result = await startRun(env,{orgId:occurrence.occurrence_org_id,workflow:wf,trigger:'schedule',scheduledOccurrence:{scheduledFor:occurrence.scheduled_for,owner}});
      if (result?.id) ran += 1;
      else if (result?.status === 'skipped' || result?.status === 'paused') {
        await env.DB.prepare(`UPDATE hx_workflow_schedule_occurrences SET status='skipped',lease_owner=NULL,lease_until=NULL,updated_at=?1
          WHERE org_id=?2 AND workflow_id=?3 AND scheduled_for=?4 AND status='processing' AND lease_owner=?5`)
          .bind(at.toISOString(),occurrence.occurrence_org_id,occurrence.occurrence_workflow_id,occurrence.scheduled_for,owner).run();
      }
    } catch (e) {
      console.error('workflow run failed',e?.message);
      // If admission did not commit, make it available on the next cron tick.
      // If it did, the atomic startRun batch already changed it to started.
      await env.DB.prepare(`UPDATE hx_workflow_schedule_occurrences SET status='pending',lease_owner=NULL,lease_until=NULL,updated_at=?1
        WHERE org_id=?2 AND workflow_id=?3 AND scheduled_for=?4 AND status='processing' AND lease_owner=?5 AND run_id IS NULL`)
        .bind(at.toISOString(),occurrence.occurrence_org_id,occurrence.occurrence_workflow_id,occurrence.scheduled_for,owner).run().catch(()=>{});
    }
  }
  return ran;
}

/// New webhook credentials authenticate a timestamped HMAC over the event ID
/// and exact request body. Unrotated legacy credentials remain compatible: they
/// predate signing, their senders send the secret alone, and refusing them
/// would stop those integrations without warning. Rotating one turns signing on.
export async function handleWorkflowHook(request, env, url) {
  const m = url.pathname.match(/^\/hooks\/workflows\/([A-Za-z0-9_]+)$/);
  if (!m || request.method !== "POST") return null;
  // The secret belongs in the X-Hook-Secret header: a URL ends up in proxy and
  // access logs. Only a legacy credential, one the old UI handed out inside
  // its URL and that has not been rotated since, may still arrive as a query
  // parameter, and every reply to it says the parameter is deprecated.
  const headerSecret = request.headers.get("x-hook-secret") || "";
  const viaQuery = !headerSecret && url.searchParams.has("secret");
  const secret = headerSecret || (viaQuery ? url.searchParams.get("secret") || "" : "");
  const deprecation = viaQuery ? {
    deprecation: "true",
    warning: '299 - "The secret query parameter is deprecated. Send the secret in the X-Hook-Secret header, then rotate the webhook."',
  } : {};
  const reply = (body, status) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...deprecation } });
  const headerOnly = () => reply({ message: "Send the webhook secret in the X-Hook-Secret header. This webhook does not accept it as a query parameter." }, 400);
  // Counted per address, since a webhook carries no session. Generous, because
  // one integration platform may deliver for many workflows from one address.
  const limited = await enforce(env, request, "webhooks/workflow");
  if (limited) return limited;
  // By id alone, by design: the caller is outside every workspace, and the
  // secret checked below is what lets it in.
  const row = await env.DB.prepare("SELECT * FROM hx_workflows WHERE id = ?1").bind(m[1]).first();
  const wf = row && publicWorkflow(row);
  // What the run and held-event guards compare against: always the digest.
  let stored = row?.hook_secret || "";
  const legacy = Boolean(stored) && (stored.startsWith(LEGACY_HOOK_PREFIX) || !HOOK_DIGEST.test(stored));
  // Every refused query-parameter request gets the same answer, so it says
  // nothing about whether the workflow exists or its secret matched.
  if (viaQuery && !legacy) return headerOnly();
  let matches = false;
  if (secret && stored) {
    if (HOOK_DIGEST.test(stored)) matches = timingSafeEqual(await hookDigest(secret, stored.startsWith(LEGACY_HOOK_PREFIX) ? LEGACY_HOOK_PREFIX : "sha256:"), stored);
    else if (timingSafeEqual(secret, stored)) {
      matches = true;
      stored = (await sealLegacyHookSecret(env.DB, row)).hook_secret;
    }
  }
  if (viaQuery && (!wf || wf.trigger.type !== "webhook" || !matches)) return headerOnly();
  if (!wf || wf.trigger.type !== "webhook" || !matches) return reply({ message: "No such hook." }, 404);
  if (wf.archivedAt) return reply({ message: 'This workflow is archived. Restore it before sending webhook events.' }, 410);
  const bytes = new Uint8Array(await request.arrayBuffer());
  // Preserve the established 64,000-character input limit while bounding the
  // UTF-8 body allocation to the maximum encoding of that many characters.
  if (bytes.byteLength > 192000) return reply({ message: "Too large." }, 413);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return reply({ message: "Body must be valid UTF-8." }, 400); }
  if (text.length > 64000) return reply({ message: "Too large." }, 413);
  let incomingHookEvent = null;
  if (wf.webhookSignatureRequired) {
    const signature = await verifyWorkflowWebhook({
      secret,
      timestamp: request.headers.get('x-webhook-timestamp'),
      eventId: request.headers.get('x-webhook-event-id'),
      signature: request.headers.get('x-webhook-signature'),
      body: text,
    });
    if (!signature.valid) return reply({ message: "Invalid or expired webhook signature." }, 401);
    incomingHookEvent = { eventId: request.headers.get('x-webhook-event-id'), payloadHash: signature.payloadHash };
  }
  const input = parse(text, { text });
  const payload = input && typeof input === 'object' ? input : { text };
  if (!wf.enabled) {
    const held = await holdWorkflowEvent(env.DB, wf, stored, payload, incomingHookEvent);
    if (held.error) return reply({ message: held.error }, held.status);
    if (held.duplicate) return reply({ status: 'duplicate', eventId: held.id, runId: held.runId || undefined }, 200);
    return reply({ eventId: held.id, status: 'held', expiresAt: held.expiresAt }, 202);
  }
  const run = await startRun(env, { orgId: wf.orgId, workflow: wf, trigger: "webhook", input: payload, incomingHookSecret: stored, incomingHookEvent });
  if(run?.status==='paused'){
    const held=await holdWorkflowEvent(env.DB,wf,stored,payload,incomingHookEvent);
    if (held.error) return reply({message:held.error},held.status);
    if (held.duplicate) return reply({status:'duplicate',eventId:held.id,runId:held.runId||undefined},200);
    return reply({eventId:held.id,status:'held',expiresAt:held.expiresAt},202);
  }
  if (run?.status === 'duplicate') return reply({ status: 'duplicate', runId: run.runId || undefined, eventId: run.eventId || undefined }, 200);
  if (run?.status === 'conflict') return reply({ message: 'This event ID was already used for a different payload.' }, 409);
  if (run?.status === 'skipped') return reply(run, 202);
  if (!run) return reply({ message: 'The webhook changed. Retry this delivery with its current URL.' }, 409);
  return reply({ runId: run?.id, status: run?.status }, 202);
}

function timingSafeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}
