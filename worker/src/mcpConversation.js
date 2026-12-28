import { businessSlug, getUserByGithubId } from './db.js';
import { isGuestRole, accessFor, mayReadRoom } from './access.js';
import { listMembers } from './team.js';
import { resolveChannel, viewOf } from './channels.js';
import { McpInputError, requireMcpScope } from './mcpSupport.js';

const workspaceMember = `SELECT m.role, u.login FROM memberships m JOIN users u ON u.github_id=m.user_github_id
  WHERE m.org_id=?1 AND m.user_github_id=?2`;

function requireWorkspaceLogin(actor, login) {
  if (login == null || login !== actor.login) throw new McpInputError('Workspace access is no longer available.');
}

function requireWorkspaceMember(actor, member) {
  requireWorkspaceLogin(actor, isGuestRole(member?.role) ? null : member?.login);
}

function requireConversationScopes(actor, resolved) {
  if (resolved.private) requireMcpScope(actor, 'chat:private');
  if (resolved.kind === 'dm' || resolved.kind === 'group') requireMcpScope(actor, 'chat:dm');
}

export async function mcpConversationContext(env, actor) {
  requireWorkspaceMember(actor, await env.DB.prepare(workspaceMember).bind(actor.orgId, String(actor.githubId)).first());
  const user = await getUserByGithubId(env.DB, actor.githubId);
  requireWorkspaceLogin(actor, user?.login);
  const members = await listMembers(env.DB, actor.orgId, actor.githubId);
  return { user: { ...user, github_id: actor.githubId }, members, access: await accessFor(env.DB, actor.orgId, actor.login) };
}

export async function resolveMcpConversation(env, actor, conversation) {
  const context = await mcpConversationContext(env, actor);
  if (typeof conversation === 'string' && conversation.startsWith('b:') && !await env.DB.prepare('SELECT 1 FROM businesses WHERE org_id=?1 AND slug=?2 AND archived_at IS NULL').bind(actor.orgId, conversation.slice(2)).first()) throw new McpInputError('No accessible conversation.');
  const resolved = await resolveChannel(env.DB, actor.orgId, context.user, conversation, context.members);
  if (!resolved || resolved.kind === 'agent') throw new McpInputError('No accessible conversation.');
  requireConversationScopes(actor, resolved);
  return { ...context, resolved, view: viewOf(resolved.key, actor.login, context.members, context.access) };
}

export async function resolveListedMcpRooms(env, actor, channels) {
  const resolved = new Map();
  if (!channels.length) return resolved;

  // Read current workspace and Room permissions together after the page was selected.
  // Listing needs access for this reader only, so it can avoid collecting delivery audiences.
  const { results = [] } = await env.DB.prepare(`WITH member AS (${workspaceMember})
    SELECT input.value AS channel, member.role, member.login, b.slug, b.private,
      access.deleted_at, cm.login IS NOT NULL AS joined
    FROM json_each(?4) input
    LEFT JOIN member ON 1
    LEFT JOIN businesses b ON b.org_id=?1 AND b.slug=substr(input.value, 3) AND b.archived_at IS NULL
    LEFT JOIN hx_room_access access ON access.org_id=?1 AND access.channel=input.value
    LEFT JOIN conversation_members cm ON cm.org_id=?1 AND cm.channel=input.value AND cm.login=?3`)
    .bind(actor.orgId, String(actor.githubId), actor.login, JSON.stringify(channels)).all();
  requireWorkspaceMember(actor, results[0]);

  const byChannel = new Map(results.map(row => [row.channel, row]));
  for (const channel of channels) {
    const row = byChannel.get(channel);
    if (!row?.slug || businessSlug(row.slug) !== row.slug || !mayReadRoom({
      privateRoom: Boolean(row.private), deleted: row.deleted_at != null, joined: Boolean(row.joined), guest: false,
    })) throw new McpInputError('No accessible conversation.');
    const room = { kind: 'business', private: Boolean(row.private) };
    requireConversationScopes(actor, room);
    resolved.set(channel, room);
  }
  return resolved;
}

export function messageLink(env, orgId, view, messageId) {
  const base = new URL(env.APP_WEB_URL || 'https://app.honmaruai.com');
  base.hash = `/m/${encodeURIComponent(messageId)}/${encodeURIComponent(orgId)}`;
  return base.toString();
}

export function mcpAudienceSql(scopes, alias = 'm') {
  const channel = `${alias}.channel`;
  const publicOnly = `NOT EXISTS (SELECT 1 FROM businesses mb WHERE mb.org_id = ?1 AND 'b:' || mb.slug = ${channel} AND mb.private = 1)`;
  const privateAllowed = scopes.includes('chat:private') ? '1' : publicOnly;
  const dmAllowed = scopes.includes('chat:dm') ? `OR ${channel} LIKE 'dm:%' OR ${channel} LIKE 'g:%'` : '';
  return `((${channel} LIKE 'b:%' AND ${privateAllowed} AND EXISTS(SELECT 1 FROM businesses live WHERE live.org_id=?1 AND 'b:'||live.slug=${channel} AND live.archived_at IS NULL)) ${dmAllowed})`;
}

export async function createListedMcpDmResolver(env, actor) {
  // Reauthorize the selected page with a fresh workspace roster. Check the
  // reader in that roster too, in case membership changed while it was loading.
  const { user, members } = await mcpConversationContext(env, actor);
  requireWorkspaceMember(actor, members.find(member => member.mine));
  return async (view, channel) => {
    const resolved = await resolveChannel(env.DB, actor.orgId, user, view, members);
    if (resolved?.kind !== 'dm' || resolved.key !== channel) throw new McpInputError('No accessible conversation.');
    requireConversationScopes(actor, resolved);
    return resolved;
  };
}
