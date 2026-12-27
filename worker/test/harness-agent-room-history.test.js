import {env} from 'cloudflare:test';
import {beforeEach,expect,test} from 'vitest';
import schemaSql from '../schema.sql?raw';
import {upsertUser,upsertMembership,upsertBusiness} from '../src/db.js';
import {setMode} from '../src/harness/mode.js';
import {agentRoomHistoryTools} from '../src/harness/agentRoomHistory.js';
import {agentInstructionsForTools,agentTools} from '../src/agentTools.js';

const orgId='personal:agent-room-history';
const session={github_id:'history-human'};
const agentId='history-agent';
const stamp='2026-11-06T00:00:00.000Z';
const tool=()=>agentRoomHistoryTools(env,{orgId,session,agentId}).search_room_history;
const run=(query,limit=10,before=null)=>tool().run({query,limit,before});

beforeEach(async()=>{
 await env.DB.exec(schemaSql.replace(/\n/g,' '));
 for(const [id,login,role] of [['history-human','history-human','member'],['history-maker','history-maker','member']]){
  await upsertUser(env.DB,{githubId:id,login,name:login});
  await upsertMembership(env.DB,orgId,id,role);
 }
 for(const name of ['Cafe','Private Room','Other Room','Other Private Room']){
  await upsertBusiness(env.DB,orgId,{name,createdBy:'history-maker'});
 }
 await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug IN ('private-room','other-private-room')").bind(orgId).run();
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,'b:private-room','history-human','history-maker',?2)")
  .bind(orgId,stamp).run();
 await env.DB.prepare(`INSERT INTO custom_agents(org_id,id,handle,name,instructions,scope,owner_login,created_at,updated_at)
  VALUES(?1,?2,'historian','Historian','Research earlier room work','team','history-maker',?3,?3)`)
  .bind(orgId,agentId,stamp).run();
 await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES(?1,'b:private-room',?2,'history-maker',?3)")
  .bind(orgId,agentId,stamp).run();
 for(const [id,channel,body,createdAt] of [
  ['hist-public','b:cafe','The violet launch plan is approved.',stamp],
  ['hist-before-install','b:cafe','Violet before Agent installation remains searchable.','2026-10-01T00:00:00.000Z'],
  ['hist-private','b:private-room','Private violet budget is confidential.',stamp],
  ['hist-other','b:other-room','Public unassigned violet message is searchable.',stamp],
  ['hist-other-private','b:other-private-room','Unassigned private violet message must stay hidden.',stamp],
  ['hist-thread-root','b:cafe','A previous thread discussed a launch.',stamp],
 ]){
  await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at) VALUES(?1,?2,?3,'history-human','message',?4,?5)")
   .bind(id,orgId,channel,body,createdAt).run();
 }
 await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at,parent_id) VALUES('hist-thread-reply',?1,'b:cafe','history-human','message','threadtoken: answer from history',?2,'hist-thread-root')")
  .bind(orgId,stamp).run();
 await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at,deleted_at) VALUES('hist-deleted',?1,'b:cafe','history-human','message','violet removedtoken must stay hidden',?2,?2)")
  .bind(orgId,stamp).run();
 await setMode(env.DB,orgId,'harness','history-maker');
});

test('search finds every readable public Room but only assigned and readable private Rooms',async()=>{
 const first=JSON.parse(await run('violet'));
 expect([...new Set(first.messages.map(row=>row.room))].sort()).toEqual(['b:cafe','b:other-room','b:private-room']);
 expect(first.messages.some(row=>row.text.includes('Public unassigned'))).toBe(true);
 expect(first.messages.some(row=>row.text.includes('before Agent installation'))).toBe(true);
 expect(first.messages.some(row=>row.text.includes('removedtoken'))).toBe(false);
 expect(first.messages.some(row=>row.text.includes('Unassigned private'))).toBe(false);
 expect(first.messages.every(row=>row.date&&row.href.startsWith('#/m/'))).toBe(true);
 expect(first.messages.find(row=>row.text.includes('before Agent installation')).date).toBe('2026-10-01T00:00:00.000Z');
 expect(first.nextCursor).toBeNull();
});

test('private Room access requires Agent assignment and current human membership, and profile revocation blocks all search',async()=>{
 await env.DB.prepare("DELETE FROM channel_agents WHERE org_id=?1 AND channel='b:private-room' AND agent_id=?2").bind(orgId,agentId).run();
 expect(await run('confidential')).toContain('No matching messages');
 await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES(?1,'b:private-room',?2,'history-maker',?3)").bind(orgId,agentId,stamp).run();
 await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:private-room' AND login='history-human'").bind(orgId).run();
 expect(await run('confidential')).toContain('No matching messages');
 await env.DB.prepare("INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,updated_at) VALUES(?1,?2,'private','[]',?3)").bind(orgId,agentId,stamp).run();
 expect(await run('violet')).toContain('No currently accessible');
});

test('thread replies are searchable and deleted messages are not',async()=>{
 const found=JSON.parse(await run('threadtoken'));
 expect(found.messages).toHaveLength(1);
 expect(found.messages[0].text).toContain('answer from history');
 expect(await run('removedtoken')).toContain('No matching messages');
});

test('pagination is bounded and continues without repeating same-timestamp messages',async()=>{
 const page1=JSON.parse(await run('violet',2));
 expect(page1.messages).toHaveLength(2);
 expect(page1.nextCursor).toContain('|');
 const page2=JSON.parse(await run('violet',2,page1.nextCursor));
 expect(page2.messages).toHaveLength(2);
 expect(page2.messages.every(row=>!page1.messages.some(first=>first.href===row.href))).toBe(true);
 expect(page2.nextCursor).toBeNull();
 expect(await run('x'.repeat(121))).toContain('1 to 120');
});

test('Simple mode offers the same search in the agent conversation',async()=>{
 await setMode(env.DB,orgId,'simple','history-maker');
 const tools=await agentTools(env,{orgId,session,personal:true,agentId,fileScope:'ag:'+agentId+'|history-human'});
 const found=JSON.parse(await tools.search_room_history.run({query:'violet',limit:10,before:null}));
 expect([...new Set(found.messages.map(row=>row.room))].sort()).toEqual(['b:cafe','b:other-room','b:private-room']);
});

const shared=async(fileScope,historyAgentId=agentId)=>(await agentTools(env,{orgId,session,personal:false,fileScope,historyAgentId})).search_room_history;
const roomsFound=async(search,query='violet')=>{
 const result=await search.run({query,limit:10,before:null});
 return result.startsWith('{')?[...new Set(JSON.parse(result).messages.map(row=>row.room))].sort():result;
};

const interceptAudienceRead=(read)=>({
 prepare(sql){
  const statement=env.DB.prepare(sql);
  if(!sql.includes('SELECT source.value AS channel FROM json_each(?2)'))return statement;
  return {bind(...values){
   const bound=statement.bind(...values);
   return {all:()=>read(bound)};
  }};
 },
});

test('an answer in a public Room quotes only Rooms its whole audience can read',async()=>{
 const search=await shared('b:cafe');
 expect(search).toBeDefined();
 // #private-room invited the Agent and the asker is in it, but all of #cafe reads the answer.
 expect(await roomsFound(search)).toEqual(['b:cafe','b:other-room']);
 const found=JSON.parse(await search.run({query:'before Agent installation',limit:5,before:null}));
 expect(found.messages[0].href).toBe('#/m/hist-before-install/'+encodeURIComponent(orgId));
});

test('an answer in a private Room may quote it and invited private Rooms its members all share',async()=>{
 expect(await roomsFound(await shared('b:private-room'))).toEqual(['b:cafe','b:other-room','b:private-room']);
 // A second member outside the other invited Room keeps that Room out.
 await env.DB.prepare("INSERT INTO channel_agents(org_id,channel,agent_id,added_by,added_at) VALUES(?1,'b:other-private-room',?2,'history-maker',?3)").bind(orgId,agentId,stamp).run();
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,'b:other-private-room','history-human','history-maker',?2)").bind(orgId,stamp).run();
 expect(await roomsFound(await shared('b:private-room'))).toEqual(['b:cafe','b:other-private-room','b:other-room','b:private-room']);
 // Without one answering Agent, no private invite counts.
 expect(await roomsFound(await shared('b:private-room',null))).toEqual(['b:cafe','b:other-room','b:private-room']);
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,'b:private-room','history-maker','history-maker',?2)").bind(orgId,stamp).run();
 expect(await roomsFound(await shared('b:private-room'))).toEqual(['b:cafe','b:other-room','b:private-room']);
 expect(await roomsFound(await shared('b:cafe',null))).toEqual(['b:cafe','b:other-room']);
});

test('a guest reading the answer narrows the sources to the Rooms they were let into',async()=>{
 await upsertUser(env.DB,{githubId:'history-guest',login:'history-guest',name:'Guest'});
 await upsertMembership(env.DB,orgId,'history-guest','guest');
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,'b:cafe','history-guest','history-maker',?2)").bind(orgId,stamp).run();
 expect(await roomsFound(await shared('b:cafe'))).toEqual(['b:cafe']);
 // A public Room the guest is not in is answered as before.
 expect(await roomsFound(await shared('b:other-room'))).toEqual(['b:cafe','b:other-room']);
});

test('public and private sources apply the original role and workspace rules to named readers',async()=>{
 const group='g:0123456789abcdef';
 for(const login of ['history-human','history-maker','history-guest','history-stale','history-deleted']){
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?1,?2,?3,?4)")
   .bind(orgId,group,login,stamp).run();
 }
 for(const login of ['history-guest','history-stale']){
  await upsertUser(env.DB,{githubId:login,login,name:login});
 }
 await env.DB.prepare(`INSERT INTO memberships(org_id,user_github_id,role,created_at)
  VALUES(?1,'history-guest',' GuEsT ',?2),(?1,'history-deleted','guest',?2)`).bind(orgId,stamp).run();
 await env.DB.prepare("UPDATE memberships SET role=?2 WHERE org_id=?1 AND user_github_id='history-maker'")
  .bind(orgId,'\tguest\t').run();
 await upsertMembership(env.DB,'another-workspace','history-stale','guest');
 for(const [workspace,channel] of [[orgId,'b:cafe'],['another-workspace','b:other-room']]){
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?1,?2,'history-guest',?3)")
   .bind(workspace,channel,stamp).run();
 }
 const search=await shared(group);
 expect(await roomsFound(search)).toEqual(['b:cafe']);
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?1,'b:private-room','history-guest',?2)")
  .bind(orgId,stamp).run();
 expect(await roomsFound(search)).toEqual(['b:cafe']);
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?1,'b:private-room','history-maker',?2)")
  .bind(orgId,stamp).run();
 expect(await roomsFound(search)).toEqual(['b:cafe','b:private-room']);
});

test('a missing Room row permits only the current valid legacy Room until deletion',async()=>{
 for(const channel of ['b:virtual-room','b:Invalid-room']){
  await env.DB.prepare(`INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at)
   VALUES(?1,?2,?1,'history-human','message','legacy room marker',?3)`).bind(channel,orgId,stamp).run();
 }
 expect(await roomsFound(await shared('b:cafe'),'legacy room marker')).toBe('No matching messages in accessible Rooms.');
 expect(await roomsFound(await shared('b:Invalid-room'),'legacy room marker')).toBe('No matching messages in accessible Rooms.');
 const search=await shared('b:virtual-room');
 expect(await roomsFound(search,'legacy room marker')).toEqual(['b:virtual-room']);
 await env.DB.prepare("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?1,'b:virtual-room',1,?2)")
  .bind(orgId,stamp).run();
 expect(await roomsFound(search,'legacy room marker')).toBe('No currently accessible Room history is available.');
});

test('a public Room search does bounded audience work before and after reading history',async()=>{
 await env.DB.prepare(`WITH RECURSIVE member(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM member WHERE n<128)
  INSERT INTO users(github_id,login,name,created_at)
  SELECT 'reader-'||n,'reader-'||n,'Reader',?1 FROM member`).bind(stamp).run();
 await env.DB.prepare(`INSERT INTO memberships(org_id,user_github_id,created_at)
  SELECT ?1,github_id,?2 FROM users WHERE github_id GLOB 'reader-*'`).bind(orgId,stamp).run();
 await env.DB.prepare(`WITH RECURSIVE room(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM room WHERE n<12)
  INSERT INTO businesses(org_id,slug,name,created_at)
  SELECT ?1,'public-'||n,'Public Room',?2 FROM room`).bind(orgId,stamp).run();

 const audienceReads=[];
 const DB=interceptAudienceRead(async(bound)=>{
  const result=await bound.all();
  audienceReads.push(result.meta.rows_read);
  return result;
 });
 const search=agentRoomHistoryTools({...env,DB},{orgId,session,agentId,conversation:'b:cafe'}).search_room_history;
 expect(await roomsFound(search)).toEqual(['b:cafe','b:other-room']);
 expect(audienceReads).toHaveLength(2);
 for(const reads of audienceReads)expect(reads).toBeLessThan(1500);
});

test.each([
 [1,'No currently accessible Room history is available.'],
 [2,'Search discarded: Agent or workspace access changed while it was running.'],
])('a failed audience read at check %i withholds history',async(check,expected)=>{
 let audienceReads=0;
 let readsDelivered=0;
 const DB=interceptAudienceRead(async(bound)=>{
  if(++audienceReads===check)throw new Error('Synthetic audience read failure');
  return bound.all();
 });
 const search=agentRoomHistoryTools({...env,DB},{
  orgId,session,agentId,conversation:'b:cafe',onRead:()=>{readsDelivered++;},
 }).search_room_history;
 expect(await roomsFound(search)).toBe(expected);
 expect(audienceReads).toBe(check);
 expect(readsDelivered).toBe(0);
});

test('direct messages and groups are never sources',async()=>{
 await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at) VALUES('hist-dm',?1,'dm:history-human|history-maker','history-human','message','violet secret in a DM',?2)").bind(orgId,stamp).run();
 await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at) VALUES('hist-group',?1,'g:0123456789abcdef','history-human','message','violet secret in a group',?2)").bind(orgId,stamp).run();
 for(const login of ['history-human','history-maker']){
  await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_by,added_at) VALUES(?1,'g:0123456789abcdef',?2,'history-maker',?3)").bind(orgId,login,stamp).run();
 }
 for(const where of ['g:0123456789abcdef','dm:history-human|history-maker']){
  const result=await (await shared(where)).run({query:'violet',limit:10,before:null});
  expect(result).not.toContain('secret in a');
  expect([...new Set(JSON.parse(result).messages.map(row=>row.room))].sort()).toEqual(['b:cafe','b:other-room']);
 }
});

test('the agent is told to search other Rooms and link what it quotes',async()=>{
 const tools=await agentTools(env,{orgId,session,personal:false,fileScope:'b:cafe',historyAgentId:agentId});
 const text=agentInstructionsForTools('Base.',tools);
 expect(text).toContain('search_room_history');
 expect(text).toContain('url');
 expect(agentInstructionsForTools('Base.',{})).toBe('Base.');
});

test('search covers more than 200 Rooms and paginates one globally ordered result set',async()=>{
 for(let index=0;index<205;index++){
  const suffix=String(index).padStart(3,'0');
  const slug='z-room-'+suffix;
  await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,created_by,created_at) VALUES(?1,?2,?3,'history-maker',?4)")
   .bind(orgId,slug,'Z room '+suffix,stamp).run();
  await env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at) VALUES(?1,?2,?3,'history-human','message','widebatch marker',?4)")
   .bind('wide-'+suffix,orgId,'b:'+slug,stamp).run();
 }
 const first=JSON.parse(await run('widebatch',10));
 expect(first.messages.map(row=>row.href.split('/').at(-2))).toEqual(Array.from({length:10},(_,index)=>'wide-'+String(204-index).padStart(3,'0')));
 expect(first.messages[0].room).toBe('b:z-room-204');
 expect(first.nextCursor).toBeTruthy();
 const second=JSON.parse(await run('widebatch',10,first.nextCursor));
 expect(second.messages.map(row=>row.href.split('/').at(-2))).toEqual(Array.from({length:10},(_,index)=>'wide-'+String(194-index).padStart(3,'0')));
 expect(second.messages.every(row=>!first.messages.some(previous=>previous.href===row.href))).toBe(true);
});

test('a Room membership revoked during search discards the whole result page',async()=>{
 let intercepted=false;
 const database={
  prepare(sql){
   const statement=env.DB.prepare(sql);
   if(!sql.includes('SELECT m.id,m.channel,substr(m.body,1,'))return statement;
   return {bind(...values){
    const bound=statement.bind(...values);
    return {all:async()=>{
     const result=await bound.all();
     if(!intercepted){
      intercepted=true;
      await env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='b:private-room' AND login='history-human'").bind(orgId).run();
     }
     return result;
    }};
   }};
  },
 };
 const guardedTool=agentRoomHistoryTools({...env,DB:database},{orgId,session,agentId}).search_room_history;
 const result=await guardedTool.run({query:'confidential',limit:5,before:null});
 expect(intercepted).toBe(true);
 expect(result).toContain('Room access changed');
 expect(result).not.toContain('Private violet budget');
});
