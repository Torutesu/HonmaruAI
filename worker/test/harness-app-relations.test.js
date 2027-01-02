import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import schemaSql from '../schema.sql?raw';
import worker from '../src/index.js';
import { createSession, upsertMembership, upsertUser } from '../src/db.js';

const orgId='personal:relations';let owner,app;
const headers=token=>({'content-type':'application/json','x-session-token':token});
const call=(path,token,body,method)=>worker.fetch(new Request(`https://example.com${path}${body?'':`${path.includes('?')?'&':'?'}orgId=${orgId}`}`,{
  method:method||(body?'POST':'GET'),headers:headers(token),...(body?{body:JSON.stringify({orgId,...body})}:{})
}),{...env});
const dbCall=(body)=>call(`/apps/${app.id}/database`,owner,body);
async function installRelations(){
  const migration=await dbCall({action:'migrate',id:'relations_v1',version:0,operations:[
    {op:'create_entity',entity:'customers',name:'Customers',columns:[{name:'Name',type:'text'}]},
    {op:'add_columns',entity:'primary',columns:[{name:'Customer',type:'relation',targetEntity:'customers'},{name:'Watchers',type:'relation',targetEntity:'customers',multiple:true}]},
  ]});
  expect(migration.status).toBe(200);
  const database=await (await call(`/apps/${app.id}/database`,owner)).json();
  return database.entities.find(entity=>entity.key==='customers');
}
async function deleteRow(tableId,row){return call(`/tables/${tableId}/rows/${row.id}?orgId=${orgId}&expectedUpdatedAt=${encodeURIComponent(row.updatedAt)}`,owner,undefined,'DELETE')}

beforeEach(async()=>{
  await env.DB.exec(schemaSql.replace(/\n/g,' '));
  await upsertUser(env.DB,{githubId:'8101',login:'relation-owner',name:'Relation Owner'});
  await upsertMembership(env.DB,orgId,'8101','admin');
  owner=await createSession(env.DB,'8101','gho_relation_owner');
  app=(await (await call('/apps',owner,{name:'Relation app',columns:[{name:'Task',type:'text'}]})).json()).app;
});

test('label projection preserves row identity, raw values and paging after table checks', async () => {
  const entity = await installRelations();
  const path = `/tables/${entity.table.id}`;
  const projection = '&projection=relation-labels&labelColumn=name';
  const labelValues = [null, '', false, 0, ['ref-a', 'ref-b'], { text: 'Historical label' }, undefined];
  for (const label of labelValues) {
    const { row } = await (await call(path + '/rows', owner, { values: { name: 'Seed' } })).json();
    // Historical records may retain values written under a different schema.
    await env.DB.prepare('UPDATE hx_rows SET data=?1 WHERE id=?2 AND org_id=?3')
      .bind(JSON.stringify({ name: label, notes: 'Extra record data' }), row.id, orgId).run();
  }
  const read = async (query, token = owner) => {
    const response = await call(path + '?' + query, token);
    return { status: response.status, body: await response.json() };
  };
  const full = await read('limit=20&q=extra');
  const slim = await read('limit=20&q=extra' + projection);
  const { rows, ...page } = full.body;
  expect(rows).toHaveLength(labelValues.length);
  expect(slim).toEqual({
    status: 200,
    body: { ...page, labelRows: rows.map(({ values, ...row }) => ({
      ...row, values: Object.hasOwn(values, 'name') ? { name: values.name } : {},
    })) },
  });
  expect(await read('limit=20&q=extra&projection=relation-labels&labelColumn=old_name')).toEqual(full);
  expect(await read('limit=20&q=extra&projection=unknown')).toEqual(full);
  const partial = await read('limit=2&offset=1' + projection);
  expect(partial.body).toMatchObject({ total: labelValues.length, offset: 1, limit: 2, nextOffset: 3, labelRows: slim.body.labelRows.slice(1, 3) });
  expect(await read('limit=0' + projection)).toEqual(await read('limit=0'));

  await upsertUser(env.DB, { githubId: '8104', login: 'outsider', name: 'Outsider' });
  const outsider = await createSession(env.DB, '8104', 'gho_relation_outsider');
  const denied = await read('limit=20', outsider);
  expect(denied.status).toBeGreaterThanOrEqual(400);
  expect(await read('limit=20' + projection, outsider)).toEqual(denied);

  await privateLink(entity.table.id);
  const hidden = await read('limit=20');
  expect(hidden.status).toBe(404);
  expect(await read('limit=20' + projection)).toEqual(hidden);
});

test('app relations require valid same-app targets and protect linked records from deletion',async()=>{
  const invalid=await dbCall({action:'migrate',id:'invalid_relation',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'Broken',type:'relation',targetEntity:'missing'}]}]});
  expect(invalid.status).toBe(400);
  const customerEntity=await installRelations();
  const customer=(await (await call(`/tables/${customerEntity.table.id}/rows`,owner,{values:{name:'Acme'}})).json()).row;
  const foreignApp=(await (await call('/apps',owner,{name:'Other app',columns:[{name:'Name',type:'text'}]})).json()).app;
  const foreign=(await (await call(`/tables/${foreignApp.tableId}/rows`,owner,{values:{name:'Outside'}})).json()).row;
  expect((await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'Bad',customer:'row_missing'}})).status).toBe(400);
  expect((await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'Bad',customer:foreign.id}})).status).toBe(400);
  expect((await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'Bad multi',watchers:'not-an-array'},validation:'strict'})).status).toBe(400);

  const row=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'Linked',customer:customer.id,watchers:[customer.id]}})).json()).row;
  expect(row.values).toMatchObject({customer:customer.id,watchers:[customer.id]});
  expect((await deleteRow(customerEntity.table.id,customer)).status).toBe(409);
  const unlinked=(await (await call(`/tables/${app.tableId}/rows/${row.id}`,owner,{values:{customer:null,watchers:[]},expectedUpdatedAt:row.updatedAt},'PATCH')).json()).row;
  expect(unlinked.values).toMatchObject({customer:null,watchers:[]});
  expect((await deleteRow(customerEntity.table.id,customer)).status).toBe(200);

  const raceTarget=(await (await call(`/tables/${customerEntity.table.id}/rows`,owner,{values:{name:'Concurrent'}})).json()).row;
  const {deleteRow:deleteRecord}=await import('../src/harness/tables.js');
  const racingDb={prepare(sql){const statement=env.DB.prepare(sql);if(!sql.startsWith('DELETE FROM hx_rows'))return statement;return {bind(...values){const bound=statement.bind(...values);return {first:async()=>{await env.DB.prepare('INSERT INTO hx_rows (id,table_id,org_id,data,position,created_by,updated_by,created_at,updated_at) VALUES (?1,?2,?3,?4,0,?5,?5,?6,?6)').bind('row_race',app.tableId,orgId,JSON.stringify({customer:raceTarget.id}),'8101',new Date().toISOString()).run();return bound.first()}}}}}};
  expect((await deleteRecord(racingDb,orgId,customerEntity.table.id,raceTarget.id,raceTarget.updatedAt)).status).toBe(409);
  await env.DB.prepare('DELETE FROM hx_rows WHERE org_id=?1 AND id=?2').bind(orgId,'row_race').run();
  expect((await deleteRecord(env.DB,orgId,customerEntity.table.id,raceTarget.id,raceTarget.updatedAt)).deleted).toBe(true);
});

test('populated conversion rollback restores only unchanged converted fields and protects history from viewers',async()=>{
  const { createSession:session }=await import('../src/db.js');
  for (const [id,login] of [['8102','rollback-editor'],['8103','rollback-viewer']]) {
    await upsertUser(env.DB,{githubId:id,login,name:login});
    await upsertMembership(env.DB,orgId,id,'member');
  }
  const editor=await session(env.DB,'8102','gho_rollback_editor'), viewer=await session(env.DB,'8103','gho_rollback_viewer');
  expect((await call(`/apps/${app.id}/access`,owner,{visibility:'workspace',version:0,people:[{userId:'8102',permission:'edit'},{userId:'8103',permission:'view'}]},'PUT')).status).toBe(200);
  expect((await dbCall({action:'migrate',id:'add_rollback_notes',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'Notes',type:'text'}]}]})).status).toBe(200);
  const row=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'0',notes:'keep me'}})).json()).row;
  const before=(await (await call(`/apps/${app.id}/database`,owner)).json()).entities[0].table.columns.find(column=>column.name==='Task');
  const convert={op:'convert_column',entity:'primary',column:before.id,type:'number'};
  const preview=await dbCall({action:'preview',id:'convert_zero_v1',version:1,operations:[convert]});
  const previewBody=await preview.json();expect(preview.status).toBe(200);expect(previewBody.canApply).toBe(true);
  expect((await dbCall({action:'migrate',id:'convert_zero_v1',version:1,operations:[convert],previewChecksum:previewBody.previewChecksum})).status).toBe(200);
  const ownerHistory=(await (await call(`/apps/${app.id}/database`,owner)).json()).migrations[0];
  expect(ownerHistory.inverseOperations[0]).toMatchObject({op:'restore_converted_column'});
  const viewerHistory=(await (await call(`/apps/${app.id}/database`,viewer)).json()).migrations[0];
  expect(viewerHistory.inverseOperations).toBeNull();
  const editorHistory=(await (await call(`/apps/${app.id}/database`,editor)).json()).migrations[0];
  expect(editorHistory.inverseOperations).toEqual(ownerHistory.inverseOperations);

  const afterConvert=await env.DB.prepare('SELECT updated_at FROM hx_rows WHERE org_id=?1 AND id=?2').bind(orgId,row.id).first();
  const unrelated=await call(`/tables/${app.tableId}/rows/${row.id}`,owner,{values:{task:0,notes:'keep me'},expectedUpdatedAt:afterConvert.updated_at},'PATCH');
  expect(unrelated.status).toBe(200);
  const inverse=ownerHistory.inverseOperations;
  const rollbackPreview=await dbCall({action:'preview',id:'rollback_convert_zero',version:2,operations:inverse});
  const rollbackBody=await rollbackPreview.json();expect(rollbackBody.canApply).toBe(true);
  const applied=await dbCall({action:'migrate',id:'rollback_convert_zero',version:2,operations:inverse,previewChecksum:rollbackBody.previewChecksum});
  expect(applied.status).toBe(200);
  const restored=JSON.parse((await env.DB.prepare('SELECT data FROM hx_rows WHERE org_id=?1 AND id=?2').bind(orgId,row.id).first()).data);
  expect(restored).toMatchObject({task:'0',notes:'keep me'});
});

test('populated conversions on one entity expose a safe per-column inverse',async()=>{
  const add=await dbCall({action:'migrate',id:'add_second_convert_column',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'Count',type:'text'}]}]});
  expect(add.status).toBe(200);
  const row=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'12',count:'3'}})).json()).row;
  const columns=(await (await call(`/apps/${app.id}/database`,owner)).json()).entities[0].table.columns;
  const operations=columns.map(column=>({op:'convert_column',entity:'primary',column:column.id,type:'number'}));
  const preview=await dbCall({action:'preview',id:'multiple_convert_columns',version:1,operations});
  const previewBody=await preview.json();expect(previewBody.canApply).toBe(true);
  const applied=await dbCall({action:'migrate',id:'multiple_convert_columns',version:1,operations,previewChecksum:previewBody.previewChecksum});
  expect(applied.status).toBe(200);
  const history=(await (await call(`/apps/${app.id}/database`,owner)).json()).migrations[0];
  expect(history.inverseOperations).toHaveLength(2);
  expect(history.rollbackUnavailableReason).toBeNull();
  const rollbackPreview=await dbCall({action:'preview',id:'rollback_multiple_convert_columns',version:2,operations:history.inverseOperations});
  const rollbackBody=await rollbackPreview.json();expect(rollbackBody.canApply).toBe(true);
  expect((await dbCall({action:'migrate',id:'rollback_multiple_convert_columns',version:2,operations:history.inverseOperations,previewChecksum:rollbackBody.previewChecksum})).status).toBe(200);
  const restored=JSON.parse((await env.DB.prepare('SELECT data FROM hx_rows WHERE org_id=?1 AND id=?2').bind(orgId,row.id).first()).data);
  expect(restored).toMatchObject({task:'12',count:'3'});
  expect(row.id).toBeTruthy();
});

test('false checkbox values survive rollback and changed converted values block it',async()=>{
  expect((await dbCall({action:'migrate',id:'add_done_checkbox',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'Done',type:'checkbox'}]}]})).status).toBe(200);
  const row=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'still here',done:false}})).json()).row;
  const column=(await (await call(`/apps/${app.id}/database`,owner)).json()).entities[0].table.columns.find(item=>item.name==='Done');
  const operation={op:'convert_column',entity:'primary',column:column.id,type:'text'};
  const preview=await dbCall({action:'preview',id:'convert_false_checkbox',version:1,operations:[operation]});
  const previewBody=await preview.json();expect(previewBody.canApply).toBe(true);
  expect((await dbCall({action:'migrate',id:'convert_false_checkbox',version:1,operations:[operation],previewChecksum:previewBody.previewChecksum})).status).toBe(200);
  const inverse=(await (await call(`/apps/${app.id}/database`,owner)).json()).migrations[0].inverseOperations;
  expect(inverse[0].rows.find(item=>item.id===row.id).restore).toEqual({present:true,value:false});
  const stored=await env.DB.prepare('SELECT data FROM hx_rows WHERE org_id=?1 AND id=?2').bind(orgId,row.id).first();
  const changed=JSON.parse(stored.data);changed[column.id]='manually edited';
  await env.DB.prepare('UPDATE hx_rows SET data=?1 WHERE org_id=?2 AND id=?3').bind(JSON.stringify(changed),orgId,row.id).run();
  const rollback=await dbCall({action:'preview',id:'rollback_false_checkbox',version:2,operations:inverse});
  const rollbackBody=await rollback.json();expect(rollbackBody.canApply).toBe(false);expect(rollbackBody.blockerCount).toBeGreaterThan(0);
  expect((await dbCall({action:'migrate',id:'rollback_false_checkbox',version:2,operations:inverse,previewChecksum:rollbackBody.previewChecksum})).status).toBe(409);
});

test('select and relation conversions retain bounded, type-safe rollback state',async()=>{
  const created=await dbCall({action:'migrate',id:'create_conversion_targets',version:0,operations:[
    {op:'create_entity',entity:'people',name:'People',columns:[{name:'Name',type:'text'}]},
    {op:'add_columns',entity:'primary',columns:[{name:'Person name',type:'text'}]},
  ]});expect(created.status).toBe(200);
  const database=(await (await call(`/apps/${app.id}/database`,owner)).json());
  const people=database.entities.find(entity=>entity.key==='people'), personName=database.entities[0].table.columns.find(column=>column.name==='Person name');
  await call(`/tables/${people.table.id}/rows`,owner,{values:{name:'Alex'}});
  const source=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'Open',person_name:'Alex'}})).json()).row;
  const task=database.entities[0].table.columns.find(column=>column.name==='Task');
  const selectOp={op:'convert_column',entity:'primary',column:task.id,type:'select',options:['Open']};
  let preview=await dbCall({action:'preview',id:'convert_to_select',version:1,operations:[selectOp]});let previewBody=await preview.json();
  expect(previewBody.canApply).toBe(true);
  expect((await dbCall({action:'migrate',id:'convert_to_select',version:1,operations:[selectOp],previewChecksum:previewBody.previewChecksum})).status).toBe(200);
  let history=(await (await call(`/apps/${app.id}/database`,owner)).json()).migrations[0];
  expect(history.inverseOperations[0].rows.find(item=>item.id===source.id).restore).toEqual({present:true,value:'Open'});
  const relationOp={op:'convert_column',entity:'primary',column:personName.id,type:'relation',targetEntity:'people',multiple:false,matchBy:people.table.columns[0].id};
  preview=await dbCall({action:'preview',id:'convert_to_relation',version:2,operations:[relationOp]});previewBody=await preview.json();
  expect(previewBody.canApply).toBe(true);
  expect((await dbCall({action:'migrate',id:'convert_to_relation',version:2,operations:[relationOp],previewChecksum:previewBody.previewChecksum})).status).toBe(200);
  history=(await (await call(`/apps/${app.id}/database`,owner)).json()).migrations[0];
  expect(history.inverseOperations[0].rows.find(item=>item.id===source.id).restore).toEqual({present:true,value:'Alex'});
  const rollback=await dbCall({action:'preview',id:'rollback_relation',version:3,operations:history.inverseOperations});
  const rollbackBody=await rollback.json();expect(rollbackBody.canApply).toBe(true);
  expect((await dbCall({action:'migrate',id:'rollback_relation',version:3,operations:history.inverseOperations,previewChecksum:rollbackBody.previewChecksum})).status).toBe(200);
  const restored=JSON.parse((await env.DB.prepare('SELECT data FROM hx_rows WHERE org_id=?1 AND id=?2').bind(orgId,source.id).first()).data);
  expect(restored.person_name).toBe('Alex');
});

test('rollback preview cannot apply after any row changes',async()=>{
  await dbCall({action:'migrate',id:'add_rollback_notes_cas',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'Notes',type:'text'}]}]});
  const row=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'5',notes:'before'}})).json()).row;
  const task=(await (await call(`/apps/${app.id}/database`,owner)).json()).entities[0].table.columns.find(column=>column.name==='Task');
  const operation={op:'convert_column',entity:'primary',column:task.id,type:'number'};
  let preview=await dbCall({action:'preview',id:'convert_for_rollback_cas',version:1,operations:[operation]});let body=await preview.json();
  expect((await dbCall({action:'migrate',id:'convert_for_rollback_cas',version:1,operations:[operation],previewChecksum:body.previewChecksum})).status).toBe(200);
  const inverse=(await (await call(`/apps/${app.id}/database`,owner)).json()).migrations[0].inverseOperations;
  preview=await dbCall({action:'preview',id:'rollback_with_row_cas',version:2,operations:inverse});body=await preview.json();expect(body.canApply).toBe(true);
  const changed=JSON.parse((await env.DB.prepare('SELECT data FROM hx_rows WHERE org_id=?1 AND id=?2').bind(orgId,row.id).first()).data);changed.notes='concurrent edit';
  await env.DB.prepare('UPDATE hx_rows SET data=?1 WHERE org_id=?2 AND id=?3').bind(JSON.stringify(changed),orgId,row.id).run();
  const applied=await dbCall({action:'migrate',id:'rollback_with_row_cas',version:2,operations:inverse,previewChecksum:body.previewChecksum});
  expect(applied.status).toBe(409);
});

test('oversized rollback plans and tampered journal payloads fail closed',async()=>{
  const tooLarge=[{op:'restore_converted_column',entity:'primary',column:'task',expectedColumn:{id:'task',name:'Task',type:'text'},restoreColumn:{id:'task',name:'Task',type:'text'},rows:[{id:'row',expected:{present:true,value:'x'.repeat(500_100)},restore:{present:false}}]}];
  expect((await dbCall({action:'preview',id:'oversized_restore',version:0,operations:tooLarge})).status).toBe(413);
  const row=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'12'}})).json()).row;
  const task=(await (await call(`/apps/${app.id}/database`,owner)).json()).entities[0].table.columns[0];
  const operation={op:'convert_column',entity:'primary',column:task.id,type:'number'};
  const preview=await dbCall({action:'preview',id:'tamper_journal_source',version:0,operations:[operation]});const body=await preview.json();
  expect((await dbCall({action:'migrate',id:'tamper_journal_source',version:0,operations:[operation],previewChecksum:body.previewChecksum})).status).toBe(200);
  await env.DB.prepare("UPDATE hx_app_migrations SET plan=plan||' ' WHERE org_id=?1 AND app_id=?2 AND migration_id=?3").bind(orgId,app.id,'tamper_journal_source').run();
  const history=(await (await call(`/apps/${app.id}/database`,owner)).json()).migrations[0];
  expect(history.integrityValid).toBe(false);expect(history.inverseOperations).toBeNull();
  expect((await dbCall({action:'migrate',id:'tamper_journal_source',version:0,operations:[operation],previewChecksum:body.previewChecksum})).status).toBe(409);
  expect(row.id).toBeTruthy();
});

test('a preview can add linked records together and merge rejects an orphaned final state',async()=>{
  const customerEntity=await installRelations();
  let {fork}=await (await dbCall({action:'fork'})).json();
  let changed=await (await dbCall({action:'fork_write',forkId:fork.id,revision:fork.revision,entity:'customers',operation:'create',values:{name:'Draft customer'}})).json();
  const customerId=changed.result.id;fork.revision=changed.revision;
  changed=await (await dbCall({action:'fork_write',forkId:fork.id,revision:fork.revision,entity:'primary',operation:'create',values:{task:'Draft task',customer:customerId,watchers:[customerId]}})).json();
  fork.revision=changed.revision;
  let review=await (await dbCall({action:'merge_preview',forkId:fork.id,revision:fork.revision})).json();
  expect(review.changes.map(change=>change.operation)).toEqual(['create','create']);
  expect(review.conflicts).toEqual([]);
  expect((await dbCall({action:'merge_apply',forkId:fork.id,revision:fork.revision,checksum:review.checksum})).status).toBe(200);
  const appRows=await (await call(`/tables/${app.tableId}`,owner)).json();
  const customerRows=await (await call(`/tables/${customerEntity.table.id}`,owner)).json();
  expect(appRows.rows[0].values.customer).toBe(customerRows.rows[0].id);

  const fresh=(await (await dbCall({action:'fork'})).json()).fork;
  expect((await dbCall({action:'fork_write',forkId:fresh.id,revision:fresh.revision,entity:'customers',operation:'remove',rowId:customerRows.rows[0].id})).status).toBe(409);
  const broken=fresh.entities.map(entity=>entity.key==='customers'?{...entity,rows:[]}:entity);
  await env.DB.prepare('UPDATE hx_app_forks SET data=?1,revision=revision+1 WHERE org_id=?2 AND app_id=?3 AND created_by=?4 AND id=?5')
    .bind(JSON.stringify(broken),orgId,app.id,'8101',fresh.id).run();
  const rejected=await dbCall({action:'merge_preview',forkId:fresh.id,revision:fresh.revision+1});
  expect(rejected.status).toBe(409);
  expect((await rejected.json()).message).toMatch(/linked|relation/i);
});

async function previewPending(){
  const {fork}=await (await dbCall({action:'fork'})).json();
  const changed=await (await dbCall({action:'fork_write',forkId:fork.id,revision:fork.revision,entity:'primary',operation:'create',values:{task:'Pending'}})).json();
  const req={forkId:fork.id,revision:changed.revision};
  const review=await (await dbCall({action:'merge_preview',...req})).json();
  return {...req,checksum:review.checksum,rowId:changed.result.id};
}
test('merge preview and apply refuse tables linked to an inaccessible private app',async()=>{
  const pending=await previewPending();
  await upsertUser(env.DB,{githubId:'8102',login:'private-owner',name:'Private Owner'});
  await upsertMembership(env.DB,orgId,'8102','member');
  const other=await createSession(env.DB,'8102','gho_private_owner');
  const hidden=(await (await call('/apps',other,{name:'Private app',columns:[{name:'Name',type:'text'}],privateByDefault:true})).json()).app;
  await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(app.tableId,orgId,hidden.id).run();
  expect((await call(`/tables/${app.tableId}`,owner)).status).toBe(404);
  expect((await dbCall({action:'merge_preview',forkId:pending.forkId,revision:pending.revision})).status).toBe(404);
  expect((await dbCall({action:'merge_apply',...pending})).status).toBe(404);
  expect(await env.DB.prepare('SELECT id FROM hx_rows WHERE id=?').bind(pending.rowId).first()).toBeNull();
});
test('merge is fenced when membership is revoked before its transaction',async()=>{
  const pending=await previewPending();
  const {mergeFork}=await import('../src/harness/appMerge.js');
  let injected=false;
  const racingDb=new Proxy(env.DB,{get(target,prop){
    if(prop==='batch')return async statements=>{
      if(!injected){injected=true;await target.prepare("UPDATE memberships SET role='guest' WHERE org_id=?1 AND user_github_id='8101'").bind(orgId).run();}
      return target.batch(statements);
    };
    const value=target[prop];return typeof value==='function'?value.bind(target):value;
  }});
  expect((await mergeFork(racingDb,orgId,app,'8101',pending)).status).toBe(409);
  expect(injected).toBe(true);
  expect(await env.DB.prepare('SELECT id FROM hx_rows WHERE id=?').bind(pending.rowId).first()).toBeNull();
  expect(await env.DB.prepare('SELECT nonce FROM hx_app_fork_merges WHERE fork_id=?').bind(pending.forkId).first()).toBeNull();
});
test('merge is fenced when another private app is linked before its transaction',async()=>{
  const pending=await previewPending();
  await upsertUser(env.DB,{githubId:'8102',login:'private-owner',name:'Private Owner'});
  await upsertMembership(env.DB,orgId,'8102','member');
  const other=await createSession(env.DB,'8102','gho_private_owner');
  const hidden=(await (await call('/apps',other,{name:'Private app',columns:[{name:'Name',type:'text'}],privateByDefault:true})).json()).app;
  const {mergeFork}=await import('../src/harness/appMerge.js');
  let injected=false;
  const racingDb=new Proxy(env.DB,{get(target,prop){
    if(prop==='batch')return async statements=>{
      if(!injected){injected=true;await target.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(app.tableId,orgId,hidden.id).run();}
      return target.batch(statements);
    };
    const value=target[prop];return typeof value==='function'?value.bind(target):value;
  }});
  expect((await mergeFork(racingDb,orgId,app,'8101',pending)).status).toBe(409);
  expect(injected).toBe(true);
  expect(await env.DB.prepare('SELECT id FROM hx_rows WHERE id=?').bind(pending.rowId).first()).toBeNull();
  expect(await env.DB.prepare('SELECT nonce FROM hx_app_fork_merges WHERE fork_id=?').bind(pending.forkId).first()).toBeNull();
});
test('merge preview checks access to secondary entities, including unchanged ones',async()=>{
  const entity=await installRelations();
  const pending=await previewPending();
  await upsertUser(env.DB,{githubId:'8102',login:'private-owner',name:'Private Owner'});
  await upsertMembership(env.DB,orgId,'8102','member');
  const other=await createSession(env.DB,'8102','gho_private_owner');
  const hidden=(await (await call('/apps',other,{name:'Private app',columns:[{name:'Name',type:'text'}],privateByDefault:true})).json()).app;
  await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(entity.table.id,orgId,hidden.id).run();
  expect((await dbCall({action:'merge_preview',forkId:pending.forkId,revision:pending.revision})).status).toBe(404);
  expect((await dbCall({action:'merge_apply',...pending})).status).toBe(404);
});

test.each(['purging','tombstone'])('merge is fenced when workspace becomes %s before its transaction',async state=>{
  const pending=await previewPending();
  const {mergeFork}=await import('../src/harness/appMerge.js');
  let injected=false;
  const racingDb=new Proxy(env.DB,{get(target,prop){
    if(prop==='batch')return async statements=>{
      if(!injected){injected=true;
        if(state==='purging')await target.prepare("INSERT INTO workspace_deletions(org_id,due_at,requested_by,requested_at,purge_started_at) VALUES (?,'2026-01-01','8101','2026-01-01','2026-01-01')").bind(orgId).run();
        else await target.prepare("INSERT INTO workspace_tombstones(org_id,deleted_at,requested_by) VALUES (?,'2026-01-01','8101')").bind(orgId).run();
      }
      return target.batch(statements);
    };
    const value=target[prop];return typeof value==='function'?value.bind(target):value;
  }});
  expect((await mergeFork(racingDb,orgId,app,'8101',pending)).status).toBe(409);
  expect(injected).toBe(true);
  expect(await env.DB.prepare('SELECT id FROM hx_rows WHERE id=?').bind(pending.rowId).first()).toBeNull();
  expect(await env.DB.prepare('SELECT nonce FROM hx_app_fork_merges WHERE fork_id=?').bind(pending.forkId).first()).toBeNull();
});

async function privateLink(tableId) {
  await upsertUser(env.DB,{githubId:'8102',login:'other-owner',name:'Other Owner'});
  await upsertMembership(env.DB,orgId,'8102','member');
  const other=await createSession(env.DB,'8102','gho_relation_other');
  const otherApp=(await (await call('/apps',other,{name:'Private app',columns:[{name:'Secret',type:'text'}]})).json()).app;
  const response=await worker.fetch(new Request(`https://example.com/apps/${otherApp.id}/access`,{method:'PUT',headers:headers(other),body:JSON.stringify({orgId,version:0,visibility:'private'})}),{...env});
  expect(response.status).toBe(200);
  await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(tableId,orgId,otherApp.id).run();
  return otherApp;
}

test('database and preview reject an inaccessible app sharing the production table',async()=>{
  await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'confidential'}});
  const {fork}=await (await dbCall({action:'fork'})).json();
  await privateLink(app.tableId);
  expect((await call(`/tables/${app.tableId}`,owner)).status).toBe(404);
  expect((await call(`/apps/${app.id}/database`,owner)).status).toBe(404);
  expect((await dbCall({action:'fork'})).status).toBe(404);
  expect((await dbCall({action:'fork_write',forkId:fork.id,revision:fork.revision,entity:'primary',operation:'create',values:{task:'blocked'}})).status).toBe(404);
  expect((await dbCall({action:'preview',id:'rename_test',version:0,operations:[{op:'rename_column',entity:'primary',column:'task',name:'New'}]})).status).toBe(404);
});

test('a retained fork cannot expose a formerly linked table after it becomes private',async()=>{
  const customer=await installRelations();
  await call(`/tables/${customer.table.id}/rows`,owner,{values:{name:'retained secret'}});
  const {fork}=await (await dbCall({action:'fork'})).json();
  await env.DB.prepare('DELETE FROM hx_app_entities WHERE org_id=?1 AND app_id=?2 AND entity_key=?3').bind(orgId,app.id,'customers').run();
  await privateLink(customer.table.id);
  expect((await call(`/apps/${app.id}/database`,owner)).status).toBe(404);
  expect((await dbCall({action:'fork_write',forkId:fork.id,revision:fork.revision,entity:'primary',operation:'create',values:{task:'blocked'}})).status).toBe(404);
});

test('fork creation and edits are fenced at the write if sharing changes',async()=>{
  const {forkDatabase,mutateFork}=await import('../src/harness/appDatabase.js');
  const original=(await (await dbCall({action:'fork'})).json()).fork;
  let batches=0;
  const racingCreate={prepare:(...args)=>env.DB.prepare(...args),batch:async statements=>{
    if(++batches===2)await privateLink(app.tableId);
    return env.DB.batch(statements);
  }};
  expect((await forkDatabase(racingCreate,orgId,app,'8101')).status).toBe(409);
  let stored=await env.DB.prepare('SELECT id,revision FROM hx_app_forks WHERE org_id=?1 AND app_id=?2 AND created_by=?3').bind(orgId,app.id,'8101').first();
  expect(stored).toMatchObject({id:original.id,revision:original.revision});
  await env.DB.prepare('DELETE FROM hx_apps WHERE org_id=?1 AND id!=?2').bind(orgId,app.id).run();
  let injected=false;
  const racingWrite={prepare(sql){const statement=env.DB.prepare(sql);if(!sql.startsWith('UPDATE hx_app_forks SET data='))return statement;return {bind(...values){const bound=statement.bind(...values);return {run:async()=>{if(!injected){injected=true;await privateLink(app.tableId)}return bound.run()}}}}}};
  expect((await mutateFork(racingWrite,orgId,app.id,'8101',{forkId:original.id,revision:original.revision,entity:'primary',operation:'create',values:{task:'blocked'}})).status).toBe(409);
  stored=await env.DB.prepare('SELECT id,revision FROM hx_app_forks WHERE org_id=?1 AND app_id=?2 AND created_by=?3').bind(orgId,app.id,'8101').first();
  expect(stored).toMatchObject({id:original.id,revision:original.revision});
});

test('migration cannot commit after another private app links a production table',async()=>{
  const {applyMigration}=await import('../src/harness/appDatabase.js');
  const input={id:'race_migration',version:0,operations:[{op:'rename_column',entity:'primary',column:'task',name:'Changed'}]};
  let injected=false;
  const racing={prepare:(...args)=>env.DB.prepare(...args),batch:async statements=>{
    if(!injected){injected=true;await privateLink(app.tableId)}
    return env.DB.batch(statements);
  }};
  expect((await applyMigration(racing,orgId,app,input,'8101')).status).toBe(409);
  const table=await env.DB.prepare('SELECT columns FROM hx_tables WHERE org_id=?1 AND id=?2').bind(orgId,app.tableId).first();
  expect(JSON.parse(table.columns)[0].name).toBe('Task');
  expect(await env.DB.prepare('SELECT version FROM hx_app_database_state WHERE org_id=?1 AND app_id=?2').bind(orgId,app.id).first()).toBeNull();
});

test('migration preview rechecks its original tables if the app table changes mid-read',async()=>{
  const {previewMigration}=await import('../src/harness/appDatabase.js');
  const replacement=(await (await call('/apps',owner,{name:'Replacement',columns:[{name:'Name',type:'text'}]})).json()).app;
  let injected=false;
  const racing={prepare(sql){const statement=env.DB.prepare(sql);if(!sql.startsWith('SELECT 1 AS ok WHERE'))return statement;return {bind(...values){const bound=statement.bind(...values);return {first:async()=>{if(!injected){injected=true;await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(replacement.tableId,orgId,app.id).run();await privateLink(app.tableId)}return bound.first()}}}}}};
  const input={id:'race_preview',version:0,operations:[{op:'rename_column',entity:'primary',column:'task',name:'Changed'}]};
  expect((await previewMigration(racing,orgId,app,input,'8101')).status).toBe(404);
});

test('fork response is withheld when table access is revoked during audit',async()=>{
  await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'do not disclose'}});
  let injected=false;
  const racing={batch:statements=>env.DB.batch(statements),prepare(sql){
    const statement=env.DB.prepare(sql);
    if(!sql.trimStart().startsWith('INSERT INTO audit_events'))return statement;
    return {bind(...values){const bound=statement.bind(...values);return {run:async()=>{
      if(!injected){injected=true;await privateLink(app.tableId)}
      return bound.run();
    }}}};
  }};
  const req=new Request(`https://example.com/apps/${app.id}/database`,{method:'POST',headers:headers(owner),body:JSON.stringify({orgId,action:'fork'})});
  const response=await worker.fetch(req,{...env,DB:racing});
  expect(injected).toBe(true);
  expect(response.status).toBe(404);
  expect(JSON.stringify(await response.json())).not.toContain('do not disclose');
  expect(await env.DB.prepare('SELECT id FROM hx_app_forks WHERE org_id=?1 AND app_id=?2 AND created_by=?3').bind(orgId,app.id,'8101').first()).toBeTruthy();
});

test.each(['purge','tombstone'])('fork creation refuses workspace %s started before commit',async deletion=>{
  const {forkDatabase}=await import('../src/harness/appDatabase.js');
  let batches=0;
  const racing={prepare:(...args)=>env.DB.prepare(...args),batch:async statements=>{
    if(++batches===2){
      if(deletion==='purge')await env.DB.prepare('INSERT INTO workspace_deletions (org_id,due_at,requested_by,requested_at,purge_started_at) VALUES (?1,?2,?3,?2,?2)').bind(orgId,'2026-01-01','8101').run();
      else await env.DB.prepare('INSERT INTO workspace_tombstones (org_id,deleted_at,requested_by) VALUES (?1,?2,?3)').bind(orgId,'2026-01-01','8101').run();
    }
    return env.DB.batch(statements);
  }};
  expect((await forkDatabase(racing,orgId,app,'8101')).status).toBe(409);
  expect(await env.DB.prepare('SELECT id FROM hx_app_forks WHERE org_id=?1 AND app_id=?2 AND created_by=?3').bind(orgId,app.id,'8101').first()).toBeNull();
});

test('fork edit response rechecks its original table after app table changes during audit',async()=>{
  const row=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'old table secret'}})).json()).row;
  const {fork}=await (await dbCall({action:'fork'})).json();
  const replacement=(await (await call('/apps',owner,{name:'Replacement',columns:[{name:'Name',type:'text'}]})).json()).app;
  let injected=false;
  const racing={batch:statements=>env.DB.batch(statements),prepare(sql){
    const statement=env.DB.prepare(sql);
    if(!sql.trimStart().startsWith('INSERT INTO audit_events'))return statement;
    return {bind(...values){const bound=statement.bind(...values);return {run:async()=>{
      if(!injected){injected=true;await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(replacement.tableId,orgId,app.id).run();await privateLink(app.tableId)}
      return bound.run();
    }}}};
  }};
  const req=new Request(`https://example.com/apps/${app.id}/database`,{method:'POST',headers:headers(owner),body:JSON.stringify({orgId,action:'fork_write',forkId:fork.id,revision:fork.revision,entity:'primary',operation:'update',rowId:row.id,values:{}})});
  const response=await worker.fetch(req,{...env,DB:racing});
  expect(injected).toBe(true);
  expect(response.status).toBe(404);
  expect(JSON.stringify(await response.json())).not.toContain('old table secret');
});

test('fork creation safely rejects a primary table changed before snapshot read',async()=>{
  const {forkDatabase}=await import('../src/harness/appDatabase.js');
  const replacement=(await (await call('/apps',owner,{name:'Replacement',columns:[{name:'Name',type:'text'}]})).json()).app;
  let injected=false;
  const racing={prepare:(...args)=>env.DB.prepare(...args),batch:async statements=>{
    if(!injected){injected=true;await env.DB.prepare('UPDATE hx_apps SET table_id=?1 WHERE org_id=?2 AND id=?3').bind(replacement.tableId,orgId,app.id).run()}
    return env.DB.batch(statements);
  }};
  expect(await forkDatabase(racing,orgId,app,'8101')).toMatchObject({status:409});
  expect(await env.DB.prepare('SELECT id FROM hx_app_forks WHERE org_id=?1 AND app_id=?2 AND created_by=?3').bind(orgId,app.id,'8101').first()).toBeNull();
});

test.each(['insert','update'])('forty mixed relations remain valid for %s and use bounded bindings',async action=>{
 const special='row_日本語_"quoted"_\\slash', now=new Date().toISOString();
 await env.DB.prepare('INSERT INTO hx_rows(id,table_id,org_id,data,position,created_by,updated_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').bind(special,app.tableId,orgId,'{}',1,'8101','8101',now,now).run();
 const columns=Array.from({length:40},(_,i)=>({id:`r${i}`,name:`Link ${i}`,type:'relation',targetEntity:'primary',multiple:i%2===1}));
 await env.DB.prepare('UPDATE hx_tables SET columns=? WHERE org_id=? AND id=?').bind(JSON.stringify(columns),orgId,app.tableId).run();
 const values=Object.fromEntries(columns.map((column,i)=>[column.id,i%2?(i===1?[]:[special,special]):special]));
 const {addRow,updateRow}=await import('../src/harness/tables.js');const bindCounts=[];
 const db=new Proxy(env.DB,{get(t,p){if(p==='prepare')return sql=>{const stmt=t.prepare(sql);if(!sql.startsWith('INSERT INTO hx_rows (id, table_id')&&!sql.startsWith('UPDATE hx_rows SET data = ?1'))return stmt;return {bind(...args){bindCounts.push(args.length);return stmt.bind(...args)}}};const v=t[p];return typeof v==='function'?v.bind(t):v}});
 const result=action==='insert'?await addRow(db,orgId,app.tableId,values,'8101'):await updateRow(db,orgId,app.tableId,special,values,'8101');
 expect(result.error).toBeUndefined();const expected=Object.fromEntries(Object.entries(values).map(([key,value])=>[key,Array.isArray(value)?[...new Set(value)]:value]));expect(result.row.values).toEqual(expected);expect(bindCounts).toEqual([11]);
});

test.each(['insert','update'].flatMap(action=>['single','multiple'].map(kind=>[action,kind])))('relation target deleted after validation blocks %s (%s) without changing the source',async (action,kind)=>{
 const entity=await installRelations();
 const target=(await (await call(`/tables/${entity.table.id}/rows`,owner,{values:{name:'Target'}})).json()).row;
 const source=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'Before'}})).json()).row;
 const {addRow,updateRow}=await import('../src/harness/tables.js');let injected=false;
 const db=new Proxy(env.DB,{get(t,p){if(p==='prepare')return sql=>{const stmt=t.prepare(sql);const match=action==='insert'?sql.startsWith('INSERT INTO hx_rows (id, table_id'):sql.startsWith('UPDATE hx_rows SET data = ?1');if(!match)return stmt;return {bind(...args){const bound=stmt.bind(...args);const method=action==='insert'?'run':'first';return {[method]:async()=>{injected=true;await t.prepare('DELETE FROM hx_rows WHERE org_id=? AND id=?').bind(orgId,target.id).run();return bound[method]()}}}}};const v=t[p];return typeof v==='function'?v.bind(t):v}});
 const values={task:'After',...(kind==='single'?{customer:target.id}:{watchers:[target.id]})};
 const result=action==='insert'?await addRow(db,orgId,app.tableId,values,'8101'):await updateRow(db,orgId,app.tableId,source.id,values,'8101',source.updatedAt);
 expect(injected).toBe(true);expect(result.status).toBe(409);const rows=(await env.DB.prepare('SELECT data FROM hx_rows WHERE org_id=? AND table_id=?').bind(orgId,app.tableId).all()).results;expect(rows).toHaveLength(1);expect(JSON.parse(rows[0].data)).toMatchObject({task:'Before'});
});

test.each([false,true])('self references do not block deleting that row (multiple=%s)',async multiple=>{
 const migration=await dbCall({action:'migrate',id:'self_relation',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'Self',type:'relation',targetEntity:'primary',multiple}]}]});expect(migration.status).toBe(200);
 const target=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'Target'}})).json()).row;
 const patched=await call(`/tables/${app.tableId}/rows/${target.id}`,owner,{values:{self:multiple?[target.id]:target.id},expectedUpdatedAt:target.updatedAt},'PATCH');expect(patched.status).toBe(200);const updated=(await patched.json()).row;
 expect((await deleteRow(app.tableId,updated)).status).toBe(200);
});

test.each([false,true])('other rows and cycles still prevent deletion (multiple=%s)',async multiple=>{
 const migration=await dbCall({action:'migrate',id:'self_relation_cycle',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'Self',type:'relation',targetEntity:'primary',multiple}]}]});expect(migration.status).toBe(200);
 const a=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'A'}})).json()).row;
 const b=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'B',self:multiple?[a.id]:a.id}})).json()).row;
 const result=await call(`/tables/${app.tableId}/rows/${a.id}`,owner,{values:{self:multiple?[b.id]:b.id},expectedUpdatedAt:a.updatedAt},'PATCH');expect(result.status).toBe(200);const updated=(await result.json()).row;
 expect((await deleteRow(app.tableId,updated)).status).toBe(409);expect((await deleteRow(app.tableId,b)).status).toBe(409);
});

test('another row added after the self-reference precheck still blocks deletion',async()=>{
 const migration=await dbCall({action:'migrate',id:'self_relation_race',version:0,operations:[{op:'add_columns',entity:'primary',columns:[{name:'Self',type:'relation',targetEntity:'primary'}]}]});expect(migration.status).toBe(200);
 const target=(await (await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'Target'}})).json()).row;
 const patched=await call(`/tables/${app.tableId}/rows/${target.id}`,owner,{values:{self:target.id},expectedUpdatedAt:target.updatedAt},'PATCH');expect(patched.status).toBe(200);const updated=(await patched.json()).row;
 const {deleteRow:deleteRecord}=await import('../src/harness/tables.js');let injected=false;
 const race=new Proxy(env.DB,{get(db,prop){if(prop==='prepare')return sql=>{const stmt=db.prepare(sql);if(!sql.startsWith('DELETE FROM hx_rows WHERE id'))return stmt;return {bind(...args){const bound=stmt.bind(...args);return {first:async()=>{injected=true;await env.DB.prepare('INSERT INTO hx_rows(id,table_id,org_id,data,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').bind('other-row',app.tableId,orgId,JSON.stringify({task:'Other',self:target.id}),'8101','2026','2026').run();return bound.first()}}}}};const value=db[prop];return typeof value==='function'?value.bind(db):value}});
 const result=await deleteRecord(race,orgId,app.tableId,target.id,updated.updatedAt);expect(injected).toBe(true);expect(result.status).toBe(409);expect(await env.DB.prepare('SELECT id FROM hx_rows WHERE id=?').bind(target.id).first()).toBeTruthy();
});

test('relation writes continue in Simple mode and reject targets in another workspace',async()=>{
 const entity=await installRelations();const {setMode,getMode}=await import('../src/harness/mode.js');
 const target=(await (await call(`/tables/${entity.table.id}/rows`,owner,{values:{name:'Target'}})).json()).row;
 const time=new Date().toISOString(),foreign='row_foreign';await env.DB.prepare('INSERT INTO hx_rows(id,table_id,org_id,data,position,created_by,updated_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').bind(foreign,entity.table.id,'personal:foreign','{}',1,'8101','8101',time,time).run();
 await setMode(env.DB,orgId,'simple','8101');expect(await getMode(env.DB,orgId)).toBe('simple');
 expect((await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'Blocked',customer:foreign}})).status).toBe(400);
 const response=await call(`/tables/${app.tableId}/rows`,owner,{values:{task:'Allowed',customer:target.id,watchers:[target.id]}});expect(response.status).toBe(201);
 const row=(await response.json()).row;const edit=await call(`/tables/${app.tableId}/rows/${row.id}`,owner,{values:{customer:null,watchers:[]},expectedUpdatedAt:row.updatedAt},'PATCH');expect(edit.status).toBe(200);
});
