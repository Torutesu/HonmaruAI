import { getMessage, threadReadable } from "./channels.js";
import { filesFor, toFile } from "./files.js";

const PAGE_SIZE = 20;
const REPLY_SCAN_LIMIT = 512;
// Every link recognized by the parser contains this literal. A hit only makes
// a message a candidate.
const APP_LINK_MARKER = "](#/apps/";

// Only canonical internal app links in this workspace are references.
export function referencedAppIds(text, orgId) {
  const ids = new Set();
  for (const match of text.matchAll(/\[(?:\\.|[^\]\\\n]){1,240}\]\(#\/apps\/([\w%-]{1,240})\/([\w%.-]{1,600})\)/g)) {
    try {
      const id = decodeURIComponent(match[1]), org = decodeURIComponent(match[2]);
      if (/^[\w-]{1,80}$/.test(id) && org === orgId) ids.add(id);
    } catch { /* Malformed links are plain message text. */ }
  }
  return [...ids];
}

function referenceCandidates(db, orgId, key, id, after) {
  // The extra live reply marks where to resume if the scan budget runs out.
  // Seek in row order inside this thread, including on attachment-free pages.
  return db.prepare(`WITH boundary AS MATERIALIZED (
    SELECT rowid AS position FROM channel_messages INDEXED BY idx_channel_thread_reference_scan
    WHERE org_id=?1 AND channel=?2 AND parent_id=?3 AND deleted_at IS NULL AND rowid>?4
    ORDER BY rowid LIMIT 1 OFFSET ${REPLY_SCAN_LIMIT}
  ), messages AS (
    SELECT rowid AS position, id, body FROM channel_messages
    WHERE org_id=?1 AND channel=?2 AND id=?3 AND deleted_at IS NULL AND rowid>?4
      AND rowid<=COALESCE((SELECT position FROM boundary), 9223372036854775807)
    UNION ALL
    SELECT rowid AS position, id, body FROM channel_messages INDEXED BY idx_channel_thread_reference_scan
    WHERE org_id=?1 AND channel=?2 AND parent_id=?3 AND deleted_at IS NULL AND rowid>?4
      AND rowid<=COALESCE((SELECT position FROM boundary), 9223372036854775807)
  )
  SELECT position, id, body, position IS (SELECT position FROM boundary) AS scan_boundary
  FROM messages
  WHERE position IS (SELECT position FROM boundary) OR instr(body, ?5)>0 OR EXISTS (
    SELECT 1 FROM message_files f INDEXED BY idx_message_files
    WHERE f.org_id=?1 AND f.channel=?2 AND f.message_id=messages.id
  )
  ORDER BY position LIMIT ${PAGE_SIZE + 1}`)
    .bind(orgId, key, id, after, APP_LINK_MARKER).all();
}

// Scan messages in bounded pages, including the root and older replies that
// the conversation UI has not loaded. An empty reference page can have a cursor.
export async function threadReferences(db, orgId, key, id, userId, after = null, { skipEmpty = false } = {}) {
  if (after !== null && (!/^\d{1,15}$/.test(after) || !Number.isSafeInteger(Number(after))))
    return { error: "Invalid reference cursor.", status: 400 };
  const root = await getMessage(db, orgId, id);
  if (!await threadReadable(db, orgId, root, key))
    return { error: "No such thread.", status: 404 };
  const position = Number(after || 0);
  const { results = [] } = await (skipEmpty ? referenceCandidates(db, orgId, key, id, position)
    : db.prepare(`SELECT rowid AS position, id, body FROM channel_messages
    WHERE org_id=?1 AND channel=?2 AND (id=?3 OR parent_id=?3)
      AND deleted_at IS NULL AND rowid>?4 ORDER BY rowid LIMIT ${PAGE_SIZE + 1}`)
      .bind(orgId, key, id, position).all());
  const boundary = results.at(-1)?.scan_boundary ? results.pop() : null;
  const messages = results.slice(0, PAGE_SIZE);
  const wanted = [...new Set(messages.flatMap(m => referencedAppIds(m.body, orgId)))];
  const apps = [];
  for (let i = 0; i < wanted.length; i += 80) {
    const chunk = wanted.slice(i, i + 80);
    const { results: rows = [] } = await db.prepare(`SELECT a.id, a.name FROM hx_apps a
      LEFT JOIN hx_app_access p ON p.org_id=a.org_id AND p.app_id=a.id
      WHERE a.org_id=?1 AND a.id IN (${chunk.map((_, j) => `?${j + 3}`).join(",")})
      AND (COALESCE(p.visibility,'workspace')='workspace' OR a.created_by=?2)
      AND EXISTS (SELECT 1 FROM memberships WHERE org_id=?1 AND user_github_id=?2 AND LOWER(TRIM(COALESCE(role,'guest')))!='guest')`)
      .bind(orgId, String(userId), ...chunk).all();
    apps.push(...rows);
  }
  const attachments = await filesFor(db, orgId, messages.map(m => m.id));
  const files = [];
  for (const message of messages) {
    for (const row of attachments.get(message.id) || []) {
      if (row.channel === key) files.push({ ...await toFile(db, row), messageId: message.id });
    }
  }
  return {
    apps: wanted.flatMap(id => apps.filter(app => app.id === id)),
    files,
    // Resume just before the first unscanned reply, even on empty pages.
    nextCursor: boundary ? String(boundary.position - 1)
      : results.length > PAGE_SIZE ? String(messages.at(-1).position) : null,
  };
}
