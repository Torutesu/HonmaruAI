// Synthetic SQLite benchmark. Pass a separate checkout of the baseline.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

const baseline=process.argv[2];
if(!baseline)throw new Error('Pass the path to the baseline checkout.');
const candidate=fileURLToPath(new URL('../../',import.meta.url));
const at='2026-01-01T00:00:00.000Z';
const updated=index=>new Date(Date.parse(at)+Math.floor(index/3)*1000).toISOString();
const fileId=index=>'00000000-0000-4000-8000-'+String(index).padStart(12,'0');
const median=samples=>samples.toSorted((a,b)=>a-b)[samples.length>>1];
const ms=value=>value.toFixed(2);
const cpuSince=start=>{
 const {user,system}=process.cpuUsage(start);
 return (user+system)/1000;
};

async function load(repo) {
 const read=file=>readFileSync(resolve(repo,'worker',file),'utf8');
 const schema=read('schema.sql');
 const migrations=read('migrations.sql').split('\n').filter(line=>/^(ALTER TABLE|CREATE |INSERT OR IGNORE INTO|DROP TABLE|UPDATE )/.test(line));
 const {handleFileReads}=await import(pathToFileURL(resolve(repo,'worker/src/harness/fileReadRoutes.js')));
 const {appendFileVersion}=await import(pathToFileURL(resolve(repo,'worker/src/harness/fileVersionLedger.js')));
 return {schema,migrations,handleFileReads,appendFileVersion};
}

function fixture({schema,migrations},count,analyze) {
 const db=new DatabaseSync(':memory:');
 db.exec(schema);
 for(const sql of migrations){
  try{db.exec(sql)}catch(error){if(!/duplicate column name/i.test(error.message))throw error}
 }
 db.exec(`INSERT INTO orgs (id,name,created_at) VALUES ('org','Synthetic','${at}'),('other','Other','${at}');
  INSERT INTO users (github_id,login,created_at) VALUES ('1','reader','${at}'),('2','outsider','${at}');
  INSERT INTO memberships (org_id,user_github_id,role,created_at) VALUES ('org','1','member','${at}'),('other','2','member','${at}');
  INSERT INTO conversation_members (org_id,channel,login,added_at) VALUES ('org','g:room','reader','${at}');`);
 const reserve=db.prepare("INSERT INTO hx_workspace_files (org_id,id,scope,path,created_by,created_login,created_at,updated_at) VALUES (?,?,?,?,'1','reader',?,?)");
 const addVersion=db.prepare(`INSERT INTO hx_workspace_file_versions
  (org_id,file_id,version,operation_id,kind,object_key,content_hash,content_type,size,created_by,created_login,created_at)
  VALUES (?,?,?,?,?,?,?,?,?,'1','reader',?)`);
 const advance=db.prepare('UPDATE hx_workspace_files SET current_version=?,updated_at=? WHERE org_id=? AND id=?');
 function commit(org,id,date,kind='content',version=1){
  const content=kind==='content'?['fixture/'+id,'0'.repeat(64),'application/pdf',1024]:[null,null,null,null];
  addVersion.run(org,id,version,id+'-'+version,kind,...content,date);
  advance.run(version,date,org,id);
 }
 const start=process.cpuUsage();
 db.exec('BEGIN');
 for(let i=0;i<count;i++){
  const id=fileId(i),date=updated(i);
  reserve.run('org',id,i%7===0?'g:hidden':'workspace','bulk/'+id+'.pdf',at,date);
  commit('org',id,date);
 }
 db.exec('COMMIT');
 const createCpu=cpuSince(start);
 const editCount=Math.min(count,10000), editStart=process.cpuUsage();
 db.exec('BEGIN');
 for(let i=0;i<editCount;i++)commit('org',fileId(i),updated(count+i),'content',2);
 db.exec('COMMIT');
 const editCpu=cpuSince(editStart);
 for(const [org,id,scope,path,kind] of [
  ['org','room-file','g:room','例/🗂.pdf','content'],
  ['org','hidden','g:hidden','hidden.pdf','content'],
  ['org','deleted','workspace','deleted.pdf','deleted'],
  ['org','purged','workspace','purged.pdf','content'],
  ['other','room-file','g:room','another-tenant.pdf','content'],
 ]){
  const date=['deleted','purged'].includes(id)?updated(count+editCount+3):at;
  reserve.run(org,id,scope,path,at,date);
  commit(org,id,date,kind);
 }
 reserve.run('org','draft','workspace','draft.pdf',at,updated(count+editCount+1));
 db.prepare("INSERT INTO hx_workspace_file_purges (org_id,file_id,version,created_at,reason,created_by) VALUES ('org','purged',1,?,'fixture','1')").run(at);
 const bytes=db.prepare('PRAGMA page_count').get().page_count*db.prepare('PRAGMA page_size').get().page_size;
 if(analyze)db.exec('ANALYZE');
 return {db,createCpu,editCpu,bytes};
}

function sqliteBinding(db,onPrepare=()=>{}) {
 return {
  prepare(sql){
   onPrepare();
   const statement=db.prepare(sql);
   // D1 binds unused numbered slots when a statement skips a number.
   statement.setAllowUnknownNamedParameters(true);
   return {bind(...values){
    const args=Object.fromEntries(values.map((value,index)=>[String(index+1),value]));
    return {
     all:()=>({results:statement.all(args)}),
     run:()=>({meta:{changes:statement.run(args).changes}}),
    };
   }};
  },
  batch(statements){
   db.exec('BEGIN');
   try{
    const results=statements.map(statement=>statement.run());
    db.exec('COMMIT');
    return results;
   }catch(error){
    db.exec('ROLLBACK');
    throw error;
   }
  },
 };
}

async function readPage({handleFileReads},db,params,userId='1') {
 const url=new URL('https://synthetic.invalid/hx/files?order=recent&'+params);
 let queries=0;
 const DB=sqliteBinding(db,()=>{queries++});
 const response=await handleFileReads(new Request(url),{DB},url,{orgId:'org',userId});
 assert.equal(response.status,200);
 assert.equal(queries,1);
 return response.json();
}

async function measureSingleEdits(revisions,databases,count) {
 const bindings=databases.map(db=>sqliteBinding(db));
 const staging=databases.map(db=>db.prepare(`INSERT INTO hx_workspace_file_uploads
  (org_id,id,file_id,object_key,created_by,expected_version,created_at,expires_at,status)
  VALUES ('org',?,?,?,'1',?,?,?,'uploading')`));
 const samples=[[],[]];
 const workspaceGroups=Math.floor(count/7);
 const rounds=Math.min(54,workspaceGroups);
 for(let sample=0;sample<rounds;sample++){
  const index=7*Math.floor(sample*workspaceGroups/rounds)+1;
  const id=fileId(index);
  const expectedVersion=index<10000?2:1;
  const stageId='stage-'+id;
  const objectKey='org/org/workspace-files/'+stageId;
  const now=Date.now();
  for(const side of [sample%2,1-sample%2]){
   staging[side].run(stageId,id,objectKey,expectedVersion,now,now+60000);
   const start=process.cpuUsage();
   const result=await revisions[side].appendFileVersion(bindings[side],{
    orgId:'org',fileId:id,createdBy:'1',expectedVersion,stageId,
    objectKey,contentHash:'1'.repeat(64),contentType:'application/pdf',size:2048,
    at:updated(count+10004+sample),
   });
   const elapsed=cpuSince(start);
   assert.deepEqual(result,{saved:true,version:expectedVersion+1});
   if(sample>=3)samples[side].push(elapsed);
  }
 }
 return samples.map(values=>median(values).toFixed(3));
}

const before=await load(baseline), after=await load(candidate);
const versionDb=new DatabaseSync(':memory:');
console.log('Node',process.version,'SQLite',versionDb.prepare('SELECT sqlite_version() AS v').get().v);
versionDb.close();
for(const count of [120,50000]){
 for(const analyze of [false,true]){
  const old=fixture(before,count,analyze), next=fixture(after,count,analyze);
  console.log(`\n${count} files, ${analyze?'ANALYZE':'no stats'}`);
  console.log('create CPU ms:',ms(old.createCpu),ms(next.createCpu),'edit CPU ms:',ms(old.editCpu),ms(next.editCpu),'DB bytes:',old.bytes,next.bytes);
  const first=await readPage(before,old.db,'scope=workspace');
  const cursor=encodeURIComponent(JSON.stringify(first.next));
  const middle=count/2;
  const deepDate=updated(middle<10000?count+middle:middle);
  const deep=encodeURIComponent(JSON.stringify({id:fileId(middle),path:'unused.pdf',updatedAt:deepDate}));
  for(const [label,params,user='1'] of [
   ['workspace','scope=workspace'],
   ['next page','scope=workspace&cursor='+cursor],
   ['deep page','scope=workspace&cursor='+deep],
   ['small room','scope=g%3Aroom'],
   ['denied room','scope=g%3Ahidden'],
   ['denied workspace','scope=workspace','2'],
   ['all scopes','scope=all'],
   ['search miss','scope=workspace&query=absent-fixture'],
   ['sparse search','scope=workspace&query='+fileId(count-2)],
   ['include deleted','scope=workspace&includeDeleted=true'],
  ]){
   const expected=await readPage(before,old.db,params,user);
   assert.deepEqual(await readPage(after,next.db,params,user),expected,label);
   if(label==='small room')assert.deepEqual(expected.files.map(file=>file.path),['例/🗂.pdf']);
   if(label.startsWith('denied')||label==='search miss')assert.deepEqual(expected.files,[]);
   if(label==='sparse search')assert.deepEqual(expected.files.map(file=>file.id),[fileId(count-2)]);
   if(label==='include deleted')assert.equal(expected.files[0].deleted,true);
   assert.ok(expected.files.every(file=>file.id!=='draft'&&file.id!=='purged'));
   const timings=[[],[]];
   for(let i=0;i<7;i++){
    for(const index of [i%2,1-i%2]){
     const start=process.cpuUsage();
     await readPage(index===0?before:after,index===0?old.db:next.db,params,user);
     timings[index].push(cpuSince(start));
    }
   }
   console.log(label,'CPU ms:',...timings.map(samples=>ms(median(samples))));
  }
  console.log('single ledger edit CPU ms:',...await measureSingleEdits([before,after],[old.db,next.db],count));
  old.db.close();
  next.db.close();
 }
}
