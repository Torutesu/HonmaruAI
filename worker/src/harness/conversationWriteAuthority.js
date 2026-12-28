import { ROLE_RANK } from '../auth.js';

const previewRoles = [...ROLE_RANK.keys()]
  .filter(role => role !== 'guest')
  .map(role => `'${role.replaceAll("'", "''")}'`)
  .join(',');

// Internal callers pass trusted SQL expressions. Keep the narrower write
// grants while letting read fences recognize the shared resolver's legacy
// DM addresses and explicit grants to external teammates.
export function conversationWriteAuthority(org, channel, actor) {
  return conversationAuthority(org, channel, actor, false);
}

export function conversationReadAuthority(org, channel, actor, businessOnly) {
  return conversationAuthority(org, channel, actor, true, businessOnly);
}

function businessRoomAuthority(org, channel, read) {
  // Picker links are canonical. Looking up the slug directly uses the full
  // room key index. A tombstone blocks previews even if the room row remains.
  const key = read ? `b.slug=substr(${channel},3)
        AND NOT EXISTS(SELECT 1 FROM hx_room_access tombstone
          WHERE tombstone.org_id=${org} AND tombstone.channel=${channel} AND tombstone.deleted_at IS NOT NULL)`
    : `'b:'||b.slug=${channel}`;
  return `(substr(${channel},1,2)='b:' AND EXISTS(SELECT 1 FROM businesses b WHERE b.org_id=m.org_id AND ${key}
        AND (b.private=0 OR EXISTS(SELECT 1 FROM conversation_members c WHERE c.org_id=m.org_id AND c.channel=${channel} AND c.login=u.login))))`;
}

function conversationAuthority(org, channel, actor, read, businessOnly = false) {
  // SQLite trims ordinary spaces. Require a recognized role so malformed
  // guest values and unknown roles cannot release previews.
  const activeRole = read ? `typeof(m.role)='text' AND LOWER(TRIM(m.role)) IN (${previewRoles})`
    : "LOWER(TRIM(COALESCE(m.role,'guest')))!='guest'";
  const peerJoin = read ? 'LEFT JOIN' : 'JOIN';
  const peerLogin = read ? 'COALESCE(other.login,otherMember.user_github_id)' : 'other.login';
  const loginRequired = read ? " AND u.login!=''" : '';
  const peopleArray = read ? " AND typeof(person.key)='integer' AND person.type='text'" : '';
  const localAgent = read ? '' : ' AND a.provider IS NULL';
  const business = businessRoomAuthority(org, channel, read);
  const rooms = businessOnly ? business : `${business}
      OR (substr(${channel},1,2)='g:' AND EXISTS(SELECT 1 FROM conversation_members c WHERE c.org_id=m.org_id AND c.channel=${channel} AND c.login=u.login))
      OR (substr(${channel},1,3)='dm:' AND EXISTS(SELECT 1 FROM memberships otherMember ${peerJoin} users other ON other.github_id=otherMember.user_github_id
        WHERE otherMember.org_id=m.org_id AND ${peerLogin}!=u.login AND (${channel}='dm:'||u.login||'|'||${peerLogin} OR ${channel}='dm:'||${peerLogin}||'|'||u.login)))
      OR (substr(${channel},1,3)='ag:' AND EXISTS(SELECT 1 FROM custom_agents a LEFT JOIN hx_agent_profiles p ON p.org_id=a.org_id AND p.agent_id=a.id
        WHERE a.org_id=m.org_id AND ${channel}='ag:'||a.id||'|'||u.login${loginRequired} AND a.deleted_at IS NULL AND (a.scope='team' OR a.owner_login=u.login)
        AND (p.agent_id IS NULL OR p.access NOT IN ('people','private') OR a.owner_login=u.login
          OR (p.access='people' AND EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(p.people) THEN p.people ELSE '[]' END) person WHERE person.value=u.login${peopleArray}))
          OR (a.scope='team'${localAgent} AND EXISTS(SELECT 1 FROM hx_agent_members role WHERE role.org_id=m.org_id AND role.agent_id=a.id AND role.user_id=u.github_id AND role.member_since=m.created_at)))))`;
  return `EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.github_id=m.user_github_id
    WHERE m.org_id=${org} AND m.user_github_id=${actor} AND ${activeRole}
    AND NOT EXISTS(SELECT 1 FROM workspace_deletions deletion WHERE deletion.org_id=m.org_id AND deletion.purge_started_at IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM workspace_tombstones deleted WHERE deleted.org_id=m.org_id) AND (
      ${rooms}
    ))`;
}
