import { agentRunAuthority } from './agentRunAuthority.js';
import { conversationWriteAuthority } from './conversationWriteAuthority.js';

// Recheck the saved job's source and current grants in the reply INSERT.
export function acpReplyAuthority({ org, channel, parent, author, jobId, provider }) {
  const context = field => `json_extract(j.payload,'$.conversationContext.${field}')`;
  return `EXISTS(
    SELECT 1 FROM hx_gateway_jobs j
    JOIN hx_gateways g ON g.org_id=j.org_id AND g.id=j.gateway_id AND g.revoked_at IS NULL
    JOIN ai_teammates t ON t.org_id=j.org_id AND t.provider=${provider} AND t.enabled=1
    JOIN users requester ON requester.github_id=j.created_by
    JOIN channel_messages s ON s.org_id=j.org_id AND s.id=${context('sourceMessageId')}
    WHERE j.org_id=${org} AND j.id=${jobId} AND j.status='succeeded'
      AND 'agent:'||t.agent_id=${author} AND json_valid(t.remote)
      AND json_extract(t.remote,'$.gatewayId')=g.id
      AND json_extract(t.remote,'$.agentKey')=json_extract(j.payload,'$.agentKey')
      AND s.channel=${channel} AND s.channel=${context('channel')} AND s.deleted_at IS NULL
      AND s.author_login=requester.login AND s.author_login=${context('requesterLogin')}
      AND COALESCE(s.parent_id,s.id)=${context('threadId')}
      AND (${parent} IS NULL OR ${parent}=COALESCE(s.parent_id,s.id))
      AND ${conversationWriteAuthority(org, channel, 'j.created_by')}
      AND ${agentRunAuthority(org, 'j.created_by', 't.agent_id')}
  )`;
}
