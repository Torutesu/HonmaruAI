import {env} from 'cloudflare:test';
import {expect,test} from 'vitest';
import {upsertMembership,upsertUser} from '../src/db.js';
import {handleFileReads} from '../src/harness/fileReadRoutes.js';
import {appendFileVersion,createFileLedger} from '../src/harness/fileVersionLedger.js';

const orgId='exact-files';
const userId='reader';
const fileId='target';

function readFile(db,id=fileId) {
 const url=new URL(`https://fixture.invalid/hx/files/${encodeURIComponent(id)}`);
 return handleFileReads(new Request(url),{DB:db},url,{orgId,userId});
}

test('exact file metadata seeks by workspace and file ID',async()=>{
 const plan=[];
 const db={
  prepare(sql){
   return {
    bind(...bindings){
     return {
      async all(){
       const {results}=await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...bindings).all();
       plan.push(...results.map(row=>row.detail));
       return env.DB.prepare(sql).bind(...bindings).all();
      }
     };
    }
   };
  }
 };
 expect((await readFile(db)).status).toBe(404);
 expect(plan).toEqual(expect.arrayContaining([
  expect.stringMatching(/^SEARCH f USING .*\(org_id=\? AND id=\?\)/),
 ]));
});

test('exact metadata remains scoped to the workspace and current room members',async()=>{
 const otherOrg='other-files';
 const room='b:private';
 await upsertUser(env.DB,{githubId:userId,login:userId,name:'Reader'});
 await upsertMembership(env.DB,orgId,userId,'member');
 await upsertMembership(env.DB,otherOrg,userId,'member');
 await env.DB.prepare("INSERT INTO businesses(org_id,slug,name,created_at,private) VALUES(?,'private','Private','now',1)").bind(orgId).run();
 await env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?,?,?,'now')").bind(orgId,room,userId).run();

 for(const [workspace,id,scope,path] of [
  [orgId,fileId,room,'zzz-target.txt'],
  [orgId,'first','workspace','aaa-first.txt'],
  [otherOrg,fileId,'workspace','other-target.txt'],
  [otherOrg,'foreign','workspace','foreign.txt'],
 ]){
  const identity={orgId:workspace,fileId:id,createdBy:userId};
  expect(await createFileLedger(env.DB,{...identity,scope,path})).toMatchObject({created:true});
  expect(await appendFileVersion(env.DB,{
   ...identity,expectedVersion:0,objectKey:`org/${workspace}/workspace-files/${id}`,
   contentHash:'a'.repeat(64),contentType:'text/plain',size:5,
  })).toMatchObject({saved:true});
 }

 const response=await readFile(env.DB);
 expect(response.status).toBe(200);
 expect(await response.json()).toMatchObject({file:{id:fileId,path:'zzz-target.txt'}});
 expect((await readFile(env.DB,'foreign')).status).toBe(404);

 const failedDb={prepare(){throw new Error('fixture read failure');}};
 await expect(readFile(failedDb)).rejects.toThrow('fixture read failure');
 expect((await readFile(env.DB)).status).toBe(200);

 await env.DB.prepare('DELETE FROM conversation_members WHERE org_id=? AND channel=? AND login=?').bind(orgId,room,userId).run();
 expect((await readFile(env.DB)).status).toBe(404);
});
