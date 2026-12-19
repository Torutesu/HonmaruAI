// Where you are signed in: every session of yours — which app or browser,
// from where, last used when — and signing any of them out, or all of them.
// An admin can sign a member out everywhere, as Slack's admins can.
//
// A session is named to a client by a reference (a hash of its token cut
// short), never by the token: the list is read in a browser, and a token in
// it would be a way in.

import { forgetRequestSessions } from "./requestContext.js";
import { createShareToken, getSession, isMember, getUserByGithubId, primaryOrgId, sessionKey } from "./db.js";
import { ROLE_RANK, sha256Hex } from "./auth.js";
import { audit, auditEverywhere, clientOf, person } from "./audit.js";
import { listMembers } from "./team.js";

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, x-session-token, x-client, authorization",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
};
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "cache-control": "no-store", "content-type": "application/json", ...CORS_HEADERS } });
}

export const sessionRef = async (token) => (await sha256Hex(`session\u0000${token}`)).slice(0, 16);

/// What a request says about the device it came from.
export function sessionMeta(request) {
  const h = request?.headers;
  if (!h) return {};
  const ua = String(h.get("user-agent") || "").slice(0, 300) || null;
  const cf = request.cf || {};
  const place = [cf.city, cf.country || h.get("cf-ipcountry")].filter(Boolean).join(", ") || null;
  return { client: clientOf(h.get("x-client"), ua), userAgent: ua, place };
}

/// A user agent's browser and system, each a proper name ("Chrome",
/// "macOS"), so a client can say them in its own language.
export function deviceParts(ua, client) {
  const u = String(ua || "");
  if (client === "ios") return { app: /iPad/.test(u) ? "ipad" : "iphone", browser: null, os: /iPad/.test(u) ? "iPad" : "iPhone" };
  const browser = /Edg\//.test(u) ? "Edge"
    : /OPR\/|Opera/.test(u) ? "Opera"
      : /Firefox\//.test(u) ? "Firefox"
        : /Chrome\//.test(u) ? "Chrome"
          : /Safari\//.test(u) ? "Safari" : null;
  const os = /iPhone/.test(u) ? "iPhone"
    : /iPad/.test(u) ? "iPad"
      : /Android/.test(u) ? "Android"
        : /Mac OS X|Macintosh/.test(u) ? "macOS"
          : /Windows/.test(u) ? "Windows"
            : /CrOS/.test(u) ? "ChromeOS"
              : /Linux/.test(u) ? "Linux" : null;
  return { app: null, browser, os };
}

/// A user agent, as a person reads it: "Chrome on macOS", "iPhone app".
export function describeDevice(ua, client) {
  const u = String(ua || "");
  if (client === "ios") return /iPad/.test(u) ? "iPad app" : "iPhone app";
  const browser = /Edg\//.test(u) ? "Edge"
    : /OPR\/|Opera/.test(u) ? "Opera"
      : /Firefox\//.test(u) ? "Firefox"
        : /Chrome\//.test(u) ? "Chrome"
          : /Safari\//.test(u) ? "Safari" : null;
  const os = /iPhone/.test(u) ? "iPhone"
    : /iPad/.test(u) ? "iPad"
      : /Android/.test(u) ? "Android"
        : /Mac OS X|Macintosh/.test(u) ? "macOS"
          : /Windows/.test(u) ? "Windows"
            : /CrOS/.test(u) ? "ChromeOS"
              : /Linux/.test(u) ? "Linux" : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser || os || "Unknown device";
}

/// After a sign-in: the device written on the session, and the sign-in on
/// the audit log of every workspace the person is in.
export async function signedIn(env, request, token, githubId, method) {
  if (!token) return;
  // The token just handed out; the row is kept under its hash.
  const key = await sessionKey(token);
  const meta = sessionMeta(request);
  await env.DB.prepare("UPDATE sessions SET client = ?1, user_agent = ?2, place = ?3, last_seen_at = ?4, auth_method = ?6 WHERE token = ?5")
    .bind(meta.client || null, meta.userAgent || null, meta.place || null, new Date().toISOString(), key, method || null).run().catch(() => {});
  forgetRequestSessions();
  const user = await getUserByGithubId(env.DB, String(githubId)).catch(() => null);
  // A proved address at a company's domain: its workspace may let them in.
  if (method === "email_code" || method === "sso") {
    const { domainJoin } = await import("./domains.js");
    await domainJoin(env, githubId, { via: method === "sso" ? "sso" : "domain" }).catch((err) => console.error("domain join failed", err?.message || err));
  }
  // Where from (IP, device) only in the workspace the sign-in opens — its
  // identity provider's, or the one a sign-in lands in; the others learn
  // that it happened.
  const row = await env.DB.prepare("SELECT sso_org_id FROM sessions WHERE token = ?1").bind(key).first().catch(() => null);
  const home = row?.sso_org_id || (await primaryOrgId(env.DB, githubId).catch(() => null));
  await auditEverywhere(env, request, githubId, { action: "auth.login", actor: person(user), details: { method } }, { home });
}

// ---- A session in one workspace ----
//
// A session is the account's and opens every workspace the person is in.
// One workspace sees, and can end, only its own part of it: the sessions
// used there, signed out there — the person stays signed in everywhere else.

const SEEN_EVERY_MS = 5 * 60 * 1000;

/// Signed out of this workspace, by its admin or its rules.
/// `note: false` reads without noting the session as seen here; the caller
/// notes it with the returned `note()` once every other check has passed,
/// so a refused request writes nothing.
export async function endedHere(db, token, orgId, { fresh = false, includeDeletion = false, note = true } = {}) {
  if (!orgId || (!token && !includeDeletion)) return includeDeletion ? { ended: false, due: null } : false;
  // Policy callers already need this read. Including the deletion lookup in
  // the same indexed query avoids another D1 round trip without using cache.
  const sql = includeDeletion
    ? `SELECT sw.last_seen_at,sw.ended_at,(sw.token IS NOT NULL) AS present,
         (SELECT due_at FROM workspace_deletions WHERE org_id=?2) AS deletion_due
       FROM (SELECT 1) seed LEFT JOIN session_workspaces sw ON sw.token=?1 AND sw.org_id=?2`
    : 'SELECT last_seen_at, ended_at FROM session_workspaces WHERE token = ?1 AND org_id = ?2';
  const query = db.prepare(sql).bind(token || null, orgId).first();
  // The combined query is an authorization read; a failure must not be
  // mistaken for a workspace without a deletion request.
  const row = fresh || includeDeletion ? await query : await query.catch(() => null);
  if (includeDeletion && !row) throw new Error('Workspace status unavailable.');
  const result = ended => includeDeletion ? { ended, due: row?.deletion_due || null } : ended;
  if (row?.ended_at) return result(true);
  const present = includeDeletion ? Boolean(row.present) : Boolean(row);
  // Used here: noted, at most every few minutes.
  const due = token && (!present || Date.now() - Date.parse(row.last_seen_at) > SEEN_EVERY_MS);
  const noteSeen = async () => {
    if (!due) return;
    await db.prepare(
      `INSERT INTO session_workspaces (token, org_id, last_seen_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(token, org_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`
    ).bind(token, orgId, new Date().toISOString()).run().catch(() => {});
  };
  if (note) { await noteSeen(); return result(false); }
  return includeDeletion ? { ...result(false), note: noteSeen } : result(false);
}

/// Sign these sessions out of one workspace only, and close the sockets
/// they hold there.
export async function endHere(env, orgId, tokens) {
  const db = env.DB;
  const now = new Date().toISOString();
  const list = [...new Set(tokens.filter(Boolean))];
  if (!list.length) return 0;
  await db.batch(list.map((t) => db.prepare(
    `INSERT INTO session_workspaces (token, org_id, last_seen_at, ended_at) VALUES (?1, ?2, ?3, ?3)
     ON CONFLICT(token, org_id) DO UPDATE SET ended_at = COALESCE(session_workspaces.ended_at, excluded.ended_at)`
  ).bind(t, orgId, now)));
  const { evictSessions } = await import("./announce.js");
  await evictSessions(env, list, { orgId }).catch(() => {});
  return list.length;
}

/// Sign one account out of one workspace, on every device — what a
/// workspace's admin, API key or identity provider may do. Their other
/// workspaces are not that workspace's to end.
export async function endAccountHere(env, orgId, githubId) {
  const { results } = await env.DB.prepare("SELECT token FROM sessions WHERE github_id = ?1").bind(String(githubId)).all();
  return endHere(env, orgId, (results || []).map((r) => r.token));
}

/// Every live session of one account, the one asking first — or, for a
/// workspace's admin (`orgId`), only those used in that workspace and not
/// signed out of it.
export async function sessionsOf(db, githubId, currentToken = null, { orgId = null } = {}) {
  const { results } = await db.prepare(
    `SELECT s.token, s.client, s.user_agent, s.place, s.created_at, s.last_seen_at FROM sessions s
      WHERE s.github_id = ?1 AND (s.expires_at IS NULL OR s.expires_at > ?2)
        ${orgId ? "AND EXISTS (SELECT 1 FROM session_workspaces w WHERE w.token = s.token AND w.org_id = ?3 AND w.ended_at IS NULL)" : ""}
      ORDER BY COALESCE(s.last_seen_at, s.created_at) DESC`
  ).bind(...[String(githubId), new Date().toISOString(), ...(orgId ? [orgId] : [])]).all();
  const out = [];
  for (const r of results || []) {
    out.push({
      ref: await sessionRef(r.token),
      client: r.client || clientOf(null, r.user_agent) || null,
      device: describeDevice(r.user_agent, r.client),
      ...deviceParts(r.user_agent, r.client),
      place: r.place || null,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at || r.created_at,
      current: r.token === currentToken,
    });
  }
  out.sort((a, b) => Number(b.current) - Number(a.current));
  return out;
}

/// Sign out sessions of one account: the ones named, or all of them but
/// (when given) the one to keep, along with the sockets they hold. Returns
/// how many went.
export async function endSessions(env, githubId, { refs = null, keep = null } = {}) {
  const db = env.DB;
  const { results } = await db.prepare("SELECT token FROM sessions WHERE github_id = ?1").bind(String(githubId)).all();
  const gone = [];
  for (const r of results || []) {
    if (keep && r.token === keep) continue;
    if (refs && !refs.includes(await sessionRef(r.token))) continue;
    gone.push(r.token);
  }
  if (!gone.length) return 0;
  await db.batch(gone.map((t) => db.prepare("DELETE FROM sessions WHERE token = ?1").bind(t)));
  forgetRequestSessions();
  // Their pushes stop with them: a browser signed out is no longer theirs.
  const { evictSessions } = await import("./announce.js");
  await evictSessions(env, gone).catch(() => {});
  return gone.length;
}

async function roleIn(db, orgId, githubId) {
  const row = await db.prepare("SELECT role FROM memberships WHERE org_id = ?1 AND user_github_id = ?2").bind(orgId, String(githubId)).first();
  return String(row?.role || "member").toLowerCase();
}
const rank = (role) => ROLE_RANK.get(role) ?? 0;

/// GET /sessions · DELETE /sessions · POST /auth/logout ·
/// GET /members/sessions · DELETE /members/sessions (an admin, for a member)
export async function handleSessions(request, env, url) {
  const path = url.pathname;
  if (!["/sessions", "/sessions/share-token", "/auth/logout", "/members/sessions"].includes(path)) return null;
  const session = await getSession(env.DB, request.headers.get("x-session-token"));
  if (!session) return json({ message: "Please sign in." }, 401);
  // This session as the table knows it (its hash), for "this device".
  const token = session.token;
  const user = await getUserByGithubId(env.DB, session.github_id);

  if (path === "/auth/logout" && request.method === "POST") {
    await endSessions(env, session.github_id, { refs: [await sessionRef(token)] });
    await auditEverywhere(env, request, session.github_id, { action: "auth.logout", actor: person(user) });
    return json({ ok: true });
  }

  // For the iPhone share extension, in place of this session's own token.
  // A share token cannot reach this route, so it cannot make another.
  if (path === "/sessions/share-token" && request.method === "POST") {
    return json({ token: await createShareToken(env.DB, token) });
  }

  if (path === "/sessions" && request.method === "GET") {
    return json({ sessions: await sessionsOf(env.DB, session.github_id, token) });
  }

  if (path === "/sessions" && request.method === "DELETE") {
    const body = await request.json().catch(() => ({}));
    const refs = typeof body.ref === "string" ? [body.ref] : null;
    if (!refs && body.others !== true) return json({ message: "Say which session, or all the others." }, 400);
    const ended = await endSessions(env, session.github_id, refs ? { refs, keep: token } : { keep: token });
    if (ended) await auditEverywhere(env, request, session.github_id, { action: "auth.session_revoked", actor: person(user), entity: person(user), details: { count: ended, others: !refs } });
    return json({ ended, sessions: await sessionsOf(env.DB, session.github_id, token) });
  }

  // An admin, for someone in their workspace.
  if (path === "/members/sessions") {
    const body = request.method === "DELETE" ? await request.json().catch(() => ({})) : {};
    const orgId = request.method === "GET" ? url.searchParams.get("orgId") : body.orgId;
    const ref = request.method === "GET" ? url.searchParams.get("ref") : body.ref;
    if (!orgId || !ref) return json({ message: "orgId and ref are required" }, 400);
    if (!(await isMember(env.DB, orgId, session.github_id))) return json({ message: "not a member of this org" }, 403);
    { const { policyDenial } = await import("./policy.js"); const held = await policyDenial(env, session, orgId); if (held) return json(held.body, held.status); }
    const members = await listMembers(env.DB, orgId, session.github_id);
    const target = members.find((m) => m.ref === ref);
    if (!target) return json({ message: "That person is not in this workspace." }, 404);
    const mine = await roleIn(env.DB, orgId, session.github_id);
    const self = target.userId === String(session.github_id);
    if (!self && (rank(mine) < rank("admin") || rank(mine) <= rank(target.role))) {
      await audit(env, request, { orgId, action: "security.permission_denied", actor: person(user), entity: { type: "resource", id: "member_sessions", name: "a member's sessions" }, outcome: "denied" });
      return json({ message: "Only an admin can see or end someone else's sessions." }, 403);
    }
    if (request.method === "GET") {
      // Someone else's: only what they use here — nothing of their other workspaces.
      const list = await sessionsOf(env.DB, target.userId, token, self ? {} : { orgId });
      return json({ sessions: list.map(({ ref: r, ...s }) => ({ ...s })) });
    }
    if (request.method === "DELETE") {
      if (!self) {
        const { reauthDenial } = await import("./policy.js");
        const again = await reauthDenial(env, session, orgId, { owner: mine === "owner" });
        if (again) return json(again.body, again.status);
      }
      // Yours: every other session of the account. Someone else's: signed out
      // of this workspace, every session they have — their other workspaces
      // are not this admin's to end.
      let ended;
      if (self) ended = await endSessions(env, target.userId, { keep: token });
      else {
        ended = await endAccountHere(env, orgId, target.userId);
      }
      await audit(env, request, { orgId, action: "auth.session_revoked", actor: person(user), entity: { type: "user", id: target.login, name: target.name }, details: { count: ended, everywhere: self } });
      // And, if asked, their link to this workspace's identity provider:
      // the next SSO sign-in has to match them afresh.
      if (!self && body.unlinkSso === true) {
        const gone = await env.DB.prepare("DELETE FROM sso_identities WHERE org_id = ?1 AND user_github_id = ?2").bind(orgId, target.userId).run().catch(() => null);
        if (gone?.meta?.changes) await audit(env, request, { orgId, action: "sso.identity_unlinked", actor: person(user), entity: { type: "user", id: target.login, name: target.name } });
      }
      return json({ ended });
    }
  }
  return json({ message: "not found" }, 404);
}

/// Once a day: a workspace's part of sessions that no longer exist, and
/// presence nobody has had for a month. Rows that only ever grow otherwise.
export async function pruneSessionTraces(db, { now = Date.now() } = {}) {
  const month = new Date(now - 30 * 86400000).toISOString();
  await db.batch([
    db.prepare("DELETE FROM session_workspaces WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.token = session_workspaces.token)"),
    db.prepare("DELETE FROM share_tokens WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.token = share_tokens.session)"),
    db.prepare("DELETE FROM workspace_activity WHERE last_active_at < ?1").bind(month),
  ]);
}
