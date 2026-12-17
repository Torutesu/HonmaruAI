import { filesFor, toFile } from "./files.js";
import { describeSchedule } from "./schedule.js";
import { serverText } from "./serverCopy.js";

// A channel, described: what it is for, who is in it — people and the agents
// that act there — what has been shared in it, and what runs on a schedule
// into it. The panel a chat client opens from the channel's header.

export const MAX_DESCRIPTION = 500;

// Links, as a person pastes them: up to the first space or closing bracket.
const LINK = /https?:\/\/[^\s<>"'）」)\]]+/gi;

/// What a business channel is, from its row; a direct conversation has none.
export async function channelRow(db, orgId, key) {
  if (!key.startsWith("b:")) return null;
  return db
    .prepare("SELECT slug, name, description, created_by, created_at FROM businesses WHERE org_id = ?1 AND slug = ?2")
    .bind(orgId, key.slice(2))
    .first()
    .catch(() => null);
}

/// Say what a channel is for. Any member may, as with its name.
export async function setDescription(db, orgId, key, text) {
  if (!key.startsWith("b:")) return { error: "Only a channel has a description.", status: 400 };
  const value = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (value.length > MAX_DESCRIPTION) return { error: `A description is at most ${MAX_DESCRIPTION} characters.`, status: 400 };
  const res = await db
    .prepare("UPDATE businesses SET description = ?3 WHERE org_id = ?1 AND slug = ?2")
    .bind(orgId, key.slice(2), value || null)
    .run();
  if (!(res?.meta?.changes > 0)) return { error: "No such channel.", status: 404 };
  return { description: value || null };
}

/// The links shared in a conversation, newest first, each with who shared
/// it and the message it came in — the channel's attachments.
export function linksIn(rows, members) {
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    for (const url of String(row.body || "").match(LINK) || []) {
      const clean = url.replace(/[.,;:!?。、]+$/u, "");
      if (seen.has(clean)) continue;
      seen.add(clean);
      let host = "";
      try {
        const parsed = new URL(clean);
        // Signed download addresses belong in the renewable preview only.
        if (parsed.username || parsed.password ||
            (parsed.searchParams.has("s") && (parsed.searchParams.has("e") || parsed.searchParams.has("w")))) continue;
        host = parsed.host.replace(/^www\./, "");
      } catch { continue; }
      const author = row.kind === "ai" ? null : members.find((m) => m.login === row.author_login);
      out.push({
        url: clean,
        host,
        messageId: row.id,
        authorName: row.kind === "ai" ? null : (author?.name || null),
        at: row.created_at,
      });
    }
  }
  return out;
}

// Only single-message deletion retains replies. An interrupted bulk deletion does not.
const LIVE = `m.deleted_at IS NULL AND (m.parent_id IS NULL OR EXISTS (
  SELECT 1 FROM channel_messages root WHERE root.org_id=m.org_id AND root.channel=m.channel
    AND root.id=m.parent_id AND root.parent_id IS NULL AND (root.deleted_at IS NULL OR root.keep_replies = 1)))`;

// A message counts when it has a file or an address in it. Links are checked
// again in linksIn(), which drops signed and credential-bearing addresses.
const SHARED = `${LIVE} AND (m.body LIKE '%http://%' OR m.body LIKE '%https://%' OR EXISTS (
  SELECT 1 FROM message_files f WHERE f.org_id=m.org_id AND f.channel=m.channel AND f.message_id=m.id))`;

/// The most messages one gallery request reads. No index can find shared
/// items (a link is a LIKE on the body), so each request walks the
/// conversation backwards in growing windows and stops here: a long
/// conversation with little shared costs a bounded read per request, never
/// its whole history.
export const SHARED_SCAN_LIMIT = 1000;

/// Page by source message so a photo, document and link stay together. A
/// page holds up to `limit` items; it comes back short or empty, with a
/// cursor, only when SHARED_SCAN_LIMIT messages were read without filling
/// it. Without a cursor, nothing older is left.
export async function sharedItems(db, orgId, key, members, { limit, before }) {
  const items = [];
  let cursor = before || null, scanned = 0, more = true, last = null;
  while (items.length < limit && more && scanned < SHARED_SCAN_LIMIT) {
    const size = Math.min(SHARED_SCAN_LIMIT - scanned, Math.max(limit * 2, scanned));
    // The window is read through idx_channel_messages; only shared rows carry
    // their body out of it.
    const { results = [] } = await db.prepare(`
      SELECT position, id, parent_id, created_at, author_login, kind, CASE WHEN shared THEN body END AS body, shared FROM (
        SELECT m.rowid AS position, m.id, m.parent_id, m.created_at, m.author_login, m.kind, m.body, (${SHARED}) AS shared
        FROM channel_messages m
        WHERE m.org_id=?1 AND m.channel=?2 ${cursor ? "AND (m.created_at, m.rowid) < (?4, ?5)" : ""}
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?3)
      ORDER BY created_at DESC, position DESC
    `).bind(orgId, key, size, ...(cursor || [])).all();
    const files = await filesFor(db, orgId, results.filter(row => row.shared).map(row => row.id));
    let stopped = -1;
    for (let i = 0; i < results.length; i++) {
      const row = results[i];
      scanned += 1;
      last = row;
      if (!row.shared) continue;
      const own = (files.get(row.id) || []).filter(file => file.channel === key);
      const links = linksIn([row], members).map(link => link.url);
      if (!own.length && !links.length) continue;
      items.push({
        id: row.id, parentId: row.parent_id, at: row.created_at,
        authorName: row.kind === "ai" ? null : members.find(m => m.login === row.author_login)?.name ?? null,
        files: await Promise.all(own.map(file => toFile(db, file))),
        links,
      });
      if (items.length === limit) { stopped = i; break; }
    }
    const full = results.length === size;
    more = stopped >= 0 ? stopped < results.length - 1 || full : full;
    if (last) cursor = [last.created_at, last.position];
  }
  const nextCursor = more && last
    ? btoa(JSON.stringify([last.created_at, last.position])).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : null;
  return { items, nextCursor };
}

/// Everything the details panel shows. `resolved` is the channel as
/// resolveChannel returned it; `viewer` the person looking.
export async function channelDetails(db, orgId, { resolved, viewer, members, locale = "en" }) {
  const key = resolved.key;
  const [row, linkRows, routineRows, agentRows, firstRow] = await Promise.all([
    channelRow(db, orgId, key),
    db.prepare(
      `SELECT id, author_login, kind, body, created_at FROM channel_messages m
        WHERE m.org_id = ?1 AND m.channel = ?2 AND ${LIVE} AND body LIKE '%http%'
        ORDER BY created_at DESC LIMIT 200`
    ).bind(orgId, key).all(),
    db.prepare(
      `SELECT r.*, u.name AS owner_name FROM routines r LEFT JOIN users u ON u.login = r.owner_login
        WHERE r.org_id = ?1 AND r.channel = ?2 ORDER BY r.created_at ASC`
    ).bind(orgId, key).all(),
    // The agents that act in this workspace: every connected tool someone
    // gave a token, by the name they gave it.
    db.prepare(
      `SELECT t.name, t.last_used_at, u.name AS owner_name FROM api_tokens t LEFT JOIN users u ON u.github_id = t.github_id
        WHERE t.org_id = ?1 ORDER BY t.created_at ASC`
    ).bind(orgId).all(),
    db.prepare("SELECT MIN(created_at) AS at FROM channel_messages WHERE org_id = ?1 AND channel = ?2").bind(orgId, key).first(),
  ]);

  // A closed conversation — a DM, a group, a private channel — is its own
  // people; a public channel is everyone's.
  const people = (resolved.logins
    ? members.filter((m) => resolved.logins.includes(m.login))
    : members
  ).map((m) => ({
    ref: m.ref,
    name: m.name,
    handle: m.handle || null,
    avatarUrl: m.avatarUrl || null,
    title: m.title || m.role || null,
    status: m.status || null,
    awayUntil: m.awayUntil || null,
    you: m.login === viewer.login,
  }));
  const agents = [
    { name: serverText(locale, "channel.agentYourAI"), kind: "ai", owner: null },
    ...[...new Map((agentRows.results || []).map((a) => [a.name, a])).values()].map((a) => ({
      name: a.name, kind: "agent", owner: a.owner_name || null, lastSeenAt: a.last_used_at || null,
    })),
  ];
  const automations = (routineRows.results || []).map((r) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    schedule: describeSchedule(r, locale),
    enabled: Boolean(r.enabled),
    ownerName: r.owner_name || null,
    mine: r.owner_github_id === String(viewer.github_id),
    nextRunAt: r.enabled ? r.next_run_at : null,
  }));
  const attachments = linksIn(linkRows.results || [], members).slice(0, 60);

  return {
    channel: {
      key,
      kind: resolved.kind === "dm" ? "dm" : resolved.kind === "group" ? "group" : "channel",
      private: Boolean(resolved.private),
      name: row?.name || (resolved.kind === "dm" ? resolved.other?.name
        : resolved.kind === "group" ? resolved.others.map((m) => m.name).join(", ")
        : resolved.slug) || key,
      slug: resolved.slug || null,
      description: row?.description || null,
      createdAt: row?.created_at || firstRow?.at || null,
      createdBy: row?.created_by ? (members.find((m) => m.userId === String(row.created_by))?.name || null) : null,
    },
    members: { people, agents },
    attachments,
    automations,
    counts: {
      members: people.length + agents.length,
      automations: automations.length,
      attachments: attachments.length,
    },
  };
}
