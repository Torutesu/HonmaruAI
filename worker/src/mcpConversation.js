import { businessSlug, getUserByGithubId } from './db.js';
import { isGuestRole, accessFor, mayReadRoom } from './access.js';
import { ROLE_RANK } from './auth.js';
import { listMembers } from './team.js';
import { resolveChannel, viewOf } from './channels.js';
import { McpInputError, requireMcpScope } from './mcpSupport.js';

const workspaceMember = (org, githubId) => `SELECT m.role, u.login FROM memberships m JOIN users u ON u.github_id=m.user_github_id
  WHERE m.org_id=${org} AND m.user_github_id=${githubId}`;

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
  requireWorkspaceMember(actor, await env.DB.prepare(workspaceMember('?1', '?2')).bind(actor.orgId, String(actor.githubId)).first());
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

function roomPermissions(org, githubId, login, channels) {
  return `WITH member AS (${workspaceMember(org, githubId)})
    SELECT input.value AS channel, member.role, member.login, b.slug, b.private,
      access.deleted_at, cm.login IS NOT NULL AS joined
    FROM json_each(${channels}) input
    LEFT JOIN member ON 1
    LEFT JOIN businesses b ON b.org_id=${org} AND b.slug=substr(input.value, 3) AND b.archived_at IS NULL
    LEFT JOIN hx_room_access access ON access.org_id=${org} AND access.channel=input.value
    LEFT JOIN conversation_members cm ON cm.org_id=${org} AND cm.channel=input.value AND cm.login=${login}`;
}

function validateRoomPermissions(actor, channels, results, needsSeat = false) {
  requireWorkspaceMember(actor, results[0]);

  const resolved = new Map();
  const byChannel = new Map(results.map(row => [row.channel, row]));
  for (const channel of channels) {
    const row = byChannel.get(channel);
    if (!row?.slug || businessSlug(row.slug) !== row.slug || !mayReadRoom({
      privateRoom: Boolean(row.private), deleted: row.deleted_at != null, joined: Boolean(row.joined), guest: needsSeat,
    })) throw new McpInputError('No accessible conversation.');
    const room = { kind: 'business', private: Boolean(row.private) };
    requireConversationScopes(actor, room);
    resolved.set(channel, room);
  }
  return resolved;
}

export async function resolveListedMcpRooms(env, actor, channels) {
  if (!channels.length) return new Map();

  // Listing only needs this reader's access after the page was selected.
  const { results = [] } = await env.DB.prepare(roomPermissions('?1', '?2', '?3', '?4'))
    .bind(actor.orgId, String(actor.githubId), actor.login, JSON.stringify(channels)).all();
  return validateRoomPermissions(actor, channels, results);
}

const roomPermissionState = 'json_array(channel, role, login, slug, private, deleted_at, joined)';

export async function mcpRoomOrderWriteGuard(env, actor, channels) {
  const githubId = String(actor.githubId);
  const keys = JSON.stringify(channels);
  const query = roomPermissions('?1', '?2', '?3', '?4');
  const { results = [] } = await env.DB.prepare(`SELECT *, ${roomPermissionState} AS state FROM (${query})`)
    .bind(actor.orgId, githubId, actor.login, keys).all();
  const role = results[0]?.role;
  // Public Room audience checks use SQLite TRIM, which only strips spaces.
  const needsSeat = typeof role !== 'string' || !ROLE_RANK.has(role.replace(/^ +| +$/g, '').toLowerCase());
  validateRoomPermissions(actor, channels, results, needsSeat);

  // Compare the facts we authorized inside the sidebar write so an access
  // change between the read and write cannot leave an unauthorized order.
  return {
    binds: [githubId, keys, JSON.stringify(results.map(row => row.state))],
    sql: (org, login, first) => `NOT EXISTS (
      SELECT ${roomPermissionState} FROM (${roomPermissions(org, `?${first}`, login, `?${first + 1}`)})
      EXCEPT SELECT value FROM json_each(?${first + 2})
    )`,
  };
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
