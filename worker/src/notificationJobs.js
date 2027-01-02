// Durable card deliveries, drained by the existing one-minute cron. Claims
// expire after a crashed invocation; successful destinations are not resent.
// Provider acceptance is not proof of display on the recipient's device.
import { getCard, getUserByLogin } from './db.js';
import { accessFor, mayReadCard } from './access.js';

export const MAX_ATTEMPTS = 5;
const DRAIN_BATCH_SIZE = 25;
export const retryDelay = (attempt) => [60, 300, 900, 3600][Math.min(Math.max(attempt - 1, 0), 3)] * 1000;
export const retryable = (result) => !result.ok && !result.skipped && (!result.status || result.status === 408 || result.status === 429 || result.status >= 500);
export async function digest(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map((n) => n.toString(16).padStart(2, '0')).join('');
}

export async function deliverOnce(db, jobId, channel, target, send) {
  if (!jobId) return send();
  const id = await digest(`${jobId}|${channel}|${target}`);
  const prior = await db.prepare('SELECT accepted FROM notification_deliveries WHERE id = ?1').bind(id).first();
  if (prior?.accepted) return { ok: true, status: 200, cached: true };
  const result = await send();
  // Sent is sent: failing to note it down (D1 refusing writes) must not turn
  // a delivery into an exception, which the job would retry as a failure.
  await db.prepare(`INSERT INTO notification_deliveries (id, job_id, channel, accepted, status_code, attempts, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6)
    ON CONFLICT(id) DO UPDATE SET accepted = excluded.accepted, status_code = excluded.status_code,
      attempts = notification_deliveries.attempts + 1, updated_at = excluded.updated_at`)
    .bind(id, jobId, channel, result.ok ? 1 : 0, result.status || 0, new Date().toISOString()).run()
    .catch((err) => console.error("delivery record failed", err?.message || err));
  return result;
}

export async function enqueueCardNotification(env, input) {
  const {card, kind = 'created', toLogin, orgId = null} = input;
  const login = toLogin || (kind === 'decided' ? card?.senderUserID : card?.recipientUserID);
  // A deliberate nudge is a new event; a created/decided event is stable
  // across duplicate broadcasts. Comments have their own identity.
  const event = kind === 'created' ? card.createdAt || '' : kind === 'decided' ? card.decision?.decidedAt || '' : input.comment?.id || crypto.randomUUID();
  const id = await digest(JSON.stringify([orgId, card.id, kind, login, event]));
  const at = new Date().toISOString();
  await env.DB.prepare(`INSERT OR IGNORE INTO notification_jobs
    (id, org_id, login, card_id, kind, payload, state, attempts, due_at, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', 0, ?7, ?7, ?7)`)
    .bind(id, orgId, login, card.id, kind, JSON.stringify(input), at).run();
  return id;
}

export async function runCardNotification(env, id, send, now = Date.now(), queued = null) {
  const at = new Date(now).toISOString();
  const lease = new Date(now + 5 * 60_000).toISOString();
  // A cron snapshot can outlive a claim or reschedule by another invocation.
  // A live older claim still owns its place even when absent from the snapshot.
  const earlier = `SELECT 1 FROM notification_jobs AS earlier
      WHERE earlier.state = 'pending' AND earlier.login = notification_jobs.login
        AND (earlier.attempts < ?4 OR earlier.lease_until > ?3)`;
  // Separate the ranges so a tied due time can stop at the current rowid.
  const order = queued ? `AND attempts = ?5 AND due_at = ?6
    AND NOT EXISTS (
      ${earlier} AND earlier.due_at < notification_jobs.due_at
      UNION ALL
      ${earlier} AND earlier.due_at = notification_jobs.due_at AND earlier.rowid < notification_jobs.rowid
    )` : '';
  const claim = await env.DB.prepare(`UPDATE notification_jobs SET lease_until = ?2, attempts = attempts + 1, updated_at = ?3
    WHERE id = ?1 AND state = 'pending' AND due_at <= ?3 AND (lease_until IS NULL OR lease_until <= ?3) AND attempts < ?4 ${order}`)
    .bind(id, lease, at, MAX_ATTEMPTS, ...(queued ? [queued.attempts, queued.due_at] : [])).run();
  if (!claim.meta?.changes) return queued ? null : {sent:0, skipped:'already claimed or complete'};
  const job = await env.DB.prepare('SELECT * FROM notification_jobs WHERE id = ?1').bind(id).first();
  let result;
  try {
    const input = JSON.parse(job.payload);
    // Whoever it is for must still be in the workspace and able to read the
    // card, on the first try as on a retry. A retry also checks the card is
    // still the news it was, and sends it as it is now.
    const user = await getUserByLogin(env.DB, job.login);
    if (!user) result = {sent:0, skipped:'recipient removed'};
    if (!result && job.org_id) {
      const member = await env.DB.prepare('SELECT 1 FROM memberships WHERE org_id = ?1 AND user_github_id = ?2').bind(job.org_id, user.github_id).first();
      // A digest is a count under a made-up id, not a stored card: still
      // news while they are a member, and sent as it was queued.
      const tally = job.kind === 'digest';
      const card = tally ? null : await getCard(env.DB, job.org_id, job.card_id);
      if (!member || !tally && (!card || !mayReadCard(card, await accessFor(env.DB, job.org_id, job.login)))) result = {sent:0, skipped:'no longer accessible'};
      else if (job.attempts > 1 && !tally) {
        if ((job.kind === 'created' || job.kind === 'nudged') && (card.status !== 'pending' || card.recipientUserID !== job.login)) result = {sent:0, skipped:'request changed'};
        else if (job.kind === 'decided' && (card.status === 'pending' || card.decision?.decidedAt !== input.card.decision?.decidedAt)) result = {sent:0, skipped:'response changed'};
        else if (!tally) input.card = card;
      }
    }
    result ||= await send(env, {...input, deliveryJobId:id});
  } catch { result = {sent:0, retry:true, failure:'delivery exception'}; }
  // Held through the person's quiet time: pending again, from when it ends.
  // Run again, it checks the card is still news (attempts > 1, above).
  // Nothing was sent, so the attempt is given back, down to that one: a
  // hold on the last attempt still leaves a real attempt after it.
  if (result.deferUntil) {
    await env.DB.prepare(`UPDATE notification_jobs SET due_at = ?2, lease_until = NULL, attempts = MAX(attempts - 1, 1), last_error = 'held', updated_at = ?3 WHERE id = ?1 AND lease_until = ?4`)
      .bind(id, new Date(result.deferUntil).toISOString(), at, lease).run();
    return result;
  }
  const retry = result.retry && job.attempts < MAX_ATTEMPTS;
  const state = retry ? 'pending' : result.retry ? 'failed' : result.skipped ? 'skipped' : result.sent ? 'sent' : 'failed';
  await env.DB.prepare(`UPDATE notification_jobs SET state = ?2, due_at = ?3, lease_until = NULL,
    last_error = ?4, payload = CASE WHEN ?2 = 'pending' THEN payload ELSE '{}' END, updated_at = ?5 WHERE id = ?1 AND lease_until = ?6`)
    .bind(id, state, new Date(now + retryDelay(job.attempts)).toISOString(), result.retry ? 'transient delivery failure' : result.skipped || (result.sent ? null : 'no accepted delivery'), at, lease).run();
  return result;
}

export async function drainCardNotifications(env, send, now = Date.now()) {
  const at = new Date(now).toISOString();
  // Finish expired or exhausted jobs without disturbing a live claim.
  await env.DB.prepare("UPDATE notification_jobs SET state = 'failed', payload = '{}', lease_until = NULL, last_error = 'retry limit or expiry' WHERE state = 'pending' AND (created_at < ?1 OR attempts >= ?2) AND (lease_until IS NULL OR lease_until <= ?3)")
    .bind(new Date(now - 86400000).toISOString(), MAX_ATTEMPTS, at).run();
  async function selectJobs(limit, after) {
    const eligible = `SELECT id, login, attempts, due_at, rowid AS queue_rowid FROM notification_jobs
      WHERE state = 'pending' AND due_at <= ?1 AND (lease_until IS NULL OR lease_until <= ?1) AND attempts < ?2`;
    // Separate the ranges so SQLite can seek past rows sharing the deadline.
    const query = after ? `${eligible} AND due_at = ?4 AND rowid > ?5
      UNION ALL
      ${eligible} AND due_at > ?4` : eligible;
    const cursor = after ? [after.due_at, after.queue_rowid] : [];
    const {results} = await env.DB.prepare(`${query} ORDER BY due_at, queue_rowid LIMIT ?3`)
      .bind(at, MAX_ATTEMPTS, limit, ...cursor).all();
    return results || [];
  }
  async function drainBatch(jobs) {
    const pending = [...jobs];
    const activeLogins = new Set();
    let stopped = false;
    let claimed = false;
    async function drainSlot() {
      while (!stopped) {
        // Devices belong to a login across workspaces. Leave that login's
        // next card in place while a slot is still handling its earlier card.
        const next = pending.findIndex(job => !activeLogins.has(job.login));
        if (next === -1) return;
        const [job] = pending.splice(next, 1);
        activeLogins.add(job.login);
        try {
          const result = await runCardNotification(env, job.id, send, now, job);
          if (result !== null) claimed = true;
        } catch (error) {
          stopped = true;
          throw error;
        } finally {
          activeLogins.delete(job.login);
        }
      }
    }
    const outcomes = await Promise.allSettled([drainSlot(), drainSlot()]);
    const failure = outcomes.find(outcome => outcome.status === 'rejected');
    if (failure) throw failure.reason;
    return claimed;
  }
  const jobs = await selectJobs(DRAIN_BATCH_SIZE);
  const claimed = await drainBatch(jobs);
  // An older live claim can block every card in a full batch. Give the same
  // budget to other recipients within one extra page of due work.
  if (!claimed && jobs.length === DRAIN_BATCH_SIZE) {
    const blockedLogins = new Set(jobs.map(job => job.login));
    const lookahead = await selectJobs(2 * DRAIN_BATCH_SIZE);
    const candidates = lookahead.filter(job => !blockedLogins.has(job.login));
    if (candidates.length) {
      await drainBatch(candidates.slice(0, DRAIN_BATCH_SIZE));
    } else if (blockedLogins.size === 1 && lookahead.length === 2 * DRAIN_BATCH_SIZE) {
      // One recipient can fill both pages during a long lease. Resume past
      // those rows and use a single slot for the oldest unrelated card.
      const next = (await selectJobs(3 * DRAIN_BATCH_SIZE, lookahead.at(-1)))
        .find(job => !blockedLogins.has(job.login));
      if (next) await runCardNotification(env, next.id, send, now, next);
    }
  }
  // Finished jobs and their deliveries past a week are trimmed by the daily
  // pruneGrowth (retention.js). Here, every minute, the same two deletes
  // read both tables end to end 1,440 times a day, against D1's daily row
  // reads.
  return {processed:jobs.length};
}
