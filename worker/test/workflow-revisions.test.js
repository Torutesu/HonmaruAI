import {env} from 'cloudflare:test';
import {test,expect,beforeEach} from 'vitest';
import {upsertUser,upsertMembership,upsertBusiness} from '../src/db.js';
import {createWorkflow,updateWorkflow,getWorkflow} from '../src/harness/workflows.js';
import {workflowRevisions,restoreWorkflowRevision} from '../src/harness/workflowRevisions.js';
let workflow;
beforeEach(async()=>{
 await upsertUser(env.DB,{githubId:'revision-user',login:'revision-user',name:'Reviewer'});
 await upsertMembership(env.DB,'revision-org','revision-user','member');
 await upsertBusiness(env.DB,'revision-org',{name:'Public',createdBy:'revision-user'});
 ({workflow}=await createWorkflow(env.DB,'revision-org',{name:'First',trigger:{type:'manual'},steps:[{type:'post',channel:'b:public',text:'First version'}]},'revision-user'));
});
const read=(options)=>workflowRevisions(env.DB,'revision-org',workflow.id,'revision-user',options);
test('all definition writers create atomic immutable versions without secrets or scheduling noise',async()=>{
 await updateWorkflow(env.DB,'revision-org',workflow.id,{name:'Second'});
 await env.DB.prepare("UPDATE hx_workflows SET next_run_at='later',last_run_at='now',hook_secret='secret' WHERE id=?1").bind(workflow.id).run();
 await env.DB.prepare("UPDATE hx_workflows SET enabled=0 WHERE id=?1").bind(workflow.id).run();
 const {items}=await read();
 expect(items.map(x=>x.revision)).toEqual([3,2,1]);
 expect(items[0].definition.enabled).toBe(false);
 expect(items[2].definition.name).toBe('First');
 expect(JSON.stringify(items)).not.toContain('secret');
 await expect(env.DB.prepare("UPDATE hx_workflow_revisions SET definition='{}' WHERE workflow_id=?1").bind(workflow.id).run()).rejects.toThrow();
});
test('versions from private resources remain hidden after the current definition becomes public',async()=>{
 await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_at) VALUES('revision-org','private','Private',1,'now')").run();
 await updateWorkflow(env.DB,'revision-org',workflow.id,{steps:[{type:'post',channel:'b:private',text:'Private content'}]});
 await updateWorkflow(env.DB,'revision-org',workflow.id,{steps:workflow.steps});
 const result=await read();
 expect(result.items.map(x=>x.revision)).toEqual([3,1]);
 expect(JSON.stringify(result)).not.toContain('Private content');
 expect((await workflowRevisions(env.DB,'other',workflow.id,'revision-user')).status).toBe(404);
});

test('simple revision pages check permissions once and see room revocations on the next read',async()=>{
 await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,private,created_at) VALUES('revision-org','private','Private',1,'now')").run();
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES('revision-org','b:private','revision-user','revision-user','now')").run();
 await updateWorkflow(env.DB,'revision-org',workflow.id,{steps:[{type:'post',channel:'b:private',text:'Private content'}]});
 await updateWorkflow(env.DB,'revision-org',workflow.id,{steps:workflow.steps});
 const readPage=async()=>{
  let sourceReads=0;
  const db={prepare(sql){
   if(sql.includes('FROM hx_workflow_sources'))sourceReads++;
   return env.DB.prepare(sql);
  }};
  const result=await workflowRevisions(db,'revision-org',workflow.id,'revision-user');
  return {revisions:result.items.map(item=>item.revision),sourceReads};
 };
 expect(await readPage()).toEqual({revisions:[3,2,1],sourceReads:2});
 await env.DB.prepare("DELETE FROM conversation_members WHERE org_id='revision-org' AND channel='b:private' AND login='revision-user'").run();
 expect(await readPage()).toEqual({revisions:[3,1],sourceReads:2});
 await env.DB.prepare("UPDATE memberships SET role=?1 WHERE org_id='revision-org' AND user_github_id='revision-user'").bind('\tGuest\n').run();
 expect(await readPage()).toEqual({revisions:[],sourceReads:2});
});

test('linked and mixed revision pages require current workspace membership before returning history',async()=>{
 for(let n=0;n<20;n++)await env.DB.prepare('UPDATE hx_workflows SET name=?1 WHERE org_id=?2 AND id=?3').bind(`Name ${n}`,'revision-org',workflow.id).run();
 const readAfterPage=async(change)=>{
  const db={prepare(sql){
   const statement=env.DB.prepare(sql);
   if(!sql.includes('FROM hx_workflow_revisions'))return statement;
   return {bind(...args){
    const bound=statement.bind(...args);
    return {async all(){
     const page=await bound.all();
     await change();
     return page;
    }};
   }};
  }};
  return workflowRevisions(db,'revision-org',workflow.id,'revision-user');
 };
 const link=()=>env.DB.prepare("INSERT INTO hx_workflow_sources(org_id,workflow_id,channel,thread_id,created_by) VALUES('revision-org',?1,'b:public','test-thread','revision-user')").bind(workflow.id).run();
 const unlink=()=>env.DB.prepare("DELETE FROM hx_workflow_sources WHERE org_id='revision-org' AND workflow_id=?1").bind(workflow.id).run();
 const setRole=role=>env.DB.prepare("UPDATE memberships SET role=?1 WHERE org_id='revision-org' AND user_github_id='revision-user'").bind(role).run();
 const linked=await readAfterPage(link);
 expect(linked.items).toHaveLength(20);
 expect(linked.nextCursor).toBe(2);
 await unlink();
 expect(await readAfterPage(async()=>{
  await link();
  await setRole('\t GUEST\u00a0');
 })).toEqual({items:[],nextCursor:2});

 await unlink();
 await setRole('designer');
 await updateWorkflow(env.DB,'revision-org',workflow.id,{steps:[...workflow.steps,...workflow.steps]});
 const mixed=await read();
 expect(mixed.items).toHaveLength(20);
 expect(mixed.nextCursor).toBe(3);
 expect(await readAfterPage(()=>setRole('\t GUEST\u00a0'))).toEqual({items:[],nextCursor:3});
});

test('history pagination is bounded and workflow deletion owns its cleanup',async()=>{
 for(let n=0;n<22;n++)await env.DB.prepare('UPDATE hx_workflows SET name=?1 WHERE id=?2').bind(`Name ${n}`,workflow.id).run();
 const first=await read();expect(first.items).toHaveLength(20);expect(first.nextCursor).toBe(4);
 const second=await read({before:first.nextCursor});expect(second.items.map(x=>x.revision)).toEqual([3,2,1]);expect(second.nextCursor).toBeNull();
 expect((await read({before:-1})).status).toBe(400);
 await env.DB.prepare('DELETE FROM hx_workflows WHERE id=?1').bind(workflow.id).run();
 expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_revisions').first()).n).toBe(0);
});

test('the production CREATE-prefixed migration path backfills existing definitions and is repeatable',async()=>{
 const {default:sql}=await import('../migrations.sql?raw');
 for(const name of ['hx_workflow_revision_insert','hx_workflow_revision_update','hx_workflow_revision_immutable'])await env.DB.exec(`DROP TRIGGER ${name}`);
 await env.DB.exec('DROP TABLE hx_workflow_revisions');
 const statements=sql.split(/\r?\n/).filter(line=>/^CREATE /.test(line)&&line.includes('hx_workflow_revision'));
 expect(statements).toHaveLength(4);
 for(let pass=0;pass<2;pass++)for(const statement of statements)await env.DB.exec(statement);
 expect((await read()).items.map(item=>item.revision)).toEqual([1]);
 await updateWorkflow(env.DB,'revision-org',workflow.id,{name:'After migration'});
 expect((await read()).items.map(item=>item.revision)).toEqual([2,1]);
});

test('a run records its matching frozen definition version even if the workflow has since changed',async()=>{
 const {startRun,getRun,listRuns}=await import('../src/harness/workflows.js');
 await updateWorkflow(env.DB,'revision-org',workflow.id,{enabled:false});
 const run=await startRun(env,{orgId:'revision-org',workflow,trigger:'manual',startedBy:'revision-user'});
 expect(run.status).toBe('done');
 expect(run.definitionRevision).toBe(1);
 expect((await getRun(env.DB,'revision-org',run.id)).definitionRevision).toBe(1);
 expect((await listRuns(env.DB,'revision-org',workflow.id))[0].definitionRevision).toBe(1);
 await updateWorkflow(env.DB,'revision-org',workflow.id,{name:'Newest definition'});
 expect((await getRun(env.DB,'revision-org',run.id)).definitionRevision).toBe(1);
});

test('restoring creates a new immutable version and leaves prior versions intact',async()=>{
 await updateWorkflow(env.DB,'revision-org',workflow.id,{name:'Second'});
 const current=await getWorkflow(env.DB,'revision-org',workflow.id);
 const restored=await restoreWorkflowRevision(env.DB,'revision-org',workflow.id,'revision-user',{revision:1,expectedUpdatedAt:current.updatedAt});
 expect(restored).toMatchObject({restoredRevision:1,revision:3,workflow:{name:'First'}});
 expect((await read()).items.map(item=>[item.revision,item.definition.name])).toEqual([[3,'First'],[2,'Second'],[1,'First']]);
});

test('restoring rejects stale edits and refuses a no-op restore',async()=>{
 const original=await getWorkflow(env.DB,'revision-org',workflow.id);
 await updateWorkflow(env.DB,'revision-org',workflow.id,{name:'Second'});
 expect(await restoreWorkflowRevision(env.DB,'revision-org',workflow.id,'revision-user',{revision:1,expectedUpdatedAt:original.updatedAt})).toMatchObject({status:409});
 const current=await getWorkflow(env.DB,'revision-org',workflow.id);
 expect(await restoreWorkflowRevision(env.DB,'revision-org',workflow.id,'revision-user',{revision:2,expectedUpdatedAt:current.updatedAt})).toMatchObject({status:409});
 expect((await read()).items.map(item=>item.revision)).toEqual([2,1]);
});

test('restoring an auto-enabled definition while safety-paused needs explicit confirmation and stays paused',async()=>{
 const scheduled=await createWorkflow(env.DB,'revision-org',{name:'Scheduled',trigger:{type:'schedule',cadence:'daily',hour:9,minute:0,timezone:'UTC'},steps:[{type:'post',channel:'b:public',text:'Daily'}]},'revision-user');
 await updateWorkflow(env.DB,'revision-org',scheduled.workflow.id,{enabled:false});
 await env.DB.prepare("INSERT INTO hx_workflow_safety(org_id,workflow_id,generation,failure_streak,paused_at,pause_reason) VALUES(?1,?2,'test-generation',3,'now','consecutive_failures')").bind('revision-org',scheduled.workflow.id).run();
 const current=await getWorkflow(env.DB,'revision-org',scheduled.workflow.id);
 const blocked=await restoreWorkflowRevision(env.DB,'revision-org',scheduled.workflow.id,'revision-user',{revision:1,expectedUpdatedAt:current.updatedAt});
 expect(blocked).toMatchObject({status:409});
 const restored=await restoreWorkflowRevision(env.DB,'revision-org',scheduled.workflow.id,'revision-user',{revision:1,expectedUpdatedAt:current.updatedAt,confirmAutoPaused:true});
 expect(restored).toMatchObject({revision:3,workflow:{enabled:true,safety:{paused_at:'now',pause_reason:'consecutive_failures'}},safetyPaused:true});
});
