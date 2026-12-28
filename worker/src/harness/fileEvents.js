import {announceTo} from '../announce.js';
import {custom} from '../agui/events.js';
import {fileScopeAuthority} from './fileAuthority.js';

const RECIPIENTS_PER_BATCH = 100;
const OVERWRITE_BATCH_CONCURRENCY = 2;

// Invalidation only: no filenames, room IDs, content or storage addresses.
// Clients must refetch through the normal live authorization path.
export async function announceFileChanged(env,orgId,fileId,{overwrite=false}={}){
 if(!env.ORG_RELAY)return;
 try{
  const {results}=await env.DB.prepare(`SELECT DISTINCT person.login FROM hx_workspace_files f
   JOIN memberships recipient ON recipient.org_id=f.org_id JOIN users person ON person.github_id=recipient.user_github_id
   WHERE f.org_id=? AND f.id=? AND ${fileScopeAuthority('f.org_id','f.scope','recipient.user_github_id')}`).bind(orgId,fileId).all();
  // Start with one batch. An outage can affect fewer readers if we wait for
  // the first success before overlapping calls and go back to one on failure.
  let allowOverlap = overwrite;
  for (let start = 0; start < results.length;) {
   const concurrency = start > 0 && allowOverlap ? OVERWRITE_BATCH_CONCURRENCY : 1;
   const sends = [];
   const end = Math.min(start + concurrency * RECIPIENTS_PER_BATCH, results.length);
   for (; start < end; start += RECIPIENTS_PER_BATCH) {
    sends.push(sendBatch(start));
   }
   // Finish these attempts before acknowledging the save.
   const accepted = await Promise.all(sends);
   allowOverlap = allowOverlap && accepted.every(Boolean);
  }

  async function sendBatch(start) {
   const deliveries = results.slice(start, start + RECIPIENTS_PER_BATCH)
     .map(person => ({to: person.login, event: custom('workspace_files_changed', {})}));
   try {
    await announceTo(env, orgId, deliveries, {strict: overwrite, timeoutMs: null});
    return true;
   } catch {
    // A lost reply can follow a successful delivery. Move on to unsent readers.
    console.error('file update notification batch failed');
    return false;
   }
  }
 }catch{console.error('file update notification failed');}
}
