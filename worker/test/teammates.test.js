import { env } from "cloudflare:test";
import { fetchMock } from "./helpers/fetch-mock.js";
import { beforeEach, afterEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { runAgents, watchTeammateRuns } from "../src/channelRoutes.js";
import {drainAgentFallbackNotifications,recordAgentFallbackState} from '../src/harness/agentFallback.js';
import {decideAgentFallbackApproval,requestAgentFallbackApproval} from '../src/harness/agentFallbackApprovals.js';
import {resumeApprovedAgentFallback} from '../src/channelRoutes.js';

// AI teammates, the way Claude Tag works in Slack: an admin sets Claude up
// with a key from an account made for it, tools' keys go to Anthropic's vault,
// and "@claude" in a thread starts a Managed Agents session whose answer
// comes back into the thread, within the month's limit.

const ORG = "personal:teammates";
let toru; let mika;
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const settle = async () => { while (pending.length) await pending.shift(); };
const call = async (path, init, extra = {}) => { const res = await worker.fetch(new Request("https://example.com" + path, init), { ...env, OPENAI_API_KEY: undefined, ...extra }, ctx); await settle(); return res; };
const headers = (token) => ({ "content-type": "application/json", "x-session-token": token });
const send = (method, path, token, body, extra) => call(path, { method, headers: headers(token), body: JSON.stringify(body) }, extra);
const get = (path, token) => call(path, { headers: headers(token) });
const q = (o) => new URLSearchParams(o).toString();
const anthropic = () => fetchMock.get("https://api.anthropic.com");
const thread = async (token, messageId) => (await (await get(`/channels/thread?${q({ orgId: ORG, channel: "b:cafe", messageId })}`, token)).json()).replies;

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const { createSession, upsertUser, upsertMembership, upsertBusiness } = await import("../src/db.js");
  for (const [id, login, name, role] of [["9701", "toru", "Toru", "admin"], ["9702", "mika", "Mika", "member"]]) {
    await upsertUser(env.DB, { githubId: id, login, name, avatarUrl: null, locale: "en" });
    await upsertMembership(env.DB, ORG, id, role);
  }
  await upsertBusiness(env.DB, ORG, { name: "Cafe", createdBy: "9701" });
  await upsertBusiness(env.DB, ORG, { name: "Other", createdBy: "9701" });
  toru = await createSession(env.DB, "9701", "gho_t");
  mika = await createSession(env.DB, "9702", "gho_m");
  fetchMock.activate();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

/// Launch: the environment, the vault with the tool's key, and the agent.
async function launch(extra = {}) {
  let credential = null;
  let agentBody = null;
  anthropic().intercept({ path: "/v1/environments?beta=true", method: "POST" }).reply(200, { id: "env_1", type: "environment" });
  anthropic().intercept({ path: "/v1/vaults?beta=true", method: "POST" }).reply(200, { id: "vlt_1", type: "vault" });
  anthropic().intercept({ path: "/v1/vaults/vlt_1/credentials?beta=true", method: "POST" }).reply(200, (opts) => { credential = JSON.parse(opts.body); return { id: "cred_1", type: "credential" }; });
  anthropic().intercept({ path: "/v1/agents?beta=true", method: "POST" }).reply(200, (opts) => { agentBody = JSON.parse(opts.body); return { id: "agent_1", version: 1, type: "agent" }; });
  const res = await send("PUT", "/teammates", toru, {
    orgId: ORG, provider: "claude", enabled: true, apiKey: "sk-ant-test", githubToken: "ghp_claude", repos: ["acme/app"],
    tools: [{ name: "Linear", secretName: "LINEAR_API_KEY", secretValue: "lin_secret", host: "api.linear.app" }],
    instructions: "Keep answers short.", ...extra,
  });
  return { res, credential, agentBody };
}

test("an admin launches Claude: keys stay out of every answer, tools' keys go to the vault, and @claude is a teammate", async () => {
  expect((await send("PUT", "/teammates", mika, { orgId: ORG, provider: "claude", enabled: true, apiKey: "x" })).status).toBe(403);
  expect((await send("PUT", "/teammates", toru, { orgId: ORG, provider: "claude", enabled: true })).status).toBe(400);
  expect((await send("PUT", "/teammates", toru, { orgId: ORG, provider: "claude", apiKey: "x", repos: ["acme/app"] })).status).toBe(400);
  const { res, credential, agentBody } = await launch();
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.teammate).toMatchObject({ enabled: true, ready: true, hasApiKey: true, hasGithubToken: true, repos: ["acme/app"], model: "claude-opus-5-5", monthlyLimit: 500, unit: "usd" });
  expect(body.teammate.tools).toEqual([{ name: "Linear", secretName: "LINEAR_API_KEY", host: "api.linear.app" }]);
  expect(JSON.stringify(body)).not.toMatch(/sk-ant-test|ghp_claude|lin_secret/);
  expect(credential.auth).toMatchObject({ type: "environment_variable", secret_name: "LINEAR_API_KEY", secret_value: "lin_secret", networking: { type: "limited", allowed_hosts: ["api.linear.app"] } });
  expect(agentBody.model).toBe("claude-opus-5-5");
  expect(agentBody.system).toContain("$LINEAR_API_KEY");
  expect(agentBody.system).toContain("acme/app");
  expect(agentBody.system).toContain("Keep answers short.");
  expect(agentBody.system).not.toContain("lin_secret");
  // Anyone sees it, never its keys; the Agents screen shows it, not for editing.
  const seen = await (await get(`/teammates?${q({ orgId: ORG, provider: "claude" })}`, mika)).json();
  expect(seen.canEdit).toBe(false);
  expect(JSON.stringify(seen)).not.toMatch(/sk-ant-test|ghp_claude/);
  const agents = (await (await get(`/channels/agents?${q({ orgId: ORG })}`, mika)).json()).agents;
  const claude = agents.find((a) => a.handle === "claude");
  expect(claude).toMatchObject({ provider: "claude", canEdit: false, canDelete: false });
  // Recorded, without a key.
  const logged = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE org_id = ?1 AND action = 'workspace.teammate_changed'").bind(ORG).first().catch(() => null);
  if (logged) expect(Number(logged.n)).toBeGreaterThan(0);
});

test('a workspace ACP teammate queues prompts for a node without sending host launch settings',async()=>{
 const registered=await send('POST','/gateways',toru,{orgId:ORG,name:'Mac mini'});
 expect(registered.status).toBe(201);const {gateway,token}=await registered.json();
 const ready=await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 expect((await ready.json()).job).toBeNull();
 const configured=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:true,gatewayId:gateway.id,agentKey:'codex-local'});
 expect(configured.status).toBe(200);
 const teammate=(await configured.json()).teammate;
 expect(teammate).toMatchObject({provider:'acp',enabled:true,ready:true,hasKey:true,gatewayId:gateway.id,agentKey:'codex-local',unit:'task',workspaceTools:false,fallbackPolicy:'ask',fallbackToWorkspaceAI:false});
 expect(JSON.stringify(teammate)).not.toContain(token);
 const message=(await (await send('POST','/channels/messages',toru,{orgId:ORG,channel:'b:cafe',body:`@${teammate.handle} review this repository`},{TEAMMATE_WATCH_MS:'0'})).json()).message;
 const run=await env.DB.prepare("SELECT * FROM ai_teammate_runs WHERE org_id=?1 AND provider='acp'").bind(ORG).first();
 expect(run.status).toBe('running');
 const job=await env.DB.prepare('SELECT id,payload FROM hx_gateway_jobs WHERE org_id=?1 AND gateway_id=?2').bind(ORG,gateway.id).first();
 const payload=JSON.parse(job.payload);
 expect(payload).toMatchObject({acp:true,agentKey:'codex-local'});
 expect(payload.prompt).toContain('review this repository');
 for(const forbidden of ['command','args','cwd','env','mcpServers'])expect(payload).not.toHaveProperty(forbidden);
 const nodeClaim=await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 const claimed=(await nodeClaim.json()).job;
 expect(claimed.id).toBe(job.id);
 const progressEvents=[];
 const relay={idFromName:name=>name,get:()=>({fetch:async(_url,init)=>{const body=JSON.parse(init.body);progressEvents.push(...(body.events||(body.deliveries||[]).map(item=>item.event)));return new Response('ok');}})};
 const progressResponse=await worker.fetch(new Request(`https://example.com/gateways/jobs/${job.id}/progress`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({lease:claimed.lease,progress:{kind:'tool',title:'Run focused checks',status:'in_progress'}})}),env,ctx);
 expect(progressResponse.status).toBe(200);
 await watchTeammateRuns({...env,ORG_RELAY:relay},{ids:[run.id],deadline:Date.now()});
 expect(progressEvents.some(event=>event.name==='channel_ai_progress'&&event.value?.step==='agent_progress'&&event.value?.activity?.title==='Run focused checks')).toBe(true);
 const finish=()=>worker.fetch(new Request(`https://example.com/gateways/jobs/${job.id}/finish`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({lease:claimed.lease,status:'succeeded',stdout:JSON.stringify({text:'Reviewed the local repository.',sessionId:'acp-session-1',stopReason:'end_turn'}),stderr:'',exitCode:0})}),env,ctx);
 const responses=await Promise.all([finish(),finish()]);
 expect(responses.map(response=>response.status).sort()).toEqual([200,409]);
 expect(await responses.find(response=>response.status===409).json()).toMatchObject({code:'already_finished'});
 await settle();
 expect((await thread(toru,message.id)).map(reply=>reply.body)).toEqual(['Reviewed the local repository.']);
 expect(await env.DB.prepare('SELECT status,remote_turn FROM ai_teammate_runs WHERE id=?').bind(run.id).first()).toEqual({status:'idle',remote_turn:'acp-session-1'});
 expect(message.body).toContain(teammate.handle);

 const followup=await send('POST','/channels/messages',mika,{orgId:ORG,channel:'b:cafe',parentId:message.id,body:`@${teammate.handle} check the follow-up`},{TEAMMATE_WATCH_MS:'0'});
 expect(followup.status).toBe(201);
 const nextMessage=(await followup.json()).message;
 const claimAgain=await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 const {job:nextJob}=await claimAgain.json();
 expect(nextJob.payload).toMatchObject({sessionId:'acp-session-1',conversationContext:{threadId:message.id,sourceMessageId:nextMessage.id,requesterLogin:'mika'}});
 const nextFinish=await worker.fetch(new Request(`https://example.com/gateways/jobs/${nextJob.id}/finish`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({lease:nextJob.lease,status:'succeeded',stdout:JSON.stringify({text:'Checked the follow-up.',sessionId:'acp-session-1',stopReason:'end_turn'}),exitCode:0})}),env,ctx);
 expect(nextFinish.status).toBe(200);
 await settle();
 expect((await thread(mika,message.id)).filter(reply=>reply.kind==='agent').map(reply=>reply.body)).toEqual(['Reviewed the local repository.','Checked the follow-up.']);

 // Workspace access stays off until an administrator deliberately enables it.
 await send('PUT','/orgs/mode',toru,{orgId:ORG,mode:'harness'});
 const enabled=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:true,gatewayId:gateway.id,agentKey:'codex-local',workspaceTools:true});
 expect(enabled.status).toBe(200);
 expect((await enabled.json()).teammate.workspaceTools).toBe(true);
 const saved=await env.DB.prepare("SELECT remote FROM ai_teammates WHERE org_id=?1 AND provider='acp'").bind(ORG).first();
 expect(JSON.parse(saved.remote).workspaceTools).toBe(true);
});

test.each([
 'scoped success', 'direct chat', 'racing poll', 'missed callback', 'finish before run registration', 'cancelled job', 'finish before cancellation',
 'revoked node', 'revoked requester', 'revoked room access', 'deleted source', 'runtime fallback', 'other provider', 'assignment',
 'superseded turn', 'requester revoked at write', 'write and acknowledgement failures', 'failed authorization read', 'disabled agent',
])('ACP finish keeps scoped delivery with %s',async scenario=>{
 const {handleHarness}=await import('../src/harness/routes.js');
 const {gateway,token}=await (await send('POST','/gateways',toru,{orgId:ORG,name:'Local test node'})).json();
 const nodeRequest=(path,body)=>new Request(`https://example.com/gateways${path}`,{
   method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(body),
 });
 const claim=()=>worker.fetch(nodeRequest('/claim',{capabilities:['acp-v1'],acpAgents:['fixture']}),env,ctx);
 await claim();
 expect((await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:true,gatewayId:gateway.id,agentKey:'fixture'})).status).toBe(200);
 const agent=await env.DB.prepare("SELECT agent_id FROM ai_teammates WHERE org_id=?1 AND provider='acp'").bind(ORG).first();
 const direct=scenario==='direct chat';
 const {message}=await (await send('POST','/channels/messages',toru,{orgId:ORG,channel:direct?`ag:${agent.agent_id}`:'b:cafe',body:'@acp-agent test local completion'},{TEAMMATE_WATCH_MS:'0'})).json();
 const run=await env.DB.prepare("SELECT * FROM ai_teammate_runs WHERE org_id=?1 AND source_message_id=?2").bind(ORG,message.id).first();
 const {job}=await (await claim()).json();
 expect(job.id).toBe(run.remote_id);
 if(scenario==='cancelled job') {
   expect((await send('POST',`/gateways/jobs/${job.id}/cancel`,toru,{orgId:ORG})).ok).toBe(true);
 }
 if(scenario==='revoked room access') {
   await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='cafe'").bind(ORG).run();
   await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:cafe'").bind(ORG).run();
 }
 if(scenario==='finish before run registration') {
   await env.DB.prepare("UPDATE ai_teammate_runs SET status='starting', remote_id='' WHERE org_id=?1 AND id=?2").bind(ORG,run.id).run();
 }
 if(scenario==='other provider') {
   await env.DB.prepare("UPDATE ai_teammate_runs SET provider='claude' WHERE org_id=?1 AND id=?2").bind(ORG,run.id).run();
 }
 if(scenario==='assignment') {
   await env.DB.prepare("UPDATE ai_teammate_runs SET assignment_id='fixture-assignment' WHERE org_id=?1 AND id=?2").bind(ORG,run.id).run();
 }
 const unrelated='personal:unrelated';
 await env.DB.prepare(`INSERT INTO ai_teammate_result_dispatch
   (id,org_id,run_id,turn_version,agent_id,payload,updated_at) VALUES('foreign-reply',?1,?2,0,'fixture','{}','now')`)
   .bind(unrelated,'foreign-run').run();
 if(scenario==='scoped success') {
   await env.DB.prepare(`INSERT INTO ai_teammate_result_dispatch
     (id,org_id,run_id,turn_version,agent_id,payload,updated_at) VALUES('other-turn',?1,?2,1,'fixture','{}','now')`)
     .bind(ORG,run.id).run();
 }
 const reply='Reply from settled gateway job';
 const input=scenario==='runtime fallback'
   ? {lease:job.lease,status:'failed',exitCode:1,fallbackReason:'signed_out'}
   : {lease:job.lease,status:'succeeded',exitCode:0,stdout:JSON.stringify({text:reply}),
      orgId:unrelated,channel:'b:other',runId:'foreign-run'};
 const finish=nodeRequest(`/jobs/${job.id}/finish`,input);
 const callbacks=[];
 let failedAuthReads=0;
 const db=new Proxy(env.DB,{get(target,property){
   if(property!=='prepare')return typeof target[property]==='function'?target[property].bind(target):target[property];
   return sql=>{
     const query=target.prepare(sql);
     if(scenario==='failed authorization read'&&sql==='SELECT login FROM users WHERE github_id=?1') {
       return {bind:()=>({first:async()=>{failedAuthReads++;throw new Error('test authorization read failure');}})};
     }
     if(scenario==='superseded turn'&&sql.startsWith('SELECT status, result, acp_progress, acp_progress_at')) {
       return {bind:(...args)=>({first:async()=>{
         const read=await query.bind(...args).first();
         await target.prepare("UPDATE ai_teammate_runs SET remote_id='next-job',turn_version=turn_version+1 WHERE org_id=?1 AND id=?2").bind(ORG,run.id).run();
         return read;
       }})};
     }
     if(scenario==='requester revoked at write'&&sql.startsWith('INSERT INTO channel_messages')) {
       return {bind:(...args)=>({run:async()=>{
         await target.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9701'").bind(ORG).run();
         return query.bind(...args).run();
       }})};
     }
     return query;
   };
 }});
 const response=await handleHarness(finish,{...env,DB:db},new URL(finish.url),{after:work=>callbacks.push(work)});
 expect(response.status).toBe(scenario==='cancelled job'?409:200);
 expect(callbacks).toHaveLength(['cancelled job','runtime fallback'].includes(scenario)?0:1);
 if(scenario==='finish before cancellation') {
   const cancel=await send('POST',`/gateways/jobs/${job.id}/cancel`,toru,{orgId:ORG});
   expect(cancel.status).toBe(409);
   expect(await cancel.json()).toMatchObject({code:'already_terminal'});
 }
 if(scenario==='revoked node') {
   await env.DB.prepare('UPDATE hx_gateways SET revoked_at=?1 WHERE org_id=?2 AND id=?3').bind(Date.now(),ORG,gateway.id).run();
 }
 if(scenario==='deleted source') {
   await env.DB.prepare('UPDATE channel_messages SET deleted_at=?1 WHERE org_id=?2 AND id=?3').bind(new Date().toISOString(),ORG,message.id).run();
 }
 if(scenario==='revoked requester') {
   await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='9701'").bind(ORG).run();
 }
 if(scenario==='disabled agent') {
   expect((await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:false,gatewayId:gateway.id,agentKey:'fixture'})).status).toBe(200);
 }
 const readReplies=async()=>(await env.DB.prepare("SELECT body FROM channel_messages WHERE org_id=?1 AND channel=?2 AND parent_id IS ?3 AND kind='agent'")
   .bind(ORG,run.channel,direct?null:message.id).all()).results;
 const poll=()=>watchTeammateRuns(env,{ids:[run.id],deadline:0});
 const readDelivery=()=>env.DB.prepare('SELECT status,attempts FROM ai_teammate_result_dispatch WHERE org_id=?1 AND run_id=?2 AND turn_version=0').bind(ORG,run.id).first();
 if(scenario==='write and acknowledgement failures') {
   await env.DB.exec("CREATE TRIGGER fail_acp_write BEFORE INSERT ON channel_messages WHEN NEW.kind='agent' BEGIN SELECT RAISE(ABORT,'test write error'); END;");
   await callbacks[0]();
   expect(await readReplies()).toEqual([]);
   expect(await readDelivery()).toEqual({status:'pending',attempts:1});
   await env.DB.exec('DROP TRIGGER fail_acp_write');
   const followup=await send('POST','/channels/messages',toru,{orgId:ORG,channel:'b:cafe',parentId:message.id,body:'@acp-agent next turn'},{TEAMMATE_WATCH_MS:'0'});
   expect(followup.status).toBe(201);
   const {job:nextJob}=await (await claim()).json();
   expect(nextJob.id).not.toBe(job.id);
   await env.DB.prepare('UPDATE ai_teammate_result_dispatch SET next_attempt=0 WHERE org_id=?1 AND run_id=?2 AND turn_version=0').bind(ORG,run.id).run();
   await env.DB.exec("CREATE TRIGGER fail_acp_ack BEFORE UPDATE ON ai_teammate_result_dispatch WHEN NEW.status='published' BEGIN SELECT RAISE(ABORT,'test acknowledgement error'); END;");
   await expect(poll()).rejects.toThrow('test acknowledgement error');
   expect(await readReplies()).toEqual([{body:reply}]);
   await env.DB.exec('DROP TRIGGER fail_acp_ack');
   await env.DB.prepare('UPDATE ai_teammate_result_dispatch SET lease_until=0 WHERE org_id=?1 AND run_id=?2 AND turn_version=0').bind(ORG,run.id).run();
   await Promise.all([poll(),poll()]);
   expect(await readReplies()).toEqual([{body:reply}]);
   expect(await readDelivery()).toEqual({status:'published',attempts:3});
   expect(await env.DB.prepare('SELECT status,turn_version,remote_id FROM ai_teammate_runs WHERE org_id=?1 AND id=?2').bind(ORG,run.id).first())
     .toEqual({status:'running',turn_version:1,remote_id:nextJob.id});
 } else if(scenario==='racing poll'||scenario==='finish before cancellation') {
   await Promise.all([callbacks[0](),poll()]);
   await poll();
   expect(await readReplies()).toEqual([{body:reply}]);
   expect(await readDelivery()).toEqual({status:'published',attempts:1});
 } else {
   if(scenario!=='missed callback') for(const callback of callbacks)await callback();
   expect(await readReplies()).toEqual(scenario==='scoped success'||direct?[{body:reply}]:[]);
   if(scenario==='scoped success') {
     expect(await env.DB.prepare("SELECT attempts FROM ai_teammate_result_dispatch WHERE org_id=?1 AND id='other-turn'").bind(ORG).first()).toEqual({attempts:0});
   }
   if(scenario==='superseded turn') {
     expect(await readDelivery()).toBeNull();
     expect(await env.DB.prepare('SELECT status,turn_version,remote_id FROM ai_teammate_runs WHERE org_id=?1 AND id=?2').bind(ORG,run.id).first())
       .toEqual({status:'running',turn_version:1,remote_id:'next-job'});
   }
   if(scenario==='requester revoked at write') {
     await poll();
     expect(await readReplies()).toEqual([]);
     expect(await readDelivery()).toEqual({status:'cancelled',attempts:1});
   }
   if(scenario==='failed authorization read') {
     expect(await readDelivery()).toBeNull();
     expect(failedAuthReads).toBe(1);
     await poll();
     expect(await readReplies()).toEqual([{body:reply}]);
   }
   if(['revoked node','revoked requester','revoked room access','disabled agent'].includes(scenario)) {
     expect(await readDelivery()).toBeNull();
     await poll();
     await poll();
     expect(await readReplies()).toEqual([]);
     expect(await readDelivery()).toEqual({status:'cancelled',attempts:1});
   }
   if(scenario==='cancelled job') {
     await poll();
     expect(await readReplies()).toHaveLength(1);
     expect(await readReplies()).not.toContainEqual({body:reply});
   }
   if(scenario==='finish before run registration') {
     await env.DB.prepare("UPDATE ai_teammate_runs SET status='running', remote_id=?3 WHERE org_id=?1 AND id=?2").bind(ORG,run.id,job.id).run();
   }
   if(scenario==='finish before run registration'||scenario==='missed callback') {
     await poll();
     expect(await readReplies()).toEqual([{body:reply}]);
   }
 }
 expect(await env.DB.prepare("SELECT attempts FROM ai_teammate_result_dispatch WHERE org_id=?1 AND id='foreign-reply'").bind(unrelated).first()).toEqual({attempts:0});
});

test('local ACP fallback defaults to owner approval and supports explicit ask, allow, and never policies',async()=>{
 const registered=await send('POST','/gateways',toru,{orgId:ORG,name:'Mac mini'});
 const {gateway}=await registered.json();
 const invalid=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',gatewayId:gateway.id,agentKey:'codex-local',fallbackPolicy:'sometimes'});
 expect(invalid.status).toBe(400);
 const defaults=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',gatewayId:gateway.id,agentKey:'codex-local'});
 expect((await defaults.json()).teammate.fallbackPolicy).toBe('ask');
 for(const policy of ['ask','always','never']) {
  const saved=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',gatewayId:gateway.id,agentKey:'codex-local',fallbackPolicy:policy});
  expect((await saved.json()).teammate.fallbackPolicy).toBe(policy);
 }
 const compatibleAlways=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',fallbackToWorkspaceAI:true});
 expect((await compatibleAlways.json()).teammate.fallbackPolicy).toBe('always');
 const compatibleNever=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',fallbackToWorkspaceAI:false});
 expect((await compatibleNever.json()).teammate.fallbackPolicy).toBe('never');
});

test('offline ACP fallback waits for an owner decision and only runs Workspace AI after one-message approval',async()=>{
 const {setMode}=await import('../src/harness/mode.js');await setMode(env.DB,ORG,'harness','9701');
 const registered=await send('POST','/gateways',toru,{orgId:ORG,name:'Mac mini'});
 const {gateway,token}=await registered.json();
 await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 const configured=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:true,gatewayId:gateway.id,agentKey:'codex-local'});
 await env.DB.prepare('UPDATE hx_gateways SET last_seen_at=1 WHERE org_id=?1 AND id=?2').bind(ORG,gateway.id).run();
 expect(configured.status).toBe(200);
 const teammate=(await configured.json()).teammate;
 expect(teammate.fallbackPolicy).toBe('ask');
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/responses',method:'POST'}).reply(400,{error:{message:'Responses unavailable'}}).times(2);
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(200,{choices:[{message:{content:'Approved workspace answer.'}}],usage:{prompt_tokens:8,completion_tokens:6}});
 const sent=await send('POST','/channels/messages',toru,{orgId:ORG,channel:'b:cafe',body:'summarize the launch plan'});
 const source=(await sent.json()).message;
 const agent=await env.DB.prepare("SELECT * FROM custom_agents WHERE org_id=?1 AND owner_login='toru' AND provider='acp'").bind(ORG).first();
 const {getUserByLogin}=await import('../src/db.js');
 const {listMembers}=await import('../src/team.js');
 const {resolveChannel}=await import('../src/channels.js');
 const requester=await getUserByLogin(env.DB,'toru');
 const members=await listMembers(env.DB,ORG,'9701');
 const resolved=await resolveChannel(env.DB,ORG,requester,'b:cafe',members);
 const sourceRow=await env.DB.prepare('SELECT * FROM channel_messages WHERE org_id=?1 AND id=?2').bind(ORG,source.id).first();
 await runAgents({...env,OPENAI_API_KEY:'sk-existing-workspace'},{orgId:ORG,session:{github_id:'9701'},user:requester,resolved,row:sourceRow,members,locale:'en',agents:[agent]});
 const approvalCardRow=await env.DB.prepare("SELECT card_id,data FROM cards WHERE org_id=?1 AND recipient_user_id='toru' AND status='pending'").bind(ORG).first();
 expect(approvalCardRow).toBeTruthy();
 const approvalCard=JSON.parse(approvalCardRow.data);
 expect(approvalCard.agentFallbackApproval.choices).toContain('once');
 expect(await env.DB.prepare("SELECT status FROM hx_agent_fallback_approvals WHERE org_id=?1 AND card_id=?2").bind(ORG,approvalCard.id).first()).toEqual({status:'pending'});
 const settled=await decideAgentFallbackApproval(env,ORG,{...approvalCard,decision:{action:'approve',optionId:'once'}},'toru','9701');
 expect(settled).toMatchObject({settled:true,action:'approve',choice:'once'});
 expect((await env.DB.prepare('SELECT COUNT(*) n FROM hx_agent_fallback_permissions WHERE org_id=?1').bind(ORG).first()).n).toBe(0);
 expect(await resumeApprovedAgentFallback({...env,OPENAI_API_KEY:'sk-existing-workspace'},ORG,settled.request)).toEqual({ok:true});
 expect((await thread(toru,source.id)).map(row=>row.body).join('\n')).toContain('Approved workspace answer.');
},15000);

test('a reconnecting computer resumes an approval-waiting ACP request locally once',async()=>{
 const {setMode}=await import('../src/harness/mode.js');await setMode(env.DB,ORG,'harness','9701');
 const registered=await send('POST','/gateways',toru,{orgId:ORG,name:'Mac mini'});
 const {gateway,token}=await registered.json();
 const claim=()=>worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 await claim();
 const configured=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:true,gatewayId:gateway.id,agentKey:'codex-local'});
 expect(configured.status).toBe(200);
 await env.DB.prepare('UPDATE hx_gateways SET last_seen_at=1 WHERE org_id=?1 AND id=?2').bind(ORG,gateway.id).run();
 const source=(await (await send('POST','/channels/messages',toru,{orgId:ORG,channel:'b:cafe',body:'resume this exact request locally'})).json()).message;
 const agent=await env.DB.prepare("SELECT * FROM custom_agents WHERE org_id=?1 AND owner_login='toru' AND provider='acp'").bind(ORG).first();
 const {getUserByLogin}=await import('../src/db.js');
 const {listMembers}=await import('../src/team.js');
 const {resolveChannel}=await import('../src/channels.js');
 const requester=await getUserByLogin(env.DB,'toru');
 const members=await listMembers(env.DB,ORG,'9701');
 const resolved=await resolveChannel(env.DB,ORG,requester,'b:cafe',members);
 const row=await env.DB.prepare('SELECT * FROM channel_messages WHERE org_id=?1 AND id=?2').bind(ORG,source.id).first();
 const teammate=await (await import('../src/teammates.js')).loadTeammate(env.DB,ORG,'acp',env);
 const pendingApproval=await requestAgentFallbackApproval(env,{orgId:ORG,agent,teammate,requester:{...requester,github_id:'9701'},channel:'b:cafe',threadId:source.id,sourceMessageId:source.id,sourceBody:source.body,fallbackReason:'offline'});
 expect(pendingApproval.approval.status).toBe('pending');
 const claims=await Promise.all([claim(),claim()]);
 const jobs=claims.map(async response=>(await response.json()).job).filter(Boolean);
 const claimedJobs=(await Promise.all(jobs)).filter(Boolean);
 expect(claimedJobs).toHaveLength(1);
 const approval=await env.DB.prepare('SELECT status,updated_at FROM hx_agent_fallback_approvals WHERE org_id=?1 AND id=?2').bind(ORG,pendingApproval.approval.id).first();
 expect(approval.status).toBe('returned_to_node');
 const savedJobs=await env.DB.prepare('SELECT id,status,payload FROM hx_gateway_jobs WHERE org_id=?1 AND gateway_id=?2').bind(ORG,gateway.id).all();
 expect(savedJobs.results).toHaveLength(1);
 expect(JSON.parse(savedJobs.results[0].payload)).toMatchObject({acp:true,agentKey:'codex-local',conversationContext:{sourceMessageId:source.id,channel:'b:cafe',requesterLogin:'toru'}});
 const card=await env.DB.prepare('SELECT status,data FROM cards WHERE org_id=?1 AND card_id=?2').bind(ORG,pendingApproval.approval.cardId).first();
 expect(card.status).toBe('approved');
 expect(JSON.parse(card.data).summary).toContain('resumed locally');
 expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM card_events WHERE org_id=?1 AND card_id=?2 AND action='return_to_node'").bind(ORG,pendingApproval.approval.cardId).first()).toEqual({n:1});
 // A claim repairs a card/event split and still does not enqueue another job.
 await env.DB.prepare("DELETE FROM card_events WHERE org_id=?1 AND card_id=?2 AND action='return_to_node'").bind(ORG,pendingApproval.approval.cardId).run();
 await env.DB.prepare("UPDATE hx_agent_fallback_approvals SET updated_at='2026-01-01T00:00:00.000Z' WHERE org_id=?1 AND id=?2").bind(ORG,pendingApproval.approval.id).run();
 await claim();
 expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_gateway_jobs WHERE org_id=?1 AND gateway_id=?2').bind(ORG,gateway.id).first()).n).toBe(1);
 expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM card_events WHERE org_id=?1 AND card_id=?2 AND action='return_to_node'").bind(ORG,pendingApproval.approval.cardId).first()).toEqual({n:1});
},15000);

test('explicit ACP cloud fallback uses existing Workspace AI when the configured node is offline and preserves owner opt-out',async()=>{
 const {setMode}=await import('../src/harness/mode.js');await setMode(env.DB,ORG,'harness','9701');
 const registered=await send('POST','/gateways',toru,{orgId:ORG,name:'Mac mini'});
 const {gateway,token}=await registered.json();
 await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 expect((await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',gatewayId:gateway.id,agentKey:'codex-local',fallbackToWorkspaceAI:'yes'})).status).toBe(400);
 const optedOut=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:true,gatewayId:gateway.id,agentKey:'codex-local',fallbackToWorkspaceAI:false});
 expect((await optedOut.json()).teammate.fallbackToWorkspaceAI).toBe(false);
 let savedRemote=JSON.parse((await env.DB.prepare("SELECT remote FROM ai_teammates WHERE org_id=?1 AND provider='acp'").bind(ORG).first()).remote);
 expect(savedRemote.fallbackToWorkspaceAIConfigured).toBe(true);
 expect(savedRemote.fallbackToWorkspaceAI).toBe(false);
 // Before the marker existed, false was the persisted default rather than an owner choice.
 delete savedRemote.fallbackToWorkspaceAIConfigured;
 delete savedRemote.fallbackPolicy;
 await env.DB.prepare("UPDATE ai_teammates SET remote=?1 WHERE org_id=?2 AND provider='acp'").bind(JSON.stringify(savedRemote),ORG).run();
 expect((await (await get(`/teammates?${q({orgId:ORG,provider:'acp'})}`,toru)).json()).teammate.fallbackPolicy).toBe('ask');
 await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',fallbackPolicy:'always'});
 await env.DB.prepare('UPDATE hx_gateways SET last_seen_at=1 WHERE org_id=?1 AND id=?2').bind(ORG,gateway.id).run();
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/responses',method:'POST'}).reply(400,{error:{message:'Responses unavailable'}}).times(2);
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(200,{choices:[{message:{content:'Completed with the existing Workspace model.'}}],usage:{prompt_tokens:8,completion_tokens:6}});
 const sent=await send('POST','/channels/messages',toru,{orgId:ORG,channel:'b:cafe',body:'@acp-agent summarize the launch plan'},{OPENAI_API_KEY:'sk-existing-workspace',TEAMMATE_WATCH_MS:'0'});
 expect(sent.status).toBe(201);
 const replies=await thread(toru,(await sent.json()).message.id);
 expect(replies.map(reply=>reply.body).join('\n')).toContain('execution node is offline');
 expect(replies.map(reply=>reply.body).join('\n')).toContain('Completed with the existing Workspace model.');
 expect(await env.DB.prepare('SELECT COUNT(*) n FROM hx_gateway_jobs WHERE org_id=?1 AND gateway_id=?2').bind(ORG,gateway.id).first()).toEqual({n:0});
 expect(await env.DB.prepare("SELECT COUNT(*) n FROM ai_teammate_runs WHERE org_id=?1 AND provider='acp'").bind(ORG).first()).toEqual({n:0});
 const agentId=(await env.DB.prepare("SELECT agent_id FROM ai_teammates WHERE org_id=?1 AND provider='acp'").bind(ORG).first()).agent_id;
 const agentDm=()=>env.DB.prepare('SELECT body,client_id FROM channel_messages WHERE org_id=?1 AND channel=?2 AND author_login=?3 ORDER BY created_at,id').bind(ORG,`ag:${agentId}|toru`,`agent:${agentId}`).all();
 expect(await env.DB.prepare('SELECT current_state,version FROM hx_agent_fallback_state WHERE org_id=?1 AND agent_id=?2').bind(ORG,agentId).first()).toEqual({current_state:'workspace',version:1});
 expect((await env.DB.prepare('SELECT state,status FROM hx_agent_fallback_events WHERE org_id=?1 AND agent_id=?2').bind(ORG,agentId).all()).results).toEqual([{state:'workspace',status:'delivered'}]);
 const switched=await agentDm();
 expect(switched.results).toHaveLength(1);
 expect(switched.results[0].body).toContain('switched to Workspace AI');
 expect(switched.results[0].client_id).toMatch(/^tmp-/);
 // A reconnect sends the return-to-computer notice before any further task;
 // duplicate claims do not create duplicate DMs.
 const claim=()=>worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 await claim();
 const returned=await agentDm();
 expect(returned.results).toHaveLength(2);
 expect(returned.results[1].body).toContain('switched back to running there');
 expect(await env.DB.prepare('SELECT current_state,version FROM hx_agent_fallback_state WHERE org_id=?1 AND agent_id=?2').bind(ORG,agentId).first()).toEqual({current_state:'node',version:2});
 await claim();
 expect((await agentDm()).results).toHaveLength(2);
 expect((await env.DB.prepare('SELECT state,status FROM hx_agent_fallback_events WHERE org_id=?1 AND agent_id=?2 ORDER BY version').bind(ORG,agentId).all()).results).toEqual([{state:'workspace',status:'delivered'},{state:'node',status:'delivered'}]);
 // A failed live relay leaves the notification durable. Retrying publishes
 // the same message id and cannot create a duplicate DM.
 await recordAgentFallbackState(env.DB,{orgId:ORG,agentId,gatewayId:gateway.id,ownerLogin:'toru',state:'workspace',at:Date.now()+1});
 await drainAgentFallbackNotifications(env,async()=>{throw new Error('relay offline')});
 expect((await env.DB.prepare('SELECT status FROM hx_agent_fallback_events WHERE org_id=?1 AND agent_id=?2 AND version=3').bind(ORG,agentId).first()).status).toBe('pending');
 expect((await agentDm()).results).toHaveLength(3);
 await drainAgentFallbackNotifications(env,async()=>{});
 expect((await agentDm()).results).toHaveLength(3);
 expect((await env.DB.prepare('SELECT status FROM hx_agent_fallback_events WHERE org_id=?1 AND agent_id=?2 AND version=3').bind(ORG,agentId).first()).status).toBe('delivered');

 // Concurrent CAS updates report success only to the caller that commits the state.
 // Overlapping notice drains still persist one message with the stable client ID.
 const concurrent=await Promise.all([
  recordAgentFallbackState(env.DB,{orgId:ORG,agentId,gatewayId:gateway.id,ownerLogin:'toru',state:'node',at:Date.now()+2}),
  recordAgentFallbackState(env.DB,{orgId:ORG,agentId,gatewayId:gateway.id,ownerLogin:'toru',state:'node',at:Date.now()+3}),
 ]);
 expect(concurrent.filter(Boolean)).toHaveLength(1);
 expect(await env.DB.prepare('SELECT current_state,version FROM hx_agent_fallback_state WHERE org_id=?1 AND agent_id=?2').bind(ORG,agentId).first()).toEqual({current_state:'node',version:4});
 await Promise.all([drainAgentFallbackNotifications(env,async()=>{}),drainAgentFallbackNotifications(env,async()=>{})]);
 expect((await agentDm()).results).toHaveLength(4);
});

test('an online ACP node that rejects a full queue falls back without creating or replaying a local job',async()=>{
 const {setMode}=await import('../src/harness/mode.js');await setMode(env.DB,ORG,'harness','9701');
 const registered=await send('POST','/gateways',toru,{orgId:ORG,name:'Mac mini'});
 const {gateway,token}=await registered.json();
 await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 const configured=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:true,gatewayId:gateway.id,agentKey:'codex-local',fallbackPolicy:'always'});
 expect(configured.status).toBe(200);
 for(let i=0;i<100;i++)await env.DB.prepare(`INSERT INTO hx_gateway_jobs(id,org_id,gateway_id,created_by,request_id,payload,status,created_at)
   VALUES(?1,?2,?3,'9701',?4,'{}','queued',?5)`).bind(`queue-${i}`,ORG,gateway.id,`queue-request-${i}`,Date.now()).run();
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/responses',method:'POST'}).reply(400,{error:{message:'Responses unavailable'}}).times(2);
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(200,{choices:[{message:{content:'Completed with the existing Workspace model.'}}],usage:{prompt_tokens:8,completion_tokens:6}});
 const sent=await send('POST','/channels/messages',toru,{orgId:ORG,channel:'b:cafe',body:'@acp-agent summarize the launch plan'},{OPENAI_API_KEY:'sk-existing-workspace'});
 expect(sent.status).toBe(201);
 const replies=await thread(toru,(await sent.json()).message.id);
 expect(replies.map(reply=>reply.body).join('\n')).toContain('node could not accept the task');
 expect(replies.map(reply=>reply.body).join('\n')).toContain('Completed with the existing Workspace model.');
 expect(await env.DB.prepare('SELECT COUNT(*) n FROM hx_gateway_jobs WHERE org_id=?1 AND gateway_id=?2').bind(ORG,gateway.id).first()).toEqual({n:100});
 expect(await env.DB.prepare("SELECT COUNT(*) n FROM ai_teammate_runs WHERE org_id=?1 AND provider='acp'").bind(ORG).first()).toEqual({n:0});
});

test.each(['signed_out','runtime_unavailable','provider_limited'])('a local ACP runtime safely falls back once to Workspace AI for %s before sending any local prompt',async(fallbackReason)=>{
 const {setMode}=await import('../src/harness/mode.js');await setMode(env.DB,ORG,'harness','9701');
 const registered=await send('POST','/gateways',toru,{orgId:ORG,name:'Mac mini'});
 const {gateway,token}=await registered.json();
 await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 const configured=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:true,gatewayId:gateway.id,agentKey:'codex-local',fallbackPolicy:'always'});
 expect(configured.status).toBe(200);
 const sent=await send('POST','/channels/messages',toru,{orgId:ORG,channel:'b:cafe',body:'@acp-agent summarize the launch plan'},{TEAMMATE_WATCH_MS:'0'});
 expect(sent.status).toBe(201);
 const source=(await sent.json()).message;
 const run=await env.DB.prepare("SELECT * FROM ai_teammate_runs WHERE org_id=?1 AND provider='acp'").bind(ORG).first();
 const job=await env.DB.prepare('SELECT payload FROM hx_gateway_jobs WHERE org_id=?1 AND gateway_id=?2 AND id=?3').bind(ORG,gateway.id,run.remote_id).first();
 expect(JSON.parse(job.payload).prompt).toContain('summarize the launch plan');
 const claimed=await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 const localJob=(await claimed.json()).job;
 const rejected=await worker.fetch(new Request(`https://example.com/gateways/jobs/${localJob.id}/finish`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({lease:localJob.lease,status:'failed',stdout:'',stderr:'permission denied',exitCode:1,fallbackReason:'permission_denied'})}),env,ctx);
 expect(rejected.status).toBe(400);
 const finished=await worker.fetch(new Request(`https://example.com/gateways/jobs/${localJob.id}/finish`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({lease:localJob.lease,status:'failed',stdout:'',stderr:'local provider unavailable',exitCode:1,fallbackReason})}),env,ctx);
 expect(finished.status).toBe(200);
 const savedJob=await env.DB.prepare('SELECT status,result FROM hx_gateway_jobs WHERE org_id=?1 AND id=?2').bind(ORG,localJob.id).first();
 expect(savedJob.status).toBe('failed');
 expect(JSON.parse(savedJob.result).fallbackReason).toBe(fallbackReason);
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/responses',method:'POST'}).reply(400,{error:{message:'Responses unavailable'}}).times(2);
 fetchMock.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(200,{choices:[{message:{content:'The launch plan is ready for review.'}}],usage:{prompt_tokens:8,completion_tokens:6}});
 await watchTeammateRuns({...env,OPENAI_API_KEY:'sk-existing-workspace'},{ids:[run.id],deadline:Date.now()+1000});
 const replies=await thread(toru,source.id);
 expect(replies.map(reply=>reply.body).join('\n')).toContain(fallbackReason==='signed_out'?'local provider needs sign-in':fallbackReason==='provider_limited'?'reached its usage limit':'could not start the task');
 expect(replies.map(reply=>reply.body).join('\n')).toContain('The launch plan is ready for review.');
 expect(await env.DB.prepare('SELECT status FROM ai_teammate_runs WHERE id=?1').bind(run.id).first()).toEqual({status:'idle'});
 const agentId=(await env.DB.prepare("SELECT agent_id FROM ai_teammates WHERE org_id=?1 AND provider='acp'").bind(ORG).first()).agent_id;
 expect(await env.DB.prepare('SELECT current_state,version FROM hx_agent_fallback_state WHERE org_id=?1 AND agent_id=?2').bind(ORG,agentId).first()).toEqual({current_state:'workspace',version:2});
 const repliesAgain=await thread(toru,source.id);
 expect(repliesAgain).toHaveLength(replies.length);
});

test.each([
 ['a failure after the local prompt was submitted', true, null],
 ['the owner disabled fallback', false, 'signed_out'],
])('%s does not start a second Workspace AI execution',async(_label,fallbackEnabled,fallbackReason)=>{
 const {setMode}=await import('../src/harness/mode.js');await setMode(env.DB,ORG,'harness','9701');
 const registered=await send('POST','/gateways',toru,{orgId:ORG,name:'Mac mini'});
 const {gateway,token}=await registered.json();
 await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 const configured=await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:true,gatewayId:gateway.id,agentKey:'codex-local',fallbackToWorkspaceAI:fallbackEnabled});
 expect(configured.status).toBe(200);
 const sent=await send('POST','/channels/messages',toru,{orgId:ORG,channel:'b:cafe',body:'@acp-agent summarize the launch plan'},{TEAMMATE_WATCH_MS:'0'});
 expect(sent.status).toBe(201);
 const source=(await sent.json()).message;
 const run=await env.DB.prepare("SELECT * FROM ai_teammate_runs WHERE org_id=?1 AND provider='acp'").bind(ORG).first();
 const claimed=await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 const localJob=(await claimed.json()).job;
 const failed={lease:localJob.lease,status:'failed',stdout:'',stderr:fallbackReason?'sign-in required':'ACP request failed after prompt submission',exitCode:1,...(fallbackReason?{fallbackReason}:{})};
 const finished=await worker.fetch(new Request(`https://example.com/gateways/jobs/${localJob.id}/finish`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(failed)}),env,ctx);
 expect(finished.status).toBe(200);

 const originalFetch=globalThis.fetch;let workspaceRequests=0;
 globalThis.fetch=async(...args)=>{if(String(args[0]).startsWith('https://api.openai.com/'))workspaceRequests+=1;return originalFetch(...args);};
 try { await watchTeammateRuns({...env,OPENAI_API_KEY:'sk-existing-workspace'},{ids:[run.id],deadline:Date.now()+1000}); }
 finally { globalThis.fetch=originalFetch; }

 expect(workspaceRequests).toBe(0);
 expect(await env.DB.prepare('SELECT status FROM ai_teammate_runs WHERE id=?1').bind(run.id).first()).toEqual({status:'failed'});
 const agentId=(await env.DB.prepare("SELECT agent_id FROM ai_teammates WHERE org_id=?1 AND provider='acp'").bind(ORG).first()).agent_id;
 expect(await env.DB.prepare('SELECT current_state FROM hx_agent_fallback_state WHERE org_id=?1 AND agent_id=?2').bind(ORG,agentId).first()).toEqual(fallbackEnabled?{current_state:'node'}:null);
 expect((await thread(toru,source.id)).map(reply=>reply.body).join('\n')).not.toContain('Completed with the existing Workspace model.');
});

test('a reached Workspace AI budget never falls back from a failed local ACP run',async()=>{
 const {setMode}=await import('../src/harness/mode.js');await setMode(env.DB,ORG,'harness','9701');
 const {saveWorkspaceAIBudget}=await import('../src/workspaceAIBudget.js');
 const registered=await send('POST','/gateways',toru,{orgId:ORG,name:'Mac mini'});
 const {gateway,token}=await registered.json();
 await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 await send('PUT','/teammates',toru,{orgId:ORG,provider:'acp',enabled:true,gatewayId:gateway.id,agentKey:'codex-local'});
 const sent=await send('POST','/channels/messages',toru,{orgId:ORG,channel:'b:cafe',body:'@acp-agent summarize the launch plan'},{TEAMMATE_WATCH_MS:'0'});
 expect(sent.status).toBe(201);
 const source=(await sent.json()).message;
 const run=await env.DB.prepare("SELECT * FROM ai_teammate_runs WHERE org_id=?1 AND provider='acp'").bind(ORG).first();
 const claimed=await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:['codex-local']})}),env,ctx);
 const localJob=(await claimed.json()).job;
 const finished=await worker.fetch(new Request(`https://example.com/gateways/jobs/${localJob.id}/finish`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({lease:localJob.lease,status:'failed',stdout:'',stderr:'local provider needs sign-in',exitCode:1,fallbackReason:'signed_out'})}),env,ctx);
 expect(finished.status).toBe(200);
 const at=new Date(Date.now()-1_000).toISOString();
 await saveWorkspaceAIBudget(env.DB,ORG,{revision:0,dailyLimitUsd:.000001,weeklyLimitUsd:0,monthlyLimitUsd:0,action:'pause'},'9701',at);
 await env.DB.prepare(`INSERT INTO ai_calls(org_id,user_github_id,purpose,provider,model,input_tokens,output_tokens,usd,byok,created_at)
  VALUES(?1,'9701','ask','OpenAI','gpt-4o-mini',100,100,.000001,0,?2)`).bind(ORG,at).run();

 const originalFetch=globalThis.fetch;let workspaceRequests=0;
 globalThis.fetch=async(...args)=>{if(String(args[0]).startsWith('https://api.openai.com/'))workspaceRequests+=1;return originalFetch(...args);};
 try { await watchTeammateRuns({...env,OPENAI_API_KEY:'sk-existing-workspace'},{ids:[run.id],deadline:Date.now()+1000}); }
 finally { globalThis.fetch=originalFetch; }

 expect(workspaceRequests).toBe(0);
 expect(await env.DB.prepare('SELECT status FROM ai_teammate_runs WHERE id=?1').bind(run.id).first()).toEqual({status:'failed'});
 const agentId=(await env.DB.prepare("SELECT agent_id FROM ai_teammates WHERE org_id=?1 AND provider='acp'").bind(ORG).first()).agent_id;
 expect(await env.DB.prepare('SELECT current_state FROM hx_agent_fallback_state WHERE org_id=?1 AND agent_id=?2').bind(ORG,agentId).first()).toEqual({current_state:'node'});
 expect((await thread(toru,source.id)).map(reply=>reply.body).join('\n')).not.toContain('Completed with the existing Workspace model.');
});

test('Grok Bot routine returns a thread task through the one-time completion MCP tool', async () => {
  const dataKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
  const pool = fetchMock.get('https://routine.example.com');
  let delivered = null;
  pool.intercept({ path: '/hooks/routine-1', method: 'POST', headers: { authorization: 'Bearer routine-secret' } }).reply((opts) => {
    delivered = JSON.parse(opts.body);
    return { data: { accepted: true } };
  });
  const saved = await send('PUT', '/teammates', toru, {
    orgId: ORG, provider: 'grok-bot', enabled: true, webhookUrl: 'https://routine.example.com/hooks/routine-1', apiKey: 'routine-secret',
  }, { DATA_KEY: dataKey });
  expect(saved.status).toBe(200);
  const teammate = (await saved.json()).teammate;
  expect(teammate).toMatchObject({ provider: 'grok-bot', enabled: true, hasKey: true, hasApiKey: true, webhookUrl: 'https://routine.example.com/hooks/routine-1' });
  expect(JSON.stringify(teammate)).not.toContain('routine-secret');
  const stored = await env.DB.prepare("SELECT api_key,remote FROM ai_teammates WHERE org_id=?1 AND provider='grok-bot'").bind(ORG).first();
  expect(stored.api_key).toMatch(/^enc:v2:/);
  expect(JSON.parse(stored.remote).webhookUrl).toMatch(/^enc:v2:/);
  const memberView = await (await call(`/teammates?${q({ orgId: ORG, provider: 'grok-bot' })}`, { headers: headers(mika) }, { DATA_KEY: dataKey })).json();
  expect(memberView.teammate.webhookUrl).toBe('');
  expect(memberView.teammate.completionMcpUrl).toBe('');
  expect(JSON.stringify(memberView)).not.toContain('routine-secret');
  const loaded = await (await call(`/teammates?${q({ orgId: ORG, provider: 'grok-bot' })}`, { headers: headers(toru) }, { DATA_KEY: dataKey, API_ORIGIN: 'https://example.com' })).json();
  expect(loaded.teammate.webhookUrl).toBe('https://routine.example.com/hooks/routine-1');
  expect(loaded.teammate.completionMcpUrl).toBe('https://example.com/teammates/grok-bot/mcp');
  const registeredAgent = await env.DB.prepare("SELECT * FROM custom_agents WHERE org_id=?1 AND provider='grok-bot' AND deleted_at IS NULL").bind(ORG).first();
  const { teammateForAgent } = await import('../src/teammates.js');
  expect((await teammateForAgent(env.DB, ORG, registeredAgent, { ...env, DATA_KEY: dataKey })).remote.webhookUrl).toBe('https://routine.example.com/hooks/routine-1');

  const message = (await (await send('POST', '/channels/messages', toru, {
    orgId: ORG, channel: 'b:cafe', body: '@grok-bot summarize this thread',
  }, { DATA_KEY: dataKey, API_ORIGIN: 'https://example.com', TEAMMATE_WATCH_MS: '0' })).json()).message;
  expect(delivered).toMatchObject({ task: expect.stringContaining('summarize this thread') });
  expect(delivered.completion).toMatchObject({ mcp_server: 'https://example.com/teammates/grok-bot/mcp', tool: 'honmaru_complete_grok_bot_task', task_id: delivered.task_id });
  expect(delivered.completion.token).toMatch(/^[A-Za-z0-9_-]{40,60}$/);
  expect(delivered.completion_instruction).toContain('call the named Honmaru MCP tool exactly once');
  expect(JSON.stringify(delivered)).not.toContain('routine-secret');
  const run = await env.DB.prepare("SELECT * FROM ai_teammate_runs WHERE org_id=?1 AND provider='grok-bot'").bind(ORG).first();
  expect(run).toMatchObject({ status: 'running', remote_id: delivered.task_id });

  const mcpPath = '/teammates/grok-bot/mcp';
  const mcpHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const preflight = await call(mcpPath, { method: 'OPTIONS' });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
  const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
  const initialized = await call(mcpPath, { method: 'POST', headers: mcpHeaders, body: JSON.stringify(rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })) });
  expect(initialized.status).toBe(200);
  expect(await initialized.json()).toMatchObject({ result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } } } });
  const tools = await call(mcpPath, { method: 'POST', headers: mcpHeaders, body: JSON.stringify(rpc(2, 'tools/list')) });
  expect(await tools.json()).toMatchObject({ result: { tools: [{ name: 'honmaru_complete_grok_bot_task' }] } });
  const args = { task_id: delivered.completion.task_id, token: delivered.completion.token, status: 'succeeded', text: 'The thread is about the launch checklist.' };
  const invoke = (arguments_) => call(mcpPath, { method: 'POST', headers: mcpHeaders, body: JSON.stringify(rpc(3, 'tools/call', { name: 'honmaru_complete_grok_bot_task', arguments: arguments_ })) }, { DATA_KEY: dataKey });
  expect((await (await invoke({ ...args, token: `${args.token}wrong` })).json()).result.isError).toBe(true);
  expect((await (await invoke(args)).json()).result.isError).toBe(false);
  expect((await (await invoke(args)).json()).result.isError).toBe(true);

  await watchTeammateRuns(env, { ids: [run.id], deadline: Date.now() });
  const replies = await thread(toru, message.id);
  expect(replies.map(reply => reply.body).slice(-1)).toEqual(['The thread is about the launch checklist.']);
  expect((await env.DB.prepare('SELECT status FROM ai_teammate_runs WHERE id=?').bind(run.id).first()).status).toBe('idle');
});

test.each([
 ['hermes','Hermes','hermes'],
 ['grok-build','Grok Build','grok-build'],
 ['antigravity-cli','Antigravity CLI','antigravity'],
])('%s is a separate local ACP teammate with its own handle and allowlist key',async(provider,name,handle)=>{
 const {setMode}=await import('../src/harness/mode.js');
 await setMode(env.DB,ORG,'harness','9701');
 const registered=await send('POST','/gateways',toru,{orgId:ORG,name:'Mac mini'});
 expect(registered.status).toBe(201);const {gateway,token}=await registered.json();
 const agentKey=`${handle}-local`;
 const ready=await worker.fetch(new Request('https://example.com/gateways/claim',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({capabilities:['acp-v1'],acpAgents:[agentKey]})}),env,ctx);
 expect((await ready.json()).job).toBeNull();
 const configured=await send('PUT','/teammates',toru,{orgId:ORG,provider,enabled:true,gatewayId:gateway.id,agentKey,workspaceTools:false,browserTools:true});
 expect(configured.status).toBe(200);
 const teammate=(await configured.json()).teammate;
 expect(teammate).toMatchObject({provider,name,handle,enabled:true,ready:true,hasKey:true,gatewayId:gateway.id,agentKey,unit:'task',workspaceTools:false,browserTools:true});
 const sent=await send('POST','/channels/messages',toru,{orgId:ORG,channel:'b:cafe',body:`@${handle} inspect the current project`},{TEAMMATE_WATCH_MS:'0'});
 expect(sent.status).toBe(201);
 const sentMessage=(await sent.json()).message;
 const run=await env.DB.prepare('SELECT provider,status FROM ai_teammate_runs WHERE org_id=?1 AND provider=?2').bind(ORG,provider).first();
 expect(run).toMatchObject({provider,status:'running'});
 const job=await env.DB.prepare('SELECT payload FROM hx_gateway_jobs WHERE org_id=?1 AND gateway_id=?2').bind(ORG,gateway.id).first();
 const ownerAgent=await env.DB.prepare('SELECT agent_id FROM ai_teammates WHERE org_id=?1 AND provider=?2').bind(ORG,provider).first();
 expect(JSON.parse(job.payload)).toMatchObject({acp:true,agentKey,browserTools:true,browserIdentity:ownerAgent.agent_id,workspaceId:ORG,browserContext:{channel:'b:cafe',threadId:sentMessage.id,sourceMessageId:sentMessage.id,requesterLogin:'toru'},prompt:expect.stringContaining('inspect the current project')});
});

test("@claude in a thread starts a session with the repo, vault and budget, and its answer comes back into the thread", async () => {
  await launch();
  let session = null;
  anthropic().intercept({ path: "/v1/sessions?beta=true", method: "POST" }).reply(200, (opts) => { session = JSON.parse(opts.body); return { id: "sesn_1", type: "session", status: "running" }; });
  anthropic().intercept({ path: (p) => p.startsWith("/v1/sessions/sesn_1/events?"), method: "GET" }).reply(200, {
    data: [
      { id: "e1", type: "session.status_running", processed_at: "2026-09-30T10:00:01Z" },
      { id: "e2", type: "agent.message", processed_at: "2026-09-30T10:00:05Z", content: [{ type: "text", text: "Fixed the login redirect. PR: https://github.com/acme/app/pull/7" }] },
      { id: "e3", type: "session.status_idle", processed_at: "2026-09-30T10:00:06Z", stop_reason: { type: "end_turn" } },
    ],
    next_page: null,
  });
  anthropic().intercept({ path: "/v1/sessions/sesn_1?beta=true", method: "GET" }).reply(200, { id: "sesn_1", status: "idle", usage: { list_cost: { amount: "123", currency: "USD" } } });
  const posted = (await (await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@claude the login page sends people to a 404, fix it" })).json()).message;
  expect(session.agent).toBe("agent_1");
  expect(session.environment_id).toBe("env_1");
  expect(session.vault_ids).toEqual(["vlt_1"]);
  expect(session.resources).toEqual([{ type: "github_repository", url: "https://github.com/acme/app", authorization_token: "ghp_claude" }]);
  expect(session.budget).toEqual({ type: "limit", max_list_cost: { amount: "50000", currency: "USD" } });
  expect(session.initial_events[0].content[0].text).toContain("the login page sends people to a 404");
  expect(session.initial_events[0].content[0].text).toContain("#cafe");
  const replies = await thread(mika, posted.id);
  expect(replies.map((m) => m.body)).toEqual(["Fixed the login redirect. PR: https://github.com/acme/app/pull/7"]);
  expect(replies.every((m) => m.kind === "agent" && m.authorName === "Claude")).toBe(true);
  const completion = replies[0];
  const author = await env.DB.prepare("SELECT author_login, created_at FROM channel_messages WHERE org_id=?1 AND id=?2").bind(ORG, completion.id).first();
  await env.DB.prepare("INSERT INTO channel_messages (id,org_id,channel,author_login,kind,body,created_at) VALUES ('other-org-agent-activity','other-workspace','b:cafe',?1,'agent','Private activity','2999-01-01T00:00:00.000Z')").bind(author.author_login).run();
  const listedAgents = await (await get(`/channels/agents?${q({ orgId: ORG })}`, mika)).json();
  expect(listedAgents.agents.find((agent) => agent.handle === "claude").lastActiveAt).toBe(author.created_at);
  const pushed = await env.DB.prepare("SELECT login, reason FROM push_queue WHERE org_id=?1 AND message_id=?2").bind(ORG, completion.id).all();
  expect(pushed.results).toEqual([{ login: "mika", reason: "thread" }]);
  const activity = await (await get(`/channels/activity?${q({ orgId: ORG })}`, mika)).json();
  expect(activity.items.map((item) => item.message.id)).toContain(completion.id);
  expect(activity.items.some((item) => item.message.body.includes("On it. I'll answer"))).toBe(false);
  const run = await env.DB.prepare("SELECT * FROM ai_teammate_runs WHERE org_id = ?1").bind(ORG).first();
  expect(run).toMatchObject({ status: "idle", cost_cents: 123, remote_id: "sesn_1", last_event_at: "2026-09-30T10:00:06Z" });
  const spent = (await (await get(`/teammates?${q({ orgId: ORG, provider: "claude" })}`, toru)).json()).teammate.spentThisMonth;
  expect(spent).toBe(1.23);

  // A follow-up in the same thread goes to the same session, and only what
  // came after it is posted.
  let followUp = null;
  anthropic().intercept({ path: "/v1/sessions/sesn_1/events?beta=true", method: "POST" }).reply(200, (opts) => { followUp = JSON.parse(opts.body); return { data: [] }; });
  anthropic().intercept({ path: (p) => p.startsWith("/v1/sessions/sesn_1/events?") && p.includes("created_at%5Bgt%5D=2026-09-30T10%3A00%3A06Z"), method: "GET" }).reply(200, {
    data: [
      { id: "e4", type: "user.message", processed_at: "2026-09-30T10:05:00Z", content: [{ type: "text", text: "Mika: also add a test" }] },
      { id: "e5", type: "agent.message", processed_at: "2026-09-30T10:05:09Z", content: [{ type: "text", text: "Added a test to the PR." }] },
      { id: "e6", type: "session.status_idle", processed_at: "2026-09-30T10:05:10Z", stop_reason: { type: "end_turn" } },
    ],
    next_page: null,
  });
  anthropic().intercept({ path: "/v1/sessions/sesn_1?beta=true", method: "GET" }).reply(200, { id: "sesn_1", status: "idle", usage: { list_cost: { amount: "180", currency: "USD" } } });
  await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@claude also add a test", parentId: posted.id });
  expect(followUp.events[0]).toMatchObject({ type: "user.message", content: [{ type: "text", text: "Mika: also add a test" }] });
  const after = (await thread(mika, posted.id)).map((m) => m.body);
  expect(after.slice(-1)).toEqual(["Added a test to the PR."]);
  expect(Number((await env.DB.prepare("SELECT cost_cents FROM ai_teammate_runs WHERE org_id = ?1").bind(ORG).first()).cost_cents)).toBe(180);
});

test('stopping an assignment interrupts only the exact Claude session and generation',async()=>{
 await launch();
 const {cancelAssignedTeammateRuns}=await import('../src/teammates.js');
 await env.DB.prepare(`INSERT INTO ai_teammate_runs(id,org_id,provider,channel,thread_id,remote_id,status,created_at,updated_at,assignment_id,assignment_generation)
   VALUES ('remote-current',?1,'claude','b:cafe','thread','sesn_current','running','2026-10-26','2026-10-26','assignment-stop',3),
          ('remote-stale',?1,'claude','b:cafe','thread','sesn_stale','running','2026-10-25','2026-10-25','assignment-stop',2)`).bind(ORG).run();
 let sent;
 anthropic().intercept({path:'/v1/sessions/sesn_current/events?beta=true',method:'POST'}).reply(200,opts=>{sent=JSON.parse(opts.body);return {data:[{type:'user.interrupt'}]};});
 const result=await cancelAssignedTeammateRuns(env,{orgId:ORG,assignmentId:'assignment-stop',generation:3});
 expect(result).toEqual({status:'requested'});
 expect(sent).toEqual({events:[{type:'user.interrupt'}]});
});

test('a failed concurrent local stop cannot overwrite the active remote stop lease',async()=>{
 await launch();
 const {postMessage}=await import('../src/channels.js');
 const {getSession}=await import('../src/db.js');
 const {beginAssignment}=await import('../src/harness/agentAssignments.js');
 const agent=await env.DB.prepare("SELECT id FROM custom_agents WHERE org_id=?1 AND provider='claude'").bind(ORG).first();
 const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'mika',body:'Cancel this run'});
 const begun=await beginAssignment(env.DB,{orgId:ORG,row,agentId:agent.id,actorId:'9702',sessionKey:(await getSession(env.DB,mika)).token});
 expect(begun.started).toBe(true);
 const assignmentId=begun.assignment.id;
 await env.DB.prepare("UPDATE hx_agent_assignments SET status='cancelled',remote_stop_status='pending',remote_stop_updated_at='2026-11-01' WHERE org_id=?1 AND id=?2").bind(ORG,assignmentId).run();
 await env.DB.prepare(`INSERT INTO ai_teammate_runs(id,org_id,provider,channel,thread_id,remote_id,status,created_at,updated_at,assignment_id,assignment_generation,assignment_agent_id)
  VALUES('race-remote',?1,'claude','b:cafe',?2,'sesn_stop_race','running','2026-11-01','2026-11-01',?3,?4,?5)`)
  .bind(ORG,row.id,assignmentId,begun.assignment.generation,agent.id).run();

 let enteredProvider,releaseProvider;
 const providerEntered=new Promise(resolve=>{enteredProvider=resolve});
 const providerGate=new Promise(resolve=>{releaseProvider=resolve});
 anthropic().intercept({path:'/v1/sessions/sesn_stop_race/events?beta=true',method:'POST'}).reply(200,async()=>{
  enteredProvider();await providerGate;return{data:[{type:'user.interrupt'}]};
 });

 let localCalls=0,enteredFirst,releaseFirst,enteredSecond,releaseSecond;
 const firstLocalEntered=new Promise(resolve=>{enteredFirst=resolve});
 const firstLocalGate=new Promise(resolve=>{releaseFirst=resolve});
 const secondLocalEntered=new Promise(resolve=>{enteredSecond=resolve});
 const secondLocalGate=new Promise(resolve=>{releaseSecond=resolve});
 const binding={idFromName:id=>id,get:()=>({fetch:async()=>{
  localCalls++;
  if(localCalls===1){enteredFirst();await firstLocalGate;return Response.json({cancelled:true,active:true});}
  enteredSecond();await secondLocalGate;return new Response('Local cancellation unavailable.',{status:503});
 }})};
 const body={orgId:ORG,channel:'b:cafe',messageId:row.id,assignmentId,generation:begun.assignment.generation};
 const first=send('POST','/channels/agent-runs/stop',mika,body,{AGENT_RUNNER:binding});
 await firstLocalEntered;
 const second=send('POST','/channels/agent-runs/stop',mika,body,{AGENT_RUNNER:binding});
 await secondLocalEntered;

 releaseFirst();
 await providerEntered;
 releaseSecond();
 const secondResponse=await second;
 expect(secondResponse.status).toBe(200);
 expect(await secondResponse.json()).toEqual({stopped:true,remoteStop:'requesting'});
 expect(await env.DB.prepare('SELECT remote_stop_status FROM hx_agent_assignments WHERE org_id=?1 AND id=?2').bind(ORG,assignmentId).first()).toEqual({remote_stop_status:'requesting'});

 releaseProvider();
 const firstResponse=await first;
 expect(firstResponse.status).toBe(200);
 expect(await firstResponse.json()).toEqual({stopped:true,remoteStop:'requested'});
 expect(await env.DB.prepare('SELECT remote_stop_status FROM hx_agent_assignments WHERE org_id=?1 AND id=?2').bind(ORG,assignmentId).first()).toEqual({remote_stop_status:'requested'});
});

test.each([['success','requested'],['provider failure','failed'],['start failure','no_remote_run']])('stopping while Claude is creating a session reconciles the provider outcome: %s',async(outcome,stopStatus)=>{
 await launch();
 const {setMode}=await import('../src/harness/mode.js');
 const {postMessage}=await import('../src/channels.js');
 const {getSession}=await import('../src/db.js');
 const {beginAuthorizedAssignment}=await import('../src/harness/agentAssignmentGrant.js');
 const {loadTeammate,startTeammateRun}=await import('../src/teammates.js');
 await setMode(env.DB,ORG,'harness','9701');
 const teammateAgent=await env.DB.prepare("SELECT id FROM custom_agents WHERE org_id=?1 AND provider='claude'").bind(ORG).first();
 await env.DB.prepare("INSERT OR IGNORE INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?1,'b:cafe',?2,'9701','2026-11-15')").bind(ORG,teammateAgent.id).run();
 const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'mika',body:'Please review the deployment.'});
 const begun=await beginAuthorizedAssignment(env,{orgId:ORG,token:(await getSession(env.DB,mika)).token,rowId:row.id},teammateAgent.id);
 expect(begun.started).toBe(true);
 const t=await loadTeammate(env.DB,ORG,'claude');
 let allowStart,startedRequest;
 const startSeen=new Promise(resolve=>{startedRequest=resolve;});
 const releaseStart=new Promise(resolve=>{allowStart=resolve;});
 anthropic().intercept({path:'/v1/sessions?beta=true',method:'POST'}).reply(200,async()=>{
  startedRequest();await releaseStart;
  if(outcome==='start failure')throw new Error('provider start failed');
  return{id:'sesn_late_stop',type:'session',status:'running'};
 });
 let interrupt;
 if(outcome!=='start failure')anthropic().intercept({path:'/v1/sessions/sesn_late_stop/events?beta=true',method:'POST'}).reply(200,opts=>{
   if(outcome==='provider failure')throw new Error('provider unavailable');
   interrupt=JSON.parse(opts.body);return{data:[{type:'user.interrupt'}]};
  });
 const starting=startTeammateRun(env,{orgId:ORG,t,key:'b:cafe',threadId:row.id,where:'Cafe',askedBy:'Mika',transcript:[],request:'Review the deployment.',login:'mika',requesterId:'9702',assignment:{assignmentId:begun.assignment.id,generation:0,agentId:teammateAgent.id}});
 await startSeen;
 const stopped=await send('POST','/channels/agent-runs/stop',mika,{orgId:ORG,channel:'b:cafe',messageId:row.id,assignmentId:begun.assignment.id,generation:0});
 expect(stopped.status).toBe(200);
 expect(await stopped.json()).toEqual({stopped:true,remoteStop:'pending'});
 expect(await env.DB.prepare('SELECT status,remote_stop_status FROM hx_agent_assignments WHERE id=?1').bind(begun.assignment.id).first()).toEqual({status:'cancelled',remote_stop_status:'pending'});
 allowStart();
 const result=outcome==='start failure'?null:await starting;
 if(outcome==='start failure')await expect(starting).rejects.toThrow();
 if(result) {
  expect(result.run.remote_id).toBe('sesn_late_stop');
  expect(interrupt).toEqual(outcome==='success'?{events:[{type:'user.interrupt'}]}:undefined);
  expect(await env.DB.prepare('SELECT status FROM ai_teammate_runs WHERE id=?1').bind(result.run.id).first()).toEqual({status:'running'});
 }
 expect(await env.DB.prepare('SELECT status,remote_stop_status FROM hx_agent_assignments WHERE id=?1').bind(begun.assignment.id).first()).toEqual({status:'cancelled',remote_stop_status:stopStatus});
});

test('stopping a Cursor assignment calls the provider run cancel endpoint',async()=>{
 const cursorApi=fetchMock.get('https://api.cursor.com');
 cursorApi.intercept({path:'/v1/me',method:'GET'}).reply(200,{id:'user'});
 expect((await send('PUT','/teammates',toru,{orgId:ORG,provider:'cursor',enabled:true,apiKey:'cursor-test-key',repos:['acme/app']})).status).toBe(200);
 await env.DB.prepare(`INSERT INTO ai_teammate_runs(id,org_id,provider,channel,thread_id,remote_id,remote_turn,status,created_at,updated_at,assignment_id,assignment_generation)
   VALUES ('cursor-run',?1,'cursor','b:cafe','thread','cursor-agent','cursor-turn','running','2026-10-26','2026-10-26','cursor-assignment',4)`).bind(ORG).run();
 let called=false;
 cursorApi.intercept({path:'/v1/agents/cursor-agent/runs/cursor-turn/cancel',method:'POST'}).reply(200,()=>{called=true;return {id:'cursor-turn'};});
 const {cancelAssignedTeammateRuns}=await import('../src/teammates.js');
 const result=await cancelAssignedTeammateRuns(env,{orgId:ORG,assignmentId:'cursor-assignment',generation:4});
 expect(result).toEqual({status:'requested'});expect(called).toBe(true);
});

test("a run still working is left for the minute cron, which posts it once", async () => {
  await launch();
  anthropic().intercept({ path: "/v1/sessions?beta=true", method: "POST" }).reply(200, { id: "sesn_2", type: "session", status: "running" });
  // Still at work while the request may wait.
  anthropic().intercept({ path: (p) => p.startsWith("/v1/sessions/sesn_2/events?"), method: "GET" }).reply(200, {
    data: [{ id: "e1", type: "agent.message", processed_at: "2026-09-30T10:00:05Z", content: [{ type: "text", text: "Looking at the logs." }] }], next_page: null,
  });
  // The request looks once, and leaves it working.
  const posted = (await (await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@claude why did last night's deploy fail?" }, { TEAMMATE_WATCH_MS: "0" })).json()).message;
  expect((await thread(mika, posted.id)).map((m) => m.body)).toEqual([]);
  const activityWhileRunning = await (await get(`/channels/activity?${q({ orgId: ORG })}`, mika)).json();
  expect(activityWhileRunning.items.some((item) => item.message.body.includes("On it. I'll answer"))).toBe(false);
  // Everything it has said so far is still there for the look that finds it done.
  anthropic().intercept({ path: (p) => p.startsWith("/v1/sessions/sesn_2/events?") && !p.includes("created_at"), method: "GET" }).reply(200, {
    data: [
      { id: "e1", type: "agent.message", processed_at: "2026-09-30T10:00:05Z", content: [{ type: "text", text: "Looking at the logs." }] },
      { id: "e2", type: "agent.message", processed_at: "2026-09-30T10:02:05Z", content: [{ type: "text", text: "The migration timed out on the orders table." }] },
      { id: "e3", type: "session.status_idle", processed_at: "2026-09-30T10:02:06Z", stop_reason: { type: "end_turn" } },
    ],
    next_page: null,
  });
  anthropic().intercept({ path: "/v1/sessions/sesn_2?beta=true", method: "GET" }).reply(200, { id: "sesn_2", usage: { list_cost: { amount: "40", currency: "USD" } } });
  await watchTeammateRuns(env);
  await watchTeammateRuns(env);
  const replies = (await thread(mika, posted.id)).map((m) => m.body);
  expect(replies).toEqual(["Looking at the logs.\n\nThe migration timed out on the orders table."]);
});

test.each(["simple", "harness"])('%s agent completion keeps mention/read preferences without a progress reply', async (mode) => {
  await launch();
  const { setMode } = await import("../src/harness/mode.js");
  const { setChannelPref } = await import("../src/people.js");
  await setMode(env.DB, ORG, mode, "9701");
  await setChannelPref(env.DB, { orgId: ORG, login: "mika", key: "b:cafe", level: "mentions" });
  await setChannelPref(env.DB, { orgId: ORG, login: "toru", key: "b:cafe", level: "mentions" });
  anthropic().intercept({ path: "/v1/sessions?beta=true", method: "POST" }).reply(200, { id: `sesn_${mode}`, type: "session", status: "running" });
  anthropic().intercept({ path: (path) => path.startsWith(`/v1/sessions/sesn_${mode}/events?`), method: "GET" }).reply(200, {
    data: [
      { id: "answer", type: "agent.message", processed_at: "2026-11-07T10:00:05Z", content: [{ type: "text", text: "@Toru the deployment is healthy." }] },
      { id: "done", type: "session.status_idle", processed_at: "2026-11-07T10:00:06Z", stop_reason: { type: "end_turn" } },
    ], next_page: null,
  });
  anthropic().intercept({ path: `/v1/sessions/sesn_${mode}?beta=true`, method: "GET" }).reply(200, { id: `sesn_${mode}`, status: "idle", usage: { list_cost: { amount: "10", currency: "USD" } } });

  const posted = (await (await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "@claude check deployment" })).json()).message;
  const replies = await thread(mika, posted.id);
  expect(replies.map((reply) => reply.body)).toEqual(["@Toru the deployment is healthy."]);
  const completion = replies[0];
  const queue = await env.DB.prepare("SELECT login, reason FROM push_queue WHERE org_id=?1 AND message_id=?2 ORDER BY login").bind(ORG, completion.id).all();
  // Mika's mentions-only preference suppresses the ordinary thread reply;
  // Toru is still notified because the final reply explicitly names him.
  expect(queue.results).toEqual([{ login: "toru", reason: "mention" }]);
  const activityForMika = await (await get(`/channels/activity?${q({ orgId: ORG })}`, mika)).json();
  const activityForToru = await (await get(`/channels/activity?${q({ orgId: ORG })}`, toru)).json();
  expect(activityForMika.items.some((item) => item.message.id === completion.id && item.type === "reply")).toBe(true);
  expect(activityForToru.items.some((item) => item.message.id === completion.id && item.type === "mention")).toBe(true);
  expect(activityForMika.items.some((item) => item.message.body.includes("On it. I'll answer"))).toBe(false);
});

test("a Harness DM uses live progress, while only the final reply creates Activity and direct notifications", async () => {
  await launch();
  const { setMode } = await import("../src/harness/mode.js");
  const { setChannelPref } = await import("../src/people.js");
  await setMode(env.DB, ORG, "harness", "9701");
  await setChannelPref(env.DB, { orgId: ORG, login: "mika", key: "dm:mika|toru", level: "mute" });
  await setChannelPref(env.DB, { orgId: ORG, login: "toru", key: "dm:mika|toru", level: "mentions" });
  const { memberRef } = await import("../src/team.js");
  const toruRef = await memberRef(ORG, "9701");
  const events = [];
  const relay = { idFromName: (name) => name, get: () => ({ fetch: async (_url, init) => {
    const body = JSON.parse(init.body);
    events.push(...(body.events || (body.deliveries || []).map((item) => item.event)));
    return new Response("ok");
  } }) };
  anthropic().intercept({ path: "/v1/sessions?beta=true", method: "POST" }).reply(200, { id: "sesn_harness_dm", type: "session", status: "running" });
  anthropic().intercept({ path: (path) => path.startsWith("/v1/sessions/sesn_harness_dm/events?"), method: "GET" }).reply(200, {
    data: [
      { id: "answer", type: "agent.message", processed_at: "2026-11-07T10:00:05Z", content: [{ type: "text", text: "@Toru I found the cause." }] },
      { id: "done", type: "session.status_idle", processed_at: "2026-11-07T10:00:06Z", stop_reason: { type: "end_turn" } },
    ], next_page: null,
  });
  anthropic().intercept({ path: "/v1/sessions/sesn_harness_dm?beta=true", method: "GET" }).reply(200, { id: "sesn_harness_dm", status: "idle", usage: { list_cost: { amount: "10", currency: "USD" } } });

  const response = await send("POST", "/channels/messages", mika, { orgId: ORG, channel: `dm:${toruRef}`, body: "@claude investigate the alert" }, { ORG_RELAY: relay });
  expect(response.status).toBe(201);
  const root = (await response.json()).message;
  const replies = await env.DB.prepare("SELECT id, body, kind FROM channel_messages WHERE org_id=?1 AND channel='dm:mika|toru' AND parent_id=?2 ORDER BY created_at").bind(ORG, root.id).all();
  expect(replies.results).toHaveLength(1);
  expect(replies.results[0]).toMatchObject({ body: "@Toru I found the cause.", kind: "agent" });
  expect(events.some((event) => event.name === "channel_ai_progress" && event.value?.step === "agent")).toBe(true);
  expect(events.some((event) => event.name === "channel_message" && event.value?.message?.parentId === root.id && event.value?.message?.body.includes("On it. I'll answer"))).toBe(false);
  const queue = await env.DB.prepare("SELECT login, reason FROM push_queue WHERE org_id=?1 AND message_id=?2 ORDER BY login").bind(ORG, replies.results[0].id).all();
  expect(queue.results).toEqual([{ login: "toru", reason: "direct" }]);
  const activityForMika = await (await get(`/channels/activity?${q({ orgId: ORG })}`, mika)).json();
  const activityForToru = await (await get(`/channels/activity?${q({ orgId: ORG })}`, toru)).json();
  expect(activityForMika.items.some((item) => item.message.id === replies.results[0].id && item.type === "reply")).toBe(true);
  expect(activityForToru.items.some((item) => item.message.id === replies.results[0].id && item.type === "mention")).toBe(true);
});

test("outside its channels, past its limit, or switched off, Claude says so and starts nothing", async () => {
  await launch({ channels: ["b:other"] });
  const say = async (body) => {
    const posted = (await (await send("POST", "/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body })).json()).message;
    return (await thread(mika, posted.id)).map((m) => m.body);
  };
  expect(await say("@claude look at this")).toEqual(["I'm not set up to work in this channel. An admin can add it in Studio → AI teammates."]);
  // Everywhere, but the month is spent.
  anthropic().intercept({ path: "/v1/agents/agent_1?beta=true", method: "POST" }).reply(200, { id: "agent_1", version: 2 });
  expect((await send("PUT", "/teammates", toru, { orgId: ORG, provider: "claude", channels: null, monthlyLimit: 1 })).status).toBe(200);
  await env.DB.prepare("INSERT INTO ai_teammate_runs (id, org_id, provider, channel, thread_id, remote_id, status, cost_cents, created_at, updated_at) VALUES ('r0', ?1, 'claude', 'b:cafe', 'x', 'sesn_0', 'idle', 99, ?2, ?2)")
    .bind(ORG, new Date().toISOString()).run();
  expect(await say("@claude look at this")).toEqual(["I've reached this workspace's monthly spending limit for me. An admin can raise it in Studio → AI teammates."]);
  // Off: @claude is nobody.
  expect((await send("PUT", "/teammates", toru, { orgId: ORG, provider: "claude", enabled: false })).status).toBe(200);
  expect(await say("@claude look at this")).toEqual([]);
  // A person's own agent cannot be named over it, nor can it be edited as one.
  const agents = (await (await get(`/channels/agents?${q({ orgId: ORG })}`, toru)).json()).agents;
  expect(agents.some((a) => a.handle === "claude")).toBe(false);
});

test("a bad key is said plainly, and nothing is saved as on", async () => {
  anthropic().intercept({ path: "/v1/environments?beta=true", method: "POST" }).reply(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
  const res = await send("PUT", "/teammates", toru, { orgId: ORG, provider: "claude", enabled: true, apiKey: "sk-bad" });
  expect(res.status).toBe(400);
  expect((await res.json()).message).toBe("Anthropic did not accept that API key.");
  const seen = await (await get(`/teammates?${q({ orgId: ORG, provider: "claude" })}`, toru)).json();
  expect(seen.teammate.enabled).toBe(false);
});

test('external teammates receive current room rules on each turn without changing shared configuration or leaking into other rooms',async()=>{
 const {loadTeammate,startTeammateRun}=await import('../src/teammates.js');await launch();
 await env.DB.prepare("INSERT INTO hx_room_guidelines(org_id,channel,body,version,updated_by,updated_at) VALUES (?1,'b:cafe','Cafe rules only',1,'9701',datetime('now'))").bind(ORG).run();
 await env.DB.prepare("INSERT INTO hx_room_guidelines(org_id,channel,body,version,updated_by,updated_at) VALUES ('personal:other-org','b:cafe','Other workspace secret',1,'9701',datetime('now'))").run();
 const t=await loadTeammate(env.DB,ORG,'claude');let first,follow,other;
 anthropic().intercept({path:'/v1/sessions?beta=true',method:'POST'}).reply(200,opts=>{first=JSON.parse(opts.body);return{id:'sesn_rules'}});
 const args={orgId:ORG,t,key:'b:cafe',threadId:'rules-thread',where:'Cafe',askedBy:'Toru',transcript:[],request:'Do the task',login:'toru'};
 await startTeammateRun(env,args);
 expect(first.initial_events[0].content[0].text).toContain('Cafe rules only');expect(first.title).not.toContain('Cafe rules only');expect(first.initial_events[0].content[0].text).not.toContain('Other workspace secret');
 await env.DB.prepare("UPDATE hx_room_guidelines SET body='',version=2 WHERE org_id=?1 AND channel='b:cafe'").bind(ORG).run();
 anthropic().intercept({path:'/v1/sessions/sesn_rules/events?beta=true',method:'POST'}).reply(200,opts=>{follow=JSON.parse(opts.body);return{data:[]}});
 await startTeammateRun(env,{...args,request:'Continue'});
 const text=follow.events[0].content[0].text;expect(text).toContain('revision 2');expect(text).toContain('empty string means this Room has no specific rules');expect(text).not.toContain('Cafe rules only');
 anthropic().intercept({path:'/v1/sessions?beta=true',method:'POST'}).reply(200,opts=>{other=JSON.parse(opts.body);return{id:'sesn_other'}});
 await startTeammateRun(env,{...args,key:'b:other',threadId:'other-thread'});
 expect(other.initial_events[0].content[0].text).not.toContain('Current room guidelines');
 expect((await loadTeammate(env.DB,ORG,'claude')).instructions).toBe('Keep answers short.');
});

test.each(['active','revoked','agent-deleted'])('delayed webhook teammate completion respects state=%s',async state=>{
 await launch();
 const {createManagedRoom}=await import('../src/harness/roomCreation.js');
 const {createRoomHook,authenticateRoomHook,receiveRoomHookEvent,changeRoomHook}=await import('../src/harness/roomHooks.js');
 const {loadTeammate,startTeammateRun}=await import('../src/teammates.js');
 const channel=(await createManagedRoom(env.DB,ORG,'9701',{requestId:'teammate-hook-room',name:'Webhook events',private:true,guidelines:'',color:'teal',memberRefs:[],agentIds:[]})).room.channel;
 const made=await createRoomHook(env.DB,ORG,channel,'9701','Deploy');
 const hook=await authenticateRoomHook(env.DB,made.hook.id,made.secret);
 const event=await receiveRoomHookEvent(env.DB,hook,{eventId:'deploy-1',body:'@claude Review deployment'});
 const t=await loadTeammate(env.DB,ORG,'claude');
 anthropic().intercept({path:'/v1/sessions?beta=true',method:'POST'}).reply(200,{id:'sesn_hook',type:'session',status:'running'});
 const started=await startTeammateRun(env,{orgId:ORG,t,key:channel,threadId:event.messageId,where:'Webhook events',askedBy:'Toru',transcript:[],request:'Review deployment',login:'toru',roomHookSource:event.messageId});
 expect(started.run.room_hook_source).toBe(event.messageId);
 expect((await env.DB.prepare('SELECT room_hook_source FROM ai_teammate_runs WHERE id=?1').bind(started.run.id).first()).room_hook_source).toBe(event.messageId);
 if(state==='revoked')await changeRoomHook(env.DB,ORG,channel,'9701',hook.id,1,'revoke');
 if(state==='agent-deleted')await env.DB.prepare("UPDATE custom_agents SET deleted_at='now' WHERE org_id=?1 AND id=?2").bind(ORG,t.agentId).run();
 anthropic().intercept({path:p=>p.startsWith('/v1/sessions/sesn_hook/events?'),method:'GET'}).reply(200,{data:[
  {id:'hook-e1',type:'agent.message',processed_at:'2026-10-23T00:00:01Z',content:[{type:'text',text:'Deployment reviewed.'}]},
  {id:'hook-e2',type:'session.status_idle',processed_at:'2026-10-23T00:00:02Z',stop_reason:{type:'end_turn'}},
 ],next_page:null});
 anthropic().intercept({path:'/v1/sessions/sesn_hook?beta=true',method:'GET'}).reply(200,{id:'sesn_hook',usage:{list_cost:{amount:'0',currency:'USD'}}});
 await watchTeammateRuns(env,{ids:[started.run.id]});
 const replies=(await env.DB.prepare('SELECT body FROM channel_messages WHERE org_id=?1 AND parent_id=?2').bind(ORG,event.messageId).all()).results;
 expect(replies).toEqual(state==='active'?[{body:'Deployment reviewed.'}]:[]);
});

test.each(['finish','stop','signout','publication_retry'])('a handed-off external run retains ownership until %s and never replays remote work',async outcome=>{
 await launch();
 const {agent:source}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:'---\nname: Coordinator\nhandle: coordinator\nscope: team\n---\nCoordinate the task.'})).json();
 const target=await env.DB.prepare("SELECT id FROM custom_agents WHERE org_id=?1 AND provider='claude'").bind(ORG).first();
 const {setMode}=await import('../src/harness/mode.js');const {postMessage}=await import('../src/channels.js');const {getSession}=await import('../src/db.js');
 const {beginAuthorizedAssignment,acceptAgentHandoff}=await import('../src/harness/agentAssignmentGrant.js');
 const {runQueuedHandoff,settleHandoff}=await import('../src/harness/agentHandoffRun.js');
 await setMode(env.DB,ORG,'harness','9701');
 for(const id of [source.id,target.id])await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?1,'b:cafe',?2,'9701','2026-10-24')").bind(ORG,id).run();
 const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'mika',body:'@coordinator review the deployment'});
 const begun=await beginAuthorizedAssignment(env,{orgId:ORG,rowId:row.id,token:(await getSession(env.DB,mika)).token},source.id);expect(begun.started).toBe(true);
 expect((await acceptAgentHandoff(env,{orgId:ORG,assignmentId:begun.assignment.id,generation:0,sourceAgentId:source.id,targetAgentId:target.id,operationId:'external-hop',brief:'Investigate the migration and return findings.',messageBody:'Handing off to @claude'})).error).toBeUndefined();
 anthropic().intercept({path:'/v1/sessions?beta=true',method:'POST'}).reply(200,opts=>{
  expect(JSON.parse(opts.body).initial_events[0].content[0].text).toContain('Investigate the migration and return findings.');
  return {id:'external-assigned',type:'session',status:'running'};
 });
 anthropic().intercept({path:p=>p.startsWith('/v1/sessions/external-assigned/events?'),method:'GET'}).reply(200,{data:[],next_page:null});
 const job={orgId:ORG,rowId:'external-hop'};const runtime={...env,AGENT_INLINE:'',TEAMMATE_WATCH_MS:'0'};
 expect(await runQueuedHandoff(runtime,job)).toEqual({status:'awaiting_external',answered:0});
 await settleHandoff(runtime,job,{status:'interrupted'});
 expect(await runQueuedHandoff(runtime,job)).toEqual({status:'awaiting_external',answered:0});
 const remote=await env.DB.prepare('SELECT * FROM ai_teammate_runs WHERE org_id=?1').bind(ORG).first();
 expect(remote).toMatchObject({assignment_id:begun.assignment.id,assignment_generation:1,assignment_agent_id:target.id,status:'running'});
 expect(await env.DB.prepare('SELECT status FROM hx_agent_assignments WHERE id=?1').bind(begun.assignment.id).first()).toEqual({status:'running'});
 if(outcome==='stop'){
  let stopEvent;
  anthropic().intercept({path:'/v1/sessions/external-assigned/events?beta=true',method:'POST'}).reply(200,opts=>{stopEvent=JSON.parse(opts.body);return {data:[{type:'user.interrupt'}]};});
  const response=await send('POST','/channels/agent-runs/stop',mika,{orgId:ORG,channel:'b:cafe',messageId:row.id,assignmentId:begun.assignment.id,generation:1});
  expect(response.status).toBe(200);expect(await response.json()).toEqual({stopped:true,remoteStop:'requested'});expect(stopEvent).toEqual({events:[{type:'user.interrupt'}]});
  expect(await env.DB.prepare('SELECT remote_stop_status FROM hx_agent_assignments WHERE id=?1').bind(begun.assignment.id).first()).toEqual({remote_stop_status:'requested'});
  const {agentRunSnapshot}=await import('../src/harness/agentRunSnapshot.js');
  expect((await agentRunSnapshot(env,ORG,[row.id],{actorId:'9702',login:'mika'})).results[0].assignments[0]).toMatchObject({status:'cancelled',providerStopStatus:'requested'});
  const retry=await send('POST','/channels/agent-runs/stop',mika,{orgId:ORG,channel:'b:cafe',messageId:row.id,assignmentId:begun.assignment.id,generation:1});
  expect(await retry.json()).toEqual({stopped:true,remoteStop:'requested'});
 }
 if(outcome==='signout'){const {endHere}=await import('../src/sessions.js');await endHere(env,ORG,[(await getSession(env.DB,mika)).token]);}
 anthropic().intercept({path:p=>p.startsWith('/v1/sessions/external-assigned/events?'),method:'GET'}).reply(200,{data:[{id:'answer',type:'agent.message',processed_at:'2026-10-24T10:00:00Z',content:[{type:'text',text:'External assigned result'}]},{id:'done',type:'session.status_idle',processed_at:'2026-10-24T10:00:01Z',stop_reason:{type:'end_turn'}}],next_page:null});
 anthropic().intercept({path:'/v1/sessions/external-assigned?beta=true',method:'GET'}).reply(200,{id:'external-assigned',usage:{list_cost:{amount:'20',currency:'USD'}}});
 if(outcome==='publication_retry')await env.DB.exec("CREATE TRIGGER fail_assignment_end BEFORE UPDATE ON hx_agent_assignments WHEN NEW.status='finished' BEGIN SELECT RAISE(ABORT,'test failure'); END;");
 await watchTeammateRuns(runtime);
 if(outcome==='publication_retry') {
  expect(await env.DB.prepare('SELECT status FROM hx_agent_assignments WHERE id=?1').bind(begun.assignment.id).first()).toEqual({status:'running'});
  await settleHandoff(runtime,job,{status:'interrupted'});
  expect(await env.DB.prepare('SELECT status FROM hx_agent_assignments WHERE id=?1').bind(begun.assignment.id).first()).toEqual({status:'running'});
  await env.DB.exec('DROP TRIGGER fail_assignment_end');
  await env.DB.prepare('UPDATE ai_teammate_result_dispatch SET next_attempt=0 WHERE run_id=?1').bind(remote.id).run();
 }
 await watchTeammateRuns(runtime);await watchTeammateRuns(runtime);
 const finished=outcome==='finish'||outcome==='publication_retry';
 const replies=(await env.DB.prepare("SELECT body FROM channel_messages WHERE org_id=?1 AND body='External assigned result'").bind(ORG).all()).results;
 expect(replies).toHaveLength(finished?1:0);
 expect(await env.DB.prepare('SELECT status FROM hx_agent_assignments WHERE id=?1').bind(begun.assignment.id).first()).toEqual({status:finished?'finished':'cancelled'});
 expect(await env.DB.prepare('SELECT status,payload FROM ai_teammate_result_dispatch WHERE run_id=?1').bind(remote.id).first()).toEqual({status:finished?'published':'cancelled',payload:null});
});

test.each([['active',true],['revoked',false]])('an external Harness Agent handoff to a %s local Agent is checked at completion',async(_state,eligible)=>{
 await launch();
 const {agent:source}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:'---\nname: Coordinator\nhandle: coordinator\nscope: team\n---\nCoordinate the task.'})).json();
 const {agent:reviewer}=await(await send('POST','/channels/agents',toru,{orgId:ORG,markdown:'---\nname: Reviewer\nhandle: reviewer\nscope: team\n---\nReview the handoff.'})).json();
 const external=await env.DB.prepare("SELECT id FROM custom_agents WHERE org_id=?1 AND provider='claude'").bind(ORG).first();
 const {setMode}=await import('../src/harness/mode.js');const {postMessage}=await import('../src/channels.js');const {getSession}=await import('../src/db.js');
 const {beginAuthorizedAssignment,acceptAgentHandoff}=await import('../src/harness/agentAssignmentGrant.js');
 const {runQueuedHandoff}=await import('../src/harness/agentHandoffRun.js');
 await setMode(env.DB,ORG,'harness','9701');
 for(const id of [source.id,reviewer.id,external.id])await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES (?1,'b:cafe',?2,'9701','2026-10-24')").bind(ORG,id).run();
 const {row}=await postMessage(env.DB,{orgId:ORG,key:'b:cafe',authorLogin:'mika',body:'@coordinator review the deployment'});
 const begun=await beginAuthorizedAssignment(env,{orgId:ORG,rowId:row.id,token:(await getSession(env.DB,mika)).token},source.id);
 expect(begun.started).toBe(true);
 expect((await acceptAgentHandoff(env,{orgId:ORG,assignmentId:begun.assignment.id,generation:0,sourceAgentId:source.id,targetAgentId:external.id,operationId:'external-source-hop',brief:'Investigate the deployment.',messageBody:'Handing off to @claude'})).error).toBeUndefined();
 const queued=[];
 const runner={idFromName:name=>name,get:()=>({fetch:async(_url,init)=>{queued.push(JSON.parse(init.body));return new Response('Queued',{status:202})}})};
 anthropic().intercept({path:'/v1/sessions?beta=true',method:'POST'}).reply(200,opts=>{
  const request=JSON.parse(opts.body).initial_events[0].content[0].text;
  expect(request).toContain('[[HONMARU_HANDOFF:');expect(request).toContain(reviewer.id);expect(request).toContain('@reviewer');
  expect(request).not.toContain(source.id);expect(request).not.toContain(external.id);
  return {id:'external-local-handoff',type:'session',status:'running'};
 });
 anthropic().intercept({path:p=>p.startsWith('/v1/sessions/external-local-handoff/events?'),method:'GET'}).reply(200,{data:[],next_page:null});
 anthropic().intercept({path:p=>p.startsWith('/v1/sessions/external-local-handoff/events?'),method:'GET'}).reply(200,{data:[
  {id:'handoff-answer',type:'agent.message',processed_at:'2026-10-24T10:00:00Z',content:[{type:'text',text:`I found the deployment risk.\n[[HONMARU_HANDOFF:{"targetAgentId":"${reviewer.id}","brief":"Review the deployment risk and recommend the safest next step."}]]`}]},
  {id:'handoff-done',type:'session.status_idle',processed_at:'2026-10-24T10:00:01Z',stop_reason:{type:'end_turn'}},
 ],next_page:null});
 anthropic().intercept({path:'/v1/sessions/external-local-handoff?beta=true',method:'GET'}).reply(200,{id:'external-local-handoff',usage:{list_cost:{amount:'0',currency:'USD'}}});
 const runtime={...env,AGENT_RUNNER:runner,AGENT_INLINE:'',TEAMMATE_WATCH_MS:'0'};
 expect(await runQueuedHandoff(runtime,{orgId:ORG,rowId:'external-source-hop'})).toEqual({status:'awaiting_external',answered:0});
 if(!eligible)await env.DB.prepare("DELETE FROM channel_agents WHERE org_id=?1 AND channel='b:cafe' AND agent_id=?2").bind(ORG,reviewer.id).run();
 const {watchTeammateRuns}=await import('../src/channelRoutes.js');
 await watchTeammateRuns(runtime);
 // A remote Agent may keep its existing room handoff path, but waking a
 // local managed Agent now waits for the requester's private approval card.
 expect(queued).toHaveLength(0);
 const assignment=await env.DB.prepare('SELECT current_agent_id,generation,status FROM hx_agent_assignments WHERE org_id=?1 AND id=?2').bind(ORG,begun.assignment.id).first();
 if(eligible) {
  expect(assignment).toEqual({current_agent_id:external.id,generation:1,status:'running'});
  const approval=await env.DB.prepare("SELECT status,target_agent_id,brief FROM hx_agent_wake_approvals WHERE org_id=?1 AND assignment_id=?2").bind(ORG,begun.assignment.id).first();
  expect(approval).toEqual({status:'pending',target_agent_id:reviewer.id,brief:'Review the deployment risk and recommend the safest next step.'});
  expect((await env.DB.prepare("SELECT body FROM channel_messages WHERE org_id=?1 AND parent_id=?2 AND kind='agent' ORDER BY created_at,id").bind(ORG,row.id).all()).results.map(item=>item.body)).toEqual(['Handing off to @claude']);
 } else {
  expect(assignment).toEqual({current_agent_id:external.id,generation:1,status:'finished'});
  expect((await env.DB.prepare("SELECT body FROM channel_messages WHERE org_id=?1 AND parent_id=?2 AND kind='agent' ORDER BY created_at,id").bind(ORG,row.id).all()).results.map(item=>item.body)).toEqual([
   'Handing off to @claude',"I found the deployment risk.\n\nI couldn't hand this task to the requested Agent because it is no longer available. No transfer was made.",
  ]);
 }
 const result=await env.DB.prepare('SELECT status,payload FROM ai_teammate_result_dispatch WHERE run_id=(SELECT id FROM ai_teammate_runs WHERE remote_id=\'external-local-handoff\')').first();
 expect(result.status).toBe(eligible?'pending':'published');
 if(eligible)expect(result.payload).toEqual(expect.any(String));else expect(result.payload).toBeNull();
});

test("two mentions arriving together in one thread start one paid run, not two", async () => {
  const { loadTeammate, startTeammateRun } = await import("../src/teammates.js");
  await launch();
  const t = await loadTeammate(env.DB, ORG, "claude");
  // One start answered, slowly. A second paid start finds no interceptor
  // and throws, so it shows as a rejection below.
  anthropic().intercept({ path: "/v1/sessions?beta=true", method: "POST" }).reply(200, { id: "sesn_race_1" }).delay(50);
  const args = { orgId: ORG, t, key: "b:cafe", threadId: "race-thread", where: "Cafe", askedBy: "Toru", transcript: [], request: "Do the task", login: "toru" };
  const settled = await Promise.allSettled([startTeammateRun(env, args), startTeammateRun(env, { ...args, request: "And this" })]);
  expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  const results = settled.map((r) => r.value);
  expect(results.filter((r) => r.run)).toHaveLength(1);
  expect(results.filter((r) => r.refused === "busy")).toHaveLength(1);
  const rows = (await env.DB.prepare("SELECT status, remote_id FROM ai_teammate_runs WHERE org_id = ?1 AND thread_id = 'race-thread'").bind(ORG).all()).results;
  expect(rows).toEqual([{ status: "running", remote_id: "sesn_race_1" }]);
});

test("a failed lookup starts nothing, and a failed start leaves no run so the next mention can start one", async () => {
  const { loadTeammate, startTeammateRun } = await import("../src/teammates.js");
  await launch();
  const t = await loadTeammate(env.DB, ORG, "claude");
  const args = { orgId: ORG, t, key: "b:cafe", threadId: "fragile-thread", where: "Cafe", askedBy: "Toru", transcript: [], request: "Do the task", login: "toru" };
  // The thread's run cannot be looked up: an error, not "no run". No start
  // is answered yet, so one attempted here would fail differently.
  const realPrepare = env.DB.prepare.bind(env.DB);
  let failed = false;
  const db = new Proxy(env.DB, { get(target, prop) {
    if (prop === "prepare") return (sql) => {
      if (failed || !/^SELECT \* FROM ai_teammate_runs WHERE org_id = \?1 AND provider = \?2 AND channel = \?3 AND thread_id = \?4/.test(sql)) return realPrepare(sql);
      failed = true;
      return { bind: () => ({ first: async () => { throw new Error("D1 hiccup"); } }) };
    };
    const v = target[prop];
    return typeof v === "function" ? v.bind(target) : v;
  } });
  await expect(startTeammateRun({ ...env, DB: db }, args)).rejects.toThrow("D1 hiccup");
  // The provider refuses the start: no run is left holding the thread.
  anthropic().intercept({ path: "/v1/sessions?beta=true", method: "POST" }).reply(400, { type: "error", error: { type: "invalid_request_error", message: "no" } });
  anthropic().intercept({ path: "/v1/sessions?beta=true", method: "POST" }).reply(200, { id: "sesn_fragile" });
  await expect(startTeammateRun(env, args)).rejects.toThrow();
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_teammate_runs WHERE org_id = ?1 AND thread_id = 'fragile-thread'").bind(ORG).first()).n).toBe(0);
  const next = await startTeammateRun(env, args);
  expect(next.run.remote_id).toBe("sesn_fragile");
});

test("two starts at the edge of the monthly limit do not both go ahead", async () => {
  const { loadTeammate, startTeammateRun } = await import("../src/teammates.js");
  await launch();
  // Room for one more run: 50¢ left of a $10 month.
  await env.DB.prepare("UPDATE ai_teammates SET monthly_limit_cents = 1000 WHERE org_id = ?1 AND provider = 'claude'").bind(ORG).run();
  await env.DB.prepare("INSERT INTO ai_teammate_runs (id, org_id, provider, channel, thread_id, remote_id, status, cost_cents, created_at, updated_at) VALUES ('spent', ?1, 'claude', 'b:cafe', 'old', 'sesn_old', 'idle', 950, ?2, ?2)")
    .bind(ORG, new Date().toISOString()).run();
  const t = await loadTeammate(env.DB, ORG, "claude");
  anthropic().intercept({ path: "/v1/sessions?beta=true", method: "POST" }).reply(200, { id: "sesn_edge" }).delay(50);
  const args = { orgId: ORG, t, key: "b:cafe", where: "Cafe", askedBy: "Toru", transcript: [], request: "Do the task", login: "toru" };
  const settled = await Promise.allSettled([startTeammateRun(env, { ...args, threadId: "edge-a" }), startTeammateRun(env, { ...args, threadId: "edge-b" })]);
  expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  const results = settled.map((r) => r.value);
  expect(results.filter((r) => r.run)).toHaveLength(1);
  expect(results.filter((r) => r.refused === "limit")).toHaveLength(1);
});

test("a start whose request died holds its place in the month only while its hold lasts", async () => {
  const { loadTeammate, startTeammateRun, spentThisMonth } = await import("../src/teammates.js");
  await launch();
  await env.DB.prepare("UPDATE ai_teammates SET monthly_limit_cents = 1000 WHERE org_id = ?1 AND provider = 'claude'").bind(ORG).run();
  await env.DB.prepare("INSERT INTO ai_teammate_runs (id, org_id, provider, channel, thread_id, remote_id, status, cost_cents, created_at, updated_at) VALUES ('spent', ?1, 'claude', 'b:cafe', 'old', 'sesn_old', 'idle', 950, ?2, ?2)")
    .bind(ORG, new Date().toISOString()).run();
  // A reservation left twenty minutes ago by a start that never finished.
  const crashed = new Date(Date.now() - 20 * 60000).toISOString();
  await env.DB.prepare("INSERT INTO ai_teammate_runs (id, org_id, provider, channel, thread_id, remote_id, status, cost_cents, created_at, updated_at) VALUES ('crashed', ?1, 'claude', 'b:cafe', 'gone', '', 'starting', 50, ?2, ?2)")
    .bind(ORG, crashed).run();
  expect(await spentThisMonth(env.DB, ORG, "claude")).toBe(950);
  const t = await loadTeammate(env.DB, ORG, "claude");
  anthropic().intercept({ path: "/v1/sessions?beta=true", method: "POST" }).reply(200, { id: "sesn_after_crash" });
  const args = { orgId: ORG, t, key: "b:cafe", where: "Cafe", askedBy: "Toru", transcript: [], request: "Do the task", login: "toru" };
  const started = await startTeammateRun(env, { ...args, threadId: "after-crash" });
  expect(started.run?.remote_id).toBe("sesn_after_crash");
  // One still within its hold counts: the month is full again.
  await env.DB.prepare("INSERT INTO ai_teammate_runs (id, org_id, provider, channel, thread_id, remote_id, status, cost_cents, created_at, updated_at) VALUES ('fresh', ?1, 'claude', 'b:cafe', 'busy', '', 'starting', 50, ?2, ?2)")
    .bind(ORG, new Date().toISOString()).run();
  expect(await startTeammateRun(env, { ...args, threadId: "too-late" })).toEqual({ refused: "limit" });
});

test("the minute cron reaches every running run in turn, not only the oldest", async () => {
  const { openRuns } = await import("../src/teammates.js");
  const base = Date.parse("2026-09-30T00:00:00Z");
  // Sixty runs at work across two workspaces, none of them finishing.
  for (let i = 0; i < 60; i++) {
    const at = new Date(base + i * 60000).toISOString();
    await env.DB.prepare("INSERT INTO ai_teammate_runs (id, org_id, provider, channel, thread_id, remote_id, status, created_at, updated_at) VALUES (?1, ?2, 'claude', 'b:cafe', ?3, ?4, 'running', ?5, ?5)")
      .bind(`run-${String(i).padStart(2, "0")}`, i % 2 ? ORG : "personal:teammates-other", `thread-${i}`, `sesn_${i}`, at).run();
  }
  const seen = new Set();
  for (let tick = 0; tick < 3; tick++) {
    const runs = await openRuns(env.DB, { limit: 25, now: new Date(base + 86400000 + tick * 60000) });
    expect(runs.length).toBeLessThanOrEqual(25);
    for (const run of runs) seen.add(run.id);
  }
  expect(seen.size).toBe(60);
  // A run that has finished is no longer read.
  await env.DB.prepare("UPDATE ai_teammate_runs SET status = 'idle' WHERE id = 'run-59' AND org_id = ?1").bind(ORG).run();
  const next = await openRuns(env.DB, { limit: 60, now: new Date(base + 2 * 86400000) });
  expect(next.map((r) => r.id)).not.toContain("run-59");
  expect(next).toHaveLength(59);
});
