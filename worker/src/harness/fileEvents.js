import {announceTo} from '../announce.js';
import {custom} from '../agui/events.js';
import {fileScopeAuthority} from './fileAuthority.js';

const RECIPIENTS_PER_BATCH = 100;
const OVERWRITE_BATCH_CONCURRENCY = 4;

// Invalidation only: no filenames, room IDs, content or storage addresses.
// Clients must refetch through the normal live authorization path.
export async function announceFileChanged(env,orgId,fileId,{overwrite=false}={}){
 if(!env.ORG_RELAY)return;
 try{
  const {results}=await env.DB.prepare(`SELECT DISTINCT person.login FROM hx_workspace_files f
   JOIN memberships recipient ON recipient.org_id=f.org_id JOIN users person ON person.github_id=recipient.user_github_id
   WHERE f.org_id=? AND f.id=? AND ${fileScopeAuthority('f.org_id','f.scope','recipient.user_github_id')}`).bind(orgId,fileId).all();
  const concurrency = overwrite ? OVERWRITE_BATCH_CONCURRENCY : 1;
  const recipientsPerWave = concurrency * RECIPIENTS_PER_BATCH;
  for (let start = 0; start < results.length; start += recipientsPerWave) {
   const sends = [];
   const end = Math.min(start + recipientsPerWave, results.length);
   for (let offset = start; offset < end; offset += RECIPIENTS_PER_BATCH) {
    const deliveries = results.slice(offset, offset + RECIPIENTS_PER_BATCH)
      .map(person => ({to: person.login, event: custom('workspace_files_changed', {})}));
    sends.push(announceTo(env, orgId, deliveries));
   }
   // Each batch has distinct recipients. Await the relay before acknowledging
   // the overwrite so the next sequential save cannot overtake its notice.
   await Promise.all(sends);
  }
 }catch{console.error('file update notification failed');}
}
