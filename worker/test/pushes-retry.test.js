import {env} from 'cloudflare:test';
import {fetchMock} from './helpers/fetch-mock.js';
import {beforeEach, afterEach, expect, test, vi} from 'vitest';
import {sendDuePushes} from '../src/pushes.js';
import {resetProviderToken} from '../src/apns.js';
import {upsertUser,upsertMembership,registerDevice} from '../src/db.js';
const TEST_P8 = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgevZzL1gdAFr88hb2
OF/2NxApJCzGCEDdfSp6VQO30hyhRANCAAQRWz+jn65BtOMvdyHKcvjBeBSDZH2r
1RTwjmYSi9R/zpBnuQ4EiMnCqfMPWiZqB4QdbAd0E7oH50VpuZ1P087G
-----END PRIVATE KEY-----`;


const settings = () => ({...env, APNS_KEY_ID:'ABC1234567', APNS_TEAM_ID:'TEAM123456', APNS_TOPIC:'com.honmaru.ai', APNS_PRIVATE_KEY:TEST_P8, APNS_ENVIRONMENT:'sandbox'});
let now;
beforeEach(async()=>{
 resetProviderToken();fetchMock.activate();now=Date.now();
 for(const login of ['sender','reader']) {
  await upsertUser(env.DB,{githubId:login,login,name:login,avatarUrl:null});
  await upsertMembership(env.DB,'retry-org',login,'member');
 }
 for(const token of ['device-a','device-b']) await registerDevice(env.DB,{deviceToken:token,githubId:'reader',login:'reader',environment:'sandbox'});
 await queue('retry-message', 'reader');
});
afterEach(()=>fetchMock.assertNoPendingInterceptors());
const reply=(token,status)=>fetchMock.get('https://api.sandbox.push.apple.com').intercept({path:`/3/device/${token}`,method:'POST'}).reply(status,{});
test('message retries transient failures and does not resend to accepted devices',async()=>{
 reply('device-a',200);reply('device-b',503);
 expect(await sendDuePushes(settings(),now)).toEqual({sent:1,skipped:0});
 const first=await env.DB.prepare('SELECT * FROM push_queue').first();
 expect(first.sent_at).toBeNull();expect(first.attempts).toBe(1);
 reply('device-b',200);
 expect(await sendDuePushes(settings(),now+61000)).toEqual({sent:1,skipped:0});
 const final=await env.DB.prepare('SELECT * FROM push_queue').first();
 expect(final.sent_at).not.toBeNull();expect(final.attempts).toBe(2);
});
test('membership removal after failure prevents delivery on retry',async()=>{
 reply('device-a',503);reply('device-b',503);
 await sendDuePushes(settings(),now);
 await env.DB.prepare("DELETE FROM memberships WHERE org_id='retry-org' AND user_github_id='reader'").run();
 expect(await sendDuePushes(settings(),now+61000)).toEqual({sent:0,skipped:1});
});

async function queue(id, login, org = 'retry-org') {
 const at = new Date(now - 120000).toISOString();
 await env.DB.prepare("INSERT INTO channel_messages (id,org_id,channel,author_login,body,kind,created_at) VALUES (?1,?2,?3,'sender','Test request','message',?4)")
  .bind(id, org, `dm:${login}|sender`, at).run();
 await env.DB.prepare("INSERT INTO push_queue (org_id,login,message_id,reason,created_at,due_at) VALUES (?1,?2,?3,'direct',?4,?4)")
  .bind(org, login, id, at).run();
}

const state = id => env.DB.prepare('SELECT attempts, due_at, lease_until, sent_at, last_error FROM push_queue WHERE message_id = ?1').bind(id).first();

function respondToMessage(id, token, answer) {
 fetchMock.get('https://api.sandbox.push.apple.com').intercept({
  path: `/3/device/${token}`,
  method: 'POST',
  body: body => JSON.parse(body).messageId === id,
 }).reply(answer);
}

test('a free slot sends unrelated chat work while the next group for the same recipient waits', async () => {
 const slow = Promise.withResolvers();
 const fast = Promise.withResolvers();
 const started = new Set();
 const respond = (id, wait, statusCode = 200) => async () => {
  started.add(id);
  await wait;
  return {statusCode, data: {}};
 };
 respondToMessage('retry-message', 'device-a', respond('retry-message', slow.promise, 503));
 respondToMessage('retry-message', 'device-b', respond('retry-message', null));

 // Main already lets two jobs in the same group run together.
 await queue('same-group', 'reader');
 respondToMessage('same-group', 'device-a', respond('same-group', fast.promise));
 respondToMessage('same-group', 'device-b', respond('same-group', null));
 for (const index of [2, 3, 4, 5]) {
  const login = `reader-${index}`;
  await upsertUser(env.DB, {githubId: login, login, name: login, avatarUrl: null});
  await upsertMembership(env.DB, 'retry-org', login, 'member');
  await registerDevice(env.DB, {deviceToken: login, githubId: login, login, environment: 'sandbox'});
  await queue(login, login);
  respondToMessage(login, login, respond(login, index < 5 ? fast.promise : null));
 }
 for (const login of ['sender', 'reader']) await upsertMembership(env.DB, 'other-org', login, 'member');
 await queue('later-group', 'reader', 'other-org');
 respondToMessage('later-group', 'device-a', respond('later-group', null));
 respondToMessage('later-group', 'device-b', respond('later-group', null));

 const drain = sendDuePushes(settings(), now);
 try {
  await vi.waitFor(() => expect([...started].sort()).toEqual(['reader-2', 'reader-3', 'reader-4', 'retry-message', 'same-group']));
  expect(await state('reader-5')).toMatchObject({attempts: 0, lease_until: null});
  fast.resolve();
  await vi.waitFor(() => expect(started.has('reader-5')).toBe(true));
  expect(await state('later-group')).toMatchObject({attempts: 0, lease_until: null});
  expect(started.has('later-group')).toBe(false);
 } finally {
  fast.resolve();
  slow.resolve();
  await drain;
 }
 expect(await drain).toEqual({sent: 7, skipped: 0});
 expect(await state('retry-message')).toMatchObject({attempts: 1, lease_until: null, sent_at: null, last_error: 'transient delivery failure'});
 expect(await state('later-group')).toMatchObject({attempts: 1, lease_until: null, sent_at: new Date(now).toISOString()});
});

test('an overlapping drain with a stale snapshot cannot spend a deferred retry', async () => {
 const picked = Promise.withResolvers();
 const resume = Promise.withResolvers();
 const DB = {
  prepare(sql) {
   const statement = env.DB.prepare(sql);
   if (!sql.startsWith('SELECT * FROM push_queue')) return statement;
   return {bind: (...args) => ({all: async () => {
    const result = await statement.bind(...args).all();
    picked.resolve();
    await resume.promise;
    return result;
   }})};
  },
 };

 reply('device-a', 200);
 reply('device-b', 503);
 const overlap = sendDuePushes({...settings(), DB}, now);
 try {
  await picked.promise;
  expect(await sendDuePushes(settings(), now)).toEqual({sent: 1, skipped: 0});
 } finally {
  resume.resolve();
  await overlap;
 }
 expect(await overlap).toEqual({sent: 0, skipped: 0});
 expect(await state('retry-message')).toMatchObject({attempts: 1, lease_until: null, sent_at: null, due_at: new Date(now + 60000).toISOString()});
 reply('device-b', 200);
 expect(await sendDuePushes(settings(), now + 60000)).toEqual({sent: 1, skipped: 0});
 expect(await state('retry-message')).toMatchObject({attempts: 2, lease_until: null, sent_at: new Date(now + 60000).toISOString()});
});
