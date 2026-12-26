import { listMembers, memberRef } from "./team.js";
import { resolveChannel, viewOf } from "./channels.js";
import { custom as customEvent } from "./agui/events.js";
import { safe } from "./log.js";

// Somebody typing: "Aki is typing…" in a conversation, or in a thread in
// one, for the people who can read it, as Discord shows it. Nothing is
// stored. A browser says so every few seconds while its person types and
// once more when they stop, and a line nobody refreshes goes by itself.
//
// Who hears it is decided the way a message's readers are (channelRoutes.js):
// the channel as the typist named it, resolved against what they may read,
// then the people it was resolved to, each told under the name they give it.
// Nobody is looked up a second time: a query that failed there would call a
// private channel public, and this runs every few seconds for everyone
// typing. Never the typist themselves: none of their own tabs needs telling.

export const TYPING_TYPES = new Set(["typing", "typing_stop"]);
/// A browser says it at most every three seconds per box and stops when it
/// is done: ten in ten seconds is three boxes' worth, and a loop is cut
/// off long before it costs anything.
export const TYPING_BUDGET = 10;
/// A thread is named by the id of the message it hangs off.
const MESSAGE_ID = /^[\w-]{1,80}$/;
/// The newest signal from each typist about each place, while it is still
/// being worked out who hears it. The lookups are awaited and the socket's
/// next message is let in meanwhile, so a "typing" held up by a slow query
/// could land after the "stop" that followed it and leave a line nobody is
/// typing. Only the newest is passed on; gone again once it has been.
const newest = new Map();
let signals = 0;

async function findRoomTypist(db, { orgId, githubId, userId }) {
  if (!githubId) return null;
  const row = await db.prepare(
    `SELECT u.login, COALESCE(u.name, u.login) AS name
       FROM memberships m JOIN users u ON u.github_id = m.user_github_id
      WHERE m.org_id = ?1 AND m.user_github_id = ?2`
  ).bind(orgId, githubId).first();
  // A socket may still hold an old login after it is renamed or reassigned.
  if (!row || row.login !== userId) return null;
  return { ref: await memberRef(orgId, githubId), name: row.name };
}

/// One `typing` or `typing_stop` from a browser. `att` is the socket's
/// attachment, already signed in. Never throws: a typing line is not worth
/// an error on anybody's screen.
export async function handleTyping(relay, att, type, payload) {
  const orgId = att.orgId;
  const parentId = payload.parentId == null || payload.parentId === "" ? null : payload.parentId;
  // A thread named wrongly is dropped, not turned into the conversation.
  if (parentId !== null && (typeof parentId !== "string" || !MESSAGE_ID.test(parentId))) return;
  if (typeof payload.channel !== "string") return;
  // Counted before anything is awaited: the order they were said in.
  const place = JSON.stringify([orgId, att.userId, payload.channel, parentId]);
  const mine = (signals += 1);
  newest.set(place, mine);
  try {
    // Rooms resolve access and recipient views without a workspace roster.
    const members = payload.channel.startsWith("b:") ? undefined : await listMembers(relay.db, orgId, att.githubId);
    const me = members ? members.find((m) => m.login === att.userId) : await findRoomTypist(relay.db, att);
    if (!me) return;
    // Read room access after looking up the typist so a change while that
    // lookup is pending is reflected in the audience.
    const resolved = await resolveChannel(relay.db, orgId, { login: att.userId, github_id: att.githubId }, payload.channel, members);
    // Nothing the typist may read — or a conversation with an agent, which
    // has nobody else in it.
    if (!resolved || resolved.kind === "agent") return;
    // Overtaken while it waited: what came after it is what is true now.
    if (newest.get(place) !== mine) return;
    const event = (view) => customEvent("typing", {
      channel: view, parentId, who: { ref: me.ref, name: me.name },
      ...(type === "typing_stop" ? { stop: true } : {}),
    });
    // Everyone who can read it, each under their name for it, as it was
    // resolved — or null for a public channel in a workspace without guests:
    // everyone here but a guest, as the room's own events go.
    const logins = resolved.logins || null;
    const views = logins && new Map();
    for (const login of logins || []) {
      const view = viewOf(resolved.key, login, members);
      if (view) views.set(login, view);
    }
    // One pass over the sockets rather than one per reader: this runs every
    // few seconds for everyone typing. Only sockets that have joined.
    const texts = new Map();
    for (const ws of relay.state.getWebSockets()) {
      const other = ws.deserializeAttachment?.();
      if (other?.orgId !== orgId || !other.authed || other.userId === att.userId) continue;
      const view = views ? views.get(other.userId) : (other.guest ? null : resolved.key);
      if (!view) continue;
      if (!texts.has(view)) texts.set(view, JSON.stringify(event(view)));
      relay.constructor.deliver(ws, texts.get(view));
    }
  } catch (err) {
    console.warn("typing relay failed", safe(err?.message));
  } finally {
    if (newest.get(place) === mine) newest.delete(place);
  }
}
