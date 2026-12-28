import {env} from 'cloudflare:test';
import {beforeEach, expect, test, vi} from 'vitest';
import {enqueueCardNotification, runCardNotification, drainCardNotifications, deliverOnce, MAX_ATTEMPTS} from '../src/notificationJobs.js';
import {upsertMembership, upsertUser} from '../src/db.js';
const input = {card:{id:'retry-card',createdAt:'2026-10-01T00:00:00Z',senderUserID:'sender',recipientUserID:'reader',status:'pending',title:'Test'}, kind:'created'};
beforeEach(async()=>{ await upsertUser(env.DB,{githubId:'reader-id',login:'reader',name:'Reader',avatarUrl:null}); });
const job = async(id)=>(await env.DB.prepare('SELECT * FROM notification_jobs WHERE id = ?1').bind(id).first());
test('503 survives an invocation and retry skips already accepted destinations',async()=>{
 const id=await enqueueCardNotification(env,input);
 const a=vi.fn().mockResolvedValue({ok:true,status:200});
 const b=vi.fn().mockResolvedValueOnce({ok:false,status:503}).mockResolvedValue({ok:true,status:200});
 const send=async(_env,{deliveryJobId})=>{
  const one=await deliverOnce(env.DB,deliveryJobId,'apns','device-a',a);
  const two=await deliverOnce(env.DB,deliveryJobId,'apns','device-b',b);
  return {sent:Number(one.ok)+Number(two.ok),retry:!two.ok};
 };
 await runCardNotification(env,id,send);
 expect((await job(id)).state).toBe('pending');
 await drainCardNotifications(env,send,Date.now()+61_000);
 expect((await job(id)).state).toBe('sent');
 expect(a).toHaveBeenCalledTimes(1);expect(b).toHaveBeenCalledTimes(2);
 expect((await job(id)).payload).toBe('{}');
});
test('duplicate events and overlapping immediate sends have one lease',async()=>{
 const id=await enqueueCardNotification(env,input);
 expect(await enqueueCardNotification(env,input)).toBe(id);
 const send=vi.fn().mockResolvedValue({sent:1});
 await Promise.all([runCardNotification(env,id,send),runCardNotification(env,id,send)]);
 expect(send).toHaveBeenCalledTimes(1);
});
test('caps retry attempts and retains a failure record without message content',async()=>{
 const id=await enqueueCardNotification(env,input);
 const send=vi.fn().mockRejectedValue(new Error('provider unreachable'));
 for(let n=0;n<MAX_ATTEMPTS;n++) await runCardNotification(env,id,send,Date.now()+n*3600001);
 expect((await job(id)).state).toBe('failed'); expect((await job(id)).attempts).toBe(MAX_ATTEMPTS);
 expect((await job(id)).payload).toBe('{}');
 await drainCardNotifications(env,send,Date.now()+6*3600001);
 expect(send).toHaveBeenCalledTimes(MAX_ATTEMPTS);
});
test('expired claims are recoverable after a worker crash',async()=>{
 const id=await enqueueCardNotification(env,input);
 await env.DB.prepare("UPDATE notification_jobs SET lease_until = '2020-01-01', attempts = 1 WHERE id = ?1").bind(id).run();
 const send=vi.fn().mockResolvedValue({sent:1});
 await drainCardNotifications(env,send);
 expect(send).toHaveBeenCalledOnce();expect((await job(id)).state).toBe('sent');
});
test('a removed recipient is not notified by a retry',async()=>{
 const id=await enqueueCardNotification(env,input);
 await runCardNotification(env,id,async()=>({sent:0,retry:true}));
 await env.DB.prepare("DELETE FROM users WHERE login = 'reader'").run();
 const send=vi.fn();await runCardNotification(env,id,send,Date.now()+61000);
 expect(send).not.toHaveBeenCalled();expect((await job(id)).state).toBe('skipped');
});
test('a quiet-time hold on the last attempt leaves a real delivery attempt after it',async()=>{
 const id=await enqueueCardNotification(env,input);
 const start=Date.now();
 for(let n=0;n<MAX_ATTEMPTS-1;n++) await runCardNotification(env,id,async()=>({sent:0,retry:true}),start+n*3600001);
 const held=start+(MAX_ATTEMPTS-1)*3600001;
 await runCardNotification(env,id,async()=>({sent:0,deferUntil:held+600000}),held);
 expect(await job(id)).toMatchObject({state:'pending',attempts:MAX_ATTEMPTS-1,lease_until:null,last_error:'held'});
 const send=vi.fn().mockResolvedValue({sent:1});
 await drainCardNotifications(env,send,held+600001);
 expect(send).toHaveBeenCalledOnce();expect((await job(id)).state).toBe('sent');
});
test('exhausted jobs without a claim are finished and cannot crowd out newer ones',async()=>{
 const old=new Date(Date.now()-3600000).toISOString();
 for(let n=0;n<25;n++) await env.DB.prepare(`INSERT INTO notification_jobs (id, org_id, login, card_id, kind, payload, state, attempts, due_at, created_at, updated_at)
  VALUES (?1, NULL, 'reader', 'stuck', 'created', '{}', 'pending', ?2, ?3, ?3, ?3)`).bind(`stuck-${n}`,MAX_ATTEMPTS,old).run();
 // Out of attempts, but its claim is live: that invocation finishes it.
 await env.DB.prepare(`INSERT INTO notification_jobs (id, org_id, login, card_id, kind, payload, state, attempts, due_at, lease_until, created_at, updated_at)
  VALUES ('leased', NULL, 'other', 'leased', 'created', '{}', 'pending', ?1, ?2, ?3, ?2, ?2)`).bind(MAX_ATTEMPTS,old,new Date(Date.now()+60000).toISOString()).run();
 const id=await enqueueCardNotification(env,input);
 const send=vi.fn().mockResolvedValue({sent:1});
 await drainCardNotifications(env,send);
 expect(send).toHaveBeenCalledOnce();expect((await job(id)).state).toBe('sent');
 expect(await job('stuck-0')).toMatchObject({state:'failed',last_error:'retry limit or expiry'});
 expect((await job('leased')).state).toBe('pending');
});
test('workspace access is rechecked before retrying private content',async()=>{
 const id=await enqueueCardNotification(env,{...input,orgId:'removed-workspace'});
 await runCardNotification(env,id,async()=>({sent:0,retry:true}));
 const send=vi.fn();await runCardNotification(env,id,send,Date.now()+61000);
 expect(send).not.toHaveBeenCalled();expect((await job(id)).state).toBe('skipped');
});
test('the first delivery is held to the same access as a retry',async()=>{
 const {saveCard,upsertMembership}=await import('../src/db.js');
 const card={...input.card,id:'first-card'};
 // Not in the workspace: not even the first try goes out.
 const gone=await enqueueCardNotification(env,{...input,card,orgId:'first-workspace'});
 const send=vi.fn().mockResolvedValue({sent:1});
 await runCardNotification(env,gone,send);
 expect(send).not.toHaveBeenCalled();expect((await job(gone)).state).toBe('skipped');
 // In it, with the card there to read: it does.
 await upsertMembership(env.DB,'first-workspace','reader-id','member');
 await saveCard(env.DB,'first-workspace',card);
 const kept=await enqueueCardNotification(env,{...input,card:{...card,title:'Again'},kind:'nudged',orgId:'first-workspace'});
 await runCardNotification(env,kept,send);
 expect(send).toHaveBeenCalledOnce();expect((await job(kept)).state).toBe('sent');
 // The first try sends what it was given, not the stored copy.
 expect(send.mock.calls[0][1].card.title).toBe('Again');
});

async function queueDigest(id, login, due, orgId) {
  if (login !== 'reader') await upsertUser(env.DB, {githubId: `${login}-id`, login, name: login, avatarUrl: null});
  if (orgId) await upsertMembership(env.DB, orgId, `${login}-id`, 'member');
  const jobId = await enqueueCardNotification(env, {kind: 'digest', toLogin: login, orgId, card: {id}});
  await env.DB.prepare('UPDATE notification_jobs SET due_at = ?2 WHERE id = ?1').bind(jobId, new Date(due).toISOString()).run();
  return jobId;
}

test('a retry claim only reads the earlier part of a tied queue', async () => {
  const now = Date.now();
  const first = await queueDigest('first', 'reader', now);
  await env.DB.prepare(`WITH RECURSIVE jobs(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM jobs WHERE n < 500)
    INSERT INTO notification_jobs (id, login, card_id, kind, payload, due_at, created_at, updated_at)
    SELECT 'waiting-' || n, 'other', 'waiting-' || n, 'digest', '{}', ?1, ?1, ?1 FROM jobs`)
    .bind(new Date(now).toISOString()).run();
  let rowsRead;
  const DB = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (!sql.startsWith('UPDATE notification_jobs SET lease_until')) return statement;
      return {bind: (...args) => ({async run() {
        const result = await statement.bind(...args).run();
        rowsRead = result.meta.rows_read;
        return result;
      }})};
    },
  };
  const send = vi.fn().mockResolvedValue({sent: 1});
  await runCardNotification({...env, DB}, first, send, now, await job(first));
  expect(send).toHaveBeenCalledOnce();
  expect(rowsRead).toBeLessThan(50);
});

test.each([25, 60, 80])('an unrelated retry passes %i cards blocked by an older live claim', async waiting => {
  const now = Date.now();
  const tied = [];
  for (let index = 0; index < waiting; index++) {
    tied.push(await queueDigest(`tied-${index}`, 'reader', now));
  }
  const unrelated = await queueDigest('unrelated', 'other', now);
  // This job was inserted later but became eligible earlier.
  const leased = await queueDigest('leased', 'reader', now - 1);
  const expires = now + 60_000;
  await env.DB.prepare('UPDATE notification_jobs SET attempts = ?2, lease_until = ?3 WHERE id = ?1')
    .bind(leased, MAX_ATTEMPTS, new Date(expires).toISOString()).run();
  const send = vi.fn().mockResolvedValue({sent: 1});
  await drainCardNotifications(env, send, now);
  expect(send.mock.calls.map(([, input]) => input.deliveryJobId)).toEqual([unrelated]);
  expect(await job(tied[0])).toMatchObject({attempts: 0, lease_until: null});
  expect(await job(leased)).toMatchObject({state: 'pending', lease_until: new Date(expires).toISOString()});
  for (let index = 0; index < waiting; index += 25) {
    await drainCardNotifications(env, send, expires + (index / 25) * 60_000);
  }
  expect(send.mock.calls.map(([, input]) => input.deliveryJobId)).toEqual([unrelated, ...tied]);
  expect(await job(leased)).toMatchObject({state: 'failed', lease_until: null, attempts: MAX_ATTEMPTS});
  expect(await job(unrelated)).toMatchObject({state: 'sent', attempts: 1});
});

test('two retry slots keep unrelated cards moving and order one login across workspaces and drains', async () => {
  const now = Date.now();
  const first = await queueDigest('first', 'reader', now, 'workspace-a');
  const later = await queueDigest('later', 'reader', now, 'workspace-b');
  await queueDigest('second-slot', 'other', now);
  await queueDigest('next-slot', 'another', now);
  await env.DB.prepare('UPDATE notification_jobs SET created_at = ?2 WHERE id = ?1')
    .bind(first, new Date(now - 86_400_000 + 30_000).toISOString()).run();
  const releaseFirst = Promise.withResolvers();
  const releaseSecond = Promise.withResolvers();
  const started = [];
  const send = async (_env, {card}) => {
    started.push(card.id);
    if (card.id === 'first') await releaseFirst.promise;
    if (card.id === 'second-slot') await releaseSecond.promise;
    return {sent: 1};
  };
  const draining = drainCardNotifications(env, send, now);
  try {
    await expect.poll(() => [...started].sort()).toEqual(['first', 'second-slot']);
    expect(await job(first)).toMatchObject({attempts: 1, lease_until: expect.any(String)});
    releaseSecond.resolve();
    await expect.poll(() => started.includes('next-slot')).toBe(true);
    // Even a later tick that does not select the leased row must respect it.
    await drainCardNotifications(env, send, now + 60_000);
    expect(started).toEqual(expect.arrayContaining(['first', 'second-slot', 'next-slot']));
    expect(started).toHaveLength(3);
    expect(await job(first)).toMatchObject({state: 'pending', attempts: 1, lease_until: expect.any(String)});
    expect(await job(later)).toMatchObject({attempts: 0, lease_until: null});
  } finally {
    releaseFirst.resolve();
    releaseSecond.resolve();
    await draining;
  }
  expect(await draining).toEqual({processed: 4});
  expect(started).toHaveLength(4);
  expect(started.at(-1)).toBe('later');
  expect(await job(first)).toMatchObject({state: 'sent', attempts: 1});
  expect(await job(later)).toMatchObject({state: 'sent', attempts: 1});
});

test('a failed retry write leaves its lease and the drain waits for the other started job', async () => {
  const now = Date.now();
  const first = await queueDigest('first', 'reader', now);
  const second = await queueDigest('second', 'other', now);
  const third = await queueDigest('third', 'another', now);
  const releaseFirst = Promise.withResolvers();
  const releaseSecond = Promise.withResolvers();
  const started = [];
  const provider = vi.fn().mockResolvedValue({ok: true, status: 200});
  const send = async (_env, {card, deliveryJobId}) => {
    started.push(card.id);
    if (card.id === 'first') await releaseFirst.promise;
    if (card.id === 'second') await releaseSecond.promise;
    const result = await deliverOnce(env.DB, deliveryJobId, 'apns', card.id, provider);
    return {sent: Number(result.ok)};
  };
  const failure = new Error('fixture final write failed');
  let failed = false;
  let settled = false;
  const DB = {
    prepare(sql) {
      if (!failed && sql.startsWith('UPDATE notification_jobs SET state = ?2,')) {
        failed = true;
        throw failure;
      }
      return env.DB.prepare(sql);
    },
  };
  const draining = drainCardNotifications({...env, DB}, send, now).catch(error => error).finally(() => { settled = true; });
  try {
    await expect.poll(() => [...started].sort()).toEqual(['first', 'second']);
    releaseFirst.resolve();
    await expect.poll(() => failed).toBe(true);
    expect(settled).toBe(false);
  } finally {
    releaseFirst.resolve();
    releaseSecond.resolve();
    await draining;
  }
  expect(await draining).toBe(failure);
  expect(await job(first)).toMatchObject({state: 'pending', attempts: 1, lease_until: expect.any(String)});
  expect(await job(second)).toMatchObject({state: 'sent', attempts: 1, lease_until: null});
  expect(await job(third)).toMatchObject({state: 'pending', attempts: 0, lease_until: null});
  await drainCardNotifications(env, send, now + 5 * 60_000);
  expect(await job(first)).toMatchObject({state: 'sent', attempts: 2});
  expect(await job(third)).toMatchObject({state: 'sent', attempts: 1});
  expect(provider).toHaveBeenCalledTimes(3);
});
