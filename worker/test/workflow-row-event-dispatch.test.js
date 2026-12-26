import {env} from 'cloudflare:test';
import {beforeEach,expect,test} from 'vitest';
import schema from '../schema.sql?raw';
import {drainWorkflowRowEvents,prepareWorkflowRowEvent} from '../src/harness/workflowRowEventDispatch.js';

beforeEach(async()=>{
 await env.DB.exec(schema.replace(/\n/g,' '));
 await env.DB.exec('CREATE TABLE row_event_test_runs(event_hash TEXT NOT NULL,workflow_id TEXT NOT NULL,PRIMARY KEY(event_hash,workflow_id));');
 await env.DB.exec('CREATE TABLE row_event_test_rows(id TEXT PRIMARY KEY,value TEXT NOT NULL);');
});

const event=overrides=>({orgId:'outbox-org',table:{id:'table-1',columns:[{id:'name',name:'Name',type:'text'}]},before:null,
 row:{id:'row-1',values:{name:'Example'},updatedAt:'2026-11-10T00:00:00.000Z'},by:'9302',depth:1,...overrides});
async function enqueue(payload,at=1000){
 const prepared=await prepareWorkflowRowEvent(env.DB,{...payload,at});
 await env.DB.batch([prepared.statement]);
 return prepared.id;
}

test('a row write committed before delivery survives a worker crash and cron drains it later',async()=>{
 const payload=event(),prepared=await prepareWorkflowRowEvent(env.DB,{...payload,at:1000});
 await env.DB.batch([prepared.statement]);
 const id=prepared.id;
 expect(await env.DB.prepare('SELECT status,attempts FROM hx_workflow_row_event_outbox WHERE id=?1').bind(id).first())
  .toEqual({status:'pending',attempts:0});
 expect((await env.DB.prepare('SELECT event_hash FROM hx_workflow_row_event_outbox WHERE id=?1').bind(id).first()).event_hash)
  .toMatch(/^[0-9a-f]{64}$/);
 const seen=[];
 const result=await drainWorkflowRowEvents(env,{eventId:id,now:1001,deliver:async(_env,payload)=>seen.push(payload)});
 expect(result).toEqual({claimed:1,delivered:1,retried:0});
 expect(seen).toEqual([event()]);
 expect(await env.DB.prepare('SELECT status,attempts,last_error FROM hx_workflow_row_event_outbox WHERE id=?1').bind(id).first())
  .toMatchObject({status:'done',attempts:1,last_error:null});
});

test('a retry after partial fan-out does not duplicate workflows already started',async()=>{
 const id=await enqueue(event(),1000),starts=[];
 let failMidFanout=true;
 const deliver=async(_env,payload)=>{
  for(const workflowId of ['workflow-a','workflow-b']){
   const eventHash=`${payload.table.id}:${payload.row.id}:${workflowId}`;
   await env.DB.prepare('INSERT OR IGNORE INTO row_event_test_runs(event_hash,workflow_id) VALUES(?1,?2)').bind(eventHash,workflowId).run();
   starts.push([workflowId,(await env.DB.prepare('SELECT changes() AS changed').first()).changed]);
   if(workflowId==='workflow-a'&&failMidFanout){failMidFanout=false;throw new Error('temporary database read failure after first workflow');}
  }
 };
 const first=await drainWorkflowRowEvents(env,{eventId:id,now:1001,deliver});
 expect(first).toEqual({claimed:1,delivered:0,retried:1});
 expect(await env.DB.prepare('SELECT status,attempts,next_attempt,last_error FROM hx_workflow_row_event_outbox WHERE id=?1').bind(id).first())
  .toMatchObject({status:'pending',attempts:1,next_attempt:2001,last_error:'temporary database read failure after first workflow'});
 const second=await drainWorkflowRowEvents(env,{eventId:id,now:2001,deliver});
 expect(second).toEqual({claimed:1,delivered:1,retried:0});
 expect((await env.DB.prepare('SELECT workflow_id FROM row_event_test_runs ORDER BY workflow_id').all()).results)
  .toEqual([{workflow_id:'workflow-a'},{workflow_id:'workflow-b'}]);
 expect(starts).toHaveLength(3);
});

test('a transient trigger-read failure releases its lease and is retried with backoff',async()=>{
 const id=await enqueue(event(),1000);
 let calls=0;
 const deliver=async()=>{calls+=1;if(calls===1)throw new Error('D1 read unavailable');};
 await drainWorkflowRowEvents(env,{eventId:id,now:1001,deliver});
 expect(await drainWorkflowRowEvents(env,{eventId:id,now:1500,deliver})).toEqual({claimed:0,delivered:0,retried:0});
 expect(await drainWorkflowRowEvents(env,{eventId:id,now:2001,deliver})).toEqual({claimed:1,delivered:1,retried:0});
 expect(calls).toBe(2);
});

test('outbox expiry uses a completion-time range search',async()=>{
 const {results}=await env.DB.prepare(`EXPLAIN QUERY PLAN DELETE FROM hx_workflow_row_event_outbox
  WHERE status='done' AND completed_at<=?1`).bind(1000).all();
 expect(results.map(row=>row.detail).join(' ')).toContain('idx_hx_workflow_row_event_outbox_completed_at (completed_at<');
});

test('pending outbox scans use the pending-only due index',async()=>{
 const plan=env.DB.prepare(`EXPLAIN QUERY PLAN SELECT id FROM hx_workflow_row_event_outbox
  WHERE status='pending' AND next_attempt<=?1 AND lease_until<=?1 AND (?3 IS NULL OR id=?3)
  ORDER BY next_attempt,created_at,id LIMIT ?2`);
 for(const eventId of [null,'event-1']){
  const {results}=await plan.bind(1000,25,eventId).all();
  expect(results.map(row=>row.detail).join(' ')).toContain('idx_hx_workflow_row_event_outbox_pending_due (next_attempt<');
 }
});

test('a targeted drain expires only completed events at or before the retention cutoff',async()=>{
 const now=Date.UTC(2026,0,15);
 const cutoff=now-7*24*60*60_000;
 const insert=env.DB.prepare(`INSERT INTO hx_workflow_row_event_outbox
  (id,org_id,table_id,event_hash,payload,status,created_at,completed_at)
  VALUES(?1,'outbox-org','table-1','test-hash','{}',?2,?3,?4)`);
 await env.DB.batch([
  insert.bind('expired','done',cutoff-1,cutoff-1),
  insert.bind('at-cutoff','done',cutoff,cutoff),
  insert.bind('retained','done',cutoff+1,cutoff+1),
  insert.bind('without-completion','done',cutoff-1,null),
  insert.bind('old-pending','pending',cutoff-1,cutoff-1),
 ]);
 const id=await enqueue(event(),now);
 expect(await drainWorkflowRowEvents(env,{eventId:id,now,deliver:async()=>{}}))
  .toEqual({claimed:1,delivered:1,retried:0});
 const {results}=await env.DB.prepare(`SELECT id,status,completed_at FROM hx_workflow_row_event_outbox
  WHERE org_id=?1 AND id!=?2 ORDER BY id`).bind('outbox-org',id).all();
 expect(results).toEqual([
  {id:'old-pending',status:'pending',completed_at:cutoff-1},
  {id:'retained',status:'done',completed_at:cutoff+1},
  {id:'without-completion',status:'done',completed_at:null},
 ]);
});

test('outbox payloads are bounded before they enter the row-write batch',async()=>{
 await expect(prepareWorkflowRowEvent(env.DB,event({row:{id:'row-1',values:{blob:'x'.repeat(200_001)},updatedAt:'2026-11-10T00:00:00.000Z'}})))
  .rejects.toThrow(/exceeds 200000 bytes/);
 expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hx_workflow_row_event_outbox').first()).toEqual({n:0});
});

test('a full pending queue rejects the whole row-write batch instead of silently dropping its trigger',async()=>{
 const insert=env.DB.prepare(`INSERT INTO hx_workflow_row_event_outbox(id,org_id,table_id,event_hash,payload,status,attempts,next_attempt,lease_until,created_at)
  VALUES(?1,'outbox-org','table-1','test-hash','{}','pending',0,0,0,1000)`);
 await env.DB.batch(Array.from({length:100},(_,index)=>insert.bind(`queued-${index}`)));
 const next=await prepareWorkflowRowEvent(env.DB,event());
 await expect(env.DB.batch([
  env.DB.prepare("INSERT INTO row_event_test_rows(id,value) VALUES('new-row','saved')"),
  next.statement,
 ])).rejects.toThrow(/workflow row event queue is full/i);
 expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM hx_workflow_row_event_outbox WHERE org_id='outbox-org' AND status='pending'").first())
  .toEqual({n:100});
 expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM row_event_test_rows WHERE id='new-row'").first()).toEqual({n:0});
});
