import { noteActivity } from "./pushes.js";
import { resolveChannel } from './channels.js';
import { settleUsage } from "./ledger.js";
import {
  joinEvents, upsertEvents, removeEvents,
  presenceEvents, contextEvents, applyDecision, applyRollback,
} from "./agui/adapter.js";
import { toolCallResult, runError, custom as customEvent } from "./agui/events.js";
import {
  loadStore, loadJoinStore, saveCard, removeCard, loadContexts, saveContext,
  getSession, getCard, getUserByLogin, upsertBusiness, businessSlug, getMemberProfile,
  isOrgMemberLogin,
} from "./db.js";
import { appendCardEvent } from "./events.js";
import { writeDecisionToNotion } from "./notionWriter.js";
import { authorizeOrgAccess } from "./membership.js";
import { notifyCard, anyChannelConfigured } from "./notify.js";
import { localizeCard } from "./localize.js";
import { fileCardUnderBusiness } from "./classify.js";
import { providerFor } from "./orgAI.js";
import { syncCardToGitHub, getWorkspaceGitHub } from "./githubWorkspace.js";
import { allowanceFor } from "./gate.js";
import { ANNOUNCE_PATH, EVICT_PATH, EVENTS_PATH } from "./announce.js";
import { announceCards } from './announce.js';
import { emitCard } from "./webhooks.js";
import { validateIncomingCard, MAX_CONTEXT_BYTES, PRIORITIES } from "./agui/validate.js";
import { applyAutoRule } from "./autorules.js";
import { redirectIfAway } from "./people.js";
import { listMembers } from "./team.js";
import { isGuest, isPersonal, isPrivate, accessFor, mayReadCard, liveChannelReaders } from "./access.js";
import { learnFromDecision } from "./memory.js";
import { settleWorkflowApproval } from "./harness/workflows.js";
import { settleAgentAccessRequest } from "./harness/agentAccessRequests.js";
import { decideAgentWakeApproval } from './harness/agentWakeApprovals.js';
import { decideAgentFallbackApproval } from './harness/agentFallbackApprovals.js';
import { acceptAgentHandoff, assignmentExecutionGrant, assignmentTargets } from './harness/agentAssignmentGrant.js';
import { endAssignment } from './harness/agentAssignments.js';
import { drainAgentHandoffs } from './harness/agentHandoffDispatch.js';
import { reviewPublicAppShareApproval } from './harness/appShareApproval.js';
import { agentRoleState } from "./harness/agentRoles.js";
import { settleProposal } from "./proposals.js";
import { settleProxyAction } from "./proxy.js";
import { JAM_TYPES, JAM_SIGNAL_BUDGET, handleJamMessage, leaveJam, jamStatesFor, invalidateJamJoins, invalidateJamUserJoins, cancelJamSocketJoin, jamJoinWasNotified } from "./jam.js";
import { TYPING_TYPES, TYPING_BUDGET, handleTyping } from "./typing.js";
import { useSecretKey } from "./secrets.js";
import { useMirrorEnv } from "./store/mirror.js";
import { useMediaEnv } from "./mediaToken.js";
import { browserConversationAllowed } from './harness/executions.js';
import { mayUseConversation } from './harness/conversationAccess.js';
import { allowed } from './permissions.js';
import { getMode } from './harness/mode.js';

/// Said to a client that tries to put an unposted daily report away.
const DRAFT_MUST_POST = "This daily report is a draft: check it and post it to finish it.";

// One socket's allowance. Well above anything the app does — it sends a message
// per decision, not per frame — and far below what a loop can produce.
const MESSAGE_BUDGET = 120;
const MESSAGE_WINDOW_MS = 10_000;
// No message this product sends is near this; a JSON.parse of something much
// larger is a cost paid before anything has been checked.
const MAX_MESSAGE_BYTES = 256 * 1024;
export function cleanDesktopAction(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return null;
  if (action.type === 'click' && Number.isFinite(action.x) && Number.isFinite(action.y) && action.x >= 0 && action.x < 1280 && action.y >= 0 && action.y < 800) return { type: 'click', x: Math.round(action.x), y: Math.round(action.y) };
  if (action.type === 'type' && typeof action.text === 'string' && action.text.length > 0 && action.text.length <= 2000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(action.text)) return { type: 'type', text: action.text };
  if (action.type === 'press' && ['Enter','Tab','Escape','Backspace','Delete','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(action.key)) return { type: 'press', key: action.key };
  if (action.type === 'scroll' && Number.isFinite(action.x) && Number.isFinite(action.y) && Number.isFinite(action.deltaX) && Number.isFinite(action.deltaY) && action.x >= 0 && action.x < 1280 && action.y >= 0 && action.y < 800 && Math.abs(action.deltaX) <= 1200 && Math.abs(action.deltaY) <= 1200) return { type: 'scroll', x: Math.round(action.x), y: Math.round(action.y), deltaX: Math.round(action.deltaX), deltaY: Math.round(action.deltaY) };
  return null;
}
// `join` runs before `overBudget` can name a user, so it gets its own bound:
// a handful of attempts per socket, each of which costs a session lookup and
// a membership check against D1.
const MAX_JOINS_PER_SOCKET = 5;
// How long a socket may stay open without completing `join`. Every client
// joins the moment its socket opens; one that has not by now never will.
const JOIN_GRACE_MS = 30_000;
// How often a joined socket's session is looked up again. Signing a session
// out closes its sockets at once (announce.js); this is what bounds the
// time one of those closes could be missed for.
const RECHECK_EVERY_MS = 10 * 60_000;
/// Each kind of traffic's allowance per window, counted apart.
const BUDGETS = { chat: MESSAGE_BUDGET, jam: JAM_SIGNAL_BUDGET, typing: TYPING_BUDGET };

export class OrgRelay {
  constructor(state, env) {
    useSecretKey(env);
    useMirrorEnv(env);
    useMediaEnv(env);
    this.state = state;
    this.env = env;
    this.db = env.DB;
    // A heartbeat the runtime answers itself, without waking the object: a
    // client that hears no "pong" knows its socket died with the network
    // (sleep, a Wi-Fi switch) though it never closed, and dials again.
    try { state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); } catch { /* not in this runtime */ }
  }

  async fetch(request) {
    const url = new URL(request.url);
    // The public handler already refused a socket without an orgId; the
    // internal paths always carry one. Nothing here belongs to a default room.
    const orgId = url.searchParams.get("orgId");
    if (!orgId) return new Response("orgId is required", { status: 400 });

    // Live desktop frames are transient. The node endpoint has already
    // validated the running lease and browser authorization; this relay only
    // forwards the bounded JPEG to currently authorized viewers.
    if (url.pathname === '/desktop/frame' && request.headers.get("Upgrade") !== "websocket") {
      if (request.method !== 'POST') return new Response('not found', { status: 404 });
      let frame;
      try { frame = await request.json(); } catch { return new Response('bad request', { status: 400 }); }
      if (typeof frame?.jobId !== 'string' || frame.jobId.length > 80 || typeof frame.image !== 'string' || frame.image.length > 2_800_000 || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(frame.image)) return new Response('bad request', { status: 400 });
      const job = await this.db.prepare("SELECT id,org_id,created_by,payload FROM hx_gateway_jobs WHERE org_id=?1 AND id=?2 AND status='running'").bind(orgId, frame.jobId).first();
      if (!job || await getMode(this.db, orgId) !== 'harness') return new Response('not found', { status: 404 });
      let payload;
      try { payload = JSON.parse(job.payload); } catch { return new Response('not found', { status: 404 }); }
      if (!await browserConversationAllowed(this.db, orgId, job.created_by, payload.browserContext)) return new Response('not found', { status: 404 });
      let delivered = 0;
      for (const ws of this.state.getWebSockets()) {
        const att = ws.deserializeAttachment() || {};
        if (ws.readyState !== 1 || att.orgId !== orgId || !att.authed || att.desktopJobId !== job.id ||
            !(await allowed(this.db, orgId, att.githubId, 'harness.build')) ||
            !(await mayUseConversation(this.db, orgId, att.githubId, payload.browserContext?.channel))) continue;
        try { ws.send(JSON.stringify({ type: 'CUSTOM', name: 'browser_frame', value: { jobId: job.id, image: frame.image } })); delivered++; } catch {}
      }
      return Response.json({ delivered });
    }

    if (url.pathname === '/desktop/controls' && request.headers.get("Upgrade") !== "websocket") {
      if (request.method !== 'POST') return new Response('not found', { status: 404 });
      let requestData;
      try { requestData = await request.json(); } catch { return new Response('bad request', { status: 400 }); }
      if (typeof requestData?.jobId !== 'string' || requestData.jobId.length > 80) return new Response('bad request', { status: 400 });
      const job = await this.db.prepare("SELECT id,org_id,created_by,payload FROM hx_gateway_jobs WHERE org_id=?1 AND id=?2 AND status='running'").bind(orgId, requestData.jobId).first();
      if (!job || await getMode(this.db, orgId) !== 'harness') return new Response('not found', { status: 404 });
      let payload;
      try { payload = JSON.parse(job.payload); } catch { return new Response('not found', { status: 404 }); }
      if (!await browserConversationAllowed(this.db, orgId, job.created_by, payload.browserContext)) return new Response('not found', { status: 404 });
      const queued = this.desktopControls?.get(job.id) || [];
      const activeControllers = new Set();
      const at = Date.now();
      for (const ws of this.state.getWebSockets()) {
        if (ws.readyState !== 1) continue;
        const att = ws.deserializeAttachment() || {};
        if (att.desktopJobId === job.id && att.desktopCanControl === true &&
            typeof att.desktopControlId === 'string' && Number(att.desktopControlUntil) > at) {
          activeControllers.add(att.desktopControlId);
        }
      }
      const controls=[],remaining=[];
      for(const item of queued){
        if(!activeControllers.has(item.controllerId) ||
            Number(item.expiresAt) <= at || !(await allowed(this.db,orgId,item.userId,'harness.build')) ||
            !(await mayUseConversation(this.db,orgId,item.userId,payload.browserContext?.channel)))continue;
        if(controls.length<5)controls.push({ action: item.action, controllerId: item.controllerId, expiresAt: item.expiresAt });else remaining.push(item);
      }
      if(remaining.length)this.desktopControls?.set(job.id,remaining);else this.desktopControls?.delete(job.id);
      return Response.json({ controls });
    }

    if (url.pathname === '/desktop/authorize-control' && request.headers.get("Upgrade") !== "websocket") {
      if (request.method !== 'POST') return new Response('not found', { status: 404 });
      let requestData;
      try { requestData = await request.json(); } catch { return new Response('bad request', { status: 400 }); }
      const { jobId, controllerId, expiresAt } = requestData || {};
      if (typeof jobId !== 'string' || jobId.length > 80 || typeof controllerId !== 'string' || controllerId.length > 80 ||
          !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return new Response('control expired', { status: 403 });
      const job = await this.db.prepare("SELECT id,org_id,created_by,payload FROM hx_gateway_jobs WHERE org_id=?1 AND id=?2 AND status='running'")
        .bind(orgId, jobId).first();
      if (!job || await getMode(this.db, orgId) !== 'harness') return new Response('control unavailable', { status: 403 });
      let payload;
      try { payload = JSON.parse(job.payload); } catch { return new Response('control unavailable', { status: 403 }); }
      if (!await browserConversationAllowed(this.db, orgId, job.created_by, payload.browserContext)) return new Response('control unavailable', { status: 403 });
      const now = Date.now();
      for (const ws of this.state.getWebSockets()) {
        if (ws.readyState !== 1) continue;
        const att = ws.deserializeAttachment() || {};
        if (att.desktopJobId === job.id && att.desktopCanControl === true &&
            att.desktopControlId === controllerId && Number(att.desktopControlUntil) >= expiresAt && Number(att.desktopControlUntil) > now &&
            await allowed(this.db, orgId, att.githubId, 'harness.build') &&
            await mayUseConversation(this.db, orgId, att.githubId, payload.browserContext?.channel)) {
          return Response.json({ authorized: true });
        }
      }
      return new Response('control was released or expired', { status: 403 });
    }

    // Cards written outside this object — a connector sync, which runs in the
    // Worker and writes straight to D1 — are announced through here so they
    // reach open sockets now rather than on the next reconnect.
    //
    // Only the binding can reach this: the public handler forwards to the stub
    // only for `Upgrade: websocket`. The check is repeated rather than assumed,
    // because that is one edit away from not being true.
    if (url.pathname === ANNOUNCE_PATH && request.headers.get("Upgrade") !== "websocket") {
      if (request.method !== "POST") return new Response("not found", { status: 404 });
      let cards = [];
      try { ({ cards = [] } = await request.json()); } catch { return new Response("bad request", { status: 400 }); }
      // A card that changed (a translation landed) is an update, not a birth:
      // nobody gets told twice that a decision is waiting.
      const isNew = url.searchParams.get("kind") !== "updated";
      for (const card of cards) {
        if (!card?.id) continue;
        const { forEveryone, forRecipient } = upsertEvents(card, { isNew });
        for (const ev of forEveryone) await this.broadcastCard(orgId, card, ev);
        for (const ev of forRecipient) this.sendTo(orgId, card.recipientUserID, ev);
      }
      return new Response(JSON.stringify({ announced: cards.length }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }

    if (url.pathname === EVENTS_PATH && request.headers.get("Upgrade") !== "websocket") {
      if (request.method !== "POST") return new Response("not found", { status: 404 });
      let events = [];
      let deliveries = [];
      try { ({ events = [], deliveries = [] } = await request.json()); } catch { return new Response("bad request", { status: 400 }); }
      for (const ev of events) {
        if (!ev || typeof ev !== "object") continue;
        if (ev.name === "channel_message" && ev.value?.inboxScoped) {
          const channel = ev.value.message?.channel;
          if (typeof channel === "string" && channel.startsWith("b:")) {
            await this.sendScopedChannelEvent(orgId, channel, ev);
          }
        } else this.broadcast(orgId, ev);
      }
      // Events for named people only — a direct conversation's message goes
      // to the two people in it, never the room.
      let roomSockets;
      let socketScanIsCurrent = false;
      let skippedRoomRecipient = false;
      for (const d of Array.isArray(deliveries) ? deliveries : []) {
        if (d && typeof d.to === "string" && d.event && typeof d.event === "object") {
          const scoped = d.event.name === "channel_inbox_changed" || (d.event.name === "channel_message" && d.event.value?.inboxScoped);
          const channel = scoped ? d.channel : d.event.name === "channel_message" ? d.event.value?.message?.channel : null;
          const isRoom = typeof channel === "string" && channel.startsWith("b:");
          if (isRoom && OrgRelay.openRoomSocketLogin(roomSockets?.get(d.to), orgId) !== d.to) {
            // A lone miss needs only a lookup. Consecutive skips can share a scan.
            if (!socketScanIsCurrent && (!roomSockets || skippedRoomRecipient)) {
              roomSockets = this.openRoomSockets(orgId);
              socketScanIsCurrent = true;
            }
            const online = socketScanIsCurrent ? roomSockets.has(d.to)
              : this.state.getWebSockets().some(ws => OrgRelay.openRoomSocketLogin(ws, orgId) === d.to);
            if (!online) {
              skippedRoomRecipient = true;
              continue;
            }
          }
          // A recipient can join or leave while a delivery waits on D1.
          socketScanIsCurrent = false;
          skippedRoomRecipient = false;
          // A room audience may have changed since the HTTP handler built it.
          // Recheck at the socket boundary before delivering room message data.
          if (scoped) {
            if (typeof channel === "string") await this.sendScopedChannelEvent(orgId, channel, d.event, d.to);
            continue;
          }
          if (isRoom) {
            try {
              if (!await isOrgMemberLogin(this.db,orgId,d.to)) continue;
              const room = await this.db.prepare("SELECT 1 FROM businesses WHERE org_id=?1 AND 'b:'||slug=?2 AND archived_at IS NULL").bind(orgId,channel).first();
              if (!room || !await resolveChannel(this.db,orgId,{login:d.to},channel)) continue;
            } catch { continue; }
            this.sendNamedRoomEvent(orgId, d.to, d.event);
          } else {
            this.sendTo(orgId, d.to, d.event);
          }
        }
      }
      return new Response(JSON.stringify({ announced: events.length }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }

    // Somebody was taken out of this workspace. The membership row is already
    // gone, so they cannot join again — this is about the socket they are
    // holding right now, which no later check would ever look at.
    if (url.pathname === EVICT_PATH && request.headers.get("Upgrade") !== "websocket") {
      if (request.method !== "POST") return new Response("not found", { status: 404 });
      let login = null;
      let channel = null;
      let sessions = null;
      let here = false;
      let allInChannel = false;
      try { ({ login = null, channel = null, sessions = null, here = false, allInChannel = false } = await request.json()); } catch { return new Response("bad request", { status: 400 }); }
      let evicted = 0;
      // Sessions signed out: everywhere, or of this workspace only. Only the
      // sockets those sessions hold go; the same person's other devices stay.
      if (Array.isArray(sessions) && sessions.length) {
        const ended = new Set(sessions);
        for (const ws of this.state.getWebSockets()) {
          const att = ws.deserializeAttachment();
          if (att?.orgId !== orgId || !att.session || !ended.has(att.session)) continue;
          cancelJamSocketJoin(ws);
          this.refuse(ws, att.agui, ...OrgRelay.signedOut(here));
          evicted += 1;
        }
      }
      if (allInChannel === true && typeof channel === 'string' && channel.startsWith('b:')) {
        invalidateJamJoins(this,orgId,channel);
        // The room has been deleted. Public rooms may have Jam participants
        // without conversation_members entries, so inspect every socket.
        const leaves=[];
        for (const ws of this.state.getWebSockets()) {
          const att=ws.deserializeAttachment();
          if(att?.orgId!==orgId || att.jam?.key!==channel)continue;
          if(!jamJoinWasNotified(ws))OrgRelay.deliver(ws,JSON.stringify(customEvent('jam_error',{channel:null,message:'You are no longer in this channel.'})));
          if(att.jam.pending)ws.serializeAttachment({...att,jam:null});
          else leaves.push(leaveJam(this,ws,att).catch(err=>console.error('room jam leave failed',err?.message||err)));
          evicted+=1;
        }
        await Promise.all(leaves);
      } else if (login && typeof channel === "string") {
        invalidateJamUserJoins(this,orgId,login,channel);
        // Out of one private channel only: out of its Jam, so the others
        // hang up on them, and told so; the rest of the room is still theirs.
        const leaves=[];
        for (const ws of this.state.getWebSockets()) {
          const att = ws.deserializeAttachment();
          if (att?.orgId !== orgId || att?.userId !== login || att.jam?.key !== channel) continue;
          if(!jamJoinWasNotified(ws))OrgRelay.deliver(ws, JSON.stringify(customEvent("jam_error", { channel: null, message: "You are no longer in this channel." })));
          if(att.jam.pending)ws.serializeAttachment({...att,jam:null});
          else leaves.push(leaveJam(this, ws, att));
          evicted += 1;
        }
        await Promise.all(leaves);
      } else if (login) {
        invalidateJamUserJoins(this,orgId,login);
        for (const ws of this.state.getWebSockets()) {
          const att = ws.deserializeAttachment();
          if (att?.orgId !== orgId || att?.userId !== login) continue;
          this.refuse(ws, att.agui, "You are no longer a member of this workspace.", "not-a-member");
          evicted += 1;
        }
      }
      return new Response(JSON.stringify({ evicted }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server); // hibernation API
    // Where the socket came from, for the workspace's allowed networks, and
    // when, so one that never joins is closed rather than held open.
    const openedAt = Date.now();
    server.serializeAttachment({ orgId, userId: null, agui: false, ip: request.headers.get("cf-connecting-ip") || null, openedAt });
    await this.wakeBy(openedAt + JOIN_GRACE_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  /// One send that cannot take the handler down with it. A socket the
  /// runtime still lists can already be closing — a member removed and
  /// evicted in the same tick, a tab gone mid-broadcast — and `send()` on
  /// it throws "Can't call WebSocket send() after close()", which used to
  /// surface as an uncaught error out of `webSocketClose` and stop the rest
  /// of the room from hearing the event.
  static deliver(ws, text) {
    try {
      if (ws.readyState !== undefined && ws.readyState !== 1) return;
      ws.send(text);
    } catch (err) {
      console.warn("ws send skipped", err?.message || err);
    }
  }

  /// What a socket whose session ended is told: signed out of this
  /// workspace, or signed out altogether.
  static signedOut(here) {
    return here
      ? ["This workspace asks you to sign in again.", "session-policy"]
      : ["You were signed out. Sign in again.", "sign-in-required"];
  }

  /// Whether the session a socket joined with still stands here: not signed
  /// out, not expired, not signed out of this workspace. A lookup that fails
  /// is not taken as a sign-out; the next one decides.
  async stillSignedIn(orgId, att) {
    if (!att.session) return { ok: true };
    try {
      const row = await this.db.prepare(
        `SELECT s.expires_at, w.ended_at FROM sessions s
           LEFT JOIN session_workspaces w ON w.token = s.token AND w.org_id = ?2
          WHERE s.token = ?1`
      ).bind(att.session, orgId).first();
      if (!row || (row.expires_at && row.expires_at <= new Date().toISOString())) return { ok: false, here: false };
      if (row.ended_at) return { ok: false, here: true };
    } catch (err) {
      console.warn("session recheck failed", err?.message || err);
    }
    return { ok: true };
  }

  /// Set the alarm for `at`, unless it already rings sooner.
  async wakeBy(at) {
    const current = await this.state.storage.getAlarm().catch(() => null);
    if (!current || at < current) await this.state.storage.setAlarm(at).catch(() => {});
  }

  /// Only a socket that has completed `join` hears anything. The orgId on a
  /// socket is whatever its URL said, proved by nothing: a connection that
  /// names a workspace and never joins it used to receive every room-wide
  /// event there — each public message, each card, who came and went.
  static listening(att, orgId) {
    return att?.orgId === orgId && att.authed === true && Boolean(att.userId);
  }

  broadcast(orgId, obj, exclude) {
    const text = typeof obj === "string" ? obj : JSON.stringify(obj);
    // A guest hears only what is sent to them by name, and who is online:
    // an org-wide event is the whole workspace's — every card, every
    // public channel — and a guest is in only part of it.
    const forGuests = typeof obj === "object" && obj?.name === "presence";
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (OrgRelay.listening(att, orgId) && ws !== exclude && (!att.guest || forGuests)) OrgRelay.deliver(ws, text);
    }
  }

  /// A card's news: the room's; for a personal card only the two people on
  /// it; and for a card filed in a private channel, the channel's members
  /// and the two people on it — the rule the HTTP routes keep
  /// (mayReadCard). Everyone in the workspace used to hear a private
  /// channel's cards as they were made, decided and changed.
  async broadcastCard(orgId, card, obj) {
    const parties = new Set([card.recipientUserID, card.senderUserID].filter(Boolean));
    if (isPersonal(card)) {
      for (const who of parties) this.sendTo(orgId, who, obj);
      return;
    }
    let members = null;
    if (card.business) {
      try {
        if (await isPrivate(this.db, orgId, card.business)) {
          const { results } = await this.db.prepare("SELECT login FROM conversation_members WHERE org_id = ?1 AND channel = ?2")
            .bind(orgId, `b:${card.business}`).all();
          members = new Set((results || []).map((r) => r.login));
        }
      } catch (err) {
        // Not knowing who may read it is not a reason to tell everyone.
        console.error("private channel lookup failed", err?.message || err);
        members = new Set();
      }
    }
    if (!members) return this.broadcast(orgId, obj);
    const text = typeof obj === "string" ? obj : JSON.stringify(obj);
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!OrgRelay.listening(att, orgId)) continue;
      // A guest only as one of the two on the card, as everywhere else.
      if (parties.has(att.userId) || (!att.guest && members.has(att.userId))) OrgRelay.deliver(ws, text);
    }
  }

  async sendScopedChannelEvent(orgId, channel, event, to = null) {
    const logins = to === null ? new Set() : new Set([to]);
    if (to === null) {
      for (const ws of this.state.getWebSockets()) {
        const att = ws.deserializeAttachment();
        if (OrgRelay.listening(att, orgId)) logins.add(att.userId);
      }
    }
    try {
      // Check named recipients separately. For a shared event, read access
      // in one snapshot and send to those sockets without yielding again.
      const readers = new Set(await liveChannelReaders(this.db, orgId, channel, [...logins]));
      if (!readers.size) return;
      if (to !== null && channel.startsWith("b:")) {
        if (readers.has(to)) this.sendNamedRoomEvent(orgId, to, event);
        return;
      }
      const text = JSON.stringify(event);
      for (const ws of this.state.getWebSockets()) {
        const att = ws.deserializeAttachment();
        if (OrgRelay.listening(att, orgId) && readers.has(att.userId)) OrgRelay.deliver(ws, text);
      }
    } catch { /* an unreadable audience gets no event */ }
  }

  openRoomSockets(orgId) {
    const sockets = new Map();
    for (const ws of this.state.getWebSockets()) {
      const login = OrgRelay.openRoomSocketLogin(ws, orgId);
      if (login !== null) sockets.set(login, ws);
    }
    return sockets;
  }

  static openRoomSocketLogin(ws, orgId) {
    if (!ws) return null;
    try {
      if (ws.readyState !== undefined && ws.readyState !== 1) return null;
      const att = ws.deserializeAttachment();
      return OrgRelay.listening(att, orgId) ? att.userId : null;
    } catch { return null; }
  }

  sendNamedRoomEvent(orgId, userId, event) {
    const text = JSON.stringify(event);
    for (const ws of this.state.getWebSockets()) {
      if (OrgRelay.openRoomSocketLogin(ws, orgId) === userId) OrgRelay.deliver(ws, text);
    }
  }

  sendTo(orgId, userId, obj) {
    if (!userId) return;
    const text = typeof obj === "string" ? obj : JSON.stringify(obj);
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (OrgRelay.listening(att, orgId) && att.userId === userId) OrgRelay.deliver(ws, text);
    }
  }

  /// Refuse a socket, in whichever dialect it was speaking.
  ///
  /// The close code is 1008 (policy violation) rather than a silent drop so the
  /// client can tell "you are not allowed in" apart from "the network died" and
  /// stop retrying a connection that will never be accepted.
  refuse(ws, agui, message, code) {
    // Out of the room before it is told, so nothing broadcast while it
    // closes reaches it. Who it was stays, for the presence its close sends.
    try {
      const att = ws.deserializeAttachment();
      if (att?.authed) ws.serializeAttachment({ ...att, authed: false });
    } catch {}
    try {
      ws.send(JSON.stringify(agui ? runError(message, code) : { type: "error", payload: { message, code } }));
    } catch {}
    try {
      ws.close(1008, message);
    } catch {}
  }

  /// How many decisions are waiting on someone — the number that belongs on
  /// their app icon. Counted in SQL rather than by loading the org's cards,
  /// because this runs on the path of every card.
  async pendingCountFor(orgId, login) {
    if (!login) return undefined;
    try {
      const row = await this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM cards WHERE org_id = ?1 AND recipient_user_id = ?2 AND status = 'pending'"
        )
        .bind(orgId, login)
        .first();
      return Number(row?.n ?? 0);
    } catch {
      // A badge we cannot count is a badge we do not set. Leaving the icon as
      // it was beats putting a wrong number on it.
      return undefined;
    }
  }

  /// Recording history must never break the mutation it records.
  async log(orgId, event) {
    try {
      await appendCardEvent(this.db, orgId, event);
    } catch (err) {
      console.error("card event log failed", err);
    }
    // The workspace's webhooks hear a decision made and a decision decided,
    // after the fact and never in its way.
    if ((event.type === "created" || event.type === "decided") && event.snapshot) {
      this.state.waitUntil(emitCard(this.env, orgId, event.snapshot, event.type === "created" ? "card.created" : "card.decided"));
    }
  }

  /// A budget for one socket's traffic.
  ///
  /// Everything below this line is authenticated, which was doing all the work:
  /// a member could hold a socket open and write as fast as it could send, and
  /// `context_updated` puts whatever it is given into D1. Being allowed in is
  /// not the same as being allowed to do it a thousand times a second.
  ///
  /// In memory, so it is lost when the object hibernates. That fails toward
  /// letting someone through after an idle gap, which is the right way for a
  /// limiter to be wrong.
  overBudget(userId, kind = "chat") {
    const now = Date.now();
    // A Jam's signals are many and small, and counted on their own: a call
    // setting up must not use up the budget for everything else.
    const windows = (this.windows ||= new Map());
    if (!windows.has(kind)) windows.set(kind, new Map());
    const window = windows.get(kind);
    const seen = window.get(userId);
    if (!seen || now - seen.since > MESSAGE_WINDOW_MS) {
      window.set(userId, { since: now, count: 1 });
      return false;
    }
    seen.count += 1;
    return seen.count > (BUDGETS[kind] ?? MESSAGE_BUDGET);
  }

  async webSocketMessage(ws, raw) {
    let att = ws.deserializeAttachment() || {};
    const orgId = att.orgId;
    if (!orgId) { ws.close(1008, "no workspace"); return; }
    // Past what the workspace's login rules allow: nothing more on this socket.
    if (att.deadline && Date.now() >= att.deadline) {
      return this.refuse(ws, att.agui, "This workspace asks you to sign in again.", "session-policy");
    }

    // Checked on the raw frame, before parsing: a 5 MB string is expensive to
    // JSON.parse and there is no message this product sends that is anywhere
    // near it.
    if (typeof raw === "string" && raw.length > MAX_MESSAGE_BYTES) {
      return this.refuse(ws, att.agui, "That message is too large.");
    }

    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const { type, payload = {} } = msg;

    // Everything except `join` requires a socket that has already proved who it
    // is. Checking inside each handler would eventually miss one; checking here
    // means a new message type is authenticated by default.
    if (type !== "join" && !att.authed) {
      return this.refuse(ws, att.agui, "Join with a valid session before sending anything.");
    }
    // And the session it joined with is still signed in, looked up again
    // every little while rather than on every message.
    if (type !== "join" && att.session && Date.now() - (att.checkedAt || 0) >= RECHECK_EVERY_MS) {
      const still = await this.stillSignedIn(orgId, att);
      // The socket may have been evicted, re-authenticated or moved out of a
      // Jam while the session check was in flight. Never write the stale
      // attachment back over newer state, and never act on an old identity.
      const current = ws.deserializeAttachment() || {};
      if ((typeof ws.readyState === 'number' && ws.readyState !== 1) ||
          !current.authed || current.orgId !== orgId || current.session !== att.session ||
          current.userId !== att.userId || current.githubId !== att.githubId) return;
      if (!still.ok) return this.refuse(ws, att.agui, ...OrgRelay.signedOut(still.here));
      if (current.deadline && Date.now() >= current.deadline)
        return this.refuse(ws, current.agui, "This workspace asks you to sign in again.", "session-policy");
      att = { ...current, checkedAt: Math.max(current.checkedAt || 0, Date.now()) };
      ws.serializeAttachment(att);
    }
    const kind = JAM_TYPES.has(type) ? "jam" : TYPING_TYPES.has(type) ? "typing" : "chat";
    if (type !== "join" && this.overBudget(att.userId, kind)) {
      // Typing past its allowance is dropped without a word: the next one, a
      // few seconds on, says the same, and an error would be on screen.
      if (kind === "typing") return;
      // Told, not closed: a burst is far more often a client bug than an
      // attack, and dropping the socket turns a recoverable moment into a
      // reconnect loop.
      try { ws.send(JSON.stringify(runError("Too many messages. Slow down."))); } catch {}
      return;
    }

    try {
    if (type === "join") {
      const agui = payload.protocol === "agui/1";
      // `join` is the one message exempt from the per-user budget — no user is
      // proved yet — so it gets its own bound instead: a handful of attempts
      // per socket, each of which costs a session lookup and a membership
      // check against D1. Re-joining is allowed inside the bound: it is how a
      // client re-auths with a fresh session without dropping the socket.
      const joins = (att.joins || 0) + 1;
      ws.serializeAttachment({ ...att, joins });
      if (joins > MAX_JOINS_PER_SOCKET) {
        return this.refuse(ws, agui, "Too many join attempts on this connection.");
      }
      // Identity is never taken from the client. `payload.userId` is read only
      // to be discarded: whoever you say you are, you act as the login on your
      // session, in the org that session can prove it belongs to.
      const session = payload.sessionToken ? await getSession(this.db, payload.sessionToken) : null;
      if (!session) {
        return this.refuse(ws, agui, "Sign in to join this organization.", "sign-in-required");
      }
      const access = await authorizeOrgAccess(this.env, session, orgId);
      if (!access.ok) {
        return this.refuse(ws, agui, "You are not a member of this organization.", "not-a-member");
      }
      // The workspace's login rules: refused if outgrown, and closed when the
      // longest a sign-in may last here runs out, however busy the socket.
      const { sessionPolicy, brokenRule, sessionDeadline } = await import("./policy.js");
      const { endedHere } = await import("./sessions.js");
      const policy = await sessionPolicy(this.db, orgId);
      if (brokenRule(policy, session) || await endedHere(this.db, session.token, orgId)) {
        return this.refuse(ws, agui, "This workspace asks you to sign in again.", "session-policy");
      }
      const { ssoDenial } = await import("./sso.js");
      const sso = await ssoDenial(this.env, session, orgId);
      if (sso) return this.refuse(ws, agui, sso.body.message, sso.body.code);
      const { ipDenial } = await import("./governance.js");
      const offNetwork = await ipDenial(this.env, orgId, att.ip);
      if (offNetwork) return this.refuse(ws, agui, offNetwork.body.message, offNetwork.body.code);
      const deadline = sessionDeadline(policy, session);
      const checkedAt = Date.now();
      await this.wakeBy(deadline ? Math.min(deadline, checkedAt + RECHECK_EVERY_MS) : checkedAt + RECHECK_EVERY_MS);
      // The legacy dialect is refused rather than half-served. A client that
      // joined without `agui/1` used to get a snapshot and then silence: every
      // broadcast below this line is an AG-UI event, so its feed froze at the
      // moment it connected and looked, from the inside, exactly like a quiet
      // team. Saying "update the app" is the honest version of that.
      if (!agui) {
        return this.refuse(ws, false, "This version is too old to connect. Please update the app.", "client-too-old");
      }

      const userId = access.login;
      const guest = await isGuest(this.db, orgId, session.github_id);
      // A room eviction, socket refusal, or newer join may have occurred
      // during the checks above. Preserve the latest attachment rather than
      // restoring a stale Jam, and let the newest authentication attempt win.
      const current = ws.deserializeAttachment() || {};
      if ((typeof ws.readyState === 'number' && ws.readyState !== 1) ||
          current.orgId !== orgId || current.joins !== joins || (att.authed && !current.authed)) return;
      // A different user must open a fresh socket: carrying an old user's
      // Jam through reauthentication would transfer access to their call.
      if (current.authed && current.githubId !== String(session.github_id))
        return this.refuse(ws, current.agui, "Reconnect to switch accounts.", "sign-in-required");
      // The session's row (its hash, never the token) names this device, so
      // signing that one session out closes this socket and no other.
      ws.serializeAttachment({ ...current, joins, userId, githubId: String(session.github_id), agui, authed: true, guest, deadline: deadline || null, session: session.token, checkedAt });
      const store = await loadJoinStore(this.db, orgId);
      // A guest's feed is the decisions they are on, nobody else's; nobody's
      // feed carries another person's personal cards, or a private channel's
      // cards to someone outside it (mayReadCard, as the HTTP routes).
      const sees = await accessFor(this.db, orgId, userId);
      for (const [owner, cards] of Object.entries(store)) {
        store[owner] = cards.filter((c) => mayReadCard(c, sees));
        if (!store[owner].length) delete store[owner];
      }
      const everyContext = await loadContexts(this.db, orgId);
      // Your own "How I work", nobody else's: the router reads the team's on
      // the server, and a device only ever shows its own person's.
      const contexts = everyContext[userId] ? { [userId]: everyContext[userId] } : {};
      for (const ev of joinEvents(userId, store, contexts)) ws.send(JSON.stringify(ev));
      // Who is already here. Presence otherwise only moves when someone joins
      // or leaves, so a joiner without this sees an empty room until the next
      // event — and a reconnecting client, whose presence set was just reset
      // by the snapshot, would stay that way.
      const online = new Set();
      for (const other of this.state.getWebSockets()) {
        if (other === ws) continue;
        const oatt = other.deserializeAttachment();
        if (oatt?.orgId === orgId && oatt?.authed && oatt.userId) online.add(oatt.userId);
      }
      for (const id of online) {
        for (const ev of presenceEvents(id, "online")) ws.send(JSON.stringify(ev));
      }
      // Once, not twice. Presence went out in both dialects to every socket
      // regardless of which one it spoke, so every client received it as a
      // CUSTOM event and again as a legacy message.
      for (const ev of presenceEvents(userId, "online")) this.broadcast(orgId, ev, ws);
      // Who is talking where, for the channels this person can see.
      for (const ev of await jamStatesFor(this, orgId, userId, String(session.github_id))) ws.send(JSON.stringify(ev));
      return;
    }

    if (type === 'desktop_join') {
      const jobId = typeof payload?.jobId === 'string' ? payload.jobId.slice(0, 80) : '';
      const job = jobId ? await this.db.prepare("SELECT id,org_id,created_by,payload,status FROM hx_gateway_jobs WHERE org_id=?1 AND id=?2 AND status='running'").bind(orgId, jobId).first() : null;
      let jobPayload;
      try { jobPayload = job ? JSON.parse(job.payload) : null; } catch { jobPayload = null; }
      const context = jobPayload?.browserContext;
      if (!job || jobPayload?.browserTools !== true || !(await allowed(this.db, orgId, att.githubId, 'harness.build')) ||
          !(await browserConversationAllowed(this.db, orgId, job.created_by, context)) ||
          !(await mayUseConversation(this.db, orgId, att.githubId, context.channel))) {
        ws.serializeAttachment({ ...att, desktopJobId: null, desktopCanControl: false });
        ws.send(JSON.stringify({ type: 'CUSTOM', name: 'browser_frame_unavailable', value: { jobId } }));
        return;
      }
      // A Live Desktop is shared with the current members of its source
      // conversation. The per-socket lease below still admits only one
      // controller at a time.
      const canControl=true;
      ws.serializeAttachment({ ...att, desktopJobId: job.id, desktopCanControl: canControl,
        ...(att.desktopJobId === job.id && typeof att.desktopControlId === 'string'
          ? {} : { desktopControlId: canControl ? crypto.randomUUID() : null, desktopControlUntil: 0 }) });
      ws.send(JSON.stringify({ type: 'CUSTOM', name: 'browser_frame_ready', value: { jobId: job.id, canControl } }));
      return;
    }

    if (type === 'desktop_control') {
      const current=ws.deserializeAttachment()||att;
      const jobId=typeof payload?.jobId==='string'?payload.jobId.slice(0,80):'';
      const action=cleanDesktopAction(payload?.action);
      if(!action||!jobId||current.desktopJobId!==jobId||current.desktopCanControl!==true){ws.send(JSON.stringify({type:'CUSTOM',name:'browser_control_rejected',value:{jobId}}));return;}
      const job=await this.db.prepare("SELECT id,created_by,payload FROM hx_gateway_jobs WHERE org_id=?1 AND id=?2 AND status='running'").bind(orgId,jobId).first();
      let jobPayload;try{jobPayload=job?JSON.parse(job.payload):null}catch{jobPayload=null}
      if(!job||jobPayload?.browserTools!==true||!(await allowed(this.db,orgId,current.githubId,'harness.build'))||!(await browserConversationAllowed(this.db,orgId,job.created_by,jobPayload.browserContext))||!(await mayUseConversation(this.db,orgId,current.githubId,jobPayload.browserContext?.channel))){
        ws.serializeAttachment({...current,desktopJobId:null,desktopCanControl:false});
        ws.send(JSON.stringify({type:'CUSTOM',name:'browser_control_rejected',value:{jobId}}));return;
      }
      const at = Date.now();
      const controllerId = typeof current.desktopControlId === 'string' ? current.desktopControlId : crypto.randomUUID();
      let heldByAnother = false;
      for (const socket of this.state.getWebSockets()) {
        if (socket === ws || socket.readyState !== 1) continue;
        const attachment = socket.deserializeAttachment() || {};
        if (attachment.desktopJobId === jobId && attachment.desktopCanControl === true &&
            typeof attachment.desktopControlId === 'string' && attachment.desktopControlId !== controllerId &&
            Number(attachment.desktopControlUntil) > at) { heldByAnother = true; break; }
      }
      if (heldByAnother) {
        ws.send(JSON.stringify({type:'CUSTOM',name:'browser_control_rejected',value:{jobId}}));return;
      }
      const leaseUntil = at + 30_000;
      const queues=this.desktopControls||(this.desktopControls=new Map()),queue=queues.get(jobId)||[];
      if(queue.length>=10){ws.send(JSON.stringify({type:'CUSTOM',name:'browser_control_rejected',value:{jobId}}));return;}
      ws.serializeAttachment({ ...current, desktopControlId: controllerId, desktopControlUntil: leaseUntil });
      queue.push({userId:String(current.githubId),controllerId,expiresAt:leaseUntil,action});queues.set(jobId,queue);
      ws.send(JSON.stringify({type:'CUSTOM',name:'browser_control_queued',value:{jobId}}));
      return;
    }

    if (JAM_TYPES.has(type)) {
      await handleJamMessage(this, ws, ws.deserializeAttachment() || att, type, payload || {});
      return;
    }

    // Somebody typing, or done: passed to whoever can read where.
    if (TYPING_TYPES.has(type)) {
      await handleTyping(this, att, type, payload || {});
      return;
    }

    // Somebody is using the app on this socket (typing, clicking, reading),
    // not merely holding it open: their phone is not pushed about what they
    // are here to see. Written at most every thirty seconds per socket.
    if (type === "activity") {
      const now = Date.now();
      if (!att.activityAt || now - att.activityAt >= 30_000) {
        ws.serializeAttachment({ ...att, activityAt: now });
        const client = payload.client === "ios" ? "ios" : "web";
        await noteActivity(this.db, orgId, att.userId, client, now).catch(() => {});
      }
      return;
    }

    if (type === "tool_result") {
      const content = typeof payload.content === "string" ? JSON.parse(payload.content) : payload.content;
      await this.applyAndPublish(orgId, { ...content, actorUserID: att.userId }, payload.toolCallId, att.userId, att.githubId);
      return;
    }

    if (type === "nudge") {
      // A nudge re-raises a decision the recipient has not answered. Only the
      // sender may nudge, and it changes no decision state — it re-sends the
      // card so it resurfaces. upsertEvents returns { forEveryone, forRecipient };
      // forRecipient is the part that re-raises the prompt and is only
      // populated when isNew.
      const card = await getCard(this.db, orgId, payload.cardId);
      if (!card) return;
      if (card.senderUserID !== att.userId) return;
      if (card.decision?.action) return;
      const { forEveryone, forRecipient } = upsertEvents(card, { isNew: true });
      for (const ev of forEveryone) this.sendTo(orgId, card.recipientUserID, ev);
      for (const ev of forRecipient) this.sendTo(orgId, card.recipientUserID, ev);
      // Counted. How often a decision has to be asked about twice is one of
      // the few numbers that says whether the feed is doing its job.
      await this.log(orgId, { cardId: card.id, type: "nudged", actorUserId: att.userId, snapshot: card });
      // The socket only reaches someone with the app open — and a nudge is for
      // the person who has not opened it. This is what makes it reach them.
      if (anyChannelConfigured(this.env)) {
        this.state.waitUntil(
          notifyCard(this.env, {
            card, kind: "nudged", excludeLogin: att.userId,
            badge: await this.pendingCountFor(orgId, card.recipientUserID),
          })
        );
      }
      return;
    }

    if (type === "card_created" || type === "card_updated") {
      if (!payload.card?.id) return;
      const card = payload.card;
      // The schema was served and never enforced, so this took whatever JSON
      // arrived. Every member gets every card in their join snapshot, which is
      // what makes an unbounded field everyone's problem rather than one
      // client's.
      const invalid = validateIncomingCard(card);
      if (invalid) {
        ws.send(JSON.stringify(runError(invalid)));
        return;
      }
      const existing = await getCard(this.db, orgId, card.id);
      if (type === "card_created") {
        // A new card is new. `saveCard` is an upsert, and nothing here asked
        // whether the id was already taken — so any member could replace any
        // card in the org, decision and all, by reusing its id: "approved by
        // alice", written by somebody else, logged as `created`. The same
        // sender re-sending the same id is an outbox replaying after a lost
        // ack, and that is answered with silence rather than an error.
        if (existing) {
          if (existing.senderUserID !== att.userId) {
            ws.send(JSON.stringify(runError("That card already exists.")));
          }
          return;
        }
        // A client cannot claim which Agent originated a card. Only a
        // server-side creation path may stamp sourceAgentId.
        delete card.sourceAgentId;
        // Importance set by hand is set afterwards, through set_priority —
        // not claimed by whoever made the card.
        delete card.prioritySetBy;
        delete card.aiPriority;
        // And a new card arrives undecided. A decision is the recipient's to
        // make, over `tool_result` or `card_updated`, after the card exists.
        if (card.decision !== undefined || (card.status !== undefined && card.status !== "pending")) {
          ws.send(JSON.stringify(runError("A new card cannot arrive already decided.")));
          return;
        }
        // A business is a slug on the card and a row in the table. A name
        // nobody has typed before becomes a business here — the taxonomy is
        // built by using it, not designed up front. Filed only once the card
        // has passed the checks above, so a refused card creates nothing.
        if (card.business !== undefined) card.business = await this.fileUnder(orgId, card.business, att.githubId);
        // A directory ref is scoped to this org and carries no email address.
        // Resolve it server-side before the existing membership and sender
        // checks. Legacy clients may continue sending a login.
        delete card.recipientMemberRef;
        delete card.recipientName;
        // Translations are the relay's to write. One the sender supplied is
        // words the recipient would read as the card that are not the card.
        delete card.localized;
        // And a daily report's draft is the Worker's to make: a client cannot
        // hand someone a "draft" that posts in their name.
        delete card.dailyReport;
        if (card.recipientUserID.startsWith("member:")) {
          const member = (await listMembers(this.db, orgId, att.githubId))
            .find(m => `member:${m.ref}` === card.recipientUserID);
          if (!member) {
            ws.send(JSON.stringify(runError("That person is not in this workspace.")));
            return;
          }
          card.recipientMemberRef = member.ref;
          card.recipientName = member.name;
          card.recipientUserID = member.login;
        }
        // Anyone in the org — and the org is the part that was never checked.
        // The sender is stamped below and cannot be forged; the recipient came
        // straight off the wire, so a card could be addressed to somebody in a
        // different workspace entirely. It would sit in this one, where they
        // can never join to decide it, and `notifyCard` resolves a recipient by
        // login with no idea which org asked — so the title and summary on that
        // card go out as a push, a web push and an email to a person who has
        // never heard of this team.
        if (!(await isOrgMemberLogin(this.db, orgId, card.recipientUserID))) {
          ws.send(JSON.stringify(runError("That person is not in this workspace.")));
          return;
        }
        // You may route a decision to anyone in the org, but only ever as
        // yourself. This is the line that makes a forged sender impossible
        // rather than merely impolite.
        card.senderUserID = att.userId;
        // Who asked, as the card's own record of it. Stamped here from the
        // membership table for the same reason the sender is: a client may
        // not name someone else, and every client can then render the
        // requester without loading the org graph to resolve a login.
        try {
          const profile = await getMemberProfile(this.db, orgId, att.userId);
          if (profile) card.requestedBy = { ...(card.requestedBy || {}), ...profile };
        } catch (err) {
          // A card that does not say who asked is still a card.
          console.error("requester lookup failed", err?.message || err);
        }
        // Away, with somebody named to decide meanwhile: the card goes to
        // them, and says whose it would have been.
        try {
          await redirectIfAway(await listMembers(this.db, orgId, att.githubId), card);
        } catch (err) {
          console.error("away redirect failed", err?.message || err);
        }
        // A standing yes from the recipient decides it on arrival, and the
        // card says so.
        try {
          await applyAutoRule(this.db, orgId, card);
        } catch (err) {
          console.error("auto rule failed", err?.message || err);
        }
      } else {
        // An update names a card the relay has. Without this, an unknown id
        // made `card_updated` a second way to create a card — one that did
        // not stamp the sender or check the recipient, so a "decided" card
        // could carry any login on the platform as its sender and have the
        // relay push, web-push and email that person, in any org, with text
        // the attacker wrote.
        if (!existing) {
          ws.send(JSON.stringify(runError("Unknown card.")));
          return;
        }
        if (card.business !== undefined) card.business = await this.fileUnder(orgId, card.business, att.githubId);
        // A card belongs to whoever has to decide it. Only they may change it,
        // and rewriting the field must not be a way to hand it off — delegation
        // is a new card, not a moved one.
        const owner = existing.recipientUserID;
        if (owner !== att.userId) {
          ws.send(JSON.stringify(runError("Only the recipient can update this decision.")));
          return;
        }
        // A long-lived socket may outlive the workspace membership that
        // authorized its join. Re-check that authority at the decision
        // boundary for Workflow approvals; the generic ten-minute socket
        // recheck is too late for an approval that can resume side effects.
        if (card.decision?.action && existing.workflowApproval
          && !(await isOrgMemberLogin(this.db, orgId, att.userId))) {
          ws.send(JSON.stringify(runError("Only a current workspace member can decide this workflow approval.")));
          return;
        }
        card.recipientUserID = owner;
        // Who asked is a fact about the card's creation; it does not change
        // on an update, and it is not the updater's to set.
        card.senderUserID = existing.senderUserID;
        if (card.decision?.action) card.decision.actorUserID = att.userId;
        // The iOS client republishes its whole local copy on a decision, and
        // that copy does not carry what the relay added after the card was
        // created — the translation, the business, who asked, what the AI
        // advised. A client that does not know a field must not erase it.
        if (existing) {
          // The translations are the stored ones, whatever the client's copy
          // says: a phone republishing what it loaded an hour ago must not
          // drop the language somebody else asked for since.
          if (existing.localized !== undefined) card.localized = existing.localized;
          else delete card.localized;
          // A daily report's state is the Worker's: posted only through Post.
          if (existing.dailyReport !== undefined) card.dailyReport = existing.dailyReport;
          else delete card.dailyReport;
          // A card's video is the one it was made with: who may play a video
          // is decided by the first card it came on (index.js cardVideoUrl).
          if (existing.videoURL !== undefined) card.videoURL = existing.videoURL;
          else delete card.videoURL;
          // An unposted draft is not put away by deciding it — from any
          // client, however old: the only way off the feed is to post it.
          if (existing.dailyReport?.status === "draft" && card.decision?.action) {
            ws.send(JSON.stringify(runError(DRAFT_MUST_POST)));
            return;
          }
          // Importance someone set by hand stays theirs: a client's older
          // copy, or anything else republishing the card, does not undo it.
          if (existing.prioritySetBy) {
            card.priority = existing.priority;
            card.prioritySetBy = existing.prioritySetBy;
            if (existing.aiPriority !== undefined) card.aiPriority = existing.aiPriority;
          } else {
            delete card.prioritySetBy;
            delete card.aiPriority;
          }
          for (const field of ["business", "requestedBy", "recommendation", "recipientMemberRef", "recipientName", "report", "proposal", "proxyAction", "reminder", "autoApproved", "coveringFor", "sourceAgentId"]) {
            if (card[field] === undefined && existing[field] !== undefined) card[field] = existing[field];
          }
          // The access request is a server-created, recipient-private approval
          // card. A client may decide it, but cannot retarget or widen it.
          if (existing.agentAccessRequest) {
            card.agentAccessRequest = existing.agentAccessRequest;
            card.visibility = 'personal';
            card.senderUserID = existing.senderUserID;
            card.recipientUserID = existing.recipientUserID;
          }
          if (existing.agentWakeApproval) {
            card.agentWakeApproval = existing.agentWakeApproval;
            card.visibility = 'personal';
            card.senderUserID = existing.senderUserID;
            card.recipientUserID = existing.recipientUserID;
          }
          // Workflow approval details are the server-authored description of
          // the side effect the recipient is deciding. A client republishes
          // its full card on approval; never let that payload rewrite the
          // scope or the text shown for a pending workflow action.
          if (existing.workflowApproval) {
            card.workflowApproval = existing.workflowApproval;
            for (const field of ['title', 'summary', 'context', 'sourceApp', 'sourceDetail', 'requestedBy']) {
              if (existing[field] !== undefined) card[field] = existing[field];
              else delete card[field];
            }
          }
        }
      }
      await saveCard(this.db, orgId, card);
      // The iOS client decides locally and republishes the whole card, so a
      // card_updated that carries a decision IS a decision — recording it as a
      // bland "updated" would make the history useless.
      const decision = type === "card_updated" ? card.decision : undefined;
      await this.log(orgId, {
        cardId: card.id,
        type: decision?.action ? "decided" : (type === "card_created" ? "created" : "updated"),
        action: decision?.action,
        actorUserId: decision?.action
          ? (decision.actorUserID || att.userId)
          : (type === "card_created" ? (card.senderUserID || att.userId) : att.userId),
        note: decision?.note || decision?.replyText,
        snapshot: card,
      });
      // A decision also lands as a row in the decider's Notion database, if they
      // connected one. waitUntil, not await: the design's rule is that a Notion
      // failure — or a slow Notion — must never break or stall the decision, so
      // the broadcast below goes out immediately and the write settles after.
      // writeDecisionToNotion never throws, so an unhandled rejection cannot
      // escape here either.
      if (decision?.action) {
        // Only the update that made the decision: the phone republishes a
        // decided card whole whenever it touches it, and learning from it
        // again was another model call and another copy of the same rule —
        // and writing it again was another page in the Notion database.
        const isNew = !existing?.decision?.action
          || existing.decision.action !== decision.action
          || existing.decision.decidedAt !== decision.decidedAt;
        if (isNew) {
          this.state.waitUntil(
            writeDecisionToNotion({
              env: this.env,
              orgId,
              login: decision.actorUserID || att.userId,
              card,
            })
          );
          this.state.waitUntil(this.afterDecision(orgId, card, att.userId, att.githubId));
        }
      }
      const { forEveryone, forRecipient } = upsertEvents(card, { isNew: type === "card_created" });
      for (const ev of forEveryone) await this.broadcastCard(orgId, card, ev);
      for (const ev of forRecipient) this.sendTo(orgId, card.recipientUserID, ev);
      // Whoever now has to act hears about it, wherever they are. Same rule as
      // the Notion write and for the same reason: deferred, never awaited, and
      // never able to break the decision it is reporting. A new card is first
      // put into the recipient's language, so the alert — and the card they
      // open — read as if it had been written for them.
      this.state.waitUntil(
        this.deliver(orgId, card, {
          kind: decision?.action ? "decided" : "created",
          excludeLogin: att.userId,
          translate: type === "card_created",
          senderGithubId: att.githubId,
        })
      );
      // Whoever the sender named with an @ hears too — the recipient already
      // did, above, and the sender knows. Refs from the client, resolved
      // against the real member list: a ref that names nobody names nobody.
      if (type === "card_created" && Array.isArray(card.mentions) && card.mentions.length && anyChannelConfigured(this.env)) {
        this.state.waitUntil(this.notifyMentioned(orgId, card, att.userId, att.githubId));
      }
      return;
    }

    if (type === "set_business") {
      // Filing a card under a business changes nothing about the decision, so
      // either party to it may do it: the sender who knows what it was about,
      // or the recipient who is looking at it.
      const card = await getCard(this.db, orgId, payload.cardId);
      if (!card) return;
      if (card.senderUserID !== att.userId && card.recipientUserID !== att.userId) {
        ws.send(JSON.stringify(runError("Only the sender or the recipient can file this decision.")));
        return;
      }
      const business = await this.fileUnder(orgId, payload.business, att.githubId);
      if (business === undefined) return;
      const updated = { ...card, business: business || undefined };
      if (!business) delete updated.business;
      await saveCard(this.db, orgId, updated);
      await this.log(orgId, {
        cardId: card.id, type: "filed", action: business || null, actorUserId: att.userId, snapshot: updated,
      });
      const { forEveryone } = upsertEvents(updated, { isNew: false });
      for (const ev of forEveryone) await this.broadcastCard(orgId, updated, ev);
      return;
    }

    if (type === "set_priority") {
      // The AI's importance is a first guess. Either party to the card may
      // put it right — the recipient who has to weigh it, the sender who
      // knows how much it matters — and the choice is theirs from then on:
      // `prioritySetBy` keeps it through every later update (below), until
      // somebody sets it again.
      const card = await getCard(this.db, orgId, payload.cardId);
      if (!card) return;
      if (card.senderUserID !== att.userId && card.recipientUserID !== att.userId) {
        ws.send(JSON.stringify(runError("Only the sender or the recipient can change this decision's importance.")));
        return;
      }
      if (!PRIORITIES.has(payload.priority)) {
        ws.send(JSON.stringify(runError("That is not an importance a card can have.")));
        return;
      }
      if (card.priority === payload.priority && card.prioritySetBy) return;
      const updated = { ...card, priority: payload.priority, prioritySetBy: att.userId };
      // What the AI first said, kept once, so a client can say "AI: High".
      if (!card.prioritySetBy) updated.aiPriority = card.priority;
      await saveCard(this.db, orgId, updated);
      await this.log(orgId, {
        cardId: card.id, type: "reprioritized", action: payload.priority, actorUserId: att.userId, snapshot: updated,
      });
      const { forEveryone } = upsertEvents(updated, { isNew: false });
      for (const ev of forEveryone) await this.broadcastCard(orgId, updated, ev);
      return;
    }

    if (type === "card_deleted") {
      if (!payload.cardId) return;
      const doomed = await getCard(this.db, orgId, payload.cardId);
      // Whoever it was for may clear it away; whoever asked may take the ask
      // back while nobody has answered it.
      const pending = doomed && (doomed.status || "pending") === "pending" && !doomed.decision;
      if (doomed && doomed.recipientUserID !== att.userId && !(pending && doomed.senderUserID === att.userId)) {
        ws.send(JSON.stringify(runError("Only the recipient, or its sender while it waits, can delete this decision.")));
        return;
      }
      await removeCard(this.db, orgId, payload.cardId);
      if (doomed) {
        await this.log(orgId, {
          cardId: doomed.id, type: "deleted", actorUserId: att.userId, snapshot: doomed,
        });
      }
      for (const ev of removeEvents(payload.cardId)) await this.broadcastCard(orgId, doomed || {}, ev);
      return;
    }

    if (type === "context_updated") {
      // Your context, never someone else's — a claimed userId is ignored.
      const userId = att.userId;
      if (typeof payload.context !== "object" || payload.context === null) {
        ws.send(JSON.stringify(runError("A context object is required.")));
        return;
      }
      if (JSON.stringify(payload.context).length > MAX_CONTEXT_BYTES) {
        ws.send(JSON.stringify(runError("That context is too large.")));
        return;
      }
      const existing = await loadContexts(this.db, orgId);
      const isNew = !(userId in existing);
      await saveContext(this.db, orgId, userId, payload.context);
      for (const ev of contextEvents(userId, payload.context, { isNew })) this.sendTo(orgId, userId, ev);
      return;
    }

    if (type === "rollback") {
      const target = await getCard(this.db, orgId, payload.cardId);
      if (target && target.recipientUserID !== att.userId) {
        ws.send(JSON.stringify(runError("Only the recipient can undo this decision.")));
        return;
      }
      const store = await loadStore(this.db, orgId);
      const before = JSON.parse(JSON.stringify(
        Object.values(store).flat().find((item) => item.id === payload.cardId) || null
      ));
      const { card, notice } = applyRollback(store, payload.cardId, att.userId);
      await saveCard(this.db, orgId, card);
      await this.log(orgId, {
        cardId: card.id,
        type: "rolled_back",
        action: before?.decision?.action,
        actorUserId: att.userId,
        snapshot: before || card,
      });
      this.broadcast(orgId, notice);
      const { forEveryone } = upsertEvents(card, { isNew: false });
      for (const ev of forEveryone) await this.broadcastCard(orgId, card, ev);
      return;
    }

    // `clear_store` used to run DELETE FROM cards for the whole org, and the app
    // sent it on every sign-out — one person leaving erased every pending
    // decision the team had. Deleting the message type outright would crash the
    // TestFlight builds that still send it, so it stays and does nothing.
    // Clearing local state is a client concern and always was.
    if (type === "clear_store") {
      return;
    }
    } catch (err) {
      try { ws.send(JSON.stringify(runError(err.message))); } catch {}
    }
  }

  /// The slug a card is filed under, creating the business if the name is
  /// new. `null` and "" mean "no business" and come back as null; anything
  /// that does not make a slug is ignored and comes back as undefined.
  async fileUnder(orgId, value, githubId) {
    if (value === null || value === "") return null;
    if (typeof value !== "string" || !businessSlug(value)) return undefined;
    try {
      const business = await upsertBusiness(this.db, orgId, { name: value, createdBy: githubId });
      return business?.slug || undefined;
    } catch (err) {
      console.error("business upsert failed", err?.message || err);
      return businessSlug(value);
    }
  }

  /// Notify whoever a card is now waiting on, after putting a new card into
  /// their language.
  ///
  /// The translation is one model call, paid from the sender's allowance, and
  /// it is skipped whenever it would change nothing: no provider, a recipient
  /// who reads the language the card is already in, or a card that already
  /// carries a version for them. When it produces something, the card is saved
  /// again and re-broadcast so every open device shows the same words the
  /// notification did.
  async notifyMentioned(orgId, card, authorLogin, authorGithubId) {
    try {
      const members = await listMembers(this.db, orgId, null);
      const wanted = new Set(card.mentions.map((m) => String(m).replace(/^member:/, "")).slice(0, 10));
      const told = new Set([authorLogin, card.recipientUserID]);
      const who = { author: authorLogin, name: card.requestedBy?.name || null, text: card.title || card.sourceInstruction || "" };
      for (const m of members) {
        if (!wanted.has(m.ref) && !wanted.has(m.login)) continue;
        if (told.has(m.login)) continue;
        told.add(m.login);
        // In the language of the one mentioned, which need not be the
        // recipient's. No announce: this is the room, and it does not call
        // itself; the words are stored for the next snapshot.
        await notifyCard(this.env, {
          card, kind: "mentioned", toLogin: m.login, comment: who,
          orgId, payerGithubId: authorGithubId, announce: false,
        });
      }
    } catch (err) {
      console.error("mention notify failed", err?.message || err);
    }
  }

  async deliver(orgId, card, { kind, excludeLogin, translate, senderGithubId }) {
    const provider = await providerFor(this.env, orgId);
    const canNotify = anyChannelConfigured(this.env);
    const github = await getWorkspaceGitHub(this.db, orgId);
    // Nothing to enrich with, nowhere to write and nobody to tell: not a
    // single query more. This runs after the broadcast, in waitUntil, and a
    // database round trip nobody needed is one that can outlive the request
    // that started it.
    if (!provider && !canNotify && !github) return;

    let current = card;
    // The workspace's repository, when it has one: a new card is an issue,
    // a decided one is that issue brought up to date and closed. The card
    // carries the issue back to every client.
    if (github?.token) {
      try {
        const synced = await syncCardToGitHub(this.env, orgId, current);
        if (synced && (synced.githubIssueNumber !== current.githubIssueNumber || synced.githubIssueURL !== current.githubIssueURL)) {
          current = synced;
          await saveCard(this.db, orgId, current);
          const { forEveryone } = upsertEvents(current, { isNew: false });
          for (const ev of forEveryone) await this.broadcastCard(orgId, current, ev);
        }
      } catch (err) {
        console.error("github sync failed", err?.message || err);
      }
    }
    try {
      if (translate && provider) {
        const allowance = senderGithubId
          ? await allowanceFor(this.env, orgId, { githubId: String(senderGithubId) })
          : undefined;
        let changed = false;
        // Which business this is about, decided here rather than asked.
        if (!current.business) {
          const slug = await fileCardUnderBusiness(this.env, {
            orgId, card: current, provider, allowance, githubId: senderGithubId,
          });
          if (slug) { current = { ...current, business: slug }; changed = true; }
        }
        const recipient = await getUserByLogin(this.db, card.recipientUserID);
        const locale = recipient?.locale || "en";
        const localized = await localizeCard(current, { provider, locale, allowance });
        // Neither needed the model: its place in the day goes back (gate.js).
        await allowance?.release();
        if (localized) { current = localized; changed = true; }
        if (changed) {
          await saveCard(this.db, orgId, current);
          const { forEveryone } = upsertEvents(current, { isNew: false });
          for (const ev of forEveryone) await this.broadcastCard(orgId, current, ev);
        }
      }
    } catch (err) {
      // A translation or a filing that fails is a card read in the sender's
      // language, or one without a business — not a card nobody was told about.
      console.error("deliver enrichment failed", err?.message || err);
    }
    // What the enrichment cost, on the sender's account.
    await settleUsage(this.db, provider, { orgId, githubId: senderGithubId });
    if (!canNotify) return;
    await notifyCard(this.env, {
      card: current,
      kind,
      excludeLogin,
      badge: await this.pendingCountFor(
        orgId,
        kind === "decided" ? current.senderUserID : current.recipientUserID
      ),
    });
  }

  /// What a decision teaches and what it settles, after it is made and
  /// broadcast: a proposal approved becomes a routine, and a reason given
  /// becomes a rule in the team's playbook. Never awaited by the decision;
  /// never able to fail it.
  async afterDecision(orgId, card, actorLogin, actorGithubId) {
    try {
      if (card?.appPublicShareRequest && ['approve','decline'].includes(card.decision?.action)) {
        const request = card.appPublicShareRequest;
        const actor = actorGithubId || (await getUserByLogin(this.db, actorLogin).catch(() => null))?.github_id;
        if (actor) {
          const result = await reviewPublicAppShareApproval(this.db, orgId, request.appId, request.requestId, String(actor), card.decision.action, this.env);
          if (result.error) console.error('public App link approval could not be settled', result.error);
        }
      } else if (card?.agentAccessRequest) {
        const settled=await settleAgentAccessRequest(this.db, orgId, card);
        if (settled?.settled && settled.action === 'approve') {
          try {
            const agentId=card.agentAccessRequest.agentId,state=await agentRoleState(this.db,orgId,agentId);
            const recipients=new Set([...(state?.members||[]).map(member=>member.login),settled.actorLogin].filter(login=>typeof login==='string'&&login));
            const event=customEvent('agent_access_changed',{agentId,version:state?.version??null});
            for(const login of recipients)this.sendTo(orgId,login,event);
          } catch(error) { console.error('agent access refresh announce failed',error?.message||error); }
        }
        // Owner and Agent-admin copies are separate private cards. Once one
        // authorized person decides, update the other recipients' live feeds
        // and append an auditable system decision to each copy.
        if(settled?.settled) for(const sibling of settled.cards||[]) {
          const note='Handled by another authorized Agent admin.';
          await this.log(orgId,{cardId:sibling.id,type:'decided',action:settled.action==='approve'?'approve':'decline',
            actorUserId:settled.actorLogin,note,snapshot:sibling});
          const {forEveryone,forRecipient}=upsertEvents(sibling,{isNew:false});
          for(const ev of forEveryone)await this.broadcastCard(orgId,sibling,ev);
          for(const ev of forRecipient)this.sendTo(orgId,sibling.recipientUserID,ev);
          this.state.waitUntil(this.deliver(orgId,sibling,{kind:'decided',excludeLogin:actorLogin,translate:false}));
        }
      }
      else if (card?.agentWakeApproval && ['approve','decline'].includes(card.decision?.action)) {
        const pending=await this.db.prepare(`SELECT * FROM hx_agent_wake_approvals WHERE org_id=?1 AND card_id=?2`).bind(orgId,card.id).first();
        let accessCurrent=true;
        if(pending&&card.decision.action==='approve') {
          const grant=await assignmentExecutionGrant(this.env,{orgId,assignmentId:pending.assignment_id,generation:pending.source_generation,agentId:pending.source_agent_id});
          const eligible=grant?await assignmentTargets(this.env,grant):[];
          accessCurrent=Boolean(eligible.some(a=>a.id===pending.source_agent_id)&&eligible.some(a=>a.id===pending.target_agent_id));
        }
        if(pending&&!accessCurrent) {
          const closed=await this.db.prepare(`UPDATE hx_agent_wake_approvals SET status='cancelled',updated_at=?3 WHERE org_id=?1 AND id=?2 AND status='pending'`).bind(orgId,pending.id,new Date().toISOString()).run();
          if(closed.meta?.changes) {
            await endAssignment(this.db,{orgId,assignmentId:pending.assignment_id,generation:pending.source_generation,agentId:pending.source_agent_id,status:'cancelled'});
            card.status='rejected'; card.summary='The Agent or room access changed before approval.';
            await saveCard(this.db,orgId,card);
            await announceCards(this.env,orgId,[card],{isNew:false});
          }
        }
        const settled=accessCurrent?await decideAgentWakeApproval(this.db,orgId,card,actorLogin,actorGithubId):{settled:false};
        if(pending&&settled?.expired) {
          card.status='rejected'; card.summary='This approval expired before it could be applied.';
          await saveCard(this.db,orgId,card);
          await announceCards(this.env,orgId,[card],{isNew:false});
        } else if(pending&&settled?.cancelled) {
          card.status='rejected'; card.summary='The source message, Agent, or room access changed before approval.';
          await saveCard(this.db,orgId,card);
          await announceCards(this.env,orgId,[card],{isNew:false});
        }
        if(pending&&card.decision.action==='approve'&&accessCurrent&&!settled?.settled) {
          const current=await this.db.prepare(`SELECT status FROM hx_agent_wake_approvals WHERE org_id=?1 AND id=?2`).bind(orgId,pending.id).first();
          if(current?.status==='pending') {
            const closed=await this.db.prepare(`UPDATE hx_agent_wake_approvals SET status='cancelled',updated_at=?3 WHERE org_id=?1 AND id=?2 AND status='pending'`).bind(orgId,pending.id,new Date().toISOString()).run();
            if(closed.meta?.changes)await endAssignment(this.db,{orgId,assignmentId:pending.assignment_id,generation:pending.source_generation,agentId:pending.source_agent_id,status:'cancelled'});
            card.status='rejected'; card.summary='This approval could not be applied because the request changed or expired.';
            await saveCard(this.db,orgId,card);
            await announceCards(this.env,orgId,[card],{isNew:false});
          }
        }
        if(settled?.settled&&settled.action==='approve'&&settled.request) {
          const r=settled.request;
          const result=await acceptAgentHandoff(this.env,{orgId,assignmentId:r.assignment_id,generation:r.source_generation,
            sourceAgentId:r.source_agent_id,targetAgentId:r.target_agent_id,operationId:r.operation_id,brief:r.brief,messageBody:r.message_body});
          if(result.error) {
            const revokedAt=new Date().toISOString();
            await this.db.batch([
              this.db.prepare(`UPDATE hx_agent_wake_approvals SET status='revoked',updated_at=?3 WHERE org_id=?1 AND id=?2 AND status='approved'`).bind(orgId,r.id,revokedAt),
              this.db.prepare(`UPDATE hx_agent_wake_grants SET revoked_at=COALESCE(revoked_at,?3),updated_at=?3 WHERE org_id=?1 AND approval_id=?2`).bind(orgId,r.id,revokedAt),
            ]);
            await endAssignment(this.db,{orgId,assignmentId:r.assignment_id,generation:r.source_generation,agentId:r.source_agent_id,status:'cancelled'});
            card.status='rejected'; card.summary='Approval was recorded, but the Agent or room access changed before work could be handed off.';
            await saveCard(this.db,orgId,card);
            await announceCards(this.env,orgId,[card],{isNew:false});
          } else if(result.operation) {
            await drainAgentHandoffs(this.env,{orgId,operationId:r.operation_id}).catch(()=>{});
          }
        }
      }
      else if (card?.agentFallbackApproval && ['approve','decline'].includes(card.decision?.action)) {
        const settled = await decideAgentFallbackApproval(this.env, orgId, card, actorLogin, actorGithubId);
        if (settled?.settled) {
          if (settled.action === 'approve') {
            const resumed = await import('./channelRoutes.js').then(m => m.resumeApprovedAgentFallback(this.env, orgId, settled.request));
            if (resumed?.error) {
              await this.db.prepare(`UPDATE hx_agent_fallback_approvals SET status='failed',updated_at=?3 WHERE org_id=?1 AND id=?2 AND status='approved'`)
                .bind(orgId, settled.request.id, new Date().toISOString()).run();
              card.status = 'rejected'; card.summary = 'Approval was saved, but the request could not safely resume.';
            } else {
              card.status = 'approved';
              card.summary = settled.choice === 'once' ? 'Allowed for this message.' : settled.choice === 'always' ? 'Always allowed for this Agent.' : `Allowed ${settled.choice === 'today' ? 'until the end of today' : 'for two hours'}.`;
            }
          } else {
            if (settled.action === 'returned_to_node') {
              const resumed = await import('./channelRoutes.js').then(m => m.resumeAgentFallbackOnComputer(this.env, orgId, settled.request));
              card.status = resumed?.error ? 'rejected' : 'approved';
              card.summary = resumed?.error ? 'The execution computer is not available. Reconnect it, then ask the Agent again.' : 'The request was returned to the execution computer.';
            } else {
              card.status = 'rejected'; card.summary = 'Workspace AI fallback declined.';
            }
          }
          await saveCard(this.db, orgId, card);
          await announceCards(this.env, orgId, [card], { isNew: false });
        } else if (settled?.expired || settled?.cancelled) {
          card.status = 'rejected'; card.summary = settled.expired ? 'This fallback request expired.' : 'The request, Agent, or access changed before approval.';
          await saveCard(this.db, orgId, card);
          await announceCards(this.env, orgId, [card], { isNew: false });
        }
      }
      else if (card?.proposal) await settleProposal(this.env, orgId, card);
      // An agent's proposal to act outside the chat for its person.
      else if (card?.proxyAction) await settleProxyAction(this.env, orgId, card);
      // A workflow waiting on this person (harness/workflows.js).
      else if (card?.workflowApproval) await settleWorkflowApproval(this.env, orgId, card);
      // A personal card's reasons are its person's, not the team's rules.
      else if (!isPersonal(card)) await learnFromDecision(this.env, { orgId, card, actorLogin, actorGithubId });
    } catch (err) {
      console.error("after decision failed", err?.message || err);
    }
  }

  async applyAndPublish(orgId, content, toolCallId, actorUserId, actorGithubId) {
    const store = await loadStore(this.db, orgId);
    if (actorUserId && content?.cardId) {
      const target = await getCard(this.db, orgId, content.cardId);
      if (target && target.recipientUserID !== actorUserId) {
        throw new Error("Only the recipient can decide this card.");
      }
      if (target?.workflowApproval && content?.action
        && !(await isOrgMemberLogin(this.db, orgId, actorUserId))) {
        throw new Error("Only a current workspace member can decide this workflow approval.");
      }
      if (target?.dailyReport?.status === "draft") throw new Error(DRAFT_MUST_POST);
    }
    const out = applyDecision(store, content);
    if (out.removed) {
      await removeCard(this.db, orgId, out.card.id);
      await this.log(orgId, {
        cardId: out.card.id, type: "deleted", action: content.action,
        actorUserId: content.actorUserID, note: content.note, snapshot: out.card,
      });
      for (const ev of removeEvents(out.card.id)) await this.broadcastCard(orgId, out.card, ev);
    } else if (!out.unchanged) {
      await saveCard(this.db, orgId, out.card);
      await this.log(orgId, {
        cardId: out.card.id, type: "decided", action: content.action,
        actorUserId: content.actorUserID, note: content.note || content.replyText,
        snapshot: out.card,
      });
      // A decision is a decision whichever message carried it. These two used
      // to hang off `card_updated` only, because that was the one way the app
      // announced a decision; now that it answers the `request_decision` tool
      // call instead, they have to happen here too or connecting a Notion
      // database — and being told your decision landed — would quietly stop
      // working. Same rule as over there: deferred, never awaited, and never
      // able to break the decision it is reporting.
      this.state.waitUntil(
        writeDecisionToNotion({
          env: this.env,
          orgId,
          login: out.card.decision?.actorUserID || actorUserId,
          card: out.card,
        })
      );
      this.state.waitUntil(this.afterDecision(orgId, out.card, actorUserId, actorGithubId));
      if (anyChannelConfigured(this.env)) {
        this.state.waitUntil(
          notifyCard(this.env, {
            card: out.card,
            kind: "decided",
            excludeLogin: actorUserId,
            badge: await this.pendingCountFor(orgId, out.card.senderUserID),
          })
        );
      }
      const { forEveryone } = upsertEvents(out.card, { isNew: false });
      for (const ev of forEveryone) await this.broadcastCard(orgId, out.card, ev);
    }
    // The answer to the tool call carries the whole card, so it goes where the
    // card's own news goes and no further.
    if (toolCallId) await this.broadcastCard(orgId, out.card, toolCallResult(toolCallId, out.card));
  }

  /// A workspace's login rules end sockets at their deadline: each one past
  /// it is told why and closed, and the next deadline is set. A socket that
  /// has not joined within its grace is closed the same way, and one whose
  /// session is due a look is looked up again.
  async alarm() {
    const now = Date.now();
    let next = null;
    const soonest = (at) => { if (!next || at < next) next = at; };
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment() || {};
      if (!att.authed && att.openedAt) {
        const expires = att.openedAt + JOIN_GRACE_MS;
        // Closed, not refused: a client this slow to join is more likely on
        // a bad network than turned away, and a 1008 would stop it dialling
        // again.
        if (expires <= now) { try { ws.close(1001, "join timed out"); } catch {} }
        else soonest(expires);
        continue;
      }
      if (att.deadline && att.deadline <= now) {
        this.refuse(ws, att.agui, "This workspace asks you to sign in again.", "session-policy");
        continue;
      }
      if (att.deadline) soonest(att.deadline);
      if (!att.authed || !att.session) continue;
      if ((att.checkedAt || 0) + RECHECK_EVERY_MS <= now) {
        const still = await this.stillSignedIn(att.orgId, att);
        // Another event may evict this socket's Jam or reauthenticate it
        // while the session lookup is pending. Preserve its latest state and
        // do not apply the old session's result to a new identity.
        const current = ws.deserializeAttachment() || {};
        if ((typeof ws.readyState === 'number' && ws.readyState !== 1) || !current.authed) continue;
        if (current.orgId !== att.orgId || current.session !== att.session ||
            current.userId !== att.userId || current.githubId !== att.githubId) {
          if (current.deadline) soonest(current.deadline);
          if (current.session) soonest(Math.max(Date.now() + 1, (current.checkedAt || 0) + RECHECK_EVERY_MS));
          continue;
        }
        if (!still.ok) { this.refuse(ws, current.agui, ...OrgRelay.signedOut(still.here)); continue; }
        const checkedAt = Date.now();
        if (current.deadline && current.deadline <= checkedAt) {
          this.refuse(ws, current.agui, "This workspace asks you to sign in again.", "session-policy");
          continue;
        }
        ws.serializeAttachment({ ...current, checkedAt: Math.max(current.checkedAt || 0, checkedAt) });
        if (current.deadline) soonest(current.deadline);
        soonest(checkedAt + RECHECK_EVERY_MS);
      } else soonest(att.checkedAt + RECHECK_EVERY_MS);
    }
    if (next) await this.state.storage.setAlarm(next).catch(() => {});
  }

  /// A connection has gone: closed, refused, or broken. Its person is
  /// offline only if it was their last one here — another tab or device
  /// still open keeps them online.
  announceLeft(ws, att) {
    if (!att.userId) return;
    for (const other of this.state.getWebSockets()) {
      // 1 is OPEN: a socket being closed (refused, evicted) no longer counts.
      if (other === ws || other.readyState !== 1) continue;
      const oatt = other.deserializeAttachment();
      if (oatt?.orgId === att.orgId && oatt?.authed && oatt.userId === att.userId) return;
    }
    for (const ev of presenceEvents(att.userId, "offline")) this.broadcast(att.orgId, ev, ws);
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment() || {};
    this.announceLeft(ws, att);
    // A closed tab has left its Jam.
    if (att.jam && !att.jam.pending) {
      try { await leaveJam(this, ws, att, { closing: true }); } catch (err) { console.error("jam leave failed", err?.message || err); }
    }
  }

  webSocketError(ws, err) {
    console.error("ws error", err);
    try { this.announceLeft(ws, ws.deserializeAttachment() || {}); } catch {}
  }
}


