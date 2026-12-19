import {env} from 'cloudflare:test';
import {AgentRunner} from '../src/agentRunner.js';
import {expect,test,vi} from 'vitest';
import {runTrackedAgentJob} from '../src/agentJobResult.js';
import {trackAgentCancellation,trackAgentOperation} from '../src/agentCancellation.js';
const job={orgId:'org',rowId:'request',queuedAt:100};
const key='job:100:agent:request',resultKey='result:["org","agent","request"]';
function store(){const data=new Map([[key,job]]);return {data,get:async k=>data.get(k),put:async(k,v)=>{data.set(k,v)},delete:async k=>{data.delete(k)}}}
test('a normal job persists running and terminal results before removal',async()=>{
 const storage=store();
 await runTrackedAgentJob(storage,key,job,async()=>{
  expect(await storage.get(resultKey)).toMatchObject({status:'running',at:102});
  expect(await storage.get(key)).toEqual(job);
  return {status:'finished',answered:1};
 },{now:()=>100});
 expect(await storage.get(resultKey)).toMatchObject({status:'finished',answered:1,at:104,events:[{type:'run_started'},{type:'run_finished'}]});
 expect(await storage.get(key)).toBeUndefined();
});
test('an interrupted running job is not executed again',async()=>{
 const storage=store(),execute=vi.fn();
 await storage.put(resultKey,{status:'running',at:120});
 await runTrackedAgentJob(storage,key,job,execute,{now:()=>110});
 expect(execute).not.toHaveBeenCalled();
 expect(await storage.get(resultKey)).toEqual({status:'interrupted',at:121,events:[{type:'run_interrupted',at:121}]});
 expect(await storage.get(key)).toBeUndefined();
});
test('failed execution records no sensitive error and cannot replay',async()=>{
 const storage=store(),execute=vi.fn().mockRejectedValue(new Error('private provider detail'));
 await runTrackedAgentJob(storage,key,job,execute);
 expect(await storage.get(resultKey)).toMatchObject({status:'failed',answered:0});
 expect(JSON.stringify(await storage.get(resultKey))).not.toContain('private provider');
 await storage.put(key,job);
 await runTrackedAgentJob(storage,key,job,execute);
 expect(execute).toHaveBeenCalledTimes(1);
});
test('lost terminal persistence retains the queued job and recovers without repeating work',async()=>{
 const storage=store(),put=storage.put,execute=vi.fn().mockResolvedValue({status:'finished',answered:1});
 storage.put=async(k,v)=>{if(v.status==='finished')throw Error('storage unavailable');return put(k,v)};
 await expect(runTrackedAgentJob(storage,key,job,execute)).rejects.toThrow('storage unavailable');
 expect(await storage.get(key)).toEqual(job);
 expect(await storage.get(resultKey)).toMatchObject({status:'running'});
 storage.put=put;
 await runTrackedAgentJob(storage,key,job,execute);
 expect(execute).toHaveBeenCalledTimes(1);
 expect(await storage.get(resultKey)).toMatchObject({status:'interrupted'});
});


test('failure to record execution start prevents any external work',async()=>{
 const storage=store(),execute=vi.fn();
 storage.put=async()=>{throw Error('storage unavailable')};
 await expect(runTrackedAgentJob(storage,key,job,execute)).rejects.toThrow('storage unavailable');
 expect(execute).not.toHaveBeenCalled();
 expect(await storage.get(key)).toEqual(job);
});

test('alarm backs off when a job result cannot be persisted',async()=>{
 const setAlarm=vi.fn(),started=Date.now();
 const storage={list:async()=>new Map([[key,job]]),delete:async()=>{},get:async()=>{throw Error('storage unavailable')},setAlarm};
 const runner=new AgentRunner({storage},env);
 await runner.alarm();
 expect(setAlarm).toHaveBeenCalledTimes(1);
 expect(setAlarm.mock.calls[0][0]).toBeGreaterThanOrEqual(started+15000);
});

test('assignment cancellation aborts only its exact generation and validates internal input',async()=>{
 const runner=new AgentRunner({storage:store()},env);
 const first=new AbortController(),other=new AbortController();
 const unregister=runner.registerAssignment({orgId:'org',assignmentId:'assignment-one',generation:3},first);
 runner.registerAssignment({orgId:'org',assignmentId:'assignment-one',generation:4},other);
 const response=await runner.fetch(new Request('https://agents/cancel-assignment',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({orgId:'org',assignmentId:'assignment-one',generation:3})}));
 expect(response.status).toBe(200);expect(await response.json()).toEqual({cancelled:true,active:true});
 expect(first.signal.aborted).toBe(true);expect(other.signal.aborted).toBe(false);
 expect((await runner.fetch(new Request('https://agents/cancel-assignment',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}))).status).toBe(400);
 unregister();
});

test('assignment stop reports failed when execution cancellation cleanup rejects',async()=>{
 const runner=new AgentRunner({storage:store()},env);
 const controller=new AbortController();
 runner.registerAssignment({orgId:'org',assignmentId:'assignment-failed-stop',generation:2},controller);
 trackAgentCancellation(controller.signal,Promise.reject(new Error('D1 unavailable')));
 const response=await runner.fetch(new Request('https://agents/cancel-assignment',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({orgId:'org',assignmentId:'assignment-failed-stop',generation:2})}));
 expect(response.status).toBe(503);
 expect(await response.json()).toMatchObject({cancelled:false,error:expect.any(String)});
 expect(controller.signal.aborted).toBe(true);
});

test('assignment stop stays unconfirmed when an aborted tool operation never settles',async()=>{
 vi.useFakeTimers();
 try {
  const runner=new AgentRunner({storage:store()},env);
  const controller=new AbortController();
  runner.registerAssignment({orgId:'org',assignmentId:'assignment-unknown-outcome',generation:1},controller);
  trackAgentOperation(controller.signal,new Promise(()=>{}));
  const pending=runner.fetch(new Request('https://agents/cancel-assignment',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({orgId:'org',assignmentId:'assignment-unknown-outcome',generation:1})}));
  await vi.advanceTimersByTimeAsync(10000);
  const response=await pending;
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({cancelled:false,error:'Execution cancellation could not be confirmed.'});
 } finally { vi.useRealTimers(); }
});

import assert from 'node:assert/strict';
test('settlement failure retains work, recovery settles interruption without repeating execution',async()=>{
 const s=store();let calls=0;const execute=async()=>{calls++;return {status:'finished',answered:1}};
 await assert.rejects(runTrackedAgentJob(s,key,job,execute,{onSettled:async()=>{throw Error('D1 unavailable')}}));
 assert.equal((await s.get(resultKey)).status,'running');assert.deepEqual(await s.get(key),job);
 let settled;await runTrackedAgentJob(s,key,job,execute,{onSettled:async result=>{settled=result.status}});
 assert.equal(settled,'interrupted');assert.equal(calls,1);assert.equal(await s.get(key),undefined);
});
test('failed interruption settlement remains recoverable',async()=>{
 const s=store();await s.put(resultKey,{status:'running',at:2});let calls=0;
 const execute=async()=>{calls++};
 await assert.rejects(runTrackedAgentJob(s,key,job,execute,{onSettled:async()=>{throw Error('D1 unavailable')}}));
 assert.equal((await s.get(resultKey)).status,'running');assert.deepEqual(await s.get(key),job);assert.equal(calls,0);
});
test('terminal result retries settlement and removal without executing',async()=>{
 const s=store();await s.put(resultKey,{status:'finished',answered:1,at:2});let settled;
 await runTrackedAgentJob(s,key,job,()=>{throw Error('must not execute')},{onSettled:async result=>{settled=result.status}});
 assert.equal(settled,'finished');assert.equal((await s.get(resultKey)).status,'finished');assert.equal(await s.get(key),undefined);
});
test('handoff result uses separate namespace',async()=>{
 const s=store();await runTrackedAgentJob(s,key,job,async()=>({status:'finished'}),{kind:'handoff'});
 assert.equal(await s.get(resultKey),undefined);assert.equal((await s.get('result:["org","handoff","request"]')).status,'finished');
});
test('execution events are serialized, bounded and exclude arbitrary input and output fields',async()=>{
 const s=store();
 await runTrackedAgentJob(s,key,job,async onEvent=>{
  await Promise.all(Array.from({length:120},(_,i)=>onEvent({type:'tool_started',agent:`A${i}`,tool:`T${i}`,arguments:'secret input',output:'secret output'})));
  return {status:'finished',answered:1};
 });
 const result=await s.get(resultKey);
 expect(result.events).toHaveLength(80);
 expect(result.events.at(-1).type).toBe('run_finished');
 expect(JSON.stringify(result)).not.toMatch(/secret input|secret output|arguments|output/);
 expect(result.events.map(event=>event.at)).toEqual([...result.events.map(event=>event.at)].sort((a,b)=>a-b));
});

// Issue #1247: one long job must not hold back a job that arrives after it.
function runnerStore(){
 const data=new Map();let alarm=null;
 const storage={data,get:async k=>data.get(k),put:async(k,v)=>{data.set(k,v)},delete:async k=>{for(const key of [k].flat())data.delete(key)},
  list:async({prefix,limit})=>new Map([...data].filter(([k])=>k.startsWith(prefix)).sort(([a],[b])=>a<b?-1:1).slice(0,limit)),
  transaction:async fn=>fn(storage),getAlarm:async()=>alarm,setAlarm:async at=>{alarm=at}};
 return storage;
}
const enqueue=(runner,rowId)=>runner.fetch(new Request('https://agents/enqueue',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({orgId:'org',rowId,token:'h1:t'})}));
test('a job enqueued while a long job runs starts at once, not after it',async()=>{
 const storage=runnerStore(),runner=new AgentRunner({storage},env);
 const started=[];let finishLong;
 const long=new Promise(resolve=>{finishLong=resolve});
 runner.runJob=async(key,job)=>{started.push(job.rowId);if(job.rowId==='long')await long;await storage.delete(key)};
 expect((await enqueue(runner,'long')).status).toBe(202);
 const alarm=runner.alarm();
 await vi.waitFor(()=>expect(started).toEqual(['long']));
 expect((await enqueue(runner,'short')).status).toBe(202);
 expect(started).toEqual(['long','short']);
 finishLong();await alarm;
 expect([...storage.data.keys()].filter(k=>k.startsWith('job:'))).toEqual([]);
 expect(started).toEqual(['long','short']);
});
test('a failed job is not restarted by the same alarm, and nothing starts once the alarm has ended',async()=>{
 const storage=runnerStore(),runner=new AgentRunner({storage},env);
 const runs=[];
 runner.runJob=async(key,job)=>{runs.push(job.rowId);if(job.rowId==='bad')throw Error('provider down');await storage.delete(key)};
 await enqueue(runner,'bad');await enqueue(runner,'good');
 await storage.setAlarm(null);
 const before=Date.now();
 await runner.alarm();
 expect(runs.sort()).toEqual(['bad','good']);
 expect(await storage.getAlarm()).toBeGreaterThanOrEqual(before+15000);
 expect(runner.pump).toBe(null);
 await enqueue(runner,'later');
 expect(runs.sort()).toEqual(['bad','good']);
});
test('at most ten jobs run at once; the eleventh takes the first free slot',async()=>{
 const storage=runnerStore(),runner=new AgentRunner({storage},env);
 const gates=new Map(),running=new Set();let peak=0;
 runner.runJob=async(key,job)=>{running.add(job.rowId);peak=Math.max(peak,running.size);await new Promise(resolve=>gates.set(job.rowId,resolve));running.delete(job.rowId);await storage.delete(key)};
 for(let i=0;i<11;i++)await enqueue(runner,`r${String(i).padStart(2,'0')}`);
 const alarm=runner.alarm();
 await vi.waitFor(()=>expect(running.size).toBe(10));
 expect(running.has('r10')).toBe(false);
 gates.get('r03')();
 await vi.waitFor(()=>expect(running.has('r10')).toBe(true));
 for(const [id,open] of gates)if(id!=='r03')open();
 await vi.waitFor(()=>expect(gates.has('r10')).toBe(true));
 gates.get('r10')();
 await alarm;
 expect(peak).toBe(10);
});

// Review of #1258: an agent connected from outside refuses or drops a
// follow-up that arrives in the same thread while it is still working.
test('a follow-up in the same thread waits for the job before it; another thread does not',async()=>{
 const storage=runnerStore(),runner=new AgentRunner({storage},env);
 const started=[],gates=new Map();
 runner.laneOf=async job=>job.rowId.startsWith('t1')?'thread-1':'thread-2';
 runner.runJob=async(key,job)=>{started.push(job.rowId);await new Promise(resolve=>gates.set(job.rowId,resolve));await storage.delete(key)};
 await enqueue(runner,'t1-first');
 const alarm=runner.alarm();
 await vi.waitFor(()=>expect(started).toEqual(['t1-first']));
 await enqueue(runner,'t1-followup');
 await enqueue(runner,'t2-other');
 expect(started).toEqual(['t1-first','t2-other']);
 gates.get('t2-other')();
 gates.get('t1-first')();
 await vi.waitFor(()=>expect(started).toEqual(['t1-first','t2-other','t1-followup']));
 gates.get('t1-followup')();
 await alarm;
});
test('a thread is its root message, an agent conversation is one thread, and a handoff joins its thread',async()=>{
 const {default:schemaSql}=await import('../schema.sql?raw');
 await env.DB.exec(schemaSql.replace(/\n/g,' '));
 const insert=(id,channel,parent)=>env.DB.prepare("INSERT INTO channel_messages (id,org_id,channel,author_login,body,kind,parent_id,created_at) VALUES (?1,'org',?2,'toru','x','message',?3,'2026-12-19T00:00:00Z')").bind(id,channel,parent).run();
 await insert('root','b:cafe',null);await insert('reply','b:cafe','root');await insert('other','b:cafe',null);
 await insert('dm1','ag:agent|toru',null);await insert('dm2','ag:agent|toru',null);
 await env.DB.prepare("INSERT INTO hx_agent_assignments (id,org_id,source_message_id,initial_agent_id,current_agent_id,channel,thread_id,actor_id,session_key,source_hash,status,visited,hop_limit,created_at,updated_at) VALUES ('as','org','reply','a','a','b:cafe','root','1','h1:x','h','running','[]',3,'t','t')").run();
 await env.DB.prepare("INSERT INTO hx_agent_handoffs (org_id,operation_id,assignment_id,source_generation,source_agent_id,target_agent_id,brief,message_body,message_id,created_at) VALUES ('org','op','as',0,'a','b','brief','body','hm','t')").run();
 const runner=new AgentRunner({storage:runnerStore()},env);
 const lane=rowId=>runner.laneOf({orgId:'org',rowId});
 expect(await lane('reply')).toBe(await lane('root'));
 expect(await lane('other')).not.toBe(await lane('root'));
 expect(await lane('dm2')).toBe(await lane('dm1'));
 expect(await runner.laneOf({kind:'handoff',orgId:'org',rowId:'op'})).toBe(await lane('root'));
 expect(await lane('gone')).not.toBe(await lane('root'));
});
