import {fileScopeAuthority} from './fileAuthority.js';
import {workspaceFilePath,FileVersionInputError} from './fileVersionLedger.js';
const valid=value=>typeof value==='string'&&value.length<=1024&&!/[\u0000-\u001f\u007f]/.test(value);
export async function listFileFolders(db,{orgId,userId,scope,directory='',cursor=null,includeDeleted=false,origin=null,createdBy=null,limit=50}){
 if(!valid(scope)||!scope||scope==='all'||!valid(directory)||(cursor!==null&&(!valid(cursor)||!cursor))||!Number.isInteger(limit)||limit<1||limit>100||typeof includeDeleted!=='boolean')throw new FileVersionInputError('Invalid folder search.');
 if(origin!==null&&!['human','agent','unknown'].includes(origin))throw new FileVersionInputError('Invalid file origin filter.');
 if(createdBy!==null&&(!valid(createdBy)||!createdBy))throw new FileVersionInputError('Invalid creator filter.');
 const prefix=directory?workspaceFilePath(directory.replace(/\/$/,''))+'/':'';
 // Replacing the trailing '/' with '0' gives the exclusive binary upper bound.
 const pathFilter=prefix?"f.path>=?4 AND f.path<(substr(?4,1,length(?4)-1)||'0')":'substr(f.path,1,length(?4))=?4';
 const {results}=await db.prepare(`WITH visible AS (
 SELECT substr(f.path,length(?4)+1) AS relative FROM hx_workspace_files f
 JOIN hx_workspace_file_versions v ON v.org_id=f.org_id AND v.file_id=f.id AND v.version=f.current_version
 LEFT JOIN hx_workspace_file_origins o ON o.org_id=f.org_id AND o.file_id=f.id
 WHERE (?8 IS NULL OR COALESCE(o.source,'unknown')=?8) AND (?9 IS NULL OR f.created_by=?9) AND f.org_id=?1 AND f.scope=?3 AND ${pathFilter}
 AND ${fileScopeAuthority('f.org_id','f.scope','?2')}
 AND (?5=1 OR v.kind='content')
 AND NOT EXISTS(SELECT 1 FROM hx_workspace_file_purges p WHERE p.org_id=v.org_id AND p.file_id=v.file_id AND p.version=v.version)
 ), folders AS (SELECT DISTINCT substr(relative,1,instr(relative,'/')-1) AS name FROM visible WHERE instr(relative,'/')>0)
 SELECT name FROM folders WHERE ?6 IS NULL OR name>?6 ORDER BY name LIMIT ?7`).bind(orgId,userId,scope,prefix,includeDeleted?1:0,cursor,limit+1,origin,createdBy).all();
 const rows=results.slice(0,limit);
 return {folders:rows.map(row=>({name:row.name,path:prefix+row.name+'/'})),next:results.length>limit?rows.at(-1).name:null};
}
