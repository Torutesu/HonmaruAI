import {workflowActivationState} from './workflowActivationState.js';
import {settleWorkflowProgram,renewWorkflowProgramLease,WORKFLOW_PROGRAM_TIMEOUT_MS,WORKFLOW_PROGRAM_RESULT_GRACE_MS,workflowProgramJobAccess,workflowProgramAccessCTE} from './workflowCodeJobs.js';
import {WorkflowStateInputError} from './workflowState.js';
import {cleanWorkflowMessageDrafts} from './workflowMessageDrafts.js';
import { enqueueExecution, jobView, readExecution, cancelExecution, nativeBrowserActionAllowed, browserConversationAllowed } from './executions.js';
import { HARNESS_TOOLS, callHarnessTool } from './mcpTools.js';
import { mayRunAgent } from './agents.js';
import { getMode } from './mode.js';
import { handleRemoteMcpEgressNode, expireRemoteMcpEgress, cancelRemoteMcpEgressForGateway } from './remoteMcpEgress.js';
import {restoreAgentsForGateway,drainAgentFallbackNotifications} from './agentFallback.js';
// Outbound-only execution nodes. A node token grants access to one workspace's
// assigned jobs, never to workspace files, agent memories or integration keys.
import { member, json } from './routes.js';
import { enforceSubject } from '../ratelimit.js';
import { allowed } from '../permissions.js';
import { aad, isSealed, openField } from '../secrets.js';
import { mayUseApp } from './resourceAccess.js';
const now = () => Date.now();
const id = () => crypto.randomUUID();
const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), b => b.toString(16).padStart(2, '0')).join('');
const secret = () => `${crypto.randomUUID()}${crypto.randomUUID()}`;
const failure = (message, status = 400) => json({ message }, status);
const activeMember = `(EXISTS (SELECT 1 FROM memberships m WHERE m.org_id = hx_gateway_jobs.org_id AND m.user_github_id = hx_gateway_jobs.created_by AND LOWER(TRIM(COALESCE(m.role,'guest'))) != 'guest') AND NOT EXISTS (SELECT 1 FROM hx_app_action_jobs j WHERE j.job_id=hx_gateway_jobs.id AND NOT EXISTS (SELECT 1 FROM hx_apps a LEFT JOIN hx_app_access p ON p.org_id=a.org_id AND p.app_id=a.id WHERE a.org_id=j.org_id AND a.id=j.app_id AND (COALESCE(p.visibility,'workspace')='workspace' OR a.created_by=hx_gateway_jobs.created_by))))`;
const ACP_QUEUE_RETENTION_MS = 24 * 60 * 60 * 1000;

async function failBrowserJobAfterAuthorizationLoss(db, { jobId, gatewayId, leaseHash, at }) {
  const result = JSON.stringify({ status: 'failed', stdout: '', stderr: 'Browser access was revoked while this execution was running.', exitCode: 1 });
  return db.prepare(`UPDATE hx_gateway_jobs SET status='failed',result=?5,finished_at=?4,lease_hash=NULL
    WHERE id=?1 AND gateway_id=?2 AND lease_hash=?3 AND status='running'
      AND (COALESCE(json_extract(payload,'$.browserTools'),0)=1 OR COALESCE(json_extract(payload,'$.nativeBrowserAction'),0)=1)`)
    .bind(jobId,gatewayId,leaseHash,at,result).run();
}


export const isGatewayNodeRoute = pathname => /^\/gateways\/(?:claim|jobs\/[^/]+\/(?:heartbeat|finish|state|mcp|progress|log|browser|browser-action|browser-frame)|remote-mcp\/(?:claim|jobs\/[^/]+\/(?:heartbeat|finish)))\/?$/.test(pathname);

const ACP_READ_ONLY_TOOLS = new Set(['list_apps','read_app','list_tables','query_rows','list_workflows','list_followups']);
const acpReadTools = () => HARNESS_TOOLS.filter(tool => ACP_READ_ONLY_TOOLS.has(tool.name))
  .map(({name,title,description,inputSchema}) => ({name,title,description,inputSchema}));

function cleanAcpProgress(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const kinds = new Set(['reply', 'thinking', 'tool', 'plan']);
  if (!kinds.has(value.kind) || typeof value.title !== 'string') return null;
  const title = value.title.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!title) return null;
  const status = ['pending', 'in_progress', 'completed', 'failed'].includes(value.status) ? value.status : null;
  const progress = { kind: value.kind, title, ...(status ? { status } : {}) };
  if (value.kind === 'plan') {
    if (!Array.isArray(value.steps) || value.steps.length > 8) return null;
    const steps = value.steps.map(step => {
      if (!step || typeof step.title !== 'string') return null;
      const stepTitle = step.title.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
      if (!stepTitle) return null;
      return { title: stepTitle, status: ['pending', 'in_progress', 'completed'].includes(step.status) ? step.status : 'pending' };
    });
    if (steps.some(step => !step)) return null;
    progress.steps = steps;
  }
  return progress;
}

const MAX_RUNTIME_LOG_CHARS = 4000;

function cleanRuntimeLog(input) {
  if (!Number.isSafeInteger(input?.sequence) || input.sequence < 1 || typeof input.text !== 'string') return null;
  const text = input.text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').slice(-MAX_RUNTIME_LOG_CHARS);
  return text && new TextEncoder().encode(text).length <= 16000 ? { text, sequence: input.sequence } : null;
}

const runtimeLogColumns = 'runtime_log=?5, runtime_log_seq=?6, runtime_log_at=?4';
const runtimeLogGuard = `runtime_log_seq<?6
  AND COALESCE(json_extract(payload,'$.appAction'),0)=1
  AND EXISTS(SELECT 1 FROM hx_app_action_jobs j WHERE j.org_id=hx_gateway_jobs.org_id AND j.job_id=hx_gateway_jobs.id
    AND j.created_by=hx_gateway_jobs.created_by AND j.app_id=?7)`;

async function runtimeLogApp(db, guard, jobKey) {
  const current = await db.prepare(`${workflowProgramAccessCTE('?4')} SELECT payload,created_by,org_id FROM hx_gateway_jobs WHERE ${guard}`)
    .bind(...jobKey).first();
  if (!current || JSON.parse(current.payload).appAction !== true) return null;
  const appAction = await db.prepare('SELECT app_id FROM hx_app_action_jobs WHERE org_id=?1 AND job_id=?2 AND created_by=?3')
    .bind(current.org_id, jobKey[0], current.created_by).first();
  if (!appAction || !(await allowed(db,current.org_id,current.created_by,'harness.build')) ||
      !(await mayUseApp(db,current.org_id,appAction.app_id,current.created_by))) return null;
  return appAction.app_id;
}

async function acpWorkspacePrincipal(db, row, payload) {
  if (await getMode(db, row.org_id) !== 'harness' || !(await allowed(db,row.org_id,row.created_by,'harness.build'))) return null;
  const agent = await db.prepare(`SELECT id,scope,owner_login FROM custom_agents
    WHERE org_id=?1 AND id=?2 AND provider='acp' AND deleted_at IS NULL`).bind(row.org_id,payload.agentId).first();
  if (!agent || !(await mayRunAgent(db,row.org_id,agent,row.created_by))) return null;
  const person = await db.prepare('SELECT login FROM users WHERE github_id=?1').bind(String(row.created_by)).first();
  return person?.login ? {orgId:row.org_id,githubId:String(row.created_by),login:person.login} : null;
}

async function acpBrowserAllowed(db, row, payload) {
  if (payload?.acp !== true || payload?.browserTools !== true || typeof payload.browserIdentity !== 'string' ||
      typeof payload.agentKey !== 'string' || await getMode(db, row.org_id) !== 'harness' ||
      !(await allowed(db, row.org_id, row.created_by, 'harness.build')) ||
      !(await browserConversationAllowed(db,row.org_id,row.created_by,payload.browserContext))) return false;
  const teammate = await db.prepare(`SELECT a.id,a.scope,a.owner_login,t.remote
    FROM ai_teammates t JOIN custom_agents a ON a.org_id=t.org_id AND a.id=t.agent_id
    WHERE t.org_id=?1 AND t.agent_id=?2 AND t.enabled=1 AND t.provider IN ('acp','hermes','grok-build','antigravity-cli')
      AND a.deleted_at IS NULL AND json_valid(t.remote)=1
      AND json_extract(t.remote,'$.browserTools')=1
      AND json_extract(t.remote,'$.gatewayId')=?3
      AND json_extract(t.remote,'$.agentKey')=?4`).bind(row.org_id, payload.browserIdentity, row.gateway_id, payload.agentKey).first();
  return Boolean(teammate && await mayRunAgent(db, row.org_id, teammate, row.created_by));
}

async function desktopControlStillAuthorized(env, orgId, jobId, input) {
  const hasController = input?.controllerId !== undefined;
  const hasExpiry = input?.controlExpiresAt !== undefined;
  if (!hasController && !hasExpiry) return true;
  if (!hasController || !hasExpiry || typeof input.controllerId !== 'string' || !Number.isFinite(input.controlExpiresAt)) return false;
  const relay = env.ORG_RELAY.get(env.ORG_RELAY.idFromName(orgId));
  const response = await relay.fetch(`https://relay.invalid/desktop/authorize-control?orgId=${encodeURIComponent(orgId)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jobId, controllerId: input.controllerId, expiresAt: input.controlExpiresAt }),
  }).catch(() => null);
  return response?.ok === true;
}

export async function expireGatewayJobs(db, at = now(), env = null) {
  if (env?.DATA_KEY) {
    const { results: orgs = [] } = await db.prepare(`SELECT DISTINCT org_id AS id FROM hx_remote_mcp_egress
      WHERE expires_at<=?1 OR deadline<=?1 ORDER BY org_id LIMIT 500`).bind(at).all();
    for (const org of orgs) await expireRemoteMcpEgress(db, org.id, at);
  }
  const result=await db.prepare(`${workflowProgramAccessCTE('?1')} UPDATE hx_gateway_jobs SET status = 'failed', finished_at = ?1, lease_hash = NULL,
    result = '{"error":"Execution lease or requester access expired."}'
    WHERE (status = 'running' AND (lease_until <= ?1 OR deadline <= ?1 OR NOT ${activeMember} OR NOT ${workflowProgramJobAccess}))
       OR (status = 'queued' AND (created_at < ?1 - CASE WHEN json_extract(payload,'$.acp')=1 THEN ${ACP_QUEUE_RETENTION_MS} ELSE 3600000 END OR NOT ${activeMember} OR NOT ${workflowProgramJobAccess}
        OR (json_extract(payload,'$.workflowProgram')=1 AND created_at < ?1 - 180000)))`).bind(at).run();
  // Also recover a committed node result whose HTTP response/settlement was
  // interrupted. Bound the cron/claim work; later ticks drain the remainder.
  const pending=await db.prepare(`SELECT a.job_id FROM hx_workflow_activations a
   JOIN hx_gateway_jobs j ON j.id=a.job_id AND j.org_id=a.org_id
   JOIN hx_workflow_runs r ON r.id=a.run_id AND r.org_id=a.org_id
   JOIN hx_workflow_run_definitions d ON d.run_id=r.id AND d.org_id=r.org_id
   JOIN hx_workflow_node_checkpoints c ON c.org_id=a.org_id AND c.run_id=a.run_id AND c.node_id=a.node_id AND c.owner=a.node_owner AND c.attempt=a.node_attempt
   WHERE r.status='running' AND j.status IN ('succeeded','failed','timed_out','cancelled')
    AND c.status IN ('running','unknown') AND a.node_id='program'
   ORDER BY j.finished_at,a.job_id LIMIT 25`).all();
  for(const row of pending.results||[])await settleWorkflowProgram(db,row.job_id,env);
  return result;
}

export async function handleGateways(request, env, url, input) {
  const parts = url.pathname.split('/').filter(Boolean);
  const db = env.DB;
  const nodeRoute = isGatewayNodeRoute(url.pathname);
  if (nodeRoute) {
    if (request.method !== 'POST') return failure('Method not allowed.', 405);
    const token = request.headers.get('authorization')?.match(/^Bearer (hgw_[A-Za-z0-9-]{64,100})$/)?.[1];
    if (!token) return failure('Node authentication required.', 401);
    const g = await db.prepare('SELECT * FROM hx_gateways WHERE token_hash = ?1 AND revoked_at IS NULL').bind(await digest(token)).first();
    if (!g) return failure('Node authentication required.', 401);
    const pollOnly=parts[3]==='browser-frame'&&input?.poll===true;
    const limited = await enforceSubject(env, pollOnly?'gateway/control-poll':'gateway/node', `gateway:${g.id}`);
    if (limited) return limited;
    // Removing the registering administrator disables the node as well.
    if (!(await allowed(db, g.org_id, g.created_by, 'workspace.mode'))) return failure('Node owner access was revoked.', 403);
    const at = now();
    await db.prepare('UPDATE hx_gateways SET last_seen_at = ?2 WHERE id = ?1').bind(g.id, at).run();
    await db.prepare('UPDATE hx_gateway_acp_agents SET last_seen_at=?2 WHERE gateway_id=?1').bind(g.id,at).run();
    if (parts[1] === 'remote-mcp') {
      return handleRemoteMcpEgressNode(request, env, url, input, { gateway: g, now: at });
    }
    if (parts[1] === 'claim') {
      if (input?.acpAgents !== undefined) {
        if (!Array.isArray(input.acpAgents) || input.acpAgents.length > 20 || input.acpAgents.some(key => typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(key))) return failure('Invalid local ACP agent registration.');
        const agentKeys=[...new Set(input.acpAgents)].sort();
        const registered=await db.prepare('SELECT agent_key FROM hx_gateway_acp_agents WHERE gateway_id=?1 ORDER BY agent_key').bind(g.id).all();
        const before=(registered.results||[]).map(row=>row.agent_key);
        if(JSON.stringify(before)!==JSON.stringify(agentKeys)) {
          const statements=[db.prepare('DELETE FROM hx_gateway_acp_agents WHERE gateway_id=?1').bind(g.id),...agentKeys.map(key=>db.prepare('INSERT INTO hx_gateway_acp_agents(org_id,gateway_id,agent_key,last_seen_at) VALUES(?1,?2,?3,?4)').bind(g.org_id,g.id,key,at))];
          await db.batch(statements);
        }
      }
      const claimHasAcpRegistration=Array.isArray(input?.capabilities)&&input.capabilities.includes('acp-v1')&&Array.isArray(input?.acpAgents)&&input.acpAgents.length>0;
      if (claimHasAcpRegistration && await getMode(db,g.org_id)==='harness') {
        try {
          const { resumeAgentFallbacksForGateway } = await import('../channelRoutes.js');
          await resumeAgentFallbacksForGateway(env,{orgId:g.org_id,gatewayId:g.id,at});
        } catch (err) { console.error('Agent fallback return deferred',String(err?.message||err).slice(0,160)); }
      }
      // A returning node completes the cloud-to-computer transition even
      // before another user sends work to that Agent.
      if ((g.last_seen_at == null || at - Number(g.last_seen_at) > 90_000) && await getMode(db,g.org_id)==='harness') {
        try {
          await restoreAgentsForGateway(env,{orgId:g.org_id,gatewayId:g.id,at});
          await drainAgentFallbackNotifications(env);
        } catch (err) { console.error('Agent runtime return notification deferred',String(err?.message||err).slice(0,160)); }
      }
      await expireGatewayJobs(db, at, env);
      const lease = secret();
      const programCapable=Array.isArray(input?.capabilities)&&input.capabilities.includes('workflow-program-v1');
      const acpCapable=Array.isArray(input?.capabilities)&&input.capabilities.includes('acp-v1');
      const browserActionCapable=Array.isArray(input?.capabilities)&&input.capabilities.includes('browser-action-v1');
      const row = await db.prepare(`${workflowProgramAccessCTE('?2')} UPDATE hx_gateway_jobs SET status = 'running', lease_hash = ?3, lease_until = ?2 + 90000, deadline = ?2 + CASE WHEN json_extract(payload,'$.workflowProgram')=1 THEN ${WORKFLOW_PROGRAM_TIMEOUT_MS+WORKFLOW_PROGRAM_RESULT_GRACE_MS} WHEN json_extract(payload,'$.browserTools')=1 THEN 300000 ELSE 120000 END, started_at = ?2,
        acp_progress = CASE WHEN json_extract(payload,'$.acp')=1 THEN ?7 ELSE acp_progress END,
        acp_progress_at = CASE WHEN json_extract(payload,'$.acp')=1 THEN ?2 ELSE acp_progress_at END
        WHERE id = (SELECT id FROM hx_gateway_jobs WHERE gateway_id = ?1 AND status = 'queued'
          AND (?4=1 OR (COALESCE(json_extract(payload,'$.workflowProgram'),0)!=1 AND NOT EXISTS(SELECT 1 FROM hx_workflow_activations a WHERE a.job_id=hx_gateway_jobs.id)))
        AND (?5=1 OR COALESCE(json_extract(payload,'$.acp'),0)!=1)
        AND (?6=1 OR COALESCE(json_extract(payload,'$.nativeBrowserAction'),0)!=1)
          AND (COALESCE(json_extract(payload,'$.acp'),0)!=1 OR EXISTS(SELECT 1 FROM hx_gateway_acp_agents c WHERE c.org_id=hx_gateway_jobs.org_id AND c.gateway_id=hx_gateway_jobs.gateway_id AND c.agent_key=json_extract(hx_gateway_jobs.payload,'$.agentKey')))
          ORDER BY created_at, id LIMIT 1)
        AND status = 'queued' AND ${activeMember} AND ${workflowProgramJobAccess}
        AND NOT EXISTS (SELECT 1 FROM hx_gateway_jobs busy WHERE busy.gateway_id = ?1 AND busy.status = 'running')
        AND NOT EXISTS (SELECT 1 FROM hx_document_jobs busy WHERE busy.gateway_id = ?1 AND busy.status = 'running') RETURNING *`)
        .bind(g.id, at, await digest(lease),programCapable?1:0,acpCapable?1:0,browserActionCapable?1:0,JSON.stringify({kind:'thinking',title:`${g.name} reconnected; continuing the queued task`,status:'in_progress'})).first();
      const workflow=row&&await db.prepare('SELECT 1 FROM hx_workflow_activations WHERE org_id=?1 AND job_id=?2').bind(row.org_id,row.id).first();
      const payload=row?JSON.parse(row.payload):null;
      if(row&&payload?.conversationContext){
        let authorized=false;
        try{authorized=await browserConversationAllowed(db,row.org_id,row.created_by,payload.conversationContext);}catch{}
        if(!authorized){
          await db.prepare(`UPDATE hx_gateway_jobs SET status='failed',result=?3,finished_at=?4,lease_hash=NULL
            WHERE id=?1 AND gateway_id=?2 AND status='running' AND lease_hash=?5`)
            .bind(row.id,g.id,JSON.stringify({error:'The source conversation is no longer authorized.'}),at,await digest(lease)).run();
          return json({job:null});
        }
      }
      if(row&&payload?.browserTools===true){
        let authorized=false;
        try{authorized=await acpBrowserAllowed(db,row,payload);}catch{}
        if(!authorized){
          await db.prepare(`UPDATE hx_gateway_jobs SET status='failed',result=?3,finished_at=?4,lease_hash=NULL
            WHERE id=?1 AND gateway_id=?2 AND status='running' AND lease_hash=?5`)
            .bind(row.id,g.id,JSON.stringify({error:'Isolated browser access was revoked or is no longer allowed.'}),at,await digest(lease)).run();
          return json({job:null});
        }
      }
      if(row&&payload?.nativeBrowserAction===true){
        let authorized=false;
        try{authorized=await nativeBrowserActionAllowed(db,row,payload);}catch{}
        if(!authorized){
          await db.prepare(`UPDATE hx_gateway_jobs SET status='failed',result=?3,finished_at=?4,lease_hash=NULL
            WHERE id=?1 AND gateway_id=?2 AND status='running' AND lease_hash=?5`)
            .bind(row.id,g.id,JSON.stringify({error:'Native browser access was revoked or is no longer allowed.'}),at,await digest(lease)).run();
          return json({job:null});
        }
      }
      const appAction=row&&await db.prepare('SELECT app_id AS appId FROM hx_app_action_jobs WHERE org_id=?1 AND job_id=?2').bind(row.org_id,row.id).first();
      let environment;
      if(appAction){
        const {results:vars=[]}=await db.prepare('SELECT name,value FROM hx_app_env_vars WHERE org_id=?1 AND app_id=?2 ORDER BY name').bind(row.org_id,appAction.appId).all();
        environment={};
        for(const variable of vars){
          if(!isSealed(variable.value)){
            await db.prepare("UPDATE hx_gateway_jobs SET status='failed',result=?2,finished_at=?3,lease_hash=NULL WHERE id=?1 AND status='running' AND lease_hash=?4")
              .bind(row.id,JSON.stringify({error:'App environment secrets are unavailable.'}),at,await digest(lease)).run();
            return json({job:null});
          }
          const value=await openField(variable.value,aad.appEnvironment(row.org_id,appAction.appId,variable.name));
          if(typeof value!=='string'){
            await db.prepare("UPDATE hx_gateway_jobs SET status='failed',result=?2,finished_at=?3,lease_hash=NULL WHERE id=?1 AND status='running' AND lease_hash=?4")
              .bind(row.id,JSON.stringify({error:'App environment secrets are unavailable.'}),at,await digest(lease)).run();
            return json({job:null});
          }
          environment[variable.name]=value;
        }
      }
      return json({ job: row ? { ...jobView(row), workflow:Boolean(workflow), payload, ...(appAction?{environment,runtimeLogOnFinish:true}:{}), lease, timeoutMs: payload?.workflowProgram===true?WORKFLOW_PROGRAM_TIMEOUT_MS:payload?.browserTools===true?270000:payload?.nativeBrowserAction===true?60000:payload?.acp===true?110000:60000 } : null });
    }
    if (typeof input?.lease !== 'string' || input.lease.length > 150) return failure('Execution lease required.', 409);
    const leaseHash = await digest(input.lease);
    const guard = `id = ?1 AND gateway_id = ?2 AND status = 'running' AND lease_hash = ?3 AND lease_until > ?4 AND deadline > ?4 AND ${activeMember} AND ${workflowProgramJobAccess}`;
    if (parts[3] === 'progress') {
      const progress = cleanAcpProgress(input.progress);
      if (!progress || new TextEncoder().encode(JSON.stringify(progress)).length > 2048) return failure('Invalid ACP progress update.');
      const changed = await db.prepare(`UPDATE hx_gateway_jobs SET acp_progress=?5, acp_progress_at=?4
        WHERE id=?1 AND gateway_id=?2 AND status='running' AND lease_hash=?3 AND lease_until>?4 AND deadline>?4 AND ${activeMember}
          AND COALESCE(json_extract(payload,'$.acp'),0)=1`)
        .bind(parts[2], g.id, leaseHash, at, JSON.stringify(progress)).run();
      return changed.meta?.changes ? json({ ok: true }) : failure('ACP execution is no longer authorized.', 409);
    }
    if (parts[3] === 'log') {
      const log = cleanRuntimeLog(input);
      if (!log) return failure('Invalid app runtime log update.', 400);
      const jobKey = [parts[2], g.id, leaseHash, at];
      const appId = await runtimeLogApp(db, guard, jobKey);
      if (!appId) return failure('App execution is no longer authorized.',409);
      const changed = await db.prepare(`${workflowProgramAccessCTE('?4')} UPDATE hx_gateway_jobs SET ${runtimeLogColumns}
        WHERE ${guard} AND ${runtimeLogGuard}`)
        .bind(...jobKey, log.text, log.sequence, appId).run();
      return changed.meta?.changes ? json({ ok: true }) : failure('App execution is no longer authorized.',409);
    }
    if (parts[3] === 'browser') {
      const job = await db.prepare(`${workflowProgramAccessCTE('?4')} SELECT payload,org_id,created_by,gateway_id FROM hx_gateway_jobs WHERE ${guard}`)
        .bind(parts[2],g.id,leaseHash,now()).first();
      if (!job) {
        await failBrowserJobAfterAuthorizationLoss(db,{jobId:parts[2],gatewayId:g.id,leaseHash,at});
        return failure('Execution is no longer authorized.',409);
      }
      let payload;
      try { payload=JSON.parse(job.payload); } catch { return failure('Browser authorization is invalid.',400); }
      if (!(await acpBrowserAllowed(db,job,payload))) {
        await failBrowserJobAfterAuthorizationLoss(db,{jobId:parts[2],gatewayId:g.id,leaseHash,at});
        return failure('Isolated browser access was revoked or is no longer allowed.',403);
      }
      if (!(await desktopControlStillAuthorized(env, job.org_id, parts[2], input))) return failure('Desktop control was released or expired.', 403);
      return json({ok:true});
    }
    if (parts[3] === 'browser-action') {
      const job=await db.prepare(`${workflowProgramAccessCTE('?4')} SELECT payload,org_id,created_by,gateway_id FROM hx_gateway_jobs WHERE ${guard}`)
        .bind(parts[2],g.id,leaseHash,now()).first();
      if(!job){
        await failBrowserJobAfterAuthorizationLoss(db,{jobId:parts[2],gatewayId:g.id,leaseHash,at});
        return failure('Execution is no longer authorized.',409);
      }
      let payload; try{payload=JSON.parse(job.payload);}catch{return failure('Browser authorization is invalid.',400);}
      if(!await nativeBrowserActionAllowed(db,job,payload)){
        await failBrowserJobAfterAuthorizationLoss(db,{jobId:parts[2],gatewayId:g.id,leaseHash,at});
        return failure('Native browser access was revoked or is no longer allowed.',403);
      }
      return json({ok:true});
    }
    if (parts[3] === 'browser-frame') {
      const job = await db.prepare(`${workflowProgramAccessCTE('?4')} SELECT payload,org_id,created_by,gateway_id FROM hx_gateway_jobs WHERE ${guard}`)
        .bind(parts[2],g.id,leaseHash,now()).first();
      if (!job) {
        await failBrowserJobAfterAuthorizationLoss(db,{jobId:parts[2],gatewayId:g.id,leaseHash,at});
        return failure('Execution is no longer authorized.',409);
      }
      let payload;
      try { payload=JSON.parse(job.payload); } catch { return failure('Browser authorization is invalid.',400); }
      if (!(await acpBrowserAllowed(db,job,payload))) {
        await failBrowserJobAfterAuthorizationLoss(db,{jobId:parts[2],gatewayId:g.id,leaseHash,at});
        return failure('Isolated browser access was revoked or is no longer allowed.',403);
      }
      const relay=env.ORG_RELAY.get(env.ORG_RELAY.idFromName(job.org_id));
      if (input?.poll === true) {
        const response=await relay.fetch(`https://relay.invalid/desktop/controls?orgId=${encodeURIComponent(job.org_id)}`,{
          method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jobId:parts[2]})
        });
        if(!response.ok)return failure('Browser control access is no longer authorized.',403);
        const result=await response.json().catch(()=>({controls:[]}));
        return json({ok:true,controls:Array.isArray(result.controls)?result.controls.slice(0,5):[]});
      }
      if (!(await desktopControlStillAuthorized(env, job.org_id, parts[2], input))) return failure('Desktop control was released or expired.', 403);
      if (typeof input?.image !== 'string' || input.image.length > 2_800_000 || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(input.image)) return failure('Invalid browser frame.',413);
      const response=await relay.fetch(`https://relay.invalid/desktop/frame?orgId=${encodeURIComponent(job.org_id)}`,{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jobId:parts[2],image:input.image})
      });
      if(!response.ok)return failure('The live desktop frame could not be delivered.',503);
      return json({ok:true});
    }
    if (parts[3] === 'mcp') {
      const readJob = () => db.prepare(`${workflowProgramAccessCTE('?4')} SELECT payload,org_id,created_by FROM hx_gateway_jobs WHERE ${guard}`)
        .bind(parts[2],g.id,leaseHash,now()).first();
      const job = await readJob();
      if (!job) return failure('Execution is no longer authorized.',409);
      let payload;
      try { payload=JSON.parse(job.payload); } catch { return failure('Workspace MCP request is invalid.',400); }
      if (payload.acp !== true || payload.workspaceTools !== true || !payload.agentId) return failure('Workspace MCP tools were not enabled for this ACP task.',403);
      const principal=await acpWorkspacePrincipal(db,job,payload);
      if (!principal) return failure('Workspace or Agent access changed.',403);
      let result;
      if (input.method === 'tools/list') result={tools:acpReadTools()};
      else if (input.method === 'tools/call') {
        const name=typeof input.params?.name==='string'?input.params.name:'';
        if (!ACP_READ_ONLY_TOOLS.has(name)) return failure('This ACP Workspace tool is unavailable.',403);
        const args=input.params?.arguments&&typeof input.params.arguments==='object'&&!Array.isArray(input.params.arguments)?{...input.params.arguments}:{};
        if(name==='query_rows') {
          const limit=Number(args.limit),offset=Number(args.offset);
          args.limit=Number.isInteger(limit)&&limit>0?Math.min(limit,100):100;
          args.offset=Number.isInteger(offset)&&offset>=0?Math.min(offset,5000):0;
        }
        result=await callHarnessTool(env,principal,name,args);
        if (!result) return failure('This ACP Workspace tool is unavailable.',404);
        const fresh=await readJob();
        if (!fresh) return failure('Execution is no longer authorized.',409);
        let freshPayload;
        try { freshPayload=JSON.parse(fresh.payload); } catch { return failure('Workspace MCP request is invalid.',400); }
        if (freshPayload.agentId!==payload.agentId || freshPayload.workspaceTools!==true || !(await acpWorkspacePrincipal(db,fresh,freshPayload))) return failure('Workspace or Agent access changed.',403);
      } else return failure('Unsupported Workspace MCP method.',400);
      if (new TextEncoder().encode(JSON.stringify(result)).length>200000) return failure('Workspace MCP result is too large.',413);
      return json({result});
    }
    if (parts[3] === 'state') {
      if(new TextEncoder().encode(JSON.stringify(input)).length>165000)return failure('State request is too large.',413);
      try {
        const result=await workflowActivationState(db,{jobId:parts[2],gatewayId:g.id,leaseHash},input.operation,input.params,at,env);
        if(result.error)return failure(result.error,result.status);
        if(result.available===false||result.saved===false)return failure('State revision or activation is no longer current.',409);
        return json(result);
      } catch(error) {
        return error instanceof WorkflowStateInputError?failure(error.message,400):failure('State storage is temporarily unavailable.',503);
      }
    }
    if (parts[3] === 'heartbeat') {
      const activation=await db.prepare('SELECT 1 FROM hx_workflow_activations WHERE org_id=?1 AND job_id=?2').bind(g.org_id,parts[2]).first();
      if(activation)return await renewWorkflowProgramLease(db,{jobId:parts[2],gatewayId:g.id,leaseHash,at})?json({ok:true}):failure('Execution is no longer authorized.',409);
      const r = await db.prepare(`${workflowProgramAccessCTE('?4')} UPDATE hx_gateway_jobs SET lease_until = MIN(?4 + 90000, deadline) WHERE ${guard}`).bind(parts[2], g.id, leaseHash, at).run();
      return r.meta?.changes ? json({ ok: true }) : failure('Execution is no longer authorized.', 409);
    }
    const appActionStatus = parts[3] === 'finish' && input.status === undefined ? input.appActionStatus : undefined;
    const status = appActionStatus ?? input.status;
    if (!['succeeded', 'failed', 'timed_out'].includes(status)) return failure('Invalid execution status.');
    let messages;
    if(input.messages!==undefined){
      try { messages=cleanWorkflowMessageDrafts(input.messages); }
      catch { return failure('Invalid staged workflow messages.',400); }
    }
    let tableWrites,tableMutations,connectionWrites;
    if(input.tableWrites!==undefined){
      try{
        if(!Array.isArray(input.tableWrites)||input.tableWrites.length>4)throw Error();
        tableWrites=input.tableWrites.map(item=>{
          if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).some(key=>!['entityId','values'].includes(key))||typeof item.entityId!=='string'||!/^([a-z][a-z0-9_]{0,39})$/.test(item.entityId)||!item.values||typeof item.values!=='object'||Array.isArray(item.values))throw Error();
          return {entityId:item.entityId,values:item.values};
        });
        if(new TextEncoder().encode(JSON.stringify(tableWrites)).length>24000)throw Error();
      }catch{return failure('Invalid staged Workflow row writes.',400);}
    }
    if(input.tableMutations!==undefined){
      try{
        if(input.tableWrites!==undefined||!Array.isArray(input.tableMutations)||input.tableMutations.length>4)throw Error();
        tableMutations=input.tableMutations.map(item=>{
          if(!item||typeof item!=='object'||Array.isArray(item)||!['insert','update','delete'].includes(item.operation)||Object.keys(item).some(key=>!['operation','entityId','values','rowId','expectedUpdatedAt'].includes(key))||typeof item.entityId!=='string'||!/^([a-z][a-z0-9_]{0,39})$/.test(item.entityId))throw Error();
          if(item.operation==='insert'){
            if(Object.keys(item).some(key=>!['operation','entityId','values'].includes(key))||!item.values||typeof item.values!=='object'||Array.isArray(item.values))throw Error();
            return {operation:'insert',entityId:item.entityId,values:item.values};
          }
          if(typeof item.rowId!=='string'||!item.rowId||item.rowId.length>200||typeof item.expectedUpdatedAt!=='string'||item.expectedUpdatedAt.length>64||!Number.isFinite(Date.parse(item.expectedUpdatedAt)))throw Error();
          if(item.operation==='update'){
            if(Object.keys(item).some(key=>!['operation','entityId','rowId','expectedUpdatedAt','values'].includes(key))||!item.values||typeof item.values!=='object'||Array.isArray(item.values))throw Error();
            return {operation:'update',entityId:item.entityId,rowId:item.rowId,expectedUpdatedAt:item.expectedUpdatedAt,values:item.values};
          }
          if(Object.keys(item).some(key=>!['operation','entityId','rowId','expectedUpdatedAt'].includes(key)))throw Error();
          return {operation:'delete',entityId:item.entityId,rowId:item.rowId,expectedUpdatedAt:item.expectedUpdatedAt};
        });
        if(new TextEncoder().encode(JSON.stringify(tableMutations)).length>24000)throw Error();
      }catch{return failure('Invalid staged Workflow row mutations.',400);}
    }
    if(input.connectionWrites!==undefined){
      try{
        if(!Array.isArray(input.connectionWrites)||input.connectionWrites.length>3)throw Error();
        connectionWrites=input.connectionWrites.map(item=>{
          if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).sort().join(',')!=='appId,body,method,name,operationId,ownerId,version'
            ||typeof item.appId!=='string'||!item.appId||item.appId.length>200||typeof item.name!=='string'||!/^([a-z][a-z0-9_]{0,39})$/.test(item.name)
            ||typeof item.ownerId!=='string'||!item.ownerId||item.ownerId.length>200||!Number.isSafeInteger(item.version)||item.version<1
            ||!['POST','PUT','PATCH','DELETE'].includes(item.method)||typeof item.operationId!=='string'||! /^[a-zA-Z0-9_-]{1,32}$/.test(item.operationId)
            ||!item.body||typeof item.body!=='object'||Array.isArray(item.body))throw Error();
          return {appId:item.appId,name:item.name,ownerId:item.ownerId,version:item.version,method:item.method,operationId:item.operationId,body:item.body};
        });
        if(new TextEncoder().encode(JSON.stringify(connectionWrites)).length>20000||new Set(connectionWrites.map(item=>item.operationId)).size!==connectionWrites.length||connectionWrites.some(item=>item.ownerId!==connectionWrites[0]?.ownerId))throw Error();
      }catch{return failure('Invalid staged external Workflow request.',400);}
    }
    let finishedPayload = null;
    if(parts[3]==='finish'){
      const candidate=await db.prepare('SELECT payload FROM hx_gateway_jobs WHERE id=?1 AND gateway_id=?2 AND lease_hash=?3')
        .bind(parts[2],g.id,leaseHash).first();
      let payload; try{payload=JSON.parse(candidate?.payload||'{}');}catch{return failure('Execution payload is invalid.',400);}
      finishedPayload = payload;
      if (appActionStatus && candidate && payload.appAction !== true) return failure('Only App actions can use App action finish status.',400);
      if(payload.nativeBrowserAction===true){
        const active=await db.prepare(`${workflowProgramAccessCTE('?4')} SELECT payload,org_id,created_by,gateway_id FROM hx_gateway_jobs WHERE ${guard}`)
          .bind(parts[2],g.id,leaseHash,now()).first();
        if(!active)return failure('Execution is no longer authorized.',409);
        if(!await nativeBrowserActionAllowed(db,active,payload))return failure('Native browser access was revoked or is no longer allowed.',403);
      }
    }
    let fallbackReason;
    if (input.fallbackReason !== undefined) {
      if (finishedPayload?.acp !== true || status !== 'failed' || !Number.isInteger(input.exitCode) || input.exitCode === 0 || !['signed_out', 'runtime_unavailable', 'provider_limited'].includes(input.fallbackReason)) return failure('Invalid local ACP fallback signal.', 400);
      fallbackReason = input.fallbackReason;
    }
    const result = { stdout: String(input.stdout || ''), stderr: String(input.stderr || ''), exitCode: Number.isInteger(input.exitCode) ? input.exitCode : null, ...(fallbackReason ? { fallbackReason } : {}), ...(messages!==undefined?{messages}:{}),...(tableWrites!==undefined?{tableWrites}:{}),...(tableMutations!==undefined?{tableMutations}:{}),...(connectionWrites!==undefined?{connectionWrites}:{}) };
    const encodedResult = JSON.stringify(result);
    if (new TextEncoder().encode(encodedResult).length > 70000) return failure('Result is too large.', 413);
    if(messages!==undefined||tableWrites!==undefined||tableMutations!==undefined||connectionWrites!==undefined){
      const matched=await db.prepare(`${workflowProgramAccessCTE('?4')} SELECT payload FROM hx_gateway_jobs WHERE id=?1 AND gateway_id=?2 AND lease_hash=?3
       AND ((${guard}) OR (status IN ('succeeded','failed','timed_out') AND result=?5))`)
        .bind(parts[2],g.id,leaseHash,at,encodedResult).first();
      if(!matched)return failure('Execution is no longer authorized.',409);
      try { if(JSON.parse(matched.payload).workflowProgram!==true)return failure('Only workflow programs may stage App row writes or report messages.',400); }
      catch { return failure('Workflow program is invalid.',400); }
    }
    const jobKey = [parts[2], g.id, leaseHash, at];
    const log = appActionStatus && finishedPayload?.appAction === true && typeof input.runtimeLog?.text === 'string' &&
      input.runtimeLog.text.length <= MAX_RUNTIME_LOG_CHARS ? cleanRuntimeLog(input.runtimeLog) : null;
    let changed;
    if (log) {
      // A valid snapshot and its result become visible together. If the log
      // cannot be stored, apply the same finish checks to the result alone.
      try {
        const appId = await runtimeLogApp(db, guard, jobKey);
        if (appId) {
          changed = await db.prepare(`${workflowProgramAccessCTE('?4')} UPDATE hx_gateway_jobs
            SET status=?8, result=?9, finished_at=?4, ${runtimeLogColumns}
            WHERE ${guard} AND ${runtimeLogGuard}`)
            .bind(...jobKey, log.text, log.sequence, appId, status, encodedResult).run();
        }
      } catch {
        // A failure reading permissions or writing the log must preserve result delivery.
      }
    }
    if (!changed?.meta?.changes) {
      changed = await db.prepare(`${workflowProgramAccessCTE('?4')} UPDATE hx_gateway_jobs SET status = ?5, result = ?6, finished_at = ?4 WHERE ${guard}`)
        .bind(...jobKey, status, encodedResult).run();
    }
    if (changed.meta?.changes) { await settleWorkflowProgram(db,parts[2],env); return json({ ok: true }); }
    // The lease's hash stays on a finished job, so the same node sending the
    // same result again (its first reply was lost) is told it is already
    // in rather than that it was refused. Nothing about the job changes.
    const done = await db.prepare('SELECT 1 FROM hx_gateway_jobs WHERE id = ?1 AND gateway_id = ?2 AND lease_hash = ?3 AND status = ?4 AND result = ?5')
      .bind(parts[2], g.id, leaseHash, status, encodedResult).first();
    if(done)await settleWorkflowProgram(db,parts[2],env);
    return done ? json({ message: 'This execution already has this result.', code: 'already_finished' }, 409) : failure('Execution is no longer authorized.', 409);
  }

  const orgId = input?.orgId || url.searchParams.get('orgId');
  const who = await member(env, request, orgId);
  if (who.denied) return who.denied;
  const me = String(who.session.github_id);
  const admin = await allowed(db, orgId, me, 'workspace.mode');
  if (parts.length === 1) {
    if (request.method === 'GET') {
      const { results } = await db.prepare('SELECT id, name, created_at AS createdAt, last_seen_at AS lastSeenAt, revoked_at AS revokedAt FROM hx_gateways WHERE org_id = ?1 ORDER BY created_at DESC').bind(orgId).all();
      const gateways=[];
      for(const row of results||[]) {
        const agents=await db.prepare('SELECT agent_key FROM hx_gateway_acp_agents WHERE org_id=?1 AND gateway_id=?2 ORDER BY agent_key').bind(orgId,row.id).all();
        gateways.push({...row,acpAgents:(agents.results||[]).map(agent=>agent.agent_key)});
      }
      return json({ gateways, canManage: admin });
    }
    if (request.method !== 'POST') return failure('Method not allowed.', 405);
    if (!admin) return failure('Only an administrator can register an execution node.', 403);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 80) return failure('A node name of 1–80 characters is required.');
    const token = `hgw_${secret()}`, gatewayId = id();
    const r = await db.prepare(`INSERT INTO hx_gateways (id, org_id, name, token_hash, created_by, created_at)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE (SELECT COUNT(*) FROM hx_gateways WHERE org_id = ?2 AND revoked_at IS NULL) < 5`)
      .bind(gatewayId, orgId, name, await digest(token), me, now()).run();
    if (!r.meta?.changes) return failure('This workspace already has five execution nodes.', 409);
    return json({ gateway: { id: gatewayId, name }, token }, 201);
  }
  if (parts[1] === 'jobs') {
    const jobId = parts[2];
    if (jobId) {
      const job = await db.prepare('SELECT * FROM hx_gateway_jobs WHERE org_id = ?1 AND id = ?2 AND created_by = ?3').bind(orgId, jobId, me).first();
      if (!job) return failure('No such execution.', 404);
      if (request.method === 'GET') { const r=await readExecution(db,orgId,me,jobId); return r.error?failure(r.error,r.status):json(r); }
      if (parts[3] === 'cancel' && request.method === 'POST') {
        const result=await cancelExecution(db,orgId,me,jobId);
        if(result.error)return failure(result.error,result.status);
        if(result.job.status==='cancelled')return json({cancelled:true});
        const terminal=['succeeded','failed','timed_out'].includes(result.job.status);
        return json({message:terminal?'Execution finished before it could be cancelled.':'Cancellation could not be confirmed.',code:terminal?'already_terminal':'cancellation_unconfirmed'},409);
      }
      return failure('Method not allowed.', 405);
    }
    if (request.method === 'GET') {
      const { results } = await db.prepare('SELECT * FROM hx_gateway_jobs WHERE org_id = ?1 AND created_by = ?2 ORDER BY created_at DESC LIMIT 100').bind(orgId, me).all();
      const jobs=[]; for(const row of results||[]) {const r=await readExecution(db,orgId,me,row.id);if(!r.error)jobs.push(r.job);} return json({jobs});
    }
    if (request.method !== 'POST') return failure('Method not allowed.', 405);
    const result = await enqueueExecution(db, orgId, me, input);
    if (result.error) return failure(result.error, result.status);
    return json({ job: result.job }, result.statusCode);
  }
  if (parts[2] === 'revoke' && request.method === 'POST') {
    if (!admin) return failure('Only an administrator can revoke an execution node.', 403);
    const at = now();
    await cancelRemoteMcpEgressForGateway(db, orgId, parts[1], at);
    const r = await db.batch([
      db.prepare('UPDATE hx_gateways SET revoked_at = ?3 WHERE org_id = ?1 AND id = ?2 AND revoked_at IS NULL').bind(orgId, parts[1], at),
      db.prepare("UPDATE hx_gateway_jobs SET status = 'cancelled', lease_hash = NULL, finished_at = ?3 WHERE org_id = ?1 AND gateway_id = ?2 AND status IN ('queued', 'running')").bind(orgId, parts[1], at),
    ]);
    return r[0].meta?.changes ? json({ revoked: true }) : failure('No such execution node.', 404);
  }
  return failure('No such endpoint.', 404);
}
