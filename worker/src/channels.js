import {messageDeliveryStatements} from './messageDelivery.js';
import {conversationWriteAuthority} from './harness/conversationWriteAuthority.js';
import {workflowNoticeGuard} from './harness/workflowNoticeGuard.js';
import {workflowEffectAuthority,followupEffectAuthority} from './harness/workflowEffectAuthority.js';
import {assignmentReplyAuthority} from './harness/agentAssignmentReplyAuthority.js';
import {agentRequestStatement} from './agentRequestDispatch.js';
import { roomHookReplyGuard } from './harness/roomHookExecutionGrant.js';
import { listMembers } from "./team.js";
import { businessSlug } from "./db.js";
import { resolveMentions, MENTION_BEFORE, mentionTokens, isRoomMention } from "./threads.js";

const NOBODY = new Set();
import { filesFor, toFile, claimFiles } from "./files.js";
import { accessFor, mayRead, membersOf, isGroupKey, hasGuests, publicAudience } from "./access.js";
import { parseKeywords, keywordHit, keywordsIn } from "./quiet.js";
import { messageLanguage } from "./translate.js";
import { custom as customEvent } from "./agui/events.js";
import { mirrorIds } from "./store/mirror.js";
import { mayAccessAgent } from "./harness/agents.js";
import { clientAgentAvatarUrl } from "./agentAvatarAccess.js";
import { mediaEnv } from "./mediaToken.js";

// Channels you can talk in.
//
// The list was laid out like a chat client and could not be talked in: a
// channel held decisions and nothing else, so the conversation that leads
// to a decision — the numbers someone pasted, the "what about Friday?", the
// link to the quote — happened somewhere else and never reached the AI.
// Now a channel carries messages, the AI reads them, and a message becomes
// a decision on request: "@AI" in it, or one click on it. Whatever was said
// around it goes in as the context the card is written from.
//
// Three kinds of channel. A business's (`b:<slug>`): the whole workspace
// reads it — unless it is private, when only its members do. A direct
// conversation (`dm:<a>|<b>`, logins sorted): only the two people in it,
// and a browser names it by the other person's member handle — `dm:<ref>`
// — never by a login, which is an email address for most people. A group
// DM (`g:<id>`): the three to nine people listed for it. Who may read which
// is access.js's to say.

export const MAX_MESSAGE_CHARS = 4000;
const PAGE = 150;

/// "@AI" anywhere a mention can start, in either width of @, any case —
/// and "@AIに…", where Japanese runs straight on from the name.
/// Where a mention may start is the same rule as every other "@name"
/// (threads.js): "確認して@AI" asks it; "x@ai.com" does not.
const AI_CALL = new RegExp(`${MENTION_BEFORE}[@＠]ai(?![A-Za-z0-9_])`, "iu");
const AI_CALL_ALL = new RegExp(`${MENTION_BEFORE}[@＠]ai(?![A-Za-z0-9_])(?:[にへ]|[,、:：])?\\s*`, "giu");
export function asksTheAI(text) {
  return AI_CALL.test(String(text || ""));
}

/// "@AI" asked for a decision, in so many words: a card, an approval, a
/// sign-off. Anything else said to the AI — a question, "summarise this",
/// "what do you think" — is answered in the thread, never made a card.
export function asksForDecision(text) {
  const t = String(text || "");
  return /(カード|意思決定|決裁|稟議|承認|決定を|判断を仰|OKをもら|approv|sign[- ]?off|decision|\bcard\b|aprob|décision|valid(ate|er)|genehmig|entscheid)/iu.test(t);
}

/// The instruction in a message, without the "@AI" that summoned it.
export function withoutAI(text) {
  // "@AIに…" is addressed to the AI; the particle goes with the name.
  return String(text || "").replace(AI_CALL_ALL, "$1").trim();
}

/// A channel as a client named it, to its stored key — or null when it
/// names nothing this person may read. `members` is the workspace's list,
/// passed in when the caller has it.
export async function resolveChannel(db, orgId, viewer, channel, members) {
  if (typeof channel !== "string") return null;
  if (channel.startsWith("b:")) {
    const slug = channel.slice(2);
    if (!slug || businessSlug(slug) !== slug) return null;
    // A lookup that fails says nothing about whether the channel is private,
    // so it lets nobody in: treating it as public handed a private channel
    // (and everything broadcast in it) to the whole workspace whenever one
    // read failed.
    //
    // A missing row is also how legacy virtual public Rooms are represented.
    // An explicit deletion tombstone is the only durable signal that a key
    // used to identify a deleted Room; storage errors fail closed. The two
    // reads do not depend on each other and are made together (#845).
    // Whether the workspace has guests decides who reads a public channel;
    // asked alongside (it never throws: a failed read counts as "yes").
    const guests = hasGuests(db, orgId).catch(() => true);
    let row;
    let tombstone;
    try {
      [row, tombstone] = await Promise.all([
        db.prepare("SELECT private, created_at FROM businesses WHERE org_id = ?1 AND slug = ?2").bind(orgId, slug).first(),
        db.prepare("SELECT 1 AS deleted FROM hx_room_access WHERE org_id = ?1 AND channel = ?2 AND deleted_at IS NOT NULL").bind(orgId, channel).first(),
      ]);
    } catch {
      return null;
    }
    if (tombstone) return null;
    const deliveryBoundary = { businessCreatedAt: row?.created_at || null, allowVirtual: !row };
    if (!row?.private) {
      // With guests in the workspace, a public channel has a list of who
      // reads it too — and a guest who is not on it is not told it exists.
      if (!(await guests)) return { key: channel, kind: "business", slug, deliveryBoundary };
      const logins = await publicAudience(db, orgId, channel);
      if (!logins.includes(viewer.login)) return null;
      return { key: channel, kind: "business", slug, logins, deliveryBoundary };
    }
    // A private channel: its members, and for anybody else nothing — not
    // even that it is there.
    const logins = await membersOf(db, orgId, channel);
    if (!logins.includes(viewer.login)) return null;
    return { key: channel, kind: "business", slug, private: true, logins, deliveryBoundary };
  }
  if (isGroupKey(channel)) {
    const logins = await membersOf(db, orgId, channel);
    if (!logins.includes(viewer.login)) return null;
    const list = members || await listMembers(db, orgId, viewer.github_id);
    return { key: channel, kind: "group", logins, others: list.filter((m) => logins.includes(m.login) && m.login !== viewer.login) };
  }
  // A direct conversation with an agent: `ag:<id>` as the person names it,
  // `ag:<id>|<login>` as stored — theirs alone, one per agent.
  if (channel.startsWith("ag:")) {
    const id = channel.slice(3);
    if (!/^[\w-]{1,80}$/.test(id)) return null;
    const agent = await db.prepare(
      `SELECT id, handle, name, emoji, avatar_url, description, instructions, scope, owner_login FROM custom_agents
        WHERE org_id = ?1 AND id = ?2 AND deleted_at IS NULL AND (scope = 'team' OR owner_login = ?3)`
    ).bind(orgId, id, viewer.login).first().catch(() => null);
    if (!agent) return null;
    if (!(await mayAccessAgent(db, orgId, { ...agent, ownerLogin: agent.owner_login }, viewer.login))) return null;
    return { key: `ag:${id}|${viewer.login}`, kind: "agent", agent, logins: [viewer.login] };
  }
  if (channel.startsWith("dm:")) {
    const ref = channel.slice(3).replace(/^member:/, "");
    const list = members || await listMembers(db, orgId, viewer.github_id);
    const other = list.find((m) => m.ref === ref);
    if (!other || other.login === viewer.login) return null;
    return { key: `dm:${[viewer.login, other.login].sort().join("|")}`, kind: "dm", other, logins: [viewer.login, other.login] };
  }
  return null;
}

/// A stored key as one viewer names it, or null when it is not theirs to see.
/// `access` (access.js's accessFor, for this viewer) is what decides a
/// private channel or a group; without it the caller vouches that the
/// viewer is one of the conversation's people — a broadcast to its members.
export function viewOf(key, viewerLogin, members, access = null) {
  if (key.startsWith("b:") || key.startsWith("g:")) return !access || mayRead(key, access) ? key : null;
  if (key.startsWith("ag:")) {
    const [view, login] = key.split("|");
    return login === viewerLogin ? view : null;
  }
  if (!key.startsWith("dm:")) return null;
  const [a, b] = key.slice(3).split("|");
  if (viewerLogin !== a && viewerLogin !== b) return null;
  const otherLogin = viewerLogin === a ? b : a;
  const other = members.find((m) => m.login === otherLogin);
  return other ? `dm:${other.ref}` : null;
}

/// A stored message as a browser sees it: the author by name and member
/// handle, never by login. `extra` carries what hydrate() gathered: the
/// thread under it and the reactions on it.
export function toMessage(row, viewerLogin, view, members, extra = {}) {
  const author = row.kind === "ai" || row.kind === "agent" ? null : members.find((m) => m.login === row.author_login);
  // An agent the team wrote speaks as itself: its name and face.
  const agent = row.kind === "agent" ? (extra.agent || null) : null;
  const deleted = Boolean(row.deleted_at);
  const refOf = (login) => members.find((m) => m.login === login)?.ref || null;
  const reactions = [];
  for (const r of extra.reactions || []) {
    let slot = reactions.find((x) => x.emoji === r.emoji);
    if (!slot) { slot = { emoji: r.emoji, count: 0, refs: [], mine: false }; reactions.push(slot); }
    slot.count += 1;
    const ref = refOf(r.login);
    if (ref) slot.refs.push(ref);
    if (viewerLogin && r.login === viewerLogin) slot.mine = true;
  }
  return {
    id: row.id,
    channel: view,
    kind: row.kind,
    body: deleted ? "" : row.body,
    threadTitle: deleted ? null : (row.thread_title || null),
    threadTitleVersion: deleted ? 0 : (row.thread_version || 0),
    // The language it is written in, for a reader in another to ask for it
    // translated (translate.js). Null when there is nothing to translate.
    lang: deleted ? null : messageLanguage(row.body),
    authorName: row.kind === "ai" ? null : (agent?.name || author?.name || row.author_name || null),
    authorRef: author ? author.ref : null,
    authorAvatar: author?.avatarUrl || null,
    mine: Boolean(viewerLogin) && row.author_login === viewerLogin,
    cardId: deleted ? null : (row.card_id || null),
    createdAt: row.created_at,
    editedAt: deleted ? null : (row.edited_at || null),
    contentVersion: Number(row.content_version || 0),
    deleted,
    parentId: row.parent_id || null,
    replyCount: extra.replyCount || 0,
    lastReplyAt: extra.lastReplyAt || null,
    replyRefs: extra.replyRefs || [],
    pinned: !deleted && Boolean(row.pinned_at),
    pinVersion: Number(row.pin_version || 0),
    ...(row.previews_hidden ? { previewsHidden: true } : {}),
    ...(!deleted && row.automation_offer_id ? { automationOfferId: row.automation_offer_id } : {}),
    reactions: deleted ? [] : reactions,
    files: deleted ? [] : (extra.files || []),
    // An inline reply carries the message it answers, as that is now.
    ...(!deleted && row.reply_to_id ? { replyTo: quoteOf(row, extra.original || null, members, view) } : {}),
    // A thread reply sent to the conversation too: it says so, and what the
    // thread it answers starts with.
    ...(row.parent_id && row.also_channel ? { alsoChannel: true, ...(!deleted ? { threadParent: quoteOf({ ...row, reply_to_id: row.parent_id }, extra.threadParent || null, members, view) } : {}) } : {}),
    // An agent answering for a person who was mentioned: whose it is.
    ...(row.on_behalf_of ? { onBehalfOf: (() => { const p = members.find((m) => m.login === row.on_behalf_of); return { name: p?.name || null, ref: p?.ref || null }; })() } : {}),
    ...(agent ? { agent: { id: agent.id, handle: agent.handle, name: agent.name, emoji: agent.emoji || null, avatarUrl: agent.avatar_url || agent.avatarUrl || null } } : {}),
  };
}

/// What a spoiler hides in a quote: one bar, the same whatever it said, so
/// not even its length shows.
export const SPOILER_MASK = "████";
const QUOTE_CHARS = 120;

/// What the message renderer reads on a line before it reads a spoiler, in
/// its own order (the web's MessageParts inline()): `code`, a link, an
/// :emoji:, an @name — each kept whole — and then ||a spoiler||, which
/// never crosses a line and holds no bar. One pass, left to right, as the
/// renderer makes: a spoiler here is exactly a spoiler there.
const QUOTE_TOKENS = /(`[^`\n]+`|https?:\/\/[^\s<>"）」|]+|:[a-z0-9_+-]{1,30}:|[@＠][^\s@＠,，。、!?！？:;|]+)|\|\|[^|\n]+\|\|/g;

/// The first words of a message, as a reply quotes them: each ||spoiler||
/// hidden before anything is cut (so half of one never shows), then put on
/// one line. What is a spoiler is decided as the renderer decides it, on
/// the message's own lines: a ```block``` is code across lines (an unclosed
/// one to the end), `code` only within a line — two stray backticks on
/// different lines protect nothing between them — and bars inside either
/// open no spoiler. A file is named when there are no words. At most `max`
/// characters, with an ellipsis when cut.
export function replyExcerpt(body, fileName = null, max = QUOTE_CHARS) {
  const masked = String(body || "").split("```")
    .map((piece, i) => (i % 2 ? piece : piece.replace(QUOTE_TOKENS, (all, kept) => kept || SPOILER_MASK)))
    .join("```");
  const text = masked.replace(/\s+/g, " ").trim() || (fileName ? `📎 ${fileName}` : "");
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : text;
}

/// What a reply shows of the message it answers: who said it and how it
/// starts, or only that it is gone. `original` is that message as it is
/// now, null when there is none; one from another conversation is never
/// shown, whatever the id says.
export function quoteOf(row, original, members, view = row.channel) {
  const id = row.reply_to_id;
  if (!original || original.deleted_at || original.channel !== row.channel) {
    return { id, kind: null, authorName: null, authorRef: null, excerpt: "", deleted: true };
  }
  const author = original.kind === "ai" ? null : members.find((m) => m.login === original.author_login);
  return {
    id,
    kind: original.kind,
    authorName: original.kind === "ai" ? null : (author?.name || original.author_name || null),
    authorRef: author?.ref || null,
    excerpt: replyExcerpt(original.body, original.file_name),
    // Quote metadata must not carry the hidden words behind a masked excerpt.
    ...(String(original.body || "").includes("||") ? {} : {
      source: { channel: view, body: original.body || "", lang: messageLanguage(original.body), fileName: original.file_name || null },
    }),
    deleted: false,
  };
}

/// The messages these rows reply to, as they are now, by id: one query for
/// a page (in chunks D1's bound-parameter limit allows), none when nothing
/// in it is a reply. The thread a reply sent to the conversation too hangs
/// off is looked up with them.
async function originalsOf(db, orgId, rows) {
  const ids = [...new Set(rows.flatMap((r) => [r.reply_to_id, r.also_channel ? r.parent_id : null]).filter(Boolean))];
  const out = new Map();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await db.prepare(
      `SELECT m.id, m.channel, m.parent_id, m.created_at, m.kind, m.body, m.author_login, m.deleted_at,
              COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name,
              (SELECT f.name FROM message_files f WHERE f.org_id = m.org_id AND f.message_id = m.id ORDER BY f.created_at LIMIT 1) AS file_name
         FROM channel_messages m LEFT JOIN users u ON u.login = m.author_login
        WHERE m.org_id = ?1 AND m.id IN (${chunk.map((_, j) => `?${j + 2}`).join(", ")})`
    ).bind(orgId, ...chunk).all();
    for (const r of results || []) out.set(r.id, r);
  }
  return out;
}

/// The agents that wrote any of these rows, by id — the deleted too, so
/// what one said keeps its name.
async function agentsOf(db, orgId, rows) {
  const ids = [...new Set(rows.filter((r) => r.kind === "agent" && String(r.author_login || "").startsWith("agent:")).map((r) => r.author_login.slice(6)))];
  const out = new Map();
  if (!ids.length) return out;
  const { results } = await db.prepare(
    `SELECT id, handle, name, emoji, avatar_url, scope, owner_login FROM custom_agents WHERE org_id = ?1 AND id IN (${ids.slice(0, 90).map((_, i) => `?${i + 2}`).join(", ")})`
  ).bind(orgId, ...ids.slice(0, 90)).all().catch(() => ({ results: [] }));
  for (const r of results || []) out.set(`agent:${r.id}`, r);
  return out;
}

/// The threads and reactions for a page of messages, in as few queries as
/// D1's bound-parameter limit allows.
export async function hydrate(db, orgId, rows, members = null) {
  const out = new Map();
  const ids = rows.map((r) => r.id);
  for (const id of ids) out.set(id, { replyCount: 0, lastReplyAt: null, replyLogins: [], reactions: [] });
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const marks = chunk.map((_, j) => `?${j + 2}`).join(", ");
    const people = `?${chunk.length + 2}`;
    const requested = chunk.map((_, j) => `(?${j + 2})`).join(", ");
    const [replies, reactions] = await Promise.all([
      // Aggregate in SQLite: only one row and at most five visible faces per
      // parent cross D1. Counts still scan that parent's live reply index.
      // Selected IDs drive parent lookups; materialize once so counts and faces
      // cannot choose separate scans of the whole room for each parent.
      db.prepare(`WITH replies AS MATERIALIZED (
          SELECT m.parent_id, m.created_at, m.rowid AS sequence,
            CASE WHEN m.kind = 'ai' THEN 'ai' ELSE m.author_login END AS who
          FROM (VALUES ${requested}) wanted CROSS JOIN channel_messages p ON p.id = wanted.column1 AND p.org_id = ?1
          CROSS JOIN channel_messages m ON m.org_id = p.org_id AND m.parent_id = p.id AND m.channel = p.channel
          WHERE (p.deleted_at IS NULL OR p.keep_replies = 1) AND m.deleted_at IS NULL
        ), firsts AS (
          SELECT parent_id, who, created_at, sequence,
            ROW_NUMBER() OVER (PARTITION BY parent_id, who ORDER BY created_at, sequence) AS occurrence
          FROM replies WHERE who IS NOT NULL AND who != '' AND
            (${people} IS NULL OR who = 'ai' OR substr(who,1,6) = 'agent:' OR who IN (SELECT value FROM json_each(${people})))
        ), faces AS (
          SELECT parent_id, who, ROW_NUMBER() OVER (PARTITION BY parent_id ORDER BY created_at, sequence) AS position
          FROM firsts WHERE occurrence = 1
        ), bounded AS (
          SELECT parent_id, who FROM faces WHERE position <= 5 ORDER BY parent_id, position
        ), counts AS (
          SELECT parent_id, COUNT(*) AS reply_count, MAX(created_at) AS last_reply_at FROM replies GROUP BY parent_id
        ), participants AS (
          SELECT parent_id, json_group_array(who) AS reply_logins FROM bounded GROUP BY parent_id
        )
        SELECT c.parent_id, c.reply_count, c.last_reply_at, COALESCE(p.reply_logins, '[]') AS reply_logins
        FROM counts c LEFT JOIN participants p ON p.parent_id = c.parent_id`)
        .bind(orgId, ...chunk, members ? JSON.stringify(members.filter(m => m.ref).map(m => m.login)) : null).all(),
      db.prepare(`SELECT message_id, emoji, login FROM message_reactions
                   WHERE org_id = ?1 AND message_id IN (${marks}) ORDER BY created_at`)
        .bind(orgId, ...chunk).all(),
    ]);
    for (const r of replies.results || []) {
      const slot = out.get(r.parent_id);
      if (!slot) continue;
      slot.replyCount = r.reply_count;
      slot.lastReplyAt = r.last_reply_at;
      slot.replyLogins = JSON.parse(r.reply_logins);
    }
    for (const r of reactions.results || []) out.get(r.message_id)?.reactions.push({ emoji: r.emoji, login: r.login });
  }
  return out;
}

/// Rows to messages, with their threads, reactions and files — each file
/// with an address signed for whoever is being shown it.
export async function present(db, orgId, rows, viewerLogin, view, members) {
  const [extras, files, agents, originals] = await Promise.all([hydrate(db, orgId, rows, members), filesFor(db, orgId, rows.map((r) => r.id)), agentsOf(db, orgId, rows), originalsOf(db, orgId, rows)]);
  const now = Date.now();
  // One agent's picture, as this reader may see it, is looked up once for
  // the whole page, not once per message it wrote (#845). Only within this
  // call: the next request asks again, so access taken away is not cached.
  const avatars = new Map();
  const avatarOf = (sourceAgent) => {
    const key = `${sourceAgent.id}\n${sourceAgent.avatar_url || ""}`;
    if (!avatars.has(key)) avatars.set(key, clientAgentAvatarUrl(mediaEnv() || { DB: db }, orgId,
      { ...sourceAgent, avatarUrl: sourceAgent.avatar_url || null, ownerLogin: sourceAgent.owner_login }, viewerLogin));
    return avatars.get(key);
  };
  return Promise.all(rows.map(async (r) => {
    const x = extras.get(r.id) || {};
    const replyRefs = (x.replyLogins || []).map((l) => (l === "ai" || String(l).startsWith("agent:") ? l : members.find((m) => m.login === l)?.ref)).filter(Boolean).slice(0, 5);
    const own = await Promise.all((files.get(r.id) || []).map((f) => toFile(db, f, now)));
    const sourceAgent = agents.get(r.author_login) || null;
    const agent = sourceAgent ? { ...sourceAgent, avatar_url: null, avatarUrl: await avatarOf(sourceAgent) } : null;
    return toMessage(r, viewerLogin, typeof view === "function" ? view(r) : view, members, { ...x, replyRefs, files: own, agent, original: originals.get(r.reply_to_id) || null, threadParent: r.also_channel ? originals.get(r.parent_id) || null : null });
  }));
}

/// A page of a conversation: up to `PAGE` messages before `before`, oldest
/// first, and `more` — whether there are older ones still.
///
/// Filter before pagination. Only a deliberately retained thread with
/// live replies needs a deleted starter in the conversation.
///
/// `beforeId`, the oldest message the reader holds, makes `before` exact:
/// two messages can share a millisecond, and a page cut between them left
/// the older one out of every page, since `created_at < before` skipped it.
/// With the id, messages at that same moment that come before it in the
/// page order are read too. Without it (or with an id not in this
/// conversation) `before` alone is the cursor, as it always was.
export async function listMessages(db, orgId, resolved, viewerLogin, view, members, { before, beforeId } = {}) {
  const exact = before && typeof beforeId === "string" && beforeId ? beforeId : null;
  const older = !before ? ""
    : exact ? "AND (m.created_at < ?4 OR (m.created_at = ?4 AND m.rowid < (SELECT b.rowid FROM channel_messages b WHERE b.org_id = ?1 AND b.channel = ?2 AND b.id = ?5)))"
      : "AND m.created_at < ?4";
  const { results } = await db
    .prepare(
      `SELECT m.*, COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name FROM channel_messages m
         LEFT JOIN users u ON u.login = m.author_login
        WHERE m.org_id = ?1 AND m.channel = ?2 AND (m.parent_id IS NULL OR m.also_channel = 1)
          AND (m.deleted_at IS NULL OR (m.parent_id IS NULL AND m.keep_replies = 1 AND EXISTS (
            SELECT 1 FROM channel_messages r WHERE r.org_id = m.org_id AND r.channel = m.channel
              AND r.parent_id = m.id AND r.deleted_at IS NULL))) ${older}
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?3`
    )
    .bind(...[orgId, resolved.key, PAGE + 1, ...(before ? [before] : []), ...(exact ? [exact] : [])])
    .all();
  const more = (results || []).length > PAGE;
  const rows = (results || []).slice(0, PAGE).reverse();
  return { messages: await present(db, orgId, rows, viewerLogin, view, members), more };
}

/// Legacy callers keep complete history until they opt into bounded pages.
export function threadPageRequest(params) {
  if (!params.has("limit")) {
    if (params.has("before")) throw new Error("A thread cursor requires a page limit.");
    return null;
  }
  const limit = Number(params.get("limit"));
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Thread page limit must be between 1 and 50.");
  const before = params.get("before");
  if (!before) return { limit, before: null };
  try {
    if (before.length > 256 || !/^[A-Za-z0-9_-]+$/.test(before)) throw new Error();
    const cursor = JSON.parse(atob(before.replace(/-/g, "+").replace(/_/g, "/")));
    if (!Array.isArray(cursor) || cursor.length !== 2 || typeof cursor[0] !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(cursor[0]) || !Number.isSafeInteger(cursor[1]) || cursor[1] < 1) throw new Error();
    return { limit, before: cursor };
  } catch { throw new Error("Invalid thread cursor."); }
}

/// A thread: parent plus replies, oldest first. Paged readers start at the
/// newest replies and retain an opaque timestamp/rowid boundary for older ones.
export async function listThread(db, orgId, key, parentId, viewerLogin, view, members, page = null) {
  const parent = await getMessage(db, orgId, parentId);
  if (!parent || parent.channel !== key || parent.parent_id || (parent.deleted_at && !parent.keep_replies)) return null;
  const select = (older, limit = page?.limit + 1, boundary = []) => db
    .prepare(
      `SELECT m.*, m.rowid AS thread_rowid, COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name FROM channel_messages m
         LEFT JOIN users u ON u.login = m.author_login
        WHERE m.org_id = ?1 AND m.parent_id = ?2 AND m.channel = (SELECT channel FROM channel_messages WHERE org_id=?1 AND id=?2) AND m.deleted_at IS NULL ${older}
        ORDER BY m.created_at ${page ? "DESC" : "ASC"}, m.rowid ${page ? "DESC" : "ASC"} ${page ? "LIMIT ?3" : ""}`
    )
    .bind(orgId, parentId, ...(page ? [limit, ...boundary] : []))
    .all();
  // Equality on created_at lets SQLite seek its implicit rowid tie-breaker.
  // A tuple comparison alone scans the whole timestamp tie before rowid.
  const first = page?.before
    ? await select("AND m.created_at = ?4 AND m.rowid < ?5", page.limit + 1, page.before)
    : await select("");
  const results = first.results || [];
  if (page?.before && results.length <= page.limit) {
    const earlier = await select("AND m.created_at < ?4", page.limit + 1 - results.length, [page.before[0]]);
    results.push(...(earlier.results || []));
  }
  const more = Boolean(page && results?.length > page.limit);
  const rows = page ? (results || []).slice(0, page.limit).reverse() : results || [];
  const oldest = rows[0];
  const nextCursor = more && oldest ? btoa(JSON.stringify([oldest.created_at, oldest.thread_rowid])).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : null;
  const [head, ...replies] = await present(db, orgId, [parent, ...rows], viewerLogin, view, members);
  if (head.deleted && !head.replyCount) return null;
  return { parent: head, replies, ...(page ? { more, nextCursor } : {}) };
}

/// Pinned messages in a channel, newest pin first.
export async function listPins(db, orgId, key, viewerLogin, view, members) {
  const { results } = await db
    .prepare(
      `SELECT m.*, COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name FROM channel_messages m
         LEFT JOIN users u ON u.login = m.author_login
        WHERE m.org_id = ?1 AND m.channel = ?2 AND m.pinned_at IS NOT NULL AND m.deleted_at IS NULL
        ORDER BY m.pinned_at DESC LIMIT 50`
    )
    .bind(orgId, key)
    .all();
  return present(db, orgId, results || [], viewerLogin, view, members);
}

/// Only the author changes their words, and not the AI's, and not after
/// they are gone.
export async function editMessage(db, { orgId, id, authorLogin, body, expectedContentVersion = null }) {
  const row = await getMessage(db, orgId, id);
  if (!row || row.deleted_at) return { error: "No such message.", status: 404 };
  if (row.kind !== "message" || row.author_login !== authorLogin) return { error: "Only the person who wrote it can edit it.", status: 403 };
  if (expectedContentVersion !== null && (!Number.isSafeInteger(expectedContentVersion) || expectedContentVersion < 0 || Number(row.content_version || 0) !== expectedContentVersion)) return { error: "The message changed. Reload it before editing.", status: 409 };
  const text = String(body || "").replace(/\r\n/g, "\n").trim();
  if (!text) return { error: "Write something first.", status: 400 };
  if (text.length > MAX_MESSAGE_CHARS) return { error: `That is longer than ${MAX_MESSAGE_CHARS} characters.`, status: 400 };
  if (text === row.body) return { row: await getMessage(db, orgId, id) };
  // Under a legal hold, the words as they were are kept for the export.
  const { keepIfHeld } = await import("./governance.js");
  await keepIfHeld(db, orgId, row, "edit");
  const changed = await db.prepare(`UPDATE channel_messages SET body = ?3, edited_at = ?4, content_version = content_version + 1
    WHERE org_id = ?1 AND id = ?2 AND deleted_at IS NULL ${expectedContentVersion === null ? "" : "AND content_version = ?5"}`)
    .bind(...(expectedContentVersion === null ? [orgId, id, text, new Date().toISOString()] : [orgId, id, text, new Date().toISOString(), expectedContentVersion])).run();
  if (!changed.meta?.changes) return { error: expectedContentVersion === null ? "No such message." : "The message changed. Reload it before editing.", status: expectedContentVersion === null ? 404 : 409 };
  await mirrorIds(db, orgId, [id]);
  return { row: await getMessage(db, orgId, id) };
}

/// The legacy unsend can take a whole thread. Single-message requests
/// skip both reply sweeps, even if a reply lands during deletion.
export async function deleteMessage(db, { orgId, id, authorLogin, withThread = false, keepReplies = false, expectedContentVersion = null }) {
  const row = await getMessage(db, orgId, id);
  if (!row || row.deleted_at) return { error: "No such message.", status: 404 };
  if (row.kind !== "message" || row.author_login !== authorLogin) return { error: "Only the person who wrote it can delete it.", status: 403 };
  if (expectedContentVersion !== null && (!Number.isSafeInteger(expectedContentVersion) || expectedContentVersion < 0 || Number(row.content_version || 0) !== expectedContentVersion)) return { error: "The message changed. Reload it before deleting.", status: 409 };
  const { keepIfHeld } = await import("./governance.js");
  await keepIfHeld(db, orgId, row, "delete");
  const cascade = !row.parent_id && !keepReplies;
  const { results: under } = !cascade ? { results: [] } : await db.prepare(
    "SELECT * FROM channel_messages WHERE org_id = ?1 AND parent_id = ?2 AND deleted_at IS NULL"
  ).bind(orgId, id).all();
  // Other people's words go with it only when that was said outright.
  const others = (under || []).filter((r) => r.author_login !== authorLogin).length;
  if (others && !withThread) return { error: "Others replied in this thread. Delete it with their replies?", status: 409, code: "thread_has_replies", others };
  for (const r of under || []) await keepIfHeld(db, orgId, r, "delete");
  const retain = keepReplies && !row.parent_id ? 1 : 0;
  const now = new Date().toISOString();
  if (expectedContentVersion !== null) {
    const claimed = await db.prepare(`UPDATE channel_messages SET body='',deleted_at=?3,keep_replies=?5,pinned_at=NULL,pinned_by=NULL,content_version=content_version+1
      WHERE org_id=?1 AND id=?2 AND deleted_at IS NULL AND content_version=?4`)
      .bind(orgId, id, now, expectedContentVersion, retain).run();
    if (!claimed.meta?.changes) return { error: "The message changed. Reload it before deleting.", status: 409 };
  }
  const tombstone = (mids) => db.batch(mids.flatMap((mid) => [
    ...(expectedContentVersion !== null && mid === id ? [] : [db.prepare("UPDATE channel_messages SET body = '', deleted_at = ?3, keep_replies = ?4, pinned_at = NULL, pinned_by = NULL, content_version = content_version + 1 WHERE org_id = ?1 AND id = ?2 AND deleted_at IS NULL")
      .bind(orgId, mid, now, retain)]),
    db.prepare("DELETE FROM message_reactions WHERE org_id = ?1 AND message_id = ?2").bind(orgId, mid),
    db.prepare("DELETE FROM hx_agent_tool_traces WHERE org_id = ?1 AND message_id = ?2").bind(orgId, mid),
    // A snapshot may contain this reply. Deleting source content also removes
    // its public copies, in the same transaction as the tombstone.
    db.prepare("UPDATE channel_thread_shares SET revoked_at=COALESCE(revoked_at,?3),snapshot='{}' WHERE org_id=?1 AND message_id=?2")
      .bind(orgId, row.parent_id || id, now),
    ...(mid === id && !row.parent_id ? [
      db.prepare("DELETE FROM channel_thread_details WHERE org_id = ?1 AND message_id = ?2").bind(orgId, mid),
      db.prepare("DELETE FROM channel_thread_pins WHERE org_id = ?1 AND message_id = ?2").bind(orgId, mid),
    ] : []),
  ]));
  const gone = [id, ...(under || []).map((r) => r.id)];
  await tombstone(gone);
  // A reply that landed between the read above and the parent going is
  // taken too: once the parent is a tombstone no further reply can land
  // (postMessage), so this second look is the last.
  if (cascade) {
    const { results: late } = await db.prepare(
      "SELECT * FROM channel_messages WHERE org_id = ?1 AND parent_id = ?2 AND deleted_at IS NULL"
    ).bind(orgId, id).all();
    if (late?.length) {
      for (const r of late) await keepIfHeld(db, orgId, r, "delete");
      await tombstone(late.map((r) => r.id));
      gone.push(...late.map((r) => r.id));
    }
  }
  await mirrorIds(db, orgId, gone);
  return { row: await getMessage(db, orgId, id), replies: gone.slice(1) };
}

/// The emoji a reaction may be: one grapheme of pictograph, or a short
/// :name:. Anything longer is somebody writing a message in a reaction.
export function cleanEmoji(raw) {
  const text = String(raw || "").trim();
  if (!text || text.length > 16) return null;
  if (/^:[a-z0-9_+-]{1,30}:$/.test(text)) return text;
  if (/^[\p{Extended_Pictographic}\p{Emoji_Component}\u200d\ufe0f]+$/u.test(text) && /\p{Extended_Pictographic}/u.test(text)) return text;
  return null;
}

/// On if it was off, off if it was on — the way a reaction pill works.
export async function toggleReaction(db, { orgId, id, login, emoji, row: known = null }) {
  // The caller that has just read the message hands it over: one read fewer.
  const row = known && known.id === id ? known : await getMessage(db, orgId, id);
  if (!row || row.deleted_at) return { error: "No such message.", status: 404 };
  const clean = cleanEmoji(emoji);
  if (!clean) return { error: "That is not an emoji.", status: 400 };
  const had = await db.prepare("SELECT 1 FROM message_reactions WHERE message_id = ?1 AND emoji = ?2 AND login = ?3").bind(id, clean, login).first();
  if (had) {
    await db.prepare("DELETE FROM message_reactions WHERE message_id = ?1 AND emoji = ?2 AND login = ?3").bind(id, clean, login).run();
  } else {
    // The cap is on kinds of emoji, not on people: joining an emoji already
    // there is always allowed, and only a 21st kind is refused. One statement
    // checks and inserts, so two people adding different new kinds at once
    // cannot take a message past twenty between them.
    const added = await db.prepare(
      `INSERT INTO message_reactions (org_id, message_id, emoji, login, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE EXISTS (SELECT 1 FROM message_reactions WHERE message_id = ?2 AND emoji = ?3)
          OR (SELECT COUNT(DISTINCT emoji) FROM message_reactions WHERE message_id = ?2) < 20
       ON CONFLICT DO NOTHING`
    ).bind(orgId, id, clean, login, new Date().toISOString()).run();
    if (!added.meta?.changes) {
      // Nothing inserted because this person's reaction landed a moment ago
      // (a double tap) is not the cap.
      const now = await db.prepare("SELECT 1 FROM message_reactions WHERE message_id = ?1 AND emoji = ?2 AND login = ?3").bind(id, clean, login).first();
      if (!now) return { error: "That message has all the reactions it can hold.", status: 400 };
    }
  }
  return { row };
}

/// The author takes a message's link cards off, or puts them back.
export async function setPreviewsHidden(db, { orgId, id, login, hidden }) {
  const row = await getMessage(db, orgId, id);
  if (!row || row.deleted_at) return { error: "No such message.", status: 404 };
  if (row.author_login !== login) return { error: "Only the person who wrote it can change its previews.", status: 403 };
  await db.prepare("UPDATE channel_messages SET previews_hidden = ?3 WHERE org_id = ?1 AND id = ?2").bind(orgId, id, hidden ? 1 : 0).run();
  return { row: await getMessage(db, orgId, id) };
}

export async function setPinned(db, { orgId, id, login, pinned }) {
  const row = await getMessage(db, orgId, id);
  if (!row || row.deleted_at) return { error: "No such message.", status: 404 };
  if (row.parent_id) return { error: "Pin the message a thread hangs off, not a reply.", status: 400 };
  const result = await db.prepare("UPDATE channel_messages SET pinned_at = ?3, pinned_by = ?4, pin_version = pin_version + 1 WHERE org_id = ?1 AND id = ?2 AND deleted_at IS NULL AND parent_id IS NULL")
    .bind(orgId, id, pinned ? new Date().toISOString() : null, pinned ? login : null).run();
  if (!result.meta?.changes) return { error: "No such message.", status: 404 };
  return { row: await getMessage(db, orgId, id) };
}

export async function getMessage(db, orgId, id) {
  return db
    .prepare("SELECT m.*, td.title AS thread_title, td.version AS thread_version, COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name FROM channel_messages m LEFT JOIN users u ON u.login = m.author_login LEFT JOIN channel_thread_details td ON td.org_id = m.org_id AND td.message_id = m.id WHERE m.org_id = ?1 AND m.id = ?2")
    .bind(orgId, id)
    .first();
}

/// Whether a thread can still be read from this starter: the starter is live,
/// or a single-message deletion took it (keep_replies) and a reply is still
/// live — the same rule listThread and LIVE_FILE_SOURCE apply. Only replies
/// are readable then; the starter's own words are already blanked. Posting
/// under such a starter stays refused (postMessage's thread_gone).
export async function threadReadable(db, orgId, root, key = root?.channel) {
  if (!root || root.parent_id || root.channel !== key) return false;
  if (!root.deleted_at) return true;
  if (!root.keep_replies) return false;
  return Boolean(await db.prepare("SELECT 1 FROM channel_messages WHERE org_id = ?1 AND parent_id = ?2 AND channel = ?3 AND deleted_at IS NULL LIMIT 1")
    .bind(orgId, root.id, root.channel).first());
}

/// Current reference sources in one already-authorized channel. An interrupted
/// thread unsend cannot expose a late child whose root is no longer live.
export async function referenceMessages(db, orgId, key, ids) {
  if (!ids.length) return [];
  const { results = [] } = await db.prepare(`SELECT m.*, td.title AS thread_title, td.version AS thread_version,
      COALESCE(u.name,
        (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login),
        (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name
    FROM channel_messages m
    LEFT JOIN users u ON u.login = m.author_login
    LEFT JOIN channel_thread_details td ON td.org_id = m.org_id AND td.message_id = m.id
    WHERE m.org_id = ?1 AND m.channel = ?2 AND m.id IN (${ids.map((_, i) => `?${i + 3}`).join(",")})
      AND (m.deleted_at IS NOT NULL OR m.parent_id IS NULL OR EXISTS (
        SELECT 1 FROM channel_messages root WHERE root.org_id = m.org_id AND root.channel = m.channel
          AND root.id = m.parent_id AND root.parent_id IS NULL AND (root.deleted_at IS NULL OR root.keep_replies = 1)))`)
    .bind(orgId, key, ...ids).all();
  return results;
}

/// The browser's id for a send (`tmp-…`). Anything else is not a retry key.
const CLIENT_ID = /^tmp-[0-9a-z-]{1,76}$/;
export const clientIdOk = (id) => typeof id === "string" && CLIENT_ID.test(id);

const THREAD_GONE = "That thread is not here any more.";

async function messageByClientId(db, orgId, authorLogin, clientId, creation = null) {
  if (creation) {
    const isBusiness = creation.key.startsWith('b:');
    const sameRoom = isBusiness ? ` AND EXISTS(SELECT 1 FROM businesses b WHERE b.org_id=?1 AND 'b:'||b.slug=?4 AND b.created_at=?6 AND b.private=?7)` : '';
    // Return the row from the same SELECT that proves the current grant;
    // a separate getMessage after checking access would reopen the race.
    return db.prepare(`SELECT m.*, td.title AS thread_title, td.version AS thread_version,
      COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id=m.org_id AND 'agent:'||ca.id=m.author_login),
        (SELECT 'Webhook · '||h.name FROM hx_room_hooks h WHERE h.org_id=m.org_id AND h.channel=m.channel AND 'webhook:'||h.id=m.author_login)) AS author_name
      FROM channel_messages m LEFT JOIN users u ON u.login=m.author_login
      LEFT JOIN channel_thread_details td ON td.org_id=m.org_id AND td.message_id=m.id
      WHERE m.org_id=?1 AND m.author_login=?2 AND m.client_id=?3 AND m.channel=?4
        AND ${conversationWriteAuthority('?1','?4','?5')}
        AND EXISTS(SELECT 1 FROM users actor WHERE actor.github_id=?5 AND actor.login=?2)${sameRoom}`)
      .bind(orgId, authorLogin, clientId, creation.key, creation.actorId, ...(isBusiness ? [creation.room.createdAt, Number(creation.room.private)] : [])).first();
  }
  const hit = await db
    .prepare("SELECT id FROM channel_messages WHERE org_id = ?1 AND author_login = ?2 AND client_id = ?3")
    .bind(orgId, authorLogin, clientId)
    .first();
  return hit ? getMessage(db, orgId, hit.id) : null;
}

/// A send naming an upload that is not there any more: swept unsent, or
/// gone with its message. Said, so the file can be attached again, rather
/// than sent without it.
const FILES_GONE = "A file in this message is no longer there. Attach it again.";

export async function postMessage(db, { orgId, key, authorLogin, body, kind = "message", cardId = null, parentId = null, replyTo = null, withFiles = false, files = null, clientId = null, alsoChannel = false, onBehalfOf = null, roomHookSource = false, agentRequest = null, deliveryTasks = false, deliveryBoundary = null, assignmentFence = null, workflowNotice = null, creationActorId = null, creationRoomSnapshot = null, conversationActorId = null, mcpAuthority = null, automationOfferId = null, workflowFence = null, followupFence = null }) {
  const creation = creationActorId !== null;
  if (mcpAuthority && (!conversationActorId || !['chat:write', 'chat:schedule'].includes(mcpAuthority.scope) || Boolean(mcpAuthority.tokenId) === Boolean(mcpAuthority.grantId))) return { error: 'Invalid connection authority.', status: 403 };
  if (conversationActorId !== null && (typeof conversationActorId !== 'string' || !conversationActorId || creation || assignmentFence || workflowNotice || roomHookSource || kind !== 'message')) return { error: 'Invalid conversation author.', status: 403 };
  if (automationOfferId != null && (typeof automationOfferId !== "string" || !/^[0-9a-f-]{36}$/i.test(automationOfferId) || kind !== "agent" || !parentId)) return { error: "Invalid Automation offer reference.", status: 400 };
  if (creation && (typeof creationActorId !== 'string' || !creationActorId || typeof key !== 'string' || kind !== 'message' || parentId || replyTo || cardId || files || withFiles || assignmentFence || workflowNotice || agentRequest || roomHookSource || deliveryTasks || alsoChannel || onBehalfOf || !clientIdOk(clientId) ||
    (key.startsWith('b:') && (!creationRoomSnapshot || typeof creationRoomSnapshot.createdAt !== 'string' || !creationRoomSnapshot.createdAt || typeof creationRoomSnapshot.private !== 'boolean')))) return {error:'Invalid app source message.',status:403};
  if (!creation && creationRoomSnapshot) return {error:'Invalid app source message.',status:403};
  const creationFence = creation ? { key, actorId: creationActorId, room: creationRoomSnapshot } : null;
  if(workflowNotice && (kind!=='ai'||authorLogin!=='__workflow'||!parentId||files||withFiles||assignmentFence||agentRequest||roomHookSource||typeof workflowNotice.workflowId!=='string'||typeof workflowNotice.generation!=='string'||typeof workflowNotice.recipientId!=='string'))return {error:'Invalid workflow notice.',status:403};
  if (roomHookSource && (!parentId || kind !== 'agent' || !authorLogin?.startsWith('agent:'))) return {error:'Invalid webhook reply.',status:403};
  if(assignmentFence && (kind!=='agent' || !parentId || files?.ids?.length || withFiles || typeof assignmentFence.assignmentId!=='string' || !Number.isSafeInteger(assignmentFence.generation) || typeof assignmentFence.sourceId!=='string' || typeof assignmentFence.sourceBody!=='string' || typeof assignmentFence.sourceAuthor!=='string'))return {error:'Invalid execution reply.',status:403};
  if (workflowFence && (typeof workflowFence.runId !== 'string' || !workflowFence.runId || typeof workflowFence.ownerId !== 'string' || !workflowFence.ownerId || files?.ids?.length || withFiles || creation || assignmentFence || workflowNotice || conversationActorId || mcpAuthority || followupFence)) return {error:'Invalid workflow effect authority.',status:403};
  if (followupFence && (typeof followupFence.id !== 'string' || !followupFence.id || typeof followupFence.ownerId !== 'string' || !followupFence.ownerId || files?.ids?.length || withFiles || creation || assignmentFence || workflowNotice || conversationActorId || mcpAuthority || workflowFence)) return {error:'Invalid follow-up effect authority.',status:403};
  const text = String(body || "").replace(/\r\n/g, "\n").trim();
  const remembered = clientIdOk(clientId) ? clientId : null;
  // A picture on its own is something said. A retry of one has had its
  // files claimed already, and is answered below with what it made.
  if (!text && !withFiles && !files?.gone && !remembered) return { error: "Write something first." };
  if (text.length > MAX_MESSAGE_CHARS) return { error: `That is longer than ${MAX_MESSAGE_CHARS} characters.` };
  if (clientId != null && clientId !== "" && !clientIdOk(clientId)) return { error: "That send cannot be tried again.", status: 400 };
  if (parentId) {
    // A reply goes under a message in this same conversation, one level deep.
    // A deleted one is a tombstone, not a thread: nothing new goes under it.
    const parent = await getMessage(db, orgId, parentId);
    if (!parent || parent.deleted_at || parent.channel !== key || parent.parent_id) return { error: THREAD_GONE, code: "thread_gone" };
  }
  // A retry of a send that already landed gets that message back, before
  // anything about it is checked again: it was fine when it was written.
  if (remembered && authorLogin) {
    const prior = await messageByClientId(db, orgId, authorLogin, remembered, creationFence);
    if (prior) return { row: prior, replay: true };
  }
  if (files?.gone) return { error: FILES_GONE, code: "files_gone", status: 409 };
  if (!text && !withFiles) return { error: "Write something first." };
  if (replyTo) {
    // An inline reply answers a message where it is read: the conversation
    // for a message, the same thread for a reply in one. Gone, unsent or
    // somewhere else are refused alike, so the refusal says nothing of
    // what another conversation holds. Only something somebody said — not
    // a "joined" line or another notice — can be answered.
    const original = await getMessage(db, orgId, replyTo);
    const here = original && original.channel === key && !original.deleted_at
      && ["message", "ai", "agent"].includes(original.kind)
      && (parentId ? original.id === parentId || original.parent_id === parentId : !original.parent_id);
    if (!here) return { error: "The message you are replying to is not here any more.", code: "reply_gone" };
  }
  const id = crypto.randomUUID();
  // Strictly after the channel's last message, so two sent in the same
  // millisecond still read in the order they were sent.
  const now = new Date().toISOString();
  const offerValue = automationOfferId ? `'${automationOfferId}'` : "NULL";
  const values = [id, orgId, key, authorLogin, kind, text, cardId, now, parentId, replyTo || null, remembered, parentId && alsoChannel ? 1 : 0, kind === "agent" && onBehalfOf ? onBehalfOf : null];
  const marks = values.map((_, i) => `?${i + 1}`).join(", ");
  const dispatch = agentRequest ? await agentRequestStatement(db,{orgId,row:{id,channel:key,author_login:authorLogin,kind,body:text,parent_id:parentId},...agentRequest}) : null;
  const deliveries = deliveryTasks ? messageDeliveryStatements(db, orgId, id, deliveryBoundary) : [];
  try {
    // A reply is written only while its parent is still there, in the same
    // statement: a thread deleted after the check above takes no reply.
    const parentLive = "(?9 IS NULL OR EXISTS (SELECT 1 FROM channel_messages WHERE org_id = ?2 AND id = ?9 AND deleted_at IS NULL))" + (roomHookSource ? ` AND ${roomHookReplyGuard}` : "");
    const executionLive = assignmentFence ? ` AND EXISTS (SELECT 1 FROM hx_agent_assignments a JOIN channel_messages s ON s.org_id=a.org_id AND s.id=a.source_message_id
      WHERE a.org_id=?2 AND a.id=?14 AND a.generation=?15 AND a.status='running' AND 'agent:'||a.current_agent_id=?4 AND a.channel=?3 AND a.thread_id=?9
      AND s.channel=a.channel AND s.kind='message' AND COALESCE(s.parent_id,s.id)=a.thread_id AND s.id=?16 AND s.body=?17 AND s.author_login=?18 AND COALESCE(s.parent_id,'')=?19 AND s.deleted_at IS NULL
      AND ${assignmentReplyAuthority('a')})` : '';
    const noticeLive=workflowNotice?` AND ${workflowNoticeGuard}`:'';
    const noticeValues=workflowNotice?[workflowNotice.workflowId,workflowNotice.generation||'',workflowNotice.recipientId,workflowNotice.budgetNoticeId||'',workflowNotice.scheduleSkipNoticeId||'']:[];
    const fenceValues=assignmentFence?[assignmentFence.assignmentId,assignmentFence.generation,assignmentFence.sourceId,assignmentFence.sourceBody,assignmentFence.sourceAuthor,assignmentFence.sourceParent || '']:[];
    const sameCreationRoom=creation && key.startsWith('b:') ? ` AND EXISTS(SELECT 1 FROM businesses b WHERE b.org_id=?2 AND 'b:'||b.slug=?3 AND b.created_at=?15 AND b.private=?16)` : '';
    const creationLive=creation?` AND ${conversationWriteAuthority('?2','?3','?14')} AND EXISTS(SELECT 1 FROM users WHERE github_id=?14 AND login=?4)${sameCreationRoom}`:'';
    const creationValues=creation?[creationActorId,...(key.startsWith('b:')?[creationRoomSnapshot.createdAt,Number(creationRoomSnapshot.private)]:[])]:[];
    const actorParam = files?.ids?.length ? '?15' : '?14';
    const actorLive = conversationActorId ? ` AND ${conversationWriteAuthority('?2', '?3', actorParam)} AND EXISTS(SELECT 1 FROM users WHERE github_id=${actorParam} AND login=?4)` : '';
    const actorValues = conversationActorId ? [conversationActorId] : [];
    const grantStart = files?.ids?.length ? 16 : 15;
    const [source, action, at] = [grantStart, grantStart + 1, grantStart + 2].map(i => `?${i}`);
    const grantScopes = alias => `EXISTS(SELECT 1 FROM json_each(${alias}.scopes) WHERE value=${action})
      AND (substr(?3,1,3)!='dm:' AND substr(?3,1,2)!='g:' OR EXISTS(SELECT 1 FROM json_each(${alias}.scopes) WHERE value='chat:dm'))
      AND (NOT EXISTS(SELECT 1 FROM businesses b WHERE b.org_id=?2 AND 'b:'||b.slug=?3 AND b.private=1) OR EXISTS(SELECT 1 FROM json_each(${alias}.scopes) WHERE value='chat:private'))`;
    const grantLive = !mcpAuthority ? '' : mcpAuthority.grantId
      ? ` AND EXISTS(SELECT 1 FROM mcp_oauth_grants g JOIN mcp_oauth_clients c ON c.id=g.client_id JOIN memberships member ON member.org_id=g.org_id AND member.user_github_id=g.user_id AND member.created_at=g.membership_since
          WHERE g.id=${source} AND g.org_id=?2 AND g.user_id=${actorParam} AND g.revoked_at IS NULL AND g.expires_at>${at} AND c.disabled_at IS NULL AND ${grantScopes('g')})`
      : ` AND EXISTS(SELECT 1 FROM api_tokens token WHERE token.id=${source} AND token.org_id=?2 AND token.github_id=${actorParam} AND token.expires_at>${at} AND ${grantScopes('token')})`;
    const grantValues = mcpAuthority ? [mcpAuthority.grantId || mcpAuthority.tokenId, mcpAuthority.scope, mcpAuthority.grantId ? Date.now() : new Date().toISOString()] : [];
    const workflowFenceStart = values.length + fenceValues.length + noticeValues.length + creationValues.length + actorValues.length + grantValues.length + 1;
    const workflowFenceLive = workflowFence ? ` AND ${workflowEffectAuthority({
      org: '?2', runId: `?${workflowFenceStart}`, ownerId: `?${workflowFenceStart + 1}`,
      channel: '?3', agentId: workflowFence.agentId ? `?${workflowFenceStart + 2}` : null,
    })}` : '';
    const workflowFenceValues = workflowFence ? [workflowFence.runId, String(workflowFence.ownerId), ...(workflowFence.agentId ? [workflowFence.agentId] : [])] : [];
    const followupFenceStart = workflowFenceStart + workflowFenceValues.length;
    const followupFenceLive = followupFence ? ` AND ${followupEffectAuthority({
      org: '?2', followupId: `?${followupFenceStart}`, ownerId: `?${followupFenceStart + 1}`, channel: '?3',
      agentId: followupFence.agentId ? `?${followupFenceStart + 2}` : null,
    })}` : '';
    const followupFenceValues = followupFence ? [followupFence.id, String(followupFence.ownerId), ...(followupFence.agentId ? [followupFence.agentId] : [])] : [];

    if (files?.ids?.length) {
      // The message and its files in one step, all or none: its uploads are
      // claimed, the message is written only if every one of them still
      // could be (the sweep of unsent ones may have taken one since they
      // were looked at), and a claim whose message was not written is let
      // go. A send that fails part way leaves no message missing its files,
      // and a retry of it is a send like the first.
      const done = await db.batch([
        claimFiles(db, { orgId, key, login: files.login, messageId: id, ids: files.ids }),
        db.prepare(`INSERT INTO channel_messages (id, org_id, channel, author_login, kind, body, card_id, created_at, parent_id, reply_to_id, client_id, also_channel, on_behalf_of, automation_offer_id) SELECT ${marks}, ${offerValue}
                    WHERE ${parentLive}${actorLive}${grantLive} AND (SELECT COUNT(*) FROM message_files WHERE org_id = ?2 AND message_id = ?1) = ?${values.length + 1}`)
          .bind(...values, files.ids.length, ...actorValues, ...grantValues),
        db.prepare("UPDATE message_files SET message_id = NULL WHERE org_id = ?1 AND message_id = ?2 AND NOT EXISTS (SELECT 1 FROM channel_messages WHERE org_id = ?1 AND id = ?2)")
          .bind(orgId, id),
        ...(dispatch ? [dispatch] : []),
        ...deliveries,
      ]);
      if (!done[1].meta?.changes) {
        if (conversationActorId) return { error: 'Conversation access or attachments changed.', status: 403 };
        if (parentId && !(await db.prepare("SELECT 1 FROM channel_messages WHERE org_id = ?1 AND id = ?2 AND deleted_at IS NULL").bind(orgId, parentId).first())) {
          return { error: THREAD_GONE, code: "thread_gone" };
        }
        return { error: FILES_GONE, code: "files_gone", status: 409 };
      }
    } else {
      const insert = db.prepare(`INSERT INTO channel_messages (id, org_id, channel, author_login, kind, body, card_id, created_at, parent_id, reply_to_id, client_id, also_channel, on_behalf_of, automation_offer_id) SELECT ${marks}, ${offerValue} WHERE ${parentLive}${executionLive}${noticeLive}${creationLive}${actorLive}${grantLive}${workflowFenceLive}${followupFenceLive}`).bind(...values,...fenceValues,...noticeValues,...creationValues,...actorValues,...grantValues,...workflowFenceValues,...followupFenceValues);
      const put = dispatch || deliveries.length ? (await db.batch([insert,...(dispatch ? [dispatch] : []),...deliveries]))[0] : await insert.run();
      if(conversationActorId && !put.meta?.changes)return {error:'Conversation access changed.',status:403};
      if(creation && !put.meta?.changes)return {error:'No such room.',status:403};
      if(workflowNotice && !put.meta?.changes)return {error:'Workflow notice access changed.',code:'notice_changed',status:409};
      if (assignmentFence && !put.meta?.changes)return {error:'Execution access changed.',code:'execution_changed',status:409};
      if (workflowFence && !put.meta?.changes)return {error:'Workflow source, Agent, or conversation access changed.',code:'workflow_access_changed',status:409};
      if (followupFence && !put.meta?.changes)return {error:'Follow-up source, Agent, or conversation access changed.',code:'followup_access_changed',status:409};
      if (parentId && !put.meta?.changes) return roomHookSource ? {error:"Webhook access changed.",code:"webhook_revoked",status:403} : { error: THREAD_GONE, code: "thread_gone" };
    }
  } catch (err) {
    if (remembered && authorLogin) {
      const prior = await messageByClientId(db, orgId, authorLogin, remembered, creationFence);
      if (prior) return { row: prior, replay: true };
      if (creation) {
        // A duplicate request belonging to another room must not expose it.
        const duplicate = await db.prepare('SELECT 1 FROM channel_messages WHERE org_id=? AND author_login=? AND client_id=?').bind(orgId,authorLogin,remembered).first();
        if (duplicate) return { error: 'The source conversation changed. Start a new generation request.', status: 409 };
      }
    }
    throw err;
  }
  await mirrorIds(db, orgId, [id]);
  if (creation) {
    const row = await messageByClientId(db, orgId, authorLogin, remembered, creationFence);
    return row ? { row } : { error: 'No such room.', status: 403 };
  }
  return { row: await getMessage(db, orgId, id) };
}

export async function linkCard(db, orgId, messageId, cardId) {
  await db.prepare("UPDATE channel_messages SET card_id = ?3 WHERE org_id = ?1 AND id = ?2 AND card_id IS NULL")
    .bind(orgId, messageId, cardId).run();
}

/// The conversation before (and including) a message, as the AI reads it:
/// one line per message, names not logins, oldest first. An inline reply
/// says what it answers, as its reader sees over it — so the AI knows which
/// message "this" is, and is shown one too old to be among these lines.
export async function transcriptUpTo(db, orgId, key, createdAt, { limit = 24, skip = null, threadId = null, throughId = null } = {}) {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.parent_id, m.kind, m.body, m.created_at, m.reply_to_id, COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name, m.author_login,
              (SELECT ca.handle FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login) AS agent_handle,
              (SELECT group_concat(f.name, ', ') FROM message_files f WHERE f.org_id = m.org_id AND f.message_id = m.id) AS file_names
         FROM channel_messages m
         LEFT JOIN users u ON u.login = m.author_login
        WHERE m.org_id = ?1 AND m.channel = ?2 AND m.created_at <= ?3 AND m.deleted_at IS NULL AND m.kind != 'joined'
          AND (?5 IS NULL OR m.id = ?5 OR m.parent_id = ?5)
          AND (?6 IS NULL OR m.created_at < ?3 OR m.rowid <= (SELECT rowid FROM channel_messages WHERE org_id = ?1 AND channel = ?2 AND id = ?6))
        ORDER BY CASE WHEN m.id = ?5 THEN 0 ELSE 1 END, m.created_at DESC, m.rowid DESC LIMIT ?4`
    )
    .bind(orgId, key, createdAt, skip ? limit * 3 : limit, threadId, throughId)
    .all();
  // `skip`: rows left out — talk with the agents, for a decision.
  const kept = skip ? (results || []).filter((r) => !skip({ ...r, channel: key })).slice(0, limit) : (results || []);
  const originals = await originalsOf(db, orgId, kept);
  const answers = (r, max) => {
    const o = r.reply_to_id ? originals.get(r.reply_to_id) : null;
    // Never one from another conversation, one unsent, or one `skip`
    // leaves out of these lines.
    if (!o || o.deleted_at || o.channel !== key || (skip && skip(o))) return "";
    if (threadId && o.id !== threadId && o.parent_id !== threadId) return "";
    if (o.created_at > createdAt || (throughId && o.created_at === createdAt && !kept.some((r) => r.id === o.id))) return "";
    const said = String(o.body || "").replace(/\s+/g, " ").trim() || (o.file_name ? `[attached: ${o.file_name}]` : "");
    return ` (replying to ${o.kind === "ai" ? "AI" : (o.author_name || "someone")}: "${said.length > max ? `${said.slice(0, max)}…` : said}")`;
  };
  return kept.reverse().sort((a, b) => a.id === threadId ? -1 : b.id === threadId ? 1 : 0).map((r, i, all) => {
    // An agent says so, with its handle: an agent reading the thread tells
    // its own earlier answers from another agent's, and both from people.
    const who = r.kind === "ai" ? "AI" : r.agent_handle ? `${r.author_name || r.agent_handle} (agent @${r.agent_handle})` : (r.author_name || "someone");
    const attached = r.file_names ? ` [attached: ${String(r.file_names).slice(0, 200)}]` : "";
    // The newest line is the one that asks: what it answers comes as long
    // as a line of its own would. The rest carry the short quote people see.
    const answered = answers(r, i === all.length - 1 ? 500 : QUOTE_CHARS);
    return `${String(r.created_at).slice(5, 16).replace("T", " ")} ${who}${answered}: ${String(r.body).replace(/\s+/g, " ").slice(0, 500)}${attached}`;
  });
}

/// What a business's channel has said lately, for anything that writes
/// about that business: "Ask anything" on its cards, routines about it.
export async function recentBusinessTalk(db, orgId, slugs, { since, limit = 30 } = {}) {
  const keys = [...new Set((slugs || []).filter(Boolean))].slice(0, 20).map((s) => `b:${s}`);
  const where = (keys.length ? `AND m.channel IN (${keys.map((_, i) => `?${i + 3}`).join(", ")})` : "AND m.channel LIKE 'b:%'")
    // What a private channel said stays in it: this feeds the AI's answers
    // on cards and routines anyone in the workspace may read.
    + " AND NOT EXISTS (SELECT 1 FROM businesses b WHERE b.org_id = ?1 AND 'b:' || b.slug = m.channel AND b.private = 1)";
  const { results } = await db
    .prepare(
      `SELECT m.channel, m.kind, m.body, m.created_at, COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name FROM channel_messages m
         LEFT JOIN users u ON u.login = m.author_login
        WHERE m.kind != 'agent' AND m.org_id = ?1 AND m.created_at >= ?2 AND m.deleted_at IS NULL ${where}
        ORDER BY m.created_at DESC LIMIT ${Math.max(1, Math.min(100, limit))}`
    )
    .bind(orgId, since || "1970-01-01", ...keys)
    .all();
  return (results || []).reverse().map((r) => ({
    channel: `#${r.channel.slice(2)}`,
    who: r.kind === "ai" ? "AI" : (r.author_name || "someone"),
    text: String(r.body).replace(/\s+/g, " ").slice(0, 400),
    when: r.created_at,
  }));
}

/// Every conversation this person can see, with its latest message — the
/// sidebar's activity. Business channels, and direct ones they are in.
export async function channelActivity(db, orgId, viewerLogin, members) {
  // Clients can keep the last tied row as the preview. Use the original
  // read when there is a tie, in the same snapshot as the index seeks.
  // LIMIT 0 skips the original scan when the seeks found no tie.
  const previewColumns = `m.id, m.channel, m.body, m.kind, m.created_at, m.author_login,
    COALESCE(u.name,
      (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login),
      (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)
    ) AS author_name,
    (SELECT f.name FROM message_files f WHERE f.org_id = m.org_id AND f.message_id = m.id ORDER BY f.created_at LIMIT 1) AS file_name`;
  const { results } = await db
    .prepare(
      `WITH RECURSIVE room_keys(channel) AS (
         SELECT MIN(channel) FROM channel_messages WHERE org_id = ?1
         UNION ALL
         SELECT (
           SELECT MIN(next.channel) FROM channel_messages next
            WHERE next.org_id = ?1 AND next.channel > room.channel
         ) FROM room_keys room WHERE room.channel IS NOT NULL
       ),
       latest_rows AS MATERIALIZED (
         SELECT room.channel, (
           SELECT newest.rowid FROM channel_messages newest
            WHERE newest.org_id = ?1 AND newest.channel = room.channel
              AND newest.deleted_at IS NULL AND (newest.parent_id IS NULL OR newest.also_channel = 1) AND newest.kind != 'joined'
            ORDER BY newest.created_at DESC LIMIT 1
         ) AS message_rowid
           FROM room_keys room WHERE room.channel IS NOT NULL
       ),
       timestamp_tie AS MATERIALIZED (
         SELECT 1 FROM latest_rows latest
           CROSS JOIN channel_messages m ON m.rowid = latest.message_rowid AND m.org_id = ?1
          WHERE EXISTS (
            SELECT 1 FROM channel_messages tied
             WHERE tied.org_id = ?1 AND tied.channel = latest.channel AND tied.created_at = m.created_at
               AND tied.rowid != m.rowid
               AND tied.deleted_at IS NULL AND (tied.parent_id IS NULL OR tied.also_channel = 1) AND tied.kind != 'joined'
          )
          LIMIT 1
       ),
       legacy AS (
         SELECT ${previewColumns}
           FROM channel_messages m
           JOIN (SELECT channel, MAX(created_at) AS at FROM channel_messages
                  WHERE org_id = ?1 AND deleted_at IS NULL AND (parent_id IS NULL OR also_channel = 1) AND kind != 'joined' GROUP BY channel) latest
             ON latest.channel = m.channel AND latest.at = m.created_at
           LEFT JOIN users u ON u.login = m.author_login
          WHERE m.org_id = ?1 AND m.deleted_at IS NULL AND (m.parent_id IS NULL OR m.also_channel = 1) AND m.kind != 'joined'
          LIMIT CASE WHEN EXISTS (SELECT 1 FROM timestamp_tie) THEN -1 ELSE 0 END
       )
       SELECT ${previewColumns}
         FROM latest_rows latest
         CROSS JOIN channel_messages m ON m.rowid = latest.message_rowid AND m.org_id = ?1
         LEFT JOIN users u ON u.login = m.author_login
        WHERE NOT EXISTS (SELECT 1 FROM timestamp_tie)
       UNION ALL
       SELECT * FROM legacy`
    )
    .bind(orgId)
    .all();
  const access = await accessFor(db, orgId, viewerLogin);
  const out = [];
  for (const r of results || []) {
    const view = viewOf(r.channel, viewerLogin, members, access);
    if (!view) continue;
    out.push({
      // For the caller to put the preview in the reader's language; not sent.
      _row: { id: r.id, body: r.body },
      channel: view,
      lastAt: r.created_at,
      preview: (String(r.body).replace(/\s+/g, " ").trim() || (r.file_name ? `📎 ${r.file_name}` : "")).slice(0, 120),
      lastBy: r.kind === "ai" ? null : (r.author_login === viewerLogin ? "me" : (r.author_name || null)),
    });
  }
  return out;
}


// ---- Reading: where each person is up to, what is new for them ----

/// Read up to `at` (now, if not given). Never moves backwards.
export async function markRead(db, orgId, login, key, at, versioned = false) {
  const parsed = at ? Date.parse(at) : NaN;
  // A clock ahead of the server must not mark a message read that has not
  // been written yet. A clock behind keeps the earlier moment the person saw.
  const when = Number.isNaN(parsed) ? new Date().toISOString() : new Date(Math.min(parsed, Date.now())).toISOString();
  const state = await db.prepare(
    `INSERT INTO channel_reads (org_id, login, channel, last_read_at, read_version) VALUES (?1, ?2, ?3, ?4, 1)
     ON CONFLICT (org_id, login, channel) DO UPDATE SET last_read_at = MAX(last_read_at, excluded.last_read_at), read_version = read_version + 1
     RETURNING last_read_at AS lastReadAt, read_version AS readVersion`
  ).bind(orgId, login, key, when).first();
  return versioned ? state : state.lastReadAt;
}

/// An Activity item's name, the same on every device: `m:<message>` for a
/// mention, reply or keyword, `r:<message>:<hash>` for one reaction.
function reactionKey(messageId, byLogin, emoji) {
  let h = 0;
  for (const ch of `${byLogin}|${emoji}`) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return `r:${messageId}:${h.toString(36)}`;
}

/// Activity items looked at, wherever: kept so every other device stops
/// calling them new. Only names that look like one are kept.
export async function markActivitySeen(db, orgId, login, keys) {
  const valid = [...new Set((Array.isArray(keys) ? keys : []).map(String))]
    .filter((k) => /^(m:[A-Za-z0-9_-]{1,64}|r:[A-Za-z0-9_-]{1,64}:[a-z0-9]{1,8})$/.test(k))
    .slice(0, 100);
  if (!valid.length) return [];
  const at = new Date().toISOString();
  await db.batch(valid.map((k) => db.prepare(
    "INSERT INTO activity_reads (org_id, login, item, read_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (org_id, login, item) DO NOTHING"
  ).bind(orgId, login, k, at)));
  return valid;
}

/// A reply looked at in Activity is read in its thread too, up to it: Threads
/// stops calling it new, as Activity does for a thread read. Later replies
/// stay new. Returns each thread moved, and how far it is read now.
export async function readThreadsSeenInActivity(db, orgId, login, keys) {
  const ids = [...new Set(keys.filter((k) => k.startsWith("m:")).map((k) => k.slice(2)))];
  if (!ids.length) return [];
  // Only replies this person can read: a name sent here moves nothing else.
  const marks = ids.map((_, i) => `?${i + 3}`).join(", ");
  const { results } = await db.prepare(
    `SELECT m.parent_id AS parent_id, MAX(m.created_at) AS at FROM channel_messages m
      WHERE m.org_id = ?1 AND ${VISIBLE} AND m.id IN (${marks}) AND m.parent_id IS NOT NULL AND m.deleted_at IS NULL GROUP BY m.parent_id`
  ).bind(orgId, login, ...ids).all();
  const out = [];
  for (const r of results || []) {
    const state = await markRead(db, orgId, login, `t:${r.parent_id}`, r.at, true);
    out.push({ thread: r.parent_id, ...state });
  }
  return out;
}

/// "Mark unread from here": read only up to just before this message,
/// even if that is further back than before.
export async function markUnreadFrom(db, orgId, login, key, createdAt, versioned = false) {
  const when = new Date(Date.parse(createdAt) - 1).toISOString();
  const state = await db.prepare(
    `INSERT INTO channel_reads (org_id, login, channel, last_read_at, read_version) VALUES (?1, ?2, ?3, ?4, 1)
     ON CONFLICT (org_id, login, channel) DO UPDATE SET last_read_at = excluded.last_read_at, read_version = read_version + 1
     RETURNING last_read_at AS lastReadAt, read_version AS readVersion`
  ).bind(orgId, login, key, when).first();
  return versioned ? state : state.lastReadAt;
}

/// Every read position this person has, as they name the conversations.
export async function readsFor(db, orgId, login, members, versioned = false) {
  const { results } = await db.prepare("SELECT channel, last_read_at, read_version FROM channel_reads WHERE org_id = ?1 AND login = ?2")
    .bind(orgId, login).all();
  const access = await accessFor(db, orgId, login);
  const out = {};
  for (const r of results || []) {
    const view = r.channel === "activity" || /^app:[a-z0-9_-]{1,32}$/.test(r.channel) ? r.channel : viewOf(r.channel, login, members, access);
    if (view) out[view] = versioned ? {lastReadAt:r.last_read_at,readVersion:r.read_version} : r.last_read_at;
  }
  return out;
}

/// Where this person can read: every public channel and the private ones
/// they are in — for a guest, only the channels they were let into — their
/// own DMs, and their group DMs. (`?1` the workspace, `?2` the login.)
/// viewOf with their access checks each row again, but the rule is whole
/// here, as mayRead has it, so it holds before a LIMIT: a guest's search
/// was cut to its newest 30 matches first, and matches in public channels
/// they cannot read could fill them and hide every one they can.
export const VISIBLE = `(
  (m.channel LIKE 'b:%' AND (
     EXISTS (SELECT 1 FROM conversation_members c WHERE c.org_id = ?1 AND c.channel = m.channel AND c.login = ?2)
     OR (NOT EXISTS (SELECT 1 FROM businesses b WHERE b.org_id = ?1 AND 'b:' || b.slug = m.channel AND b.private = 1)
         AND NOT EXISTS (SELECT 1 FROM memberships ms JOIN users gu ON gu.github_id = ms.user_github_id
                          WHERE ms.org_id = ?1 AND gu.login = ?2 AND LOWER(ms.role) = 'guest'))))
  OR m.channel LIKE 'dm:' || ?2 || '|%' OR m.channel LIKE 'dm:%|' || ?2
  OR (m.channel LIKE 'g:%' AND EXISTS (SELECT 1 FROM conversation_members c WHERE c.org_id = ?1 AND c.channel = m.channel AND c.login = ?2)))`;

// Select one root and its replies through the message and parent indexes.
const inboxThreadScope = (slot) => `AND m.id IN (
  SELECT id FROM channel_messages WHERE org_id = ?1 AND parent_id = ?${slot}
  UNION ALL SELECT ?${slot})`;

export async function replyInboxDeliveries(db, orgId, row, members, logins) {
  const parentId = row.parent_id;
  const readers = members.filter(member => !String(member.login).startsWith("agent:") && (!logins || logins.includes(member.login)));
  const roomLogins = row.channel.startsWith("b:") ? new Set(readers.map(member => member.login)) : undefined;
  const since = (days) => new Date(Date.now() - days * 86400000).toISOString();
  const [history, left, keywords, original] = await Promise.all([
    db.prepare(`SELECT m.id, m.author_login, m.created_at, m.body, m.deleted_at FROM channel_messages m
      WHERE m.org_id = ?1 AND m.channel = ?2 AND (m.created_at >= ?3 OR m.id = ?4) ${inboxThreadScope(4)}
        AND (m.deleted_at IS NULL OR (m.id = ?4 AND m.keep_replies = 1))`)
      .bind(orgId, row.channel, since(90), parentId).all(),
    db.prepare("SELECT login FROM channel_thread_leaves WHERE org_id=?1 AND message_id=?2").bind(orgId, parentId).all(),
    keywordsIn(db, orgId),
    row.reply_to_id && db.prepare("SELECT author_login FROM channel_messages WHERE org_id=?1 AND channel=?2 AND id=?3 AND deleted_at IS NULL")
      .bind(orgId, row.channel, row.reply_to_id).first(),
  ]);
  const entries = history.results || [];
  if (!entries.some(entry => entry.id === parentId)) return [];
  const affected = new Set([row.author_login, original?.author_login]);
  const recent = since(30);
  for (const entry of entries) {
    affected.add(entry.author_login);
    if ((entry.created_at >= recent || entry.id === parentId) && !entry.deleted_at) {
      for (const member of resolveMentions(entry.body, members, { online: NOBODY, roomLogins })) affected.add(member.login);
    }
  }
  for (const { login, keywords: words } of keywords) if (keywordHit(row.body, words)) affected.add(login);
  for (const entry of left.results || []) affected.delete(entry.login);
  return readers.filter(member => affected.has(member.login)).map(({ login }) => ({
    to: login,
    channel: row.channel,
    event: customEvent("channel_inbox_changed", {
      orgId, channel: viewOf(row.channel, login, members), parentId,
    }),
  }));
}

/// The Activity inbox: messages that name you, replies in threads you
/// started or answered in or inline to what you wrote, and your keywords
/// said anywhere you can read — the last 30 days, newest first.
export async function activityFeed(db, orgId, login, members, { days = 30, limit = 60, parentId = null } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const [recent, mine, read, kw, left] = await Promise.all([
    db.prepare(
      `SELECT m.*, COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name,
              (SELECT o.author_login FROM channel_messages o WHERE o.org_id = m.org_id AND o.id = m.reply_to_id AND o.channel = m.channel AND o.deleted_at IS NULL) AS reply_to_login
         FROM channel_messages m LEFT JOIN users u ON u.login = m.author_login
        WHERE m.org_id = ?1 AND ${VISIBLE} AND m.deleted_at IS NULL AND m.created_at >= ?3
          AND (m.author_login IS NULL OR m.author_login != ?2)
          ${parentId ? inboxThreadScope(4) : ""}
        ORDER BY m.created_at DESC LIMIT 500`
    ).bind(orgId, login, since, ...(parentId ? [parentId] : [])).all(),
    db.prepare(
      `SELECT DISTINCT COALESCE(m.parent_id, m.id) AS thread FROM channel_messages m
        WHERE m.org_id = ?1 AND m.author_login = ?2 AND m.deleted_at IS NULL AND m.created_at >= ?3
          ${parentId ? inboxThreadScope(4) : ""}`
    ).bind(orgId, login, new Date(Date.now() - 90 * 86400000).toISOString(), ...(parentId ? [parentId] : [])).all(),
    db.prepare("SELECT last_read_at FROM channel_reads WHERE org_id = ?1 AND login = ?2 AND channel = 'activity'").bind(orgId, login).first(),
    db.prepare("SELECT notify_keywords FROM users WHERE login = ?1").bind(login).first().catch(() => null),
    db.prepare("SELECT message_id FROM channel_thread_leaves WHERE org_id = ?1 AND login = ?2").bind(orgId, login).all(),
  ]);
  const threads = new Set((mine.results || []).map((r) => r.thread));
  const leftThreads = new Set((left.results || []).map((r) => r.message_id));
  const keywords = parseKeywords(kw?.notify_keywords);
  const access = await accessFor(db, orgId, login);
  // "@here" was for whoever was at the app then — a push, not a later
  // entry in Activity; "@channel" is for everyone.
  const names = new Map();
  for (const row of recent.results || []) {
    if (!row.body) { names.set(row.id, false); continue; }
    const hasRoomMention = String(row.channel || '').startsWith('b:') && mentionTokens(row.body).some(isRoomMention);
    const isCurrentPerson = hasRoomMention && (members || []).some(member => member.login === login && !String(member.login).startsWith('agent:'));
    const roomLogins = isCurrentPerson && mayRead(row.channel, access) ? new Set([login]) : undefined;
    names.set(row.id, resolveMentions(row.body, members, { online: NOBODY, roomLogins }).some((m) => m.login === login));
  }
  // Named in a thread — in its first message or in a reply — is being in
  // it, as Threads has it: the replies after that are yours here too. Left
  // out, Threads kept such a thread new after its mention was seen here,
  // and both had to be opened.
  const namedAt = new Map();
  for (const r of recent.results || []) {
    if (!names.get(r.id)) continue;
    const thread = r.parent_id || r.id;
    if (!namedAt.has(thread) || r.created_at < namedAt.get(thread)) namedAt.set(thread, r.created_at);
  }
  const picked = [];
  for (const r of recent.results || []) {
    if (leftThreads.has(r.parent_id || r.id)) continue;
    const mention = names.get(r.id);
    // A reply: in a thread you are in, or inline to what you wrote.
    const inThread = r.parent_id && (threads.has(r.parent_id) || (namedAt.has(r.parent_id) && r.created_at > namedAt.get(r.parent_id)));
    const reply = inThread || r.reply_to_login === login;
    const keyword = !mention && !reply ? keywordHit(r.body, keywords) : null;
    if (!mention && !reply && !keyword) continue;
    picked.push({ row: r, type: mention ? "mention" : reply ? "reply" : "keyword", keyword });
    if (picked.length >= limit) break;
  }
  const lastRead = read?.last_read_at || "";
  // Each one looked at, on any device, is no longer new anywhere.
  const { results: lookedAt } = await db.prepare("SELECT item FROM activity_reads WHERE org_id = ?1 AND login = ?2 AND read_at >= ?3")
    .bind(orgId, login, since).all().catch(() => ({ results: [] }));
  const looked = new Set((lookedAt || []).map((r) => r.item));
  // Seen where it was said: read up to it in its conversation, or — a
  // reply — in its thread. Such an item is no longer new in Activity
  // either; nobody should have to tick it off twice.
  const { results: readRows } = await db.prepare("SELECT channel, last_read_at, read_version FROM channel_reads WHERE org_id = ?1 AND login = ?2")
    .bind(orgId, login).all().catch(() => ({ results: [] }));
  const readAt = new Map((readRows || []).map((r) => [r.channel, r.last_read_at || ""]));
  const seen = (row, at) => {
    const inConversation = readAt.get(row.channel) || "";
    const inThread = row.parent_id ? (readAt.get(`t:${row.parent_id}`) || "") : "";
    return row.parent_id ? inThread >= at : inConversation >= at;
  };
  // Each entry is decided first, from the rows alone; then only the ones
  // that are kept are drawn, all in one presentation (#845), however many
  // entries point at the same message.
  const entries = [];
  for (const { row, type, keyword } of picked) {
    const view = viewOf(row.channel, login, members, access);
    if (!view) continue;
    const key = `m:${row.id}`;
    entries.push({ row, view, item: { key, type, unread: row.created_at > lastRead && !seen(row, row.created_at) && !looked.has(key), at: row.created_at, ...(keyword ? { keyword } : {}) } });
  }
  // What others said with a reaction to what you wrote: one entry each, as
  // a notification — who, which, on what.
  const { results: reacted } = await db.prepare(
    `SELECT r.emoji AS r_emoji, r.created_at AS r_at, r.login AS r_login, ru.name AS r_name, ru.avatar_url AS r_avatar, m.*, au.name AS author_name
       FROM message_reactions r
       JOIN channel_messages m ON m.id = r.message_id AND m.org_id = r.org_id
       LEFT JOIN users ru ON ru.login = r.login
       LEFT JOIN users au ON au.login = m.author_login
      WHERE r.org_id = ?1 AND m.author_login = ?2 AND r.login != ?2
        AND m.deleted_at IS NULL AND r.created_at >= ?3 ${parentId ? inboxThreadScope(5) : ""}
      ORDER BY r.created_at DESC LIMIT ?4`
  ).bind(orgId, login, since, limit, ...(parentId ? [parentId] : [])).all().catch(() => ({ results: [] }));
  for (const r of reacted || []) {
    const view = viewOf(r.channel, login, members, access);
    if (!view) continue;
    const { r_emoji: emoji, r_at: at, r_login: byLogin, r_name: by, r_avatar: byAvatar, ...row } = r;
    const key = reactionKey(row.id, byLogin, emoji);
    entries.push({ row, view, item: { key, type: "reaction", unread: at > lastRead && !seen(row, at) && !looked.has(key), at, emoji, by: by || null, byAvatar: byAvatar || null } });
  }
  entries.sort((a, b) => String(b.item.at).localeCompare(String(a.item.at)));
  const kept = entries.slice(0, limit);
  const rows = new Map();
  const views = new Map();
  for (const { row, view } of kept) if (!rows.has(row.id)) { rows.set(row.id, row); views.set(row.id, view); }
  const drawn = await present(db, orgId, [...rows.values()], login, (r) => views.get(r.id), members);
  const byId = new Map(drawn.map((message, i) => [[...rows.keys()][i], message]));
  return { items: kept.map(({ row, item }) => { const { key, type, ...rest } = item; return { key, type, message: byId.get(row.id), ...rest }; }), lastRead };
}

export async function roomThreads(db, orgId, key, login, view, members, { limit = 20, before, beforeId } = {}) {
  // Unlike the personal Threads inbox, a room directory includes roots with
  // no replies and threads the reader has not participated in. The route
  // resolves membership before passing the room's internal key here.
  const { results = [] } = await db.prepare(`
    WITH summaries AS (
      SELECT m.id, COUNT(r.id) AS reply_count,
        MAX(m.created_at, COALESCE(MAX(r.created_at), m.created_at)) AS activity_at,
        MAX(CASE WHEN m.author_login = ?3 THEN m.created_at ELSE '' END,
            COALESCE(MAX(CASE WHEN r.author_login = ?3 THEN r.created_at END), '')) AS mine_at,
        MAX(CASE WHEN m.author_login != ?3 THEN m.created_at ELSE '' END,
            COALESCE(MAX(CASE WHEN r.author_login != ?3 THEN r.created_at END), '')) AS others_at
      FROM channel_messages m
      LEFT JOIN channel_messages r ON r.org_id = m.org_id AND r.channel = m.channel
        AND r.parent_id = m.id AND r.deleted_at IS NULL
      WHERE m.org_id = ?1 AND m.channel = ?2 AND m.parent_id IS NULL
        AND (m.deleted_at IS NULL OR (m.keep_replies = 1 AND r.id IS NOT NULL))
      GROUP BY m.id
    )
    SELECT m.*, td.title AS thread_title, td.version AS thread_version, u.name AS author_name, s.reply_count, s.activity_at, s.mine_at, s.others_at,
      COALESCE(cr.last_read_at, '') AS thread_read_at
    FROM summaries s JOIN channel_messages m ON m.id = s.id AND m.org_id = ?1
    LEFT JOIN channel_thread_details td ON td.org_id = m.org_id AND td.message_id = m.id
    LEFT JOIN users u ON u.login = m.author_login
    LEFT JOIN channel_reads cr ON cr.org_id = ?1 AND cr.login = ?3 AND cr.channel = 't:' || m.id
    WHERE (?4 IS NULL OR s.activity_at < ?4 OR (s.activity_at = ?4 AND m.id < ?5))
    ORDER BY s.activity_at DESC, m.id DESC LIMIT ?6
  `).bind(orgId, key, login, before || null, beforeId || '', limit + 1).all();
  const rows = results.slice(0, limit);
  if (!rows.length) return { threads: [], nextCursor: null };
  const placeholders = rows.map(() => '?').join(',');
  const { results: replies = [] } = await db.prepare(`
    SELECT ranked.*, u.name AS author_name FROM (
      SELECT m.*, ROW_NUMBER() OVER (PARTITION BY parent_id ORDER BY created_at DESC, rowid DESC) AS position
      FROM channel_messages m WHERE org_id = ? AND channel = ? AND deleted_at IS NULL
        AND parent_id IN (${placeholders})
    ) ranked LEFT JOIN users u ON u.login = ranked.author_login WHERE position <= 2
    ORDER BY created_at ASC, position DESC
  `).bind(orgId, key, ...rows.map(r => r.id)).all();
  const shown = await present(db, orgId, [...rows, ...replies], login, view, members);
  const byId = new Map(shown.map(m => [m.id, m]));
  const threads = rows.map(r => ({
    parent: byId.get(r.id), replies: replies.filter(m => m.parent_id === r.id).map(m => byId.get(m.id)),
    replyCount: r.reply_count, lastReplyAt: r.activity_at,
    unread: r.others_at > [r.thread_read_at, r.mine_at].sort().pop(),
  }));
  const last = rows[rows.length - 1];
  return { threads, nextCursor: results.length > limit ? { before: last.activity_at, beforeId: last.id } : null };
}

/// Threads: every thread this person is in — started, answered, or named
/// in — with a reply in the last 30 days, the newest reply first. Each is
/// its first message, the last two replies, how many there are, and
/// whether one came after they last read it (`t:<parent id>` in
/// channel_reads, or their own last word in it).
export async function threadsFor(db, orgId, login, members, { days = 30, limit = 30, parentId = null } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const [recent, mine] = await Promise.all([
    db.prepare(
      `SELECT m.*, COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name FROM channel_messages m LEFT JOIN users u ON u.login = m.author_login
        WHERE m.org_id = ?1 AND ${VISIBLE} AND m.parent_id IS NOT NULL AND m.deleted_at IS NULL AND m.created_at >= ?3
          ${parentId ? "AND m.parent_id = ?4" : ""}
        ORDER BY m.created_at DESC LIMIT 1000`
    ).bind(orgId, login, since, ...(parentId ? [parentId] : [])).all(),
    db.prepare(
      `SELECT DISTINCT COALESCE(m.parent_id, m.id) AS thread FROM channel_messages m
        WHERE m.org_id = ?1 AND m.author_login = ?2 AND m.deleted_at IS NULL AND m.created_at >= ?3
          ${parentId ? inboxThreadScope(4) : ""}`
    ).bind(orgId, login, new Date(Date.now() - 90 * 86400000).toISOString(), ...(parentId ? [parentId] : [])).all(),
  ]);
  const inThread = new Set((mine.results || []).map((r) => r.thread));
  const { results: leftRows = [] } = await db.prepare("SELECT message_id FROM channel_thread_leaves WHERE org_id=?1 AND login=?2")
    .bind(orgId, login).all();
  const leftThreads = new Set(leftRows.map((row) => row.message_id));
  const named = (row) => Boolean(row.body) && resolveMentions(row.body, members, { online: NOBODY }).some((m) => m.login === login);
  // Replies by thread, newest first, in the order their newest reply came.
  const byParent = new Map();
  for (const r of recent.results || []) {
    if (!byParent.has(r.parent_id)) byParent.set(r.parent_id, []);
    byParent.get(r.parent_id).push(r);
  }
  const access = await accessFor(db, orgId, login);
  const parents = new Map();
  const candidateIds = [...byParent.keys()];
  for (let i = 0; i < candidateIds.length; i += 89) {
    const chunk = candidateIds.slice(i, i + 89);
    const { results = [] } = await db.prepare(
      `SELECT m.*, COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name,
        cr.last_read_at AS thread_read_at
       FROM channel_messages m LEFT JOIN users u ON u.login = m.author_login
       LEFT JOIN channel_reads cr ON cr.org_id = m.org_id AND cr.login = ?2 AND cr.channel = 't:' || m.id
       WHERE m.org_id = ?1 AND m.id IN (${chunk.map((_, j) => `?${j + 3}`).join(',')})`
    ).bind(orgId, login, ...chunk).all();
    for (const parent of results) parents.set(parent.id, parent);
  }
  const selected = [];
  const views = new Map();
  for (const [parentId, replies] of byParent) {
    if (selected.length >= limit) break;
    if (leftThreads.has(parentId)) continue;
    const parentRow = parents.get(parentId);
    if (!parentRow || (parentRow.deleted_at && !parentRow.keep_replies)) continue;
    if (!(parentRow.keep_replies && parentRow.author_login === login) && !inThread.has(parentId) && !named(parentRow) && !replies.some(named)) continue;
    const view = viewOf(parentRow.channel, login, members, access);
    if (!view) continue;
    views.set(parentRow.channel, view);
    const lastMine = replies.find((r) => r.author_login === login)?.created_at || (parentRow.author_login === login ? parentRow.created_at : '');
    const seen = [parentRow.thread_read_at || '', lastMine].sort().pop();
    selected.push({ parentRow, replies: replies.slice(0, 2).reverse(), lastReplyAt: replies[0].created_at,
      unread: replies.some((r) => r.author_login !== login && r.created_at > seen) });
  }
  const shown = await present(db, orgId, selected.flatMap(t => [t.parentRow, ...t.replies]), login, row => views.get(row.channel), members);
  const byId = new Map(shown.map(row => [row.id, row]));
  const out = selected.map(t => ({ parent: byId.get(t.parentRow.id), replies: t.replies.map(row => byId.get(row.id)),
    replyCount: byId.get(t.parentRow.id).replyCount, lastReplyAt: t.lastReplyAt, unread: t.unread }));
  return out;
}

/// Search what was said. `q` may carry Slack's filters:
///   from:@name  from:me        who wrote it
///   in:#channel in:@name       where: a channel, or your DM with someone
///   to:@name                   a DM or group they are in
///   before: after: on: during: a date (YYYY-MM-DD), or a month for during:
///   has:file has:link has:reaction has:thread has:pin
///   is:thread (a reply) is:pinned is:saved is:dm
///   "exact words"   -word (without it)
/// `has` and `is` may repeat; each narrows further.
export function parseQuery(raw) {
  const out = { text: [], phrases: [], not: [], from: null, in: null, to: null, before: null, after: null, on: null, during: null, has: null, is: null, hasList: [], isList: [] };
  const tokens = String(raw || "").trim().match(/-?"[^"]*"|\S+/g) || [];
  for (const token of tokens) {
    const quoted = /^(-?)"([^"]*)"$/.exec(token);
    if (quoted) {
      if (quoted[2].trim()) (quoted[1] ? out.not : out.phrases).push(quoted[2].trim());
      continue;
    }
    const m = /^(from|in|to|before|after|on|during|has|is):(.+)$/i.exec(token);
    if (m) {
      const key = m[1].toLowerCase();
      const value = m[2].replace(/^[@#]/, "");
      if (key === "has" || key === "is") {
        const v = value.toLowerCase();
        out[`${key}List`].push(v);
        if (!out[key]) out[key] = v;
      } else {
        out[key] = value;
        if (key === "in" && m[2].startsWith("@")) out.inPerson = true;
      }
    } else if (/^-\S{2,}$/.test(token)) out.not.push(token.slice(1));
    else out.text.push(token);
  }
  out.text = out.text.join(" ").slice(0, 200);
  return out;
}

const likeOf = (text) => `%${String(text).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/// A day or a month as [start, end) ISO strings, or null.
function span(value, unit) {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  const month = /^(\d{4})-(\d{2})$/.exec(String(value || ""));
  if (day) {
    const start = new Date(Date.UTC(+day[1], +day[2] - 1, +day[3]));
    return [start.toISOString(), new Date(start.getTime() + 86400000).toISOString()];
  }
  if (month && unit === "during") {
    return [new Date(Date.UTC(+month[1], +month[2] - 1, 1)).toISOString(), new Date(Date.UTC(+month[1], +month[2], 1)).toISOString()];
  }
  return null;
}

export async function searchMessages(db, orgId, login, members, raw, { limit = 30, connectorScopeSql = null, cursor = null, paged = false } = {}) {
  const q = parseQuery(raw);
  const where = [`m.org_id = ?1`, VISIBLE, `m.deleted_at IS NULL`, `m.kind != 'joined'`];
  const binds = [orgId, login];
  if (connectorScopeSql) where.push(connectorScopeSql);
  if (cursor) {
    binds.push(cursor[0], cursor[1]);
    where.push("(m.created_at < ?3 OR (m.created_at = ?3 AND m.rowid < ?4))");
  }
  const add = (sql, value) => { binds.push(value); where.push(sql.replace("?", `?${binds.length}`)); };
  const person = (name) => name === "me" ? members.find((m) => m.login === login) : resolveMentions(`@${name}`, members, { here: false })[0];
  if (q.text) add("m.body LIKE ? ESCAPE '\\'", likeOf(q.text));
  for (const phrase of q.phrases) add("m.body LIKE ? ESCAPE '\\'", likeOf(phrase));
  for (const word of q.not) add("m.body NOT LIKE ? ESCAPE '\\'", likeOf(word));
  if (q.from) {
    const who = person(q.from);
    if (!who) return { messages: [], query: q };
    add("m.author_login = ?", who.login);
  }
  if (q.in && q.inPerson) {
    const who = person(q.in);
    if (!who) return { messages: [], query: q };
    add("m.channel = ?", `dm:${[login, who.login].sort().join("|")}`);
  } else if (q.in) add("m.channel = ?", `b:${businessSlug(q.in)}`);
  if (q.to) {
    const who = person(q.to);
    if (!who) return { messages: [], query: q };
    add("(m.channel LIKE 'dm:%' AND ('|' || substr(m.channel, 4) || '|') LIKE ?)", `%|${who.login}|%`);
  }
  if (q.before && !Number.isNaN(Date.parse(q.before))) add("m.created_at < ?", new Date(q.before).toISOString());
  if (q.after && !Number.isNaN(Date.parse(q.after))) add("m.created_at >= ?", new Date(q.after).toISOString());
  for (const [value, unit] of [[q.on, "on"], [q.during, "during"]]) {
    const range = value ? span(value, unit) : null;
    if (range) { add("m.created_at >= ?", range[0]); add("m.created_at < ?", range[1]); }
  }
  for (const has of q.hasList) {
    if (has === "thread") where.push("EXISTS (SELECT 1 FROM channel_messages r WHERE r.org_id = m.org_id AND r.parent_id = m.id AND r.deleted_at IS NULL)");
    else if (has === "file" || has === "files") where.push("EXISTS (SELECT 1 FROM message_files f WHERE f.org_id = m.org_id AND f.message_id = m.id)");
    else if (has === "link" || has === "links") where.push("(m.body LIKE '%http://%' OR m.body LIKE '%https://%')");
    else if (has === "reaction" || has === "reactions") where.push("EXISTS (SELECT 1 FROM message_reactions x WHERE x.org_id = m.org_id AND x.message_id = m.id)");
    else if (has === "pin" || has === "pins") where.push("m.pinned_at IS NOT NULL");
  }
  for (const is of q.isList) {
    if (is === "pinned") where.push("m.pinned_at IS NOT NULL");
    else if (is === "thread") where.push("m.parent_id IS NOT NULL");
    else if (is === "dm") where.push("(m.channel LIKE 'dm:%' OR m.channel LIKE 'g:%')");
    else if (is === "saved") add("EXISTS (SELECT 1 FROM saved_items s WHERE s.org_id = m.org_id AND s.message_id = m.id AND s.login = ?)", login);
  }
  // A message that is only a file has no words; `has:file` may still find it.
  if (!q.hasList.some((h) => h.startsWith("file"))) where.push("m.body != ''");
  const narrowed = q.text || q.phrases.length || q.from || q.in || q.to || q.on || q.during || q.before || q.after || q.hasList.length || q.isList.length;
  if (!narrowed) return { messages: [], query: q };
  const { results } = await db.prepare(
    `SELECT m.*, m.rowid AS mcp_rowid, COALESCE(u.name, (SELECT ca.name FROM custom_agents ca WHERE ca.org_id = m.org_id AND 'agent:' || ca.id = m.author_login), (SELECT 'Webhook · ' || h.name FROM hx_room_hooks h WHERE h.org_id = m.org_id AND h.channel = m.channel AND 'webhook:' || h.id = m.author_login)) AS author_name FROM channel_messages m LEFT JOIN users u ON u.login = m.author_login
      WHERE ${where.join(" AND ")} ORDER BY m.created_at DESC, m.rowid DESC LIMIT ${Math.max(1, Math.min(50, limit)) + (paged ? 1 : 0)}`
  ).bind(...binds).all();
  const more = paged && (results || []).length > limit;
  const rows = paged ? (results || []).slice(0, limit) : results || [];
  const access = await accessFor(db, orgId, login);
  // The results this reader may see, drawn in one presentation, each in
  // its own conversation's view and in the order found (#845).
  const views = new Map();
  const visible = rows.filter((r) => { const view = viewOf(r.channel, login, members, access); if (view) views.set(r, view); return Boolean(view); });
  const out = await present(db, orgId, visible, login, (r) => views.get(r), members);
  const last = rows.at(-1);
  return { messages: out, query: q, ...(paged ? { nextCursor: more && last ? [last.created_at, last.mcp_rowid] : null } : {}) };
}
