import {env} from 'cloudflare:test';
import {test,expect} from 'vitest';
import migration from '../migrations.sql?raw';
import source from '../workspace-files.sql?raw';

const statements=migration.split('\n').filter(line=>/^CREATE (?:TABLE|(?:UNIQUE )?INDEX|TRIGGER)(?: IF NOT EXISTS)? hx_(workspace_file|file_account)/.test(line));
test('production file migration creates all tables and immutable history on an existing database and is replayable',async()=>{
 for(const table of ['hx_public_file_shares','hx_file_share_requests','hx_file_share_audit'])await env.DB.prepare(`DROP TABLE IF EXISTS ${table}`).run();
 for(const table of ['hx_workspace_file_origins','hx_workspace_file_purges','hx_workspace_file_versions','hx_workspace_file_uploads','hx_workspace_files','hx_file_account_erasures'])await env.DB.prepare(`DROP TABLE ${table}`).run();
 expect(statements).toHaveLength(11);
 for(let attempt=0;attempt<2;attempt++)for(const statement of statements)await env.DB.exec(statement);
 const objects=(await env.DB.prepare("SELECT name,type FROM sqlite_master WHERE name LIKE 'hx_workspace_file%' OR name LIKE 'hx_file_account%' ORDER BY name").all()).results;
 expect(objects.filter(row=>row.type==='table')).toHaveLength(7);
 expect(objects.some(row=>row.name==='hx_workspace_file_version_immutable'&&row.type==='trigger')).toBe(true);
 const normalizeSql=value=>value.replace(/\s+/g,' ').replace(/\s*([(),])\s*/g,'$1').trim();
 const normalized=normalizeSql(source);
 for(const statement of statements){expect(normalized).toContain(normalizeSql(statement))}
 const columns=(await env.DB.prepare('PRAGMA table_info(hx_workspace_files)').all()).results;
 expect(columns.map(row=>row.name)).toEqual(expect.arrayContaining(['created_login','scope','path','current_version']));
});

test('upload recovery index upgrades existing versions and can be replayed',async()=>{
 const index='idx_hx_upload_recovery_object_suffix';
 await env.DB.exec(`DROP INDEX IF EXISTS ${index}`);
 await env.DB.prepare(`INSERT INTO hx_workspace_files
  (org_id,id,scope,path,created_by,created_login,created_at,updated_at,current_version)
  VALUES ('upgrade-org','file','workspace','report.txt','author','author','2026-10-25','2026-10-25',1)`).run();
 const key='org/upgrade-org/workspace-files/11111111-48b4-440a-96fe-0123456789ab';
 await env.DB.prepare(`INSERT INTO hx_workspace_file_versions
  (org_id,file_id,version,operation_id,kind,object_key,content_hash,content_type,size,created_by,created_login,created_at)
  VALUES ('upgrade-org','file',1,'operation','content',?,'fixture','text/plain',4,'author','author','2026-10-25')`).bind(key).run();
 const definition=migration.split('\n').find(line=>line.startsWith(`CREATE INDEX IF NOT EXISTS ${index} `));
 expect(definition).toBeDefined();
 expect(source).toContain(definition);
 for(let attempt=0;attempt<2;attempt++)await env.DB.exec(definition);
 const row=await env.DB.prepare(`SELECT object_key FROM hx_workspace_file_versions INDEXED BY ${index}
  WHERE object_key=? AND substr(object_key,-12)=substr(?,-12) AND org_id='upgrade-org'`).bind(key,key).first();
 expect(row).toEqual({object_key:key});
});
