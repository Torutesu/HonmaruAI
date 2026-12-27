// Who may read a conversation that is not the whole workspace's.
//
// Three kinds of conversation have a closed door:
//
// - A direct message between two people, `dm:<login>|<login>`: the two
//   logins are in the key, so the key alone says who.
// - A group DM, `g:<id>`: three to nine people, listed in
//   conversation_members. The same name for everybody in it.
// - A private channel, `b:<slug>` with businesses.private = 1: the
//   channel's members, listed in conversation_members too.
//
// A guest (role "guest") is the one exception to "a public channel is
// everybody's": they see only the channels they were let into — rows in
// conversation_members, as for a private channel — and the DMs and groups
// they are in.
//
// Everything that shows what was said — a conversation opened, the
// sidebar's last line, search, Activity, a live event, a Jam, a webhook —
// asks here, or asks resolveChannel, which asks here. A public channel is
// everybody's and costs nothing to check.

export const MAX_GROUP = 9;
const GROUP_ID = /^g:[0-9a-f]{16}$/;
export const isGroupKey = (key) => GROUP_ID.test(String(key || ""));

/// What one person can see beyond the public channels: the closed
/// conversations they are in, and which channels are closed at all.
export async function accessFor(db, orgId, login) {
  const [mine, rooms, tombstones, guest] = await Promise.all([
    db.prepare("SELECT channel FROM conversation_members WHERE org_id = ?1 AND login = ?2").bind(orgId, login).all(),
    db.prepare("SELECT slug, private FROM businesses WHERE org_id = ?1").bind(orgId).all(),
    db.prepare("SELECT channel FROM hx_room_access WHERE org_id = ?1 AND deleted_at IS NOT NULL").bind(orgId).all(),
    isGuestLogin(db, orgId, login),
  ]);
  const known = rooms.results || [];
  return {
    login,
    guest,
    in: new Set((mine.results || []).map((r) => r.channel)),
    deleted: new Set((tombstones.results || []).map((r) => String(r.channel || "")).filter((key) => key.startsWith("b:")).map((key) => key.slice(2))),
    closed: new Set(known.filter((r) => Boolean(r.private)).map((r) => `b:${r.slug}`)),
  };
}

export const isGuestRole = role => String(role || "").trim().toLowerCase() === "guest";

/// Whether this person is a guest here: in only the channels they were let
/// into.
export async function isGuestLogin(db, orgId, login) {
  if (!login) return false;
  const row = await db.prepare(
    "SELECT m.role FROM memberships m JOIN users u ON u.github_id = m.user_github_id WHERE m.org_id = ?1 AND u.login = ?2"
  ).bind(orgId, login).first();
  return isGuestRole(row?.role);
}

export async function isGuest(db, orgId, githubId) {
  const row = await db.prepare("SELECT role FROM memberships WHERE org_id = ?1 AND user_github_id = ?2").bind(orgId, String(githubId)).first();
  return isGuestRole(row?.role);
}

/// Whether the workspace has any guest at all — when it has none, a public
/// channel is simply everybody's and costs nothing to check. A read that
/// fails answers "yes": the careful path (who exactly may read it) is right
/// either way, and "no guests" would let a guest read every public channel.
export async function hasGuests(db, orgId) {
  return Boolean(await db.prepare("SELECT 1 FROM memberships WHERE org_id = ?1 AND LOWER(TRIM(COALESCE(role, ''))) = 'guest' LIMIT 1").bind(orgId).first().catch(() => ({ failed: true })));
}

/// Everyone who can read a public channel in a workspace with guests: every
/// member who is not a guest, and the guests let into it.
export async function publicAudience(db, orgId, key) {
  const { results } = await db.prepare(
    `SELECT u.login FROM memberships m JOIN users u ON u.github_id = m.user_github_id
      WHERE m.org_id = ?1 AND (LOWER(TRIM(COALESCE(m.role, ''))) != 'guest' OR EXISTS (
        SELECT 1 FROM conversation_members c WHERE c.org_id = ?1 AND c.channel = ?2 AND c.login = u.login))
      ORDER BY m.created_at, u.login`
  ).bind(orgId, key).all();
  return (results || []).map((r) => r.login);
}

/// Whether `access` (from accessFor) lets its person read `key`. A DM is
/// decided by its key; the rest by membership.
export function mayRead(key, access) {
  const k = String(key || "");
  if (k.startsWith("b:")) {
    const slug = k.slice(2);
    // A missing businesses row can be a legacy virtual public Room. Only an
    // authoritative deletion tombstone closes that key across internal paths.
    if (access.deleted?.has(slug)) return false;
    return access.guest ? access.in.has(k) : (!access.closed.has(k) || access.in.has(k));
  }
  if (k.startsWith("g:")) return access.in.has(k);
  if (k.startsWith("dm:")) return k.slice(3).split("|").includes(access.login);
  // A conversation with an agent is its one person's.
  if (k.startsWith("ag:")) return k.split("|")[1] === access.login;
  return false;
}

/// A card the machine made for one person from their own things — their
/// mail, a connected app, a reminder, a daily draft, a proposal: the same
/// person on both ends and an app it came from. It is theirs, not the
/// workspace's: nobody else's feed, search, record or playbook.
///
/// A report a routine says in a channel is the channel's (`visibility:
/// "team"`, filed under it), even when its owner made it for themselves. One
/// said before reports were filed under their channel does not say which
/// channel's it is, so it stays its two people's.
export function isPersonal(card) {
  if (!card) return false;
  if (card.visibility === "team") return !card.business;
  if (card.visibility === "personal") return true;
  return Boolean(card.sourceApp) && Boolean(card.recipientUserID) && card.recipientUserID === card.senderUserID;
}

/// The same, in SQL over the cards table : a team-wide
/// lookup leaves these rows out.
export const NOT_PERSONAL_SQL = "(CASE WHEN COALESCE(json_extract(data, '$.visibility'), '') = 'team' THEN COALESCE(json_extract(data, '$.business'), '') != '' ELSE NOT (COALESCE(json_extract(data, '$.visibility'), '') = 'personal' OR (json_extract(data, '$.sourceApp') IS NOT NULL AND json_extract(data, '$.sourceApp') != '' AND recipient_user_id = sender_user_id)) END)";

/// The same, but a person still finds their own (`?n` binds their login).
export const visibleToSql = (n) => `(${NOT_PERSONAL_SQL} OR recipient_user_id = ?${n} OR sender_user_id = ?${n})`;

/// Whether `access` lets its person see a card, over HTTP as on the socket:
/// the two people on it always; a guest nobody else's; anyone else every card
/// but one filed under a private channel they are not in.
export function mayReadCard(card, access) {
  if (!card) return false;
  if (card.recipientUserID === access.login || card.senderUserID === access.login) return true;
  if (access.guest || isPersonal(card)) return false;
  const k = card.business ? `b:${card.business}` : null;
  if (!k) return true;
  if (access.deleted?.has(String(card.business))) return false;
  return !access.closed.has(k) || access.in.has(k);
}

/// Everyone in a closed conversation, by login — or null for a public
/// channel, which is the whole workspace. In a workspace with guests a
/// public channel is named person by person too, so a guest outside it is
/// never told what was said there.
export async function audienceOf(db, orgId, key) {
  const k = String(key || "");
  if (k.startsWith("dm:")) return k.slice(3).split("|");
  if (k.startsWith("ag:")) return [k.split("|")[1]].filter(Boolean);
  if (k.startsWith("g:")) {
    const { results } = await db.prepare("SELECT login FROM conversation_members WHERE org_id = ?1 AND channel = ?2 ORDER BY added_at, login").bind(orgId, k).all();
    return (results || []).map((r) => r.login);
  }
  if (k.startsWith("b:")) {
    const tombstone = await db.prepare("SELECT 1 AS deleted FROM hx_room_access WHERE org_id = ?1 AND channel = ?2 AND deleted_at IS NOT NULL").bind(orgId, k).first();
    if (tombstone) return [];
    const room = await db.prepare("SELECT private FROM businesses WHERE org_id = ?1 AND slug = ?2").bind(orgId, k.slice(2)).first();
    if (room?.private) {
      const { results } = await db.prepare("SELECT login FROM conversation_members WHERE org_id = ?1 AND channel = ?2 ORDER BY added_at, login").bind(orgId, k).all();
      return (results || []).map((r) => r.login);
    }
    if (await hasGuests(db, orgId)) return publicAudience(db, orgId, k);
    return null;
  }
  return null;
}

/// Read current access for one named delivery to a stored room.
export async function mayDeliverRoomMessage(db, orgId, slug, login) {
  // Start with the named login so the workspace roster never drives the join.
  const row = await db.prepare(`
    SELECT m.role, b.private, EXISTS (
      SELECT 1 FROM conversation_members c
      WHERE c.org_id = ?1 AND c.channel = ?4 AND c.login = u.login
    ) AS room_member
    FROM users u
    CROSS JOIN memberships m ON m.org_id = ?1 AND m.user_github_id = u.github_id
    CROSS JOIN businesses b ON b.org_id = ?1 AND b.slug = ?2
    WHERE u.login = ?3 AND b.archived_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM hx_room_access r
        WHERE r.org_id = ?1 AND r.channel = ?4 AND r.deleted_at IS NOT NULL
      )
  `).bind(orgId, slug, login, `b:${slug}`).first();
  if (typeof row?.role !== "string" ||
      (typeof row.private !== "string" && !Number.isFinite(row.private)) ||
      (row.room_member !== 0 && row.room_member !== 1)) return false;
  return row.room_member === 1 || (!row.private && !isGuestRole(row.role));
}

/// Check the audience against current workspace and channel access in one read.
export async function liveChannelReaders(db, orgId, key, logins) {
  const room = key.startsWith("b:") ? key.slice(2) : null;
  const direct = key.startsWith("dm:") || key.startsWith("ag:");
  if (!room && !direct && !isGroupKey(key)) return [];
  const parties = direct ? await audienceOf(db, orgId, key) : null;
  const candidates = parties ? logins.filter(login => parties.includes(login)) : logins;
  if (!candidates.length) return [];
  const { results = [] } = await db.prepare(`
    SELECT u.login FROM json_each(?3) AS candidate
    JOIN users u ON u.login = candidate.value
    JOIN memberships m ON m.org_id = ?1 AND m.user_github_id = u.github_id
    LEFT JOIN businesses b ON b.org_id = ?1 AND b.slug = ?4
    WHERE ?5 = 1 OR (
      b.archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM hx_room_access r WHERE r.org_id = ?1 AND r.channel = ?2 AND r.deleted_at IS NOT NULL)
      AND (
        EXISTS (SELECT 1 FROM conversation_members c WHERE c.org_id = ?1 AND c.channel = ?2 AND c.login = u.login)
        OR (?4 IS NOT NULL AND COALESCE(b.private, 0) = 0 AND LOWER(TRIM(COALESCE(m.role, ''))) != 'guest')
      )
    )
  `).bind(orgId, key, JSON.stringify(candidates), room, direct ? 1 : 0).all();
  return results.map(row => row.login);
}

export async function isPrivate(db, orgId, slug) {
  // Unknown permissions are not public permissions. Propagate read failures
  // so request handlers stop and background deliveries retry without content.
  const row = await db.prepare("SELECT private FROM businesses WHERE org_id = ?1 AND slug = ?2").bind(orgId, slug).first();
  return Boolean(row?.private);
}

export async function membersOf(db, orgId, key) {
  const { results } = await db.prepare("SELECT login FROM conversation_members WHERE org_id = ?1 AND channel = ?2 ORDER BY added_at, login").bind(orgId, key).all();
  return (results || []).map((r) => r.login);
}

export async function addMembers(db, { orgId, key, logins, addedBy, legacyOnly = false }) {
  const now = new Date().toISOString();
  const list = [...new Set(logins.filter(Boolean))];
  if (!list.length) return 0;
  const added = await db.batch(list.map((login) => db
    .prepare("INSERT OR IGNORE INTO conversation_members (org_id, channel, login, added_by, added_at) SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS(SELECT 1 FROM hx_room_access WHERE org_id=?1 AND channel=?2 AND (deleted_at IS NOT NULL OR ?6=1))")
    .bind(orgId, key, login, addedBy || null, now, legacyOnly ? 1 : 0)));
  return added.reduce((count,result)=>count+(result.meta?.changes||0),0);
}

export async function removeMember(db, { orgId, key, login }) {
  await db.prepare("DELETE FROM conversation_members WHERE org_id = ?1 AND channel = ?2 AND login = ?3").bind(orgId, key, login).run();
}

/// The group DM these exact people already have, or a new one. Three to
/// nine people, the caller among them; the same set of people always finds
/// the same conversation, as in Slack.
export async function groupFor(db, { orgId, logins, createdBy }) {
  const set = [...new Set(logins)].sort();
  if (set.length < 3 || set.length > MAX_GROUP) return null;
  const { results } = await db.prepare(
    `SELECT channel FROM conversation_members WHERE org_id = ?1 AND channel LIKE 'g:%' AND login = ?2`
  ).bind(orgId, createdBy).all();
  for (const r of results || []) {
    const have = (await membersOf(db, orgId, r.channel)).sort();
    if (have.length === set.length && have.every((l, i) => l === set[i])) return r.channel;
  }
  const key = `g:${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  await addMembers(db, { orgId, key, logins: set, addedBy: createdBy });
  return key;
}

/// The group DMs one person is in, with who else is there.
export async function groupsOf(db, orgId, login) {
  const { results } = await db.prepare(
    `SELECT c.channel, c.login FROM conversation_members c
      WHERE c.org_id = ?1 AND c.channel LIKE 'g:%'
        AND c.channel IN (SELECT channel FROM conversation_members WHERE org_id = ?1 AND login = ?2)
      ORDER BY c.channel, c.added_at, c.login`
  ).bind(orgId, login).all();
  const out = new Map();
  for (const r of results || []) {
    if (!out.has(r.channel)) out.set(r.channel, []);
    out.get(r.channel).push(r.login);
  }
  return [...out.entries()].map(([key, logins]) => ({ key, logins }));
}
