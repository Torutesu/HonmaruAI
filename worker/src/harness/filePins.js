import {fileScopeAuthority} from './fileAuthority.js';
import {listWorkspaceFiles} from './fileList.js';

async function visiblePinnedFile(db,orgId,userId,fileId){
 const result=await listWorkspaceFiles(db,{orgId,userId,scope:null,exactFileId:fileId,limit:1});
 const file=result.files[0];
 return file&&!file.deleted?file:null;
}

// File pins belong to one member. Recheck the current file ACL on every read;
// a stored pin never grants access to a Room or file.
export async function filePins(db,orgId,userId){
 // Drive lookups from the member's pins so the planner cannot start by scanning workspace files.
 const {results=[]}=await db.prepare(`
  SELECT f.id,f.scope,f.path,COALESCE(o.source,'unknown') AS origin,
   CASE WHEN EXISTS(SELECT 1 FROM users author WHERE author.github_id=f.created_by)
    THEN f.created_by ELSE 'deleted-user' END AS created_by,
   f.created_at,f.updated_at,f.current_version,v.content_type,v.size
  FROM hx_file_pins pin
  CROSS JOIN hx_workspace_files f ON f.org_id=pin.org_id AND f.id=pin.file_id
  CROSS JOIN hx_workspace_file_versions v ON v.org_id=f.org_id AND v.file_id=f.id AND v.version=f.current_version
  LEFT JOIN hx_workspace_file_origins o ON o.org_id=f.org_id AND o.file_id=f.id
  WHERE pin.org_id=?1 AND pin.user_id=?2 AND ${fileScopeAuthority('f.org_id','f.scope','?2')}
   AND v.kind='content'
   AND NOT EXISTS(SELECT 1 FROM hx_workspace_file_purges p WHERE p.org_id=v.org_id AND p.file_id=v.file_id AND p.version=v.version)
  ORDER BY pin.created_at,pin.file_id
 `).bind(orgId,String(userId)).all();
 const pins=results.map(row=>({
  id:row.id,scope:row.scope,path:row.path,origin:row.origin,createdBy:row.created_by,
  createdAt:row.created_at,updatedAt:row.updated_at,version:row.current_version,
  deleted:false,contentType:row.content_type,size:row.size,
 }));
 return {pins};
}

export async function setFilePin(db,orgId,userId,fileId,pinned){
 if(typeof fileId!=='string'||!/^([\w-]{1,80}|file-[a-f0-9-]{36})$/i.test(fileId)||typeof pinned!=='boolean')return {error:'Invalid file pin.',status:400};
 if(pinned){
  const file=await visiblePinnedFile(db,orgId,userId,fileId);
  if(!file)return {error:'File is unavailable.',status:404};
  await db.prepare('INSERT OR IGNORE INTO hx_file_pins (org_id,user_id,file_id,created_at) VALUES (?1,?2,?3,?4)').bind(orgId,String(userId),fileId,new Date().toISOString()).run();
 }else{
  await db.prepare('DELETE FROM hx_file_pins WHERE org_id=?1 AND user_id=?2 AND file_id=?3').bind(orgId,String(userId),fileId).run();
 }
 return filePins(db,orgId,userId);
}
