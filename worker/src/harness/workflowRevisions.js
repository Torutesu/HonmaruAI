import { ROLE_RANK } from '../auth.js';
import { businessSlug } from '../db.js';
import { conversationWriteAuthority } from './conversationWriteAuthority.js';
import {getWorkflow,mayViewWorkflow,updateWorkflow} from './workflows.js';

const memberRoles = JSON.stringify([...ROLE_RANK.keys()].filter(role => role !== 'guest'));
const revisionMember = `EXISTS (SELECT 1 FROM memberships m WHERE m.org_id=?1 AND m.user_github_id=?2
 AND typeof(m.role)='text' AND LOWER(TRIM(m.role)) IN (SELECT value FROM json_each(?3)))`;

function singlePostRoom(definition) {
 const { trigger, steps } = definition ?? {};
 if (!['manual','schedule'].includes(trigger?.type) || trigger.tableId || !Array.isArray(steps) || steps.length !== 1) return null;
 const step = steps[0];
 if (step?.type !== 'post' || step.tableId || step.agentId || typeof step.channel !== 'string') return null;
 if (!step.channel.startsWith('b:')) return null;
 const slug = step.channel.slice(2);
 return businessSlug(slug) === slug ? step.channel : null;
}

async function unlinkedRevisionRooms(db,orgId,workflowId,viewerId,channels) {
 // Read the source and room grants together so a newly linked workflow still
 // goes through mayViewWorkflow, including sources that are not business rooms.
 // Require known member roles and live rooms before using the shared SQL guard.
 const {success,results}=await db.prepare(`WITH source AS (
   SELECT 1 FROM hx_workflow_sources WHERE org_id=?1 AND workflow_id=?4
 )
 SELECT NULL AS channel FROM source
 UNION ALL
 SELECT rooms.value AS channel FROM json_each(?5) rooms
 WHERE NOT EXISTS (SELECT 1 FROM source)
   AND ${revisionMember}
   AND NOT EXISTS (SELECT 1 FROM hx_room_access r WHERE r.org_id=?1 AND r.channel=rooms.value AND r.deleted_at IS NOT NULL)
   AND ${conversationWriteAuthority('?1','rooms.value','?2')}`)
  .bind(orgId,String(viewerId),memberRoles,workflowId,JSON.stringify([...new Set(channels)])).all();
 if(success!==true||!Array.isArray(results))throw new Error('Could not read workflow revision permissions.');
 if(results.some(row=>row.channel===null))return null;
 return new Set(results.map(row=>row.channel));
}

// Every stored version is filtered by its own current resource permissions.
// Being able to see today's public definition does not grant its private past.
export async function workflowRevisions(db,orgId,workflowId,viewerId,{before}={}) {
 if(before!==undefined&&(!Number.isSafeInteger(before)||before<1))return {error:'Invalid workflow revision cursor.',status:400};
 if(!await getWorkflow(db,orgId,workflowId,{viewerId}))return {error:'No such workflow.',status:404};
 const {results}=await db.prepare(`SELECT revision,definition,recorded_at FROM hx_workflow_revisions
 WHERE org_id=?1 AND workflow_id=?2 AND (?3 IS NULL OR revision<?3) ORDER BY revision DESC LIMIT 21`).bind(orgId,workflowId,before??null).all();
 const page=results.slice(0,20).map(row=>({...row,definition:JSON.parse(row.definition)}));
 // The snapshot covers definitions whose sole resource is a canonical Room.
 const channels=page.map(row=>singlePostRoom(row.definition));
 const visibleRooms=channels.length&&channels.every(Boolean)
  ? await unlinkedRevisionRooms(db,orgId,workflowId,viewerId,channels)
  : null;
 const items=[];
 for(const {revision,recorded_at,definition} of page){
  const visible=visibleRooms===null
   ?await mayViewWorkflow(db,orgId,{...definition,id:workflowId},viewerId)
   :visibleRooms.has(definition.steps[0].channel);
  if(visible)items.push({revision,recordedAt:recorded_at,definition:{...definition,enabled:Boolean(definition.enabled)}});
 }
 const nextCursor=results.length>20?page.at(-1).revision:null;
 // The per-resource path can span several reads. Confirm the viewer still has
 // a recognized member role before returning anything that path admitted.
 if(visibleRooms===null&&items.length){
  const member=await db.prepare(`SELECT 1 WHERE ${revisionMember}`).bind(orgId,String(viewerId),memberRoles).first();
  if(!member)return {items:[],nextCursor};
 }
 return {items,nextCursor};
}

// Restoring an old definition is a normal edit that appends a new immutable
// revision. Runs already admitted keep the definition they started with.
export async function restoreWorkflowRevision(db,orgId,workflowId,viewerId,input={}) {
 const revision=input.revision;
 if(!Number.isSafeInteger(revision)||revision<1||typeof input.expectedUpdatedAt!=='string'||!input.expectedUpdatedAt)
  return {error:'Choose a workflow revision and reload before restoring it.',status:400};
 const current=await getWorkflow(db,orgId,workflowId,{viewerId});
 if(!current)return {error:'No such workflow.',status:404};
 if(current.updatedAt!==input.expectedUpdatedAt)return {error:'The workflow changed. Reload it before restoring a revision.',status:409};
 const prior=await db.prepare(`SELECT definition FROM hx_workflow_revisions WHERE org_id=?1 AND workflow_id=?2 AND revision=?3`)
  .bind(orgId,workflowId,revision).first();
 if(!prior)return {error:'No such workflow revision.',status:404};
 let definition;
 try{definition=JSON.parse(prior.definition)}catch{return {error:'This workflow revision cannot be read.',status:409};}
 if(definition&&[0,1].includes(definition.enabled))definition.enabled=Boolean(definition.enabled);
 if(!definition||typeof definition.name!=='string'||typeof definition.enabled!=='boolean'||!definition.trigger||!Array.isArray(definition.steps)||
   !await mayViewWorkflow(db,orgId,{...definition,id:workflowId},viewerId))return {error:'No such workflow revision.',status:404};
 if(definition.name===current.name&&definition.enabled===current.enabled&&JSON.stringify(definition.trigger)===JSON.stringify(current.trigger)&&JSON.stringify(definition.steps)===JSON.stringify(current.steps))
  return {error:'That revision already matches the current workflow definition.',status:409};
 if(current.safety?.paused_at&&definition.enabled&&input.confirmAutoPaused!==true)
  return {error:'Confirm restoring automatic triggers. The workflow will remain safety-paused until you resume it separately.',status:409};
 const restored=await updateWorkflow(db,orgId,workflowId,{
  name:definition.name,enabled:definition.enabled,trigger:definition.trigger,steps:definition.steps,
  expectedUpdatedAt:current.updatedAt,
 },viewerId);
 if(restored.error)return restored;
 return {workflow:restored.workflow,restoredRevision:revision,revision:restored.revision,safetyPaused:Boolean(current.safety?.paused_at)};
}
