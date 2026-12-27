// How long the audit log stays readable here, and the holds that keep it.
//
// docs/audit-log-phase2.md §5. Rows older than a workspace's retention leave
// D1 once — and only once — they are sealed in the archive, where the bucket
// lock keeps them for its own, longer, period. A legal hold keeps everything,
// and can keep a single person's key through the deletion of their account.
// Holds and retention are the operator's to set, on a customer's request:
// an owner cannot shorten what the contract or the law says to keep.

import { audit } from "./audit.js";
import { safeEqual, sha256Hex } from "./auth.js";
import { orgsInTurn } from "./orgCursor.js";
import { principalOf } from "./auditCrypto.js";
import { safe } from "./log.js";

/// The retention a workspace gets when nobody has said otherwise. Plans are
/// per person today, so there is one default until workspaces have plans.
export const DEFAULT_RETENTION_DAYS = 180;
const MIN_RETENTION_DAYS = 30;
const DAY = 86_400_000;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "cache-control": "no-store", "content-type": "application/json" } });
}

/// A workspace's retention and hold. No row is the default; a read that
/// fails throws, so nothing deletes or rewrites under a hold it could not see.
export async function auditSettings(db, orgId) {
  const row = await db.prepare("SELECT * FROM org_audit_settings WHERE org_id = ?1").bind(orgId).first();
  return {
    retentionDays: row?.retention_days || DEFAULT_RETENTION_DAYS,
    legalHold: Boolean(row?.legal_hold),
    legalHoldReason: row?.legal_hold_reason || null,
  };
}

async function auditPruneCandidates(db, orgs, now) {
  if (!orgs.length) return orgs;
  const earliestRetention = Math.min(MIN_RETENTION_DAYS, DEFAULT_RETENTION_DAYS);
  const cutoff = Math.floor((now - earliestRetention * DAY) / 1000);
  try {
    // Keep unfamiliar or shorter stored policies on the normal path. For
    // everyone else, a single indexed age check can rule out pruning.
    const { results } = await db.prepare(
      `SELECT selected.value AS org_id
       FROM json_each(?1) AS selected
       LEFT JOIN org_audit_settings AS settings ON settings.org_id = selected.value
       WHERE (settings.retention_days IS NOT NULL
         AND (typeof(settings.retention_days) != 'integer' OR settings.retention_days < ?2))
       OR EXISTS (
         SELECT 1 FROM audit_events AS event
         WHERE event.org_id = selected.value AND event.created_at < ?3
       )`
    ).bind(JSON.stringify(orgs.map(org => org.org_id)), earliestRetention, cutoff).all();
    const candidates = new Set(results.map(row => row.org_id));
    return orgs.filter(org => candidates.has(org.org_id));
  } catch {
    // The optional read failed. Each workspace still gets its own checks.
    return orgs;
  }
}

/// Take sealed rows past their retention out of D1. The only place this app
/// deletes from the audit log (test/audit-immutable.test.js keeps it so).
export async function pruneAudit(env, { now = Date.now(), perRun = 500 } = {}) {
  const results = await orgsInTurn(env.DB, "pruneAudit", (after, limit) => env.DB.prepare(
    "SELECT org_id, MAX(to_seq) AS sealed FROM audit_seals WHERE org_id > ?1 GROUP BY org_id ORDER BY org_id LIMIT ?2"
  ).bind(after, limit), { perRun });
  const pruned = [];
  for (const r of await auditPruneCandidates(env.DB, results, now)) {
    // Its rules unread, a workspace is left as it is until a later run.
    const settings = await auditSettings(env.DB, r.org_id).catch((err) => {
      console.error("audit pruning skipped", r.org_id, safe(err?.message));
      return null;
    });
    if (!settings || settings.legalHold) continue;
    const cutoff = Math.floor((now - settings.retentionDays * DAY) / 1000);
    const range = await env.DB.prepare(
      "SELECT MIN(seq) AS lo, MAX(seq) AS hi, COUNT(*) AS n FROM audit_events WHERE org_id = ?1 AND created_at < ?2 AND seq <= ?3"
    ).bind(r.org_id, cutoff, r.sealed).first();
    if (!range?.n) continue;
    await env.DB.prepare("DELETE FROM audit_events WHERE org_id = ?1 AND created_at < ?2 AND seq <= ?3").bind(r.org_id, cutoff, r.sealed).run();
    await audit(env, null, { orgId: r.org_id, action: "audit.pruned", actor: { type: "system" }, details: { from_seq: range.lo, through_seq: range.hi, count: range.n, retention_days: settings.retentionDays } });
    pruned.push({ orgId: r.org_id, count: range.n });
  }
  return pruned;
}

/// Who is at the operator's door, or null. OPS_TOKENS names each operator,
/// {"aiko":"<token>", …}, so the audit log says which one acted and one can
/// be cut off alone; OPS_TOKEN is the shared one, "ops". Compared as hashes,
/// so neither a token's length nor where it first differs shows in the time
/// taken.
export async function operatorOf(env, token) {
  if (!token) return null;
  const tokens = [];
  try {
    for (const [name, value] of Object.entries(JSON.parse(env.OPS_TOKENS || "{}"))) tokens.push([name, value]);
  } catch {
    // Not JSON: no named operators.
  }
  if (env.OPS_TOKEN) tokens.push(["ops", env.OPS_TOKEN]);
  const given = await sha256Hex(token);
  let who = null;
  for (const [name, value] of tokens) {
    if (typeof value !== "string" || !value || !/^[\w.-]{1,40}$/.test(name)) continue;
    if (safeEqual(given, await sha256Hex(value)) && !who) who = name;
  }
  return who;
}

/// The operator's door: retention, and holds, on a customer's request.
/// POST /ops/audit/settings {orgId, retentionDays?, legalHold?, reason}
/// POST /ops/audit/principal-hold {orgId, login | principal, hold, reason}
/// Both need the OPS_TOKEN secret, and both are recorded as critical.
export async function handleOps(request, env, url) {
  if (!url.pathname.startsWith("/ops/audit/")) return null;
  const who = await operatorOf(env, request.headers.get("x-ops-token") || "");
  if (!who) return json({ message: "not found" }, 404);
  if (request.method !== "POST") return json({ message: "not found" }, 404);
  const body = await request.json().catch(() => ({}));
  const orgId = String(body.orgId || "");
  if (!orgId) return json({ message: "orgId is required" }, 400);
  const reason = String(body.reason || "").trim().slice(0, 500);
  if (!reason) return json({ message: "Say why." }, 400);
  const operator = { type: "operator", id: who, name: who === "ops" ? "Honmaru operations" : `Honmaru operations (${who})` };

  if (url.pathname === "/ops/audit/settings") {
    const before = await auditSettings(env.DB, orgId);
    const retention = body.retentionDays === undefined ? before.retentionDays : Number(body.retentionDays);
    if (!Number.isInteger(retention) || retention < MIN_RETENTION_DAYS || retention > 3650) return json({ message: `Retention is ${MIN_RETENTION_DAYS} to 3650 days.` }, 400);
    const hold = body.legalHold === undefined ? before.legalHold : Boolean(body.legalHold);
    await env.DB.prepare(
      `INSERT INTO org_audit_settings (org_id, retention_days, legal_hold, legal_hold_reason, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4, 'ops', ?5)
       ON CONFLICT(org_id) DO UPDATE SET retention_days = excluded.retention_days, legal_hold = excluded.legal_hold,
         legal_hold_reason = excluded.legal_hold_reason, updated_by = 'ops', updated_at = excluded.updated_at`
    ).bind(orgId, retention, hold ? 1 : 0, hold ? reason : null, new Date().toISOString()).run();
    if (hold !== before.legalHold) await audit(env, request, { orgId, action: "audit.legal_hold_changed", actor: operator, details: { legal_hold: hold, reason } });
    if (retention !== before.retentionDays) await audit(env, request, { orgId, action: "audit.retention_changed", actor: operator, details: { from: before.retentionDays, to: retention, reason } });
    return json(await auditSettings(env.DB, orgId));
  }
  if (url.pathname === "/ops/audit/principal-hold") {
    const principal = body.principal && /^p_[0-9a-f]{16}$/.test(body.principal) ? body.principal : body.login ? await principalOf(env, orgId, String(body.login)) : null;
    if (!principal) return json({ message: "Say whose: a login or a p_ pseudonym." }, 400);
    const hold = body.hold !== false;
    const done = await env.DB.prepare("UPDATE audit_principal_keys SET hold = ?3 WHERE org_id = ?1 AND principal = ?2").bind(orgId, principal, hold ? 1 : 0).run();
    if (!done?.meta?.changes) return json({ message: "No key for that person in this workspace." }, 404);
    // Lifted from someone who deleted their account meanwhile: their key goes now.
    if (!hold) {
      const row = await env.DB.prepare("SELECT shred_pending FROM audit_principal_keys WHERE org_id = ?1 AND principal = ?2").bind(orgId, principal).first();
      if (row?.shred_pending) {
        const { shredPrincipal } = await import("./auditCrypto.js");
        await shredPrincipal(env, orgId, principal);
        await env.DB.prepare("UPDATE audit_principal_keys SET shred_pending = 0 WHERE org_id = ?1 AND principal = ?2").bind(orgId, principal).run();
        await audit(env, request, { orgId, action: "audit.principal_shredded", actor: { type: "system" }, details: { principal } });
      }
    }
    await audit(env, request, { orgId, action: "audit.principal_hold_changed", actor: operator, details: { principal, hold, reason } });
    return json({ principal, hold });
  }
  return json({ message: "not found" }, 404);
}
