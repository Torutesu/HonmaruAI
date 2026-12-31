// Fixed-window counters in D1.
//
// A sliding window would be fairer and a token bucket smoother, but both need
// state per request that D1 makes expensive. A fixed window lets a burst of at
// most 2x the budget straddle a boundary, and that is a price worth paying for
// one INSERT … ON CONFLICT per request.
//
// The limiter fails OPEN. A limiter outage taking the product down with it would
// be a worse failure than the abuse it exists to stop.

export const LIMITS = {
  "thread-share/create": { max: 10, windowSeconds: 3600 },
  "thread-share/read": { max: 120, windowSeconds: 300 },
  // Recipient lookup is private workspace data; cap directory queries per signed-in session.
  "collaborator/search": { max: 30, windowSeconds: 300 },
  // The expensive one: every call spends money on someone's model.
  "ai/route": { max: 30, windowSeconds: 300 },
  // A translation is a model call too, but one the client asks for on its
  // own as cards arrive. Its own bucket, so a screen full of cards in
  // another language cannot lock the person out of routing for five minutes.
  "cards/localize": { max: 30, windowSeconds: 300 },
  // Guessing an authorization code should not be cheap.
  "oauth/token": { max: 10, windowSeconds: 300 },
  "remote-mcp/oauth": { max: 10, windowSeconds: 300 },
  // Search the public MCP registry on someone's behalf; keep a single user
  // from making the workspace API a registry proxy.
  "remote-mcp/registry": { max: 30, windowSeconds: 300 },
  // Asking for a sign-in code sends a mail, which is the cost to bound; it
  // guesses nothing (the code's own attempt counter does that). Its own
  // bucket, because a whole office signs in from one address, and ten
  // requests-plus-verifications per five minutes was the office locked out.
  "otp/request": { max: 20, windowSeconds: 300 },
  // Reading what an invite opens grants nothing; only redeeming does. Still
  // bounded, since an unknown code answers differently from a real one.
  "invites/peek": { max: 30, windowSeconds: 300 },
  // A sync walks an inbox and can trigger many model calls.
  "connectors/sync": { max: 6, windowSeconds: 300 },
  // Apps through Smithery: listing, connecting, the owner's registry search.
  apps: { max: 60, windowSeconds: 300 },
  // Storage is the thing R2 bills for, and each of these is up to 12 MB.
  media: { max: 20, windowSeconds: 3600 },
  // Minting a nonce is cheap, but not free, and it writes a row.
  "oauth/state": { max: 30, windowSeconds: 300 },
  // Each of these is a call we make to GitHub on someone's behalf, against our
  // OAuth app's quota. Generous, because the app makes several per screen.
  github: { max: 300, windowSeconds: 300 },
  // Reading a team is cheap per call and answers with who is in a private
  // workspace and what codes are open into it. Generous, because the team
  // screen makes two of these on open and a person may reload it; bounded,
  // because an unbounded read of that is a scraper's endpoint.
  team: { max: 120, windowSeconds: 300 },
  // Five outbound nodes can share one NAT. Keep their polling separate from
  // human team operations, then limit each authenticated node independently.
  'gateway/edge': { max: 600, windowSeconds: 300 },
  // A node makes separate five-second job/document polls and one-second
  // Remote MCP polls; budget for both loops plus active-job heartbeats.
  'gateway/node': { max: 900, windowSeconds: 300 },
  'gateway/control-poll': { max: 180, windowSeconds: 300 },
  // Talking: messages, edits, reactions, pins. A conversation is many small
  // writes — a burst of emoji is normal — so this is its own, wider bucket,
  // and chatting never locks a person out of their team screen.
  chat: { max: 600, windowSeconds: 300 },
  // Timing samples from the apps (perfSamples.js): one batch a minute is
  // normal; this is room for several tabs and a reconnect or two.
  perf: { max: 30, windowSeconds: 300 },
  files: { max: 120, windowSeconds: 300 },
  // What to tell your AI: a model call when the kept ones are stale or the
  // person asks for others.
  "ai/suggest": { max: 30, windowSeconds: 300 },
  "webhooks": { max: 60, windowSeconds: 300 },
  // A channel's journal: reading one can have the model write a few days.
  journal: { max: 60, windowSeconds: 300 },
  // A Jam's recording: each one is a transcription and notes.
  "jam/recording": { max: 20, windowSeconds: 3600 },
  // Anyone can post here — that is what a webhook is. Every accepted message
  // costs a model call, so the ceiling is what stops a flood of forged posts
  // becoming a bill. Counted per IP, since a webhook carries no session.
  "webhooks/email": { max: 120, windowSeconds: 300 },
  // Public MCP call surface is bounded; the single tool additionally requires
  // a random one-time callback token for a live Grok Bot task.
  "grok-bot-mcp": { max: 120, windowSeconds: 300 },
  "grok-bot-callback": { max: 120, windowSeconds: 300 },
  "webhooks/line": { max: 600, windowSeconds: 300 },
  // Workflow webhooks, per IP. Each accepted delivery can start a run; the
  // ceiling bounds floods and credential guessing from one source while
  // leaving room for an integration platform that sends for many workflows.
  "webhooks/workflow": { max: 600, windowSeconds: 300 },
  // An agent speaking MCP, counted per access token. A request_decision is
  // a card in somebody's feed and a notification on their phone; an agent
  // in a loop must not be able to bury a person.
  mcp: { max: 120, windowSeconds: 300 },
  "mcp/oauth": { max: 60, windowSeconds: 300 },
  "mcp/oauth-token": { max: 30, windowSeconds: 300 },
  // A workspace key on the admin API: an HR sync can be busy, so generous.
  "admin-api": { max: 600, windowSeconds: 60 },
  // Asking which sign-in a domain uses answers for a domain, so it is
  // counted per address, like the SSO round trip itself.
  "auth/discover": { max: 30, windowSeconds: 60 },
  sso: { max: 20, windowSeconds: 60 },
  "mcp/request_decision": { max: 30, windowSeconds: 3600 },
  // Wrong passwords and wrong sign-in codes, per account rather than per
  // address: the per-IP budgets above stop one machine, not a guesser
  // spread across many. Ten an hour is far past anyone's typos.
  "auth/failures": { max: 10, windowSeconds: 3600 },
};

/// Who this request counts against, given a token already known to be real.
///
/// A session token first: a signed-in person keeps one budget as they move
/// between wifi and cellular, and cannot buy a fresh one by changing networks.
/// Otherwise the connecting IP, which is all an anonymous caller has.
///
/// `verifiedToken` must be a token that was found in `sessions`. An
/// unverified one is worse than no token at all: the header is attacker
/// controlled, so keying the bucket on it lets a caller mint a fresh
/// allowance per request just by sending a different random string — which
/// is every budget here, gone, for anyone who notices.
export function subjectFor(request, verifiedToken) {
  if (verifiedToken) return `s:${verifiedToken}`;
  return `i:${request.headers.get("CF-Connecting-IP") || "unknown"}`;
}

/// Is this token a session that exists?
///
/// Deliberately not `getSession`: that slides the expiry, and the limiter runs
/// before we have decided whether the caller may do anything at all. This asks
/// the narrower question — "may this token name a budget?" — and an expired
/// session answers no, falling back to the IP.
async function verifySessionToken(env, token) {
  if (!token) return null;
  try {
    // By its hash, as the table keeps it (db.js sessionKey); a session not
    // yet moved to its hash counts against the IP until its first use does.
    const { sessionKey } = await import("./db.js");
    const key = await sessionKey(token);
    const row = await env.DB
      .prepare("SELECT token FROM sessions WHERE token = ?1 AND (expires_at IS NULL OR expires_at > ?2)")
      .bind(key, new Date().toISOString())
      .first();
    return row ? key : null;
  } catch {
    // Same rule as the limiter itself: an outage must not become an outage for
    // the product. Unverified means "count this against the IP", never "let it
    // name its own bucket".
    return null;
  }
}

/// Returns null when the caller may proceed, or a 429 Response when they may not.
///
/// `byAddress`: always the connecting address, for the routes that sign
/// someone in or up. Each sign-up returns a session, so keying those on the
/// session let one machine buy a fresh budget per account it made.
export async function enforce(env, request, bucket, { byAddress = false } = {}) {
  const limit = LIMITS[bucket];
  if (!limit) return null;
  if (byAddress) return enforceSubject(env, bucket, subjectFor(request, null));

  const verified = await verifySessionToken(env, request.headers.get("x-session-token"));
  return enforceSubject(env, bucket, subjectFor(request, verified));
}

/// The same limit, for a caller the route has already identified some other
/// way — an access token, which is not a session.
export async function enforceSubject(env, bucket, subject) {
  const limit = LIMITS[bucket];
  if (!limit) return null;
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % limit.windowSeconds);

  let count;
  try {
    const row = await env.DB
      .prepare(
        `INSERT INTO rate_limits (bucket, subject, window_start, count) VALUES (?1, ?2, ?3, 1)
         ON CONFLICT(bucket, subject, window_start) DO UPDATE SET count = count + 1
         RETURNING count`
      )
      .bind(bucket, subject, windowStart)
      .first();
    count = Number(row?.count ?? 0);
  } catch (err) {
    console.error("rate limit check failed", err?.message || err);
    return null;
  }

  // RATE_LIMIT_SCALE: many times the allowance, for the end-to-end run only
  // (e2e/run.sh), where one browser plays a whole team in a few minutes.
  // Unset in production; at most 100.
  const scale = Math.min(100, Math.max(1, Number(env?.RATE_LIMIT_SCALE) || 1));
  if (count <= limit.max * scale) return null;

  const retryAfter = windowStart + limit.windowSeconds - now;
  return new Response(
    JSON.stringify({ message: "Too many requests. Try again shortly.", retryAfter }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "retry-after": String(Math.max(1, retryAfter)),
        // Without these a browser client is not allowed to read the body —
        // it sees a network failure where the server said "in 40 seconds".
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type, x-session-token, x-ai-key",
        "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
      },
    }
  );
}

/// Guessing a credential for one account: `locked` before checking a guess,
/// `failed` after a wrong one. Only wrong guesses count, so the person who
/// gets it right is never charged. Like the limiter, an outage here lets the
/// guess through rather than locking everyone out.
export async function credentialLocked(env, subject) {
  const limit = LIMITS["auth/failures"];
  const now = Math.floor(Date.now() / 1000);
  try {
    const row = await env.DB.prepare("SELECT count FROM rate_limits WHERE bucket = 'auth/failures' AND subject = ?1 AND window_start = ?2")
      .bind(subject, now - (now % limit.windowSeconds)).first();
    const scale = Math.min(100, Math.max(1, Number(env?.RATE_LIMIT_SCALE) || 1));
    return Number(row?.count || 0) >= limit.max * scale;
  } catch {
    return false;
  }
}
export async function credentialFailed(env, subject) {
  await enforceSubject(env, "auth/failures", subject);
}

/// Windows older than an hour can never be consulted again. Called from the
/// scheduled handler rather than per request — sweeping on the hot path would
/// make every caller pay for the tidiness of the table.
export async function sweepRateLimits(env) {
  const cutoff = Math.floor(Date.now() / 1000) - 3600;
  try {
    await env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?1").bind(cutoff).run();
    const now = new Date().toISOString();
    await env.DB.prepare("DELETE FROM oauth_states WHERE expires_at < ?1").bind(now).run();
    await env.DB.prepare("DELETE FROM webhook_nonces WHERE expires_at < ?1").bind(now).run();
  } catch (err) {
    console.error("rate limit sweep failed", err?.message || err);
  }
}
