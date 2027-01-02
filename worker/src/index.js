import {maintainDocumentJobs} from './harness/documentMaintenance.js';
import {retryWorkflowNotices} from './harness/workflowNoticeDelivery.js';
import {drainAgentHandoffs} from './harness/agentHandoffDispatch.js';
import {expireAgentWakeApprovals} from './harness/agentWakeApprovals.js';
import {drainAgentRequests} from './agentRequestDispatch.js';
import { drainRoomHookDispatch } from './harness/roomHookDispatch.js';
import { handleRoomHook } from './harness/roomHookRoute.js';
import { archiveManagedRoom, deleteManagedRoom, roomRoleState } from './harness/roomRoles.js';
import { customRunner } from "./harness/customRunner.js";
import { expireGatewayJobs } from './harness/gateways.js';
import { drainCardNotifications } from './notificationJobs.js';
import { refreshConnectedGitDrafts } from './harness/githubDraftWatcher.js';
import { notifyCardNow } from './notify.js';
import { routeInstruction } from "./routing.js";
import { toolManifest } from "./agui/tools.js";
import { signup, login, createInvite, acceptInvite, isGitHubSession, inviteLink, peekInvite } from "./auth.js";
import { requestCode, verifyCode } from "./otp.js";
import { handleWellKnown } from "./wellKnown.js";
import {
  createSession, getSession, upsertUser, upsertMembership, upsertAgent, isMember, listOrgNodes,
  getConnectorConfig, setConnectorConfig, rememberPullWorkspace, ingestWorkspaceOf, createOAuthState, consumeOAuthState,
  getUserByGithubId, getUserByLogin, registerDevice, removeDevice, retainMemberships, cardsCreatedSince,
  isIngested, markIngested, saveCard, cardHistoryPage, countDecidedCards, previousMatchingCardActions,
  saveCardLocalization, setUserLocale, setUserNotifyEmail, setUserEmail, normalizeLocale,
  registerSubscription, removeSubscription, listBusinesses, hasPrivateBusinesses, upsertBusiness, createPrivateBusiness, removeBusiness, businessSlug, renameBusiness,
  rememberConnections, getCard, normalizeAliases, setUserAliases, parseAliases,
  setOwnTitle, ownTitle, SELF_ASSIGNABLE_ROLES, listUserOrgs, primaryOrgId,
  loadContexts, saveContext, cleanName, checkHandle, setUserName, setUserHandle, MAX_NAME_CHARS,
} from "./db.js";
import { enforce } from "./ratelimit.js";
import { announceCards, evictMember, evictRoomJam, announceEvents, announceTo, announceCardEvents } from "./announce.js";
import { custom as customEvent } from "./agui/events.js";
import { contextEvents } from "./agui/adapter.js";
import { verifyMailgunWebhook, parseMailgunWebhook, inboundTokenFromAddress, userForInboundAddress, inboundAddressFor } from "./connectors/email.js";
import { triageMessage } from "./triage.js";
import { notifyCard, anyChannelConfigured } from "./notify.js";
import { proxyGitHub } from "./githubProxy.js";
import { deleteAccount, exportAccount } from "./account.js";
import { listMembers, listMembersForClient, removeMember, previewMemberDeparture, listInvites, revokeInvite, membershipIsOurs, returnOrphanedCards, changeRole, memberRef } from "./team.js";
import { authorizeOrgAccess } from "./membership.js";
import { isConfigured, isDeviceToken } from "./apns.js";
import { isFcmToken, isFcmConfigured } from "./fcm.js";
import { isWebPushConfigured, parseSubscription } from "./webpush.js";
import { isMailConfigured, sendMail } from "./mailer.js";
import { SUPPORTED_LOCALES, composeInviteEmail, t } from "./notifyCopy.js";
import { loadCopy } from "./copy.js";
import { createTeam, renameTeam, teamName, canRename } from "./orgs.js";
import { settleUsage, jevEntry } from "./ledger.js";
import { runScheduledSync, runAutomations } from "./scheduled.js";
import { handleAutomation } from "./automation.js";
import { handleHarness } from "./harness/routes.js";
import { handleExternalThreads } from "./externalThreads.js";
import { handleExternalApps } from "./externalApps.js";
import { runDueWorkflows, handleWorkflowHook } from "./harness/workflows.js";
import { runDueFollowups } from "./harness/followups.js";
import { handleChannels, broadcastStored, deliverAcceptedMessages, watchTeammateRuns, caller } from "./channelRoutes.js";
import { handleAudit, audit, auditEverywhere, person, migrateLegacyAudit } from "./audit.js";
import { shredPerson } from "./auditCrypto.js";
import { allowed, ensureOwner, soleOwnerships } from "./permissions.js";
import { handlePolicy, policyDenial, reauthDenial } from "./policy.js";
import { PROVIDERS, loadTeammate, saveTeammate, toClientTeammate, spentThisMonth, handleGrokBotCallback, handleGrokBotMcp, grokBotMcpEndpoint } from "./teammates.js";
import { handleOrgKeys, warnExpiringKeys } from "./orgKeys.js";
import { handleAdminApi } from "./adminApi.js";
import { handleScim } from "./scim.js";
import { handleDlp } from "./dlp.js";
import { handleDomains, recheckDomains } from "./domains.js";
import { handleSso, checkSsoGrants } from "./sso.js";
import { finishRemoteMcpOAuth, remoteMcpOAuthClientMetadata } from "./harness/remoteMcpOAuth.js";
import { finishAppConnectionOAuth } from "./harness/appConnectionOAuth.js";
import { handleApps, sweepAppConnections, forgetAppConnections } from "./smitheryApps.js";
import { isShareRoute, requestContext } from "./requestContext.js";
import { settleCors } from "./cors.js";
import { handleMcp, authenticateMcpRequest } from "./mcp.js";
import { handleMcpContentUpload } from "./mcpContentTools.js";
import { handleMcpWorkspaceFileTransfer } from "./mcpWorkspaceFileTransfers.js";
import { handleMcpOAuth, sweepMcpOAuth } from "./mcpOAuth.js";
import { handlePerf, sweepPerfSamples } from "./perfSamples.js";
import { handleGovernance, pruneMessages, expireExports } from "./governance.js";
import { sealPending, weeklyVerify } from "./auditArchive.js";
import { pruneAudit, handleOps } from "./auditRetention.js";
import { deliverStreams, handleStreams } from "./auditStreams.js";
import { handleOwners, transferFor, mailOwners } from "./owners.js";
import { handleSessions, signedIn } from "./sessions.js";
import { handleSuggestions } from "./suggest.js";
import { handleWebhooks } from "./webhooks.js";
import { handleAgentInvites } from "./agentInvites.js";
import { handleUserAvatar } from "./userAvatar.js";
import { serveFile, freshFileUrls } from "./files.js";
import { useMediaEnv, mediaOriginOn, signVideoUrl } from "./mediaToken.js";
import { membersOf, isPrivate, mayRead, mayReadCard, accessFor, isGuest, hasGuests } from "./access.js";
import { runMinuteJobs } from "./later.js";
import { recentBusinessTalk } from "./channels.js";
import { relevantMemories } from "./memory.js";
import { logJSON, routeLabel, safe } from "./log.js";
import {
  recordFeedback, orgMetrics, recipientLoad, recentDecisions, exportGolden, searchDecisions,
  FEEDBACK_VERDICTS, FEEDBACK_REASONS,
} from "./insights.js";
import { answerQuestion, searchTermsFor } from "./ask.js";
import { draftReply } from "./draft.js";
import { forgetDraftPreferences, listDraftPreferences, rememberDraftPreferences } from "./draftPreferences.js";
import { discardDraftEdit, draftEditDelta, queueDraftEdit } from "./draftEdits.js";
import { providerFor, jevFor, aiStatus, saveAISettings } from "./orgAI.js";
import { saveWorkspaceAIBudget } from "./workspaceAIBudget.js";
import { githubStatus, connectWorkspaceGitHub, connectWorkspaceGitHubAs, disconnectWorkspaceGitHub, githubConnectLink, listMyRepositories, myGithubAccount, getWorkspaceGitHub } from "./githubWorkspace.js";
import { localizeCard, needsLocalizing, localizeForRecipient } from "./localize.js";
import { primaryLanguage, languageName } from "./language.js";
import { connectedSources, lookupsFor, searchNotion, searchGithubIssues } from "./context.js";
import { ingestedItemForCard } from "./db.js";
import { alert } from "./alert.js";
import { serverText } from "./serverCopy.js";
import { listCardEvents, listOrgEvents, appendCardEvent, withActorNames, readableEvents, cardsByIdForEvents } from "./events.js";
import { listComments, addComment, listReactions, toggleReaction, REACTIONS, MAX_COMMENT_CHARS } from "./threads.js";
import { useSecretKey } from "./secrets.js";
import { useMirrorEnv } from "./store/mirror.js";
import { fetchCollaborators } from "./github.js";
import { buildOrgGraph, roleName } from "./org.js";
import { uploadMedia, serveMedia } from "./media.js";
import { uploadOrgIcon, removeOrgIcon, serveOrgIcon, getOrgIcon, iconsFor, iconUrl } from "./orgIcon.js";
import { listEmoji, addEmoji, removeEmoji, serveEmoji } from "./emoji.js";
import { cleanSchedule, parseSchedule, pauseUntil, cleanKeywords, parseKeywords } from "./quiet.js";

/// Quiet time as a client shows it: paused until when, and the hours.
const quietFields = (user) => ({
  notifyPausedUntil: user?.notify_paused_until && Date.parse(user.notify_paused_until) > Date.now() ? user.notify_paused_until : null,
  notifySchedule: parseSchedule(user?.notify_schedule),
  notifyKeywords: parseKeywords(user?.notify_keywords),
});
import { CONNECTORS, connectorById, authConfigFor, availableConnectors } from "./connectors/index.js";
import { createConnectLink, listConnectedAccounts, executeTool } from "./composio.js";
import { syncAll, claimItem, releaseItem } from "./sync.js";
import { checkAIAllowance, allowanceFor } from "./gate.js";
import { billingStatus } from "./plans.js";
import { complimentaryAvailable, limitRedemption, readRedemptionCode, redeemComplimentaryAccess, prepareComplimentaryDeletion } from "./complimentary.js";
import { fileCardUnderBusiness } from "./classify.js";
import { buildRecord, recordToMarkdown } from "./record.js";

// The longest thing `/ai/route` will read as one instruction. A sentence, a
// paragraph, a pasted email — not a document. Not exported: workerd refuses
// to start a Worker whose main module exports anything that is not a handler
// or a function — a number here took the whole deployment down, and the test
// runner (which imports the module differently) never noticed.
const MAX_INSTRUCTION_CHARS = 4000;

export { OrgRelay } from "./relay.js";
export { AgentRunner } from "./agentRunner.js";
export { WorkspaceDO } from "./workspace/do.js";

/// Whether one of this person's workspaces holds their address to its single
/// sign-on — the address then stays where the company put it.
async function ssoHoldsEmail(env, githubId) {
  const { ssoRequiredFor } = await import("./sso.js");
  for (const org of await listUserOrgs(env.DB, githubId)) {
    if (await ssoRequiredFor(env.DB, org.id, githubId)) return true;
  }
  return false;
}

/// Whether this person may change where mail goes, by the same rules `PUT
/// /me` applies. An email account signs in with its address; an account a
/// company's identity provider or directory made, or one a workspace holds
/// to its SSO, has the address the company gave it (`emailManaged`).
async function emailCapability(env, user) {
  const id = String(user.github_id);
  if (id.startsWith("email:")) return { emailEditable: false, emailManaged: false };
  const managed = id.startsWith("sso:") || id.startsWith("scim:") || await ssoHoldsEmail(env, id);
  return { emailEditable: !managed, emailManaged: managed };
}

/// The language a request was made in, from the header every client sends
/// without being asked: URLSession fills Accept-Language from the device's
/// languages, browsers from their settings. It seeds a new account's locale
/// so the first notification is already in the right language; an explicit
/// choice through PUT /me overrides it and is never overwritten by this.
export function localeFromRequest(request) {
  const header = request.headers.get("accept-language") || "";
  const first = header.split(",")[0]?.trim();
  return normalizeLocale(first);
}

// Returns an error Response when the caller may not read this org's history, or
// null when they may. History is served straight from D1, so unlike the org
// graph — where GitHub enforces access when we call its API — nothing else would
// stop one org reading another's.
/// Work that outlives the response — an announcement, a notification — where
/// the runtime lets it, and inline where it does not.
function after(ctx, work) {
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work());
  else return work();
}

/// A channel somebody may rename, delete or archive: any public one, a
/// private one only from inside — and never a guest's to touch, who is let
/// into a channel to talk in it, not to take it away from the team.
async function canTouchChannel(db, orgId, slug, login) {
  if (!login) return false;
  const access = await accessFor(db, orgId, login);
  if (access.guest) return false;
  if (!(await isPrivate(db, orgId, slug))) return true;
  return mayRead(`b:${slug}`, access);
}

/// Tell each of these people their own list of channels again — after a
/// private channel they are in was made, changed or deleted.
async function tellMembers(env, orgId, logins) {
  await announceTo(env, orgId, await Promise.all([...new Set(logins)].map(async (login) => ({
    to: login, event: customEvent("businesses", { businesses: await listBusinesses(env.DB, orgId, { viewer: login }) }),
  }))));
}

/// The person behind a session, as the audit log names them.
async function actorOf(env, session) {
  return person(await getUserByGithubId(env.DB, session.github_id));
}

/// An admin action asks for a recent sign-in where the workspace says so,
/// and an owner's always does (policy.js). A Response, or null to go on.
async function requireRecentAuth(env, request, orgId) {
  const session = await getSession(env.DB, request.headers.get("x-session-token"));
  if (!session) return json({ message: "invalid session" }, 401);
  const role = (await env.DB.prepare("SELECT role FROM memberships WHERE org_id = ?1 AND user_github_id = ?2").bind(orgId, String(session.github_id)).first())?.role;
  const again = await reauthDenial(env, session, orgId, { owner: role === "owner" });
  return again ? json(again.body, again.status) : null;
}

async function requireMember(env, request, orgId) {
  const session = await getSession(env.DB, request.headers.get("x-session-token"));
  if (!session) return json({ message: "invalid session" }, 401);
  if (!(await isMember(env.DB, orgId, session.github_id))) {
    return json({ message: "not a member of this org" }, 403);
  }
  // This workspace's login rules: a session it has outgrown signs in again.
  const held = await policyDenial(env, session, orgId);
  return held ? json(held.body, held.status) : null;
}

/// What the caller may see of this workspace's cards (access.js): a guest
/// only the cards they are on, anyone else all but a private channel's.
async function cardAccess(env, request, orgId) {
  const session = await getSession(env.DB, request.headers.get("x-session-token"));
  const me = session ? await getUserByGithubId(env.DB, session.github_id) : null;
  return accessFor(env.DB, orgId, me?.login || "");
}
const hiddenCard = async (env, request, orgId, card) => !card || !mayReadCard(card, await cardAccess(env, request, orgId));
const guestRefused = async (env, request, orgId) => (await cardAccess(env, request, orgId)).guest
  ? json({ message: "A guest sees only the decisions they are on." }, 403) : null;

export default {
  // Every 15 minutes, so a decision that arrived in someone's inbox is already
  // a card by the time they look. Nothing here bypasses the free-tier meter:
  // the sync loop checks the same allowance a manual sync does.
  async scheduled(event, env, ctx) {
    useSecretKey(env);
    useMirrorEnv(env);
    useMediaEnv(env);
    // Every minute: scheduled messages and Later reminders, which a person
    // set to a minute and would notice fifteen late.
    if (event?.cron === "* * * * *") {
      ctx.waitUntil(drainCardNotifications(env, notifyCardNow).catch(() => console.error("notification retry drain failed")));
      ctx.waitUntil(runMinuteJobs(env, { now: new Date(event?.scheduledTime || Date.now()), broadcast: (orgId, key, row) => broadcastStored(env, orgId, key, row) })
        .catch((err) => console.error("minute jobs failed", err?.message || err)));
      for (const kind of ['live', 'push']) ctx.waitUntil(deliverAcceptedMessages(env, { kind }));
      ctx.waitUntil(drainAgentRequests(env).catch(() => console.error("agent request dispatch failed")));
      ctx.waitUntil(drainAgentHandoffs(env).catch(() => console.error("agent handoff dispatch failed")));
      ctx.waitUntil(expireAgentWakeApprovals(env).catch(() => console.error("agent wake approval expiry failed")));
      ctx.waitUntil(drainRoomHookDispatch(env).catch(() => console.error("room webhook dispatch failed")));
      ctx.waitUntil(refreshConnectedGitDrafts(env,{now:event?.scheduledTime||Date.now(),limit:5})
        .catch(err=>console.error("automatic app Git draft refresh failed",err?.message||err)));
      ctx.waitUntil(maintainDocumentJobs(env.DB, event?.scheduledTime || Date.now(), env).catch(() => console.error("document expiry failed")));
      ctx.waitUntil(import('./harness/mediaGeneration.js').then(({processImageGenerationQueue})=>processImageGenerationQueue(env,{limit:1,at:event?.scheduledTime||Date.now()})).catch((err)=>console.error('image generation queue failed',err?.message||err)));
      ctx.waitUntil(expireGatewayJobs(env.DB, Date.now(), env).catch(() => console.error("gateway expiry failed")));
      // The harness: follow-ups and scheduled workflows whose time has come.
      ctx.waitUntil(runDueFollowups(env, { now: new Date(event?.scheduledTime || Date.now()) }).catch((err) => console.error("follow-ups failed", err?.message || err)));
      ctx.waitUntil(retryWorkflowNotices(env).catch(err=>console.error('workflow notice sweep failed',err?.message)));
      ctx.waitUntil(runDueWorkflows(env, { now: new Date(event?.scheduledTime || Date.now()) }).catch((err) => console.error("workflows failed", err?.message || err)));
      // AI teammates at work: whatever they have finished, posted back.
      ctx.waitUntil(watchTeammateRuns(env).catch((err) => console.error("teammate watch failed", err?.message || err)));
      // The audit log, to each workspace's SIEM, as it is written.
      ctx.waitUntil(deliverStreams(env, { now: event?.scheduledTime || Date.now() }).catch((err) => console.error("audit streams failed", err?.message || err)));
      return;
    }
    // The bill: today's D1 rows against the warning and stop lines. Past
    // the stop line, the costly work nobody is waiting on waits for tomorrow
    // (spendGuard.js): connector syncs, routines, the Durable Object
    // reconcile, audit sealing and the legacy migrations. Everything else
    // here still runs. Ending access the identity provider or a workspace
    // took away, and keeping retention, expiry and deletion promises, are
    // small, bounded jobs customers are promised; and the brake is most
    // likely on during an incident, when prompt revocation matters most.
    const { checkSpend, braked } = await import("./spendGuard.js");
    await checkSpend(env, ctx, { now: event?.scheduledTime || Date.now() }).catch((err) => console.error("spend check failed", err?.message || err));
    const paused = await braked(env);
    if (paused) console.error("spend brake on: syncs, routines, reconcile, sealing and migrations paused until 00:00 UTC");
    if (!paused) ctx.waitUntil(runScheduledSync(env, ctx));
    // App connections whose person left or whose app was taken away, ended.
    ctx.waitUntil(sweepMcpOAuth(env).catch(err => console.error("MCP OAuth sweep failed", err?.message)));
    ctx.waitUntil(sweepPerfSamples(env).catch(err => console.error("perf sweep failed", err?.message)));
    ctx.waitUntil(sweepAppConnections(env).catch((err) => console.error("app sweep failed", err?.message || err)));
    // SSO sign-ins the identity provider no longer stands behind, ended.
    ctx.waitUntil(checkSsoGrants(env, { now: event?.scheduledTime || Date.now(), limit: 200 }).catch((err) => console.error("sso grant check failed", err?.message || err)));
    if (!paused) {
      // Phase 1 audit rows, a few workspaces at a time, into per-person
      // encryption. Nothing to do once every row is.
      ctx.waitUntil(migrateLegacyAudit(env).catch((err) => console.error("audit migration failed", err?.message || err)));
      // Secrets written before sealing, sealed — a batch per table each run.
      ctx.waitUntil(import("./secrets.js").then(({ sealLegacySecrets }) => sealLegacySecrets(env))
        .catch((err) => console.error("secret sealing failed", err?.message || err)));
    }
    // Once a day: workspace keys about to expire, told to their owners.
    const at = new Date(event?.scheduledTime || Date.now());
    if (at.getUTCHours() === 0 && at.getUTCMinutes() < 15) {
      ctx.waitUntil(warnExpiringKeys(env).catch((err) => console.error("key expiry warning failed", err?.message || err)));
      // Every proved domain, looked at again.
      ctx.waitUntil(recheckDomains(env).catch((err) => console.error("domain recheck failed", err?.message || err)));
      // What sessions and presence leave behind, swept.
      ctx.waitUntil(import("./sessions.js").then(({ pruneSessionTraces }) => pruneSessionTraces(env.DB, { now: at.getTime() }))
        .catch((err) => console.error("session sweep failed", err?.message || err)));
      // Dual-writing workspaces: their Durable Object made to match D1.
      if (!paused) ctx.waitUntil(import("./store/mirror.js").then(({ reconcileAll }) => reconcileAll(env))
        .catch((err) => console.error("reconcile failed", err?.message || err)));
      // Caches and meters past the longest anything reads them.
      ctx.waitUntil(import("./retention.js").then(({ pruneGrowth }) => pruneGrowth(env.DB, { now: at.getTime() }))
        .catch((err) => console.error("growth pruning failed", err?.message || err)));
    }
    // Once an hour: the hours just gone, sealed into the archive.
    if (at.getUTCMinutes() < 15) {
      if (!paused) ctx.waitUntil(sealPending(env, { now: at.getTime() }).catch((err) => console.error("audit sealing failed", err?.message || err)));
      ctx.waitUntil(import('./harness/fileMaintenance.js').then(({maintainWorkspaceFiles})=>maintainWorkspaceFiles(env,{now:at.getTime()}))
        .catch(()=>console.error('workspace file maintenance failed')));
    }
    // Once a day: messages and files past a workspace's retention go, and
    // compliance exports past their week.
    if (at.getUTCHours() === 5 && at.getUTCMinutes() < 15) {
      ctx.waitUntil(pruneMessages(env, { now: at.getTime() }).catch((err) => console.error("message retention failed", err?.message || err)));
      ctx.waitUntil(expireExports(env, { now: at.getTime() }).catch((err) => console.error("export expiry failed", err?.message || err)));
      ctx.waitUntil(import("./threadShares.js").then(({ expireThreadShares }) => expireThreadShares(env.DB, at.getTime()))
        .catch((err) => console.error("thread share expiry failed", err?.message || err)));
    }
    // Once a day: workspaces whose thirty days are up, deleted.
    if (at.getUTCHours() === 6 && at.getUTCMinutes() < 15) {
      ctx.waitUntil(import("./workspaceDeletion.js").then(({ purgeDueWorkspaces }) => purgeDueWorkspaces(env, { now: at.getTime() }))
        .catch((err) => console.error("workspace deletion failed", err?.message || err)));
    }
    // Once a day: sealed rows past their retention leave D1.
    if (at.getUTCHours() === 4 && at.getUTCMinutes() < 15) {
      ctx.waitUntil(pruneAudit(env, { now: at.getTime() }).catch((err) => console.error("audit pruning failed", err?.message || err)));
    }
    // Sundays: the last eight days of every archive, checked end to end.
    if (at.getUTCDay() === 0 && at.getUTCHours() === 3 && at.getUTCMinutes() < 15) {
      ctx.waitUntil(weeklyVerify(env, { now: at.getTime() }).catch((err) => console.error("audit verify failed", err?.message || err)));
    }
    // Routines whose hour has come, and once a day the automations the AI
    // would propose. Separate from the sync, so a slow inbox cannot make a
    // Monday report late.
    if (!paused) ctx.waitUntil(runAutomations(env, ctx, new Date(event?.scheduledTime || Date.now())));
  },

  async fetch(request, env, ctx) {
    useSecretKey(env);
    useMirrorEnv(env);
    useMediaEnv(env);
    // Every response carries the id its log line was written under, so a user
    // reporting "it failed" hands over something that finds the line.
    const requestId = crypto.randomUUID();
    const startedAt = Date.now();
    const url = new URL(request.url);
    if (url.pathname === "/custom-app-runner" && request.method === "GET") return customRunner();
    const route = routeLabel(request.method, url.pathname);
    try {
      const response = await requestContext.run({ ip: request.headers.get("cf-connecting-ip") || null, origin: url.origin, shareRoute: isShareRoute(request.method, url.pathname) }, () => handle(request, env, url, ctx));
      logJSON({ requestId, route, status: response.status, ms: Date.now() - startedAt });
      // A 101 carries the client end of the socket pair on a property, not in
      // the body. Rebuilding it to add a header would hand back a response with
      // no socket attached — every realtime connection, silently dead.
      if (response.status === 101 || response.webSocket) return response;
      const headers = new Headers(response.headers);
      headers.set("x-request-id", requestId);
      // The phases a route timed (#221, #845), readable by the apps across
      // origins, so they can tell the server's time from the network's.
      // settleCors takes this away again for an origin that is not ours.
      if (headers.has("server-timing") && headers.has("access-control-allow-origin") && !/server-timing/i.test(headers.get("access-control-expose-headers") || "")) {
        headers.append("access-control-expose-headers", "server-timing");
      }
      settleCors(request, url, env, headers);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch (err) {
      // An unhandled throw used to become a raw Workers 500 with a stack trace
      // in it. A malformed JSON body was enough.
      //
      // D1 refusing queries past the free tier's daily rows is an outage, not
      // a bug in the request: 503, named as such, so a client can say the
      // service is down rather than that the network is.
      const outage = isDatabaseLimit(err);
      const status = outage ? 503 : 500;
      logJSON({ requestId, route, status, ms: Date.now() - startedAt, error: safe(err?.message) });
      alert(ctx, env, outage ? "d1-limit" : "unhandled", `${route} ${requestId} ${safe(err?.message)}`);
      return new Response(
        JSON.stringify(outage
          ? { message: "The service is temporarily unavailable. Try again later.", code: "service-unavailable", requestId }
          : { message: "Something went wrong on our side.", requestId }),
        // With the CORS headers every other answer has. Without them the
        // browser hides the response, and the web app could only report it
        // as "could not reach the server".
        { status, headers: (() => { const h = new Headers({ "cache-control": "no-store", "content-type": "application/json", ...CORS_HEADERS, "x-request-id": requestId }); settleCors(request, url, env, h); return h; })() }
      );
    }
  },
};

/// Whether the keys that keep data and the audit log sealed are set.
/// Without DATA_KEY secrets are stored as they are; without the audit keys
/// the log is written in the clear.
export function encryptionReady(env) {
  const data = Boolean(env.DATA_KEY);
  const audit = Boolean(env.AUDIT_MASTER_KEY && env.AUDIT_PSEUDONYM_KEY && env.AUDIT_SIGNING_KEY);
  const sso = Boolean(env.SSO_SECRET_KEY);
  return { data, audit, sso, all: data && audit && sso };
}
const requiresEncryption = (env) => String(env.REQUIRE_ENCRYPTION || "") === "1";

async function handle(request, env, url, ctx) {
    // A production Worker without its keys answers nothing but /health,
    // rather than storing what it should seal in the clear.
    if (requiresEncryption(env) && url.pathname !== "/health" && !encryptionReady(env).all) {
      return json({ message: "The service is not fully configured. Try again shortly.", code: "service-unavailable" }, 503);
    }
    if (url.pathname === "/.well-known/oauth-client") {
      if (request.method === "GET") return remoteMcpOAuthClientMetadata(url, env);
      return new Response("Method not allowed", { status: 405, headers: { allow: "GET", "cache-control": "no-store" } });
    }
    // Browsers send a preflight OPTIONS before a cross-origin POST with custom
    // headers. Answer it with the CORS headers and no body.
    if ((url.pathname === "/mcp" || /^\/mcp\/(?:oauth\/(?:token|revoke)$|uploads\/|files\/|workspace-uploads\/|workspace-files\/)/.test(url.pathname)) && request.method === "OPTIONS") return handleMcp(request, env, ctx);
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "content-type, x-session-token, x-ai-key, authorization, mcp-session-id, mcp-protocol-version, idempotency-key",
          "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          // Asked again at most every two hours (browsers cap it there), not
          // before every request: without it each call from the web app
          // was preceded by a round trip of its own (#845).
          "access-control-max-age": "7200",
        },
      });
    }

    if (/^\/mcp\/(uploads|files|workspace-uploads|workspace-files)\//.test(url.pathname)) {
      const authentication = await authenticateMcpRequest(request, env);
      if (authentication.response) return authentication.response;
      const response = /^\/mcp\/(workspace-uploads|workspace-files)\//.test(url.pathname)
        ? await handleMcpWorkspaceFileTransfer(request,env,url,authentication.actor)
        : await handleMcpContentUpload(request, env, url, authentication.actor);
      if (!response) return new Response(null, { status: 404 });
      const headers = new Headers(response.headers);
      headers.set("access-control-allow-origin", "*");
      return new Response(response.body, { status: response.status, headers });
    }
    const oauthResponse = await handleMcpOAuth(request, env, url);
    if (oauthResponse) return oauthResponse;

    // What lets the phone apps open links to the web app (src/wellKnown.js).
    if (url.pathname.startsWith("/.well-known/")) {
      const known = handleWellKnown(request, env, url);
      if (known) return known;
    }

    // Remote MCP OAuth returns to this one-time state-bound callback. The
    // state itself binds the exchange to its initiating workspace member.
    if (url.pathname === "/remote-mcp/oauth/callback") {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET", "cache-control": "no-store" } });
      const limited = await enforce(env, request, "oauth/token");
      if (limited) return limited;
      return finishRemoteMcpOAuth(env, url);
    }
    if (url.pathname === "/apps/oauth/callback") {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET", "cache-control": "no-store" } });
      const limited = await enforce(env, request, "oauth/token");
      if (limited) return limited;
      return finishAppConnectionOAuth(env, url);
    }

    // Conversations from a workspace's own Durable Object (PoC, off unless
    // WORKSPACE_V2 names the workspace).
    if (url.pathname.startsWith("/v2/w/")) {
      const { handleV2 } = await import("./workspace/v2.js");
      const v2 = await handleV2(request, env, url);
      if (v2) return v2;
    }

    // Single sign-on: discovery, the round trip, and its settings.
    const sso = await handleSso(request, env, url);
    if (sso) return sso;
    // Apps through Smithery: the owner's list, and each person's own.
    const apps = await handleApps(request, env, url);
    if (apps) return apps;
    // Retention, legal holds, compliance exports, networks, invitations.
    const governed = await handleGovernance(request, env, url);
    if (governed) return governed;
    // Where you are signed in, and the audit log.
    const sessions = await handleSessions(request, env, url);
    if (sessions) return sessions;
    // Where the audit log streams to, and the operator's holds.
    const streams = await handleStreams(request, env, url);
    if (streams) return streams;
    const ops = await handleOps(request, env, url);
    if (ops) return ops;
    const audited = await handleAudit(request, env, url);
    if (audited) return audited;
    // Handing the workspace on.
    const owned = await handleOwners(request, env, url);
    if (owned) return owned;
    // The admin API, for a workspace's own keys, and the keys themselves.
    const adminApi = await handleAdminApi(request, env, url);
    if (adminApi) return adminApi;
    // The company's identity provider keeping the member list.
    const scimmed = await handleScim(request, env, url);
    if (scimmed) return scimmed;
    // What a workspace does not want said in it.
    const dlp = await handleDlp(request, env, url);
    if (dlp) return dlp;
    const orgKeys = await handleOrgKeys(request, env, url);
    if (orgKeys) return orgKeys;
    // A company's domains, and who joins by them.
    const domains = await handleDomains(request, env, url);
    if (domains) return domains;
    // A workspace's login rules, and proving it is you again.
    const ruled = await handlePolicy(request, env, url);
    if (ruled) return ruled;

    // The workspace's webhooks.
    const hooked = await handleWebhooks(request, env, url);
    if (hooked) return hooked;
    // Agents brought in by link.
    const agentJoin = await handleAgentInvites(request, env, url);
    if (agentJoin) return agentJoin;
    // Timing samples from the apps (#845).
    const perf = await handlePerf(request, env, url);
    if (perf) return perf;
    // A person's own photo.
    const avatar = await handleUserAvatar(request, env, url);
    if (avatar) return avatar;
    // A file in a conversation, by its signed address.
    if (request.method === "GET" && url.pathname.startsWith("/files/")) {
      const file = await serveFile(request, env, url);
      if (file) return file;
    }
    // What to tell your AI, from your own work.
    const suggested = await handleSuggestions(request, env, url);
    if (suggested) return suggested;

    // The harness: mode, Tables, Apps, agents as members, Workflows
    // (docs/kylon-gap-plan.md).
    // A workflow's webhook: called from outside, its secret is the key.
    const roomHook = await handleRoomHook(request, env, url, ctx);
    if (roomHook) return roomHook;
    const workflowHook = await handleWorkflowHook(request, env, url);
    if (workflowHook) return workflowHook;
    const harnessed = await handleHarness(request, env, url, { after: work => after(ctx, work), dispatch: inner => handle(inner, env, new URL(inner.url), ctx) });
    if (harnessed) return harnessed;
    // A verified external collaborator's exact Thread route. The handler
    // authenticates the session and rechecks the resource grant on each call.
    const externalThread = await handleExternalThreads(request, env, url, ctx);
    if (externalThread) return externalThread;
    // Guest App reads are isolated from membership-based App access and recheck the exact App grant.
    const externalApp = await handleExternalApps(request, env, url);
    if (externalApp) return externalApp;

    // Routines, the playbook, agent tokens and the MCP endpoint.
    const automated = await handleAutomation(request, env, url, ctx);
    if (automated) return automated;

    // Channels: talking, and turning what was said into a decision through
    // /ai/route itself, called in-process with the caller's own session.
    if (url.pathname === "/channels" || url.pathname.startsWith("/channels/")) {
      const channels = await handleChannels(request, env, url, {
        route: (body) => {
          const inner = new Request(new URL("/ai/route", url.origin), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-session-token": request.headers.get("x-session-token") || "",
              ...(request.headers.get("x-ai-key") ? { "x-ai-key": request.headers.get("x-ai-key") } : {}),
              ...(request.headers.get("CF-Connecting-IP") ? { "CF-Connecting-IP": request.headers.get("CF-Connecting-IP") } : {}),
            },
            body: JSON.stringify(body),
          });
          return handle(inner, env, new URL(inner.url), ctx);
        },
        after: (work) => after(ctx, work),
      });
      if (channels) return channels;
    }

        if (url.pathname === "/auth/signup" && request.method === "POST") {
      const limited = await enforce(env, request, "oauth/token", { byAddress: true });
      if (limited) return limited;
      const body = await request.json().catch(() => ({}));
      // Named fields only. Spreading the body let a caller send
      // `passwordless: true` (or `emailProved`) and get an account, and a
      // session, for an address it never proved and with no password.
      const result = await signup(env, {
        email: body.email, password: body.password, name: body.name, inviteCode: body.inviteCode,
        locale: body.locale || localeFromRequest(request),
      });
      if (result.error) return json({ message: result.error }, 400);
      await signedIn(env, request, result.token, result.userId, "password");
      return json(result);
    }

    // Signing in with a code sent to your email. Two routes, both
    // unauthenticated and both rate limited like the other credential paths:
    // one mails a code, one trades it for a session. Together they are the
    // only way in that needs nothing you had to have set up beforehand.
    if (url.pathname === "/auth/otp/request" && request.method === "POST") {
      const limited = await enforce(env, request, "otp/request", { byAddress: true });
      if (limited) return limited;
      const body = await request.json().catch(() => ({}));
      const result = await requestCode(env, {
        email: body.email,
        locale: body.locale || localeFromRequest(request),
      });
      if (result.error) {
        const headers = result.retryAfter ? { "retry-after": String(result.retryAfter) } : undefined;
        return json(
          { message: result.error, ...(result.providerStatus ? { providerStatus: result.providerStatus } : {}) },
          result.status || 400,
          headers
        );
      }
      return json(result);
    }

    if (url.pathname === "/auth/otp/verify" && request.method === "POST") {
      const limited = await enforce(env, request, "oauth/token", { byAddress: true });
      if (limited) return limited;
      const body = await request.json().catch(() => ({}));
      const result = await verifyCode(env, {
        email: body.email,
        code: body.code,
        name: body.name,
        inviteCode: body.inviteCode,
        locale: body.locale || localeFromRequest(request),
      });
      if (result.error) return json({ message: result.error }, result.status || 400);
      await signedIn(env, request, result.token, result.userId, "email_code");
      return json(result);
    }

    // Sign in with Apple, from the phone app (src/apple.js). Same budget as
    // the other ways of trading a credential for a session.
    if (url.pathname === "/auth/apple" && request.method === "POST") {
      const limited = await enforce(env, request, "oauth/token", { byAddress: true });
      if (limited) return limited;
      const body = await request.json().catch(() => ({}));
      const { signInWithApple } = await import("./apple.js");
      const result = await signInWithApple(env, {
        identityToken: body.identityToken,
        nonce: body.nonce,
        name: body.name,
        inviteCode: typeof body.inviteCode === "string" ? body.inviteCode : undefined,
        locale: body.locale || localeFromRequest(request),
        authorizationCode: typeof body.authorizationCode === "string" ? body.authorizationCode : undefined,
      }, { after: ctx && typeof ctx.waitUntil === "function" ? (work) => after(ctx, work) : undefined });
      if (result.error) return json({ message: result.error }, result.status || 400);
      await signedIn(env, request, result.token, result.userId, "apple");
      return json(result);
    }

    if (url.pathname === "/auth/login" && request.method === "POST") {
      const limited = await enforce(env, request, "oauth/token", { byAddress: true });
      if (limited) return limited;
      const body = await request.json().catch(() => ({}));
      const result = await login(env, { email: body.email, password: body.password, inviteCode: body.inviteCode });
      if (result.error) return json({ message: result.error }, result.status || 401);
      await signedIn(env, request, result.token, result.userId, "password");
      return json(result);
    }

           if (url.pathname === "/invites/create" && request.method === "POST") {
      // Redeeming or minting a code grants org membership, so both are guessable
      // surfaces and both get the same budget as the other credential routes.
      const limited = await enforce(env, request, "oauth/token");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = await request.json().catch(() => ({}));
      // A session proves who you are, not that you belong to the org you name.
      // Without this check any signed-in account could mint a code — at any
      // role — into a private org, and redeeming it writes the membership row.
      if (!body.orgId || !(await isMember(env.DB, body.orgId, session.github_id))) {
        return json({ message: "You are not a member of this organization." }, 403);
      }
      { const held = await policyDenial(env, session, body.orgId); if (held) return json(held.body, held.status); }
      const result = await createInvite(env, { orgId: body.orgId, createdBy: session.github_id, role: body.role, uses: body.uses, channels: body.channels });
      if (result.error) return json({ message: result.error }, 400);
      await audit(env, request, { orgId: body.orgId, action: "invite.created", actor: await actorOf(env, session), entity: { type: "invite", id: result.ref, name: result.role }, details: { role: result.role, maxUses: result.maxUses, expiresAt: result.expiresAt, channels: result.channels } });
      return json(result);
    }

    // What a code opens, before it is spent: the team's name, who sent it,
    // the role. The join page reads this so the person sees "Join Acme as a
    // member" and not a hex string. The code is the credential, so an
    // unknown, expired or spent one is answered exactly like a guess.
    if (url.pathname === "/invites/peek" && request.method === "GET") {
      const limited = await enforce(env, request, "invites/peek", { byAddress: true });
      if (limited) return limited;
      const peek = await peekInvite(env, url.searchParams.get("code") || "");
      if (!peek) return json({ message: "That invite code is not valid." }, 404);
      const { orgId: _orgId, ...shown } = peek;
      return json(shown);
    }

    // An invitation by address. Mints a single-use code for the role and
    // mails it — as a link where the deployment has a web address, as the
    // code either way — in the sender's language, the only one we know
    // before the invitee has an account. Same budget as minting a code by
    // hand: each of these is a credential, and a mail.
    if (url.pathname === "/invites/email" && request.method === "POST") {
      const limited = await enforce(env, request, "oauth/token");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      if (!isMailConfigured(env)) return json({ message: "This deployment cannot send email yet. Share the code instead." }, 503);
      const body = await request.json().catch(() => ({}));
      const to = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) || to.length > 254) return json({ message: "That is not an email address." }, 400);
      if (!body.orgId || !(await isMember(env.DB, body.orgId, session.github_id))) {
        return json({ message: "You are not a member of this organization." }, 403);
      }
      { const held = await policyDenial(env, session, body.orgId); if (held) return json(held.body, held.status); }
      const minted = await createInvite(env, { orgId: body.orgId, createdBy: session.github_id, role: body.role, channels: body.channels });
      if (minted.error) return json({ message: minted.error }, 400);
      const sender = await getUserByGithubId(env.DB, session.github_id);
      const mail = composeInviteEmail({
        inviter: sender?.name || sender?.login || null,
        team: await teamName(env.DB, body.orgId),
        code: minted.code,
        url: minted.link,
        days: 7,
        locale: await loadCopy(env, sender?.locale || localeFromRequest(request) || "en", { orgId: body.orgId }),
      });
      const sent = await sendMail(env, { to, subject: mail.subject, text: mail.text });
      if (!sent.ok) {
        // A code nobody received is a door left open for nothing.
        await env.DB.prepare("DELETE FROM invites WHERE code = ?1").bind(minted.code).run();
        return json({ message: "We could not send the invitation. Try again in a moment." }, 502);
      }
      await audit(env, request, { orgId: body.orgId, action: "invite.email_sent", actor: await actorOf(env, session), entity: { type: "invite", id: minted.ref, name: minted.role }, details: { role: minted.role, domain: to.split("@")[1] } });
      return json({ ok: true, ref: minted.ref, role: minted.role, to });
    }

    if (url.pathname === "/invites/accept" && request.method === "POST") {
      // Redeeming or minting a code grants org membership, so both are guessable
      // surfaces and both get the same budget as the other credential routes.
      const limited = await enforce(env, request, "oauth/token");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = await request.json().catch(() => ({}));
      const result = await acceptInvite(env, { code: body.code || body.link, userId: session.github_id });
      if (result.error) return json({ message: result.error }, result.orgId ? 403 : 400);
      if (result.pending) {
        await audit(env, request, { orgId: result.orgId, action: "member.invite_held", actor: await actorOf(env, session), details: { role: result.role } });
        const { mailOwners } = await import("./owners.js");
        await mailOwners(env, result.orgId, { subject: "Someone is waiting to join", text: "Someone from outside your company used an invitation. Approve or decline them on the team screen." }).catch(() => {});
        return json({ ...result, message: "An admin of this workspace needs to approve you. You will be let in once they do." }, 202);
      }
      // "member.joined" is recorded where the invitation is spent (auth.js),
      // the same for every way in.
      return json(result);
    }

    // Start a team. The one workspace a sign-up hands out is enough for
    // one person; the second business, the side project, the client you
    // work with, each want a room of their own with a name on the door.
    if (url.pathname === "/orgs" && request.method === "POST") {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = await request.json().catch(() => ({}));
      const result = await createTeam(env.DB, { name: body.name, createdBy: session.github_id });
      if (result.error) return json({ message: result.error }, 400);
      await audit(env, request, { orgId: result.orgId, action: "workspace.created", actor: await actorOf(env, session), entity: { type: "workspace", id: result.orgId, name: result.name || null } });
      return json(result);
    }

    // Name, or rename, the team. Admins of it, and never a repository.
    // What this workspace runs its AI on. Everyone in it may read the
    // status; an admin may change it. Keys never come back out.
    if (url.pathname === "/orgs/ai" && (request.method === "GET" || request.method === "PUT")) {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = request.method === "PUT" ? await request.json().catch(() => null) : null;
      if (request.method === "PUT" && (!body || typeof body !== "object")) return json({ message: "Invalid JSON body." }, 400);
      const orgId = request.method === "GET" ? url.searchParams.get("orgId") : body.orgId;
      if (!orgId || typeof orgId !== "string") return json({ message: "orgId is required" }, 400);
      if (!(await isMember(env.DB, orgId, session.github_id))) return json({ message: "not a member of this org" }, 403);
      { const held = await policyDenial(env, session, orgId); if (held) return json(held.body, held.status); }
      const canEdit = membershipIsOurs(orgId) && await allowed(env.DB, orgId, session.github_id, "workspace.ai_settings");
      if (request.method === "PUT") {
        if (!canEdit) return json({ message: "Only an admin of this workspace can change what its AI runs on." }, 403);
        const result = await saveAISettings(env.DB, orgId, {
          model: body.model, openaiKey: body.openaiKey, typesafeKey: body.typesafeKey, geminiKey: body.geminiKey,
        }, session.github_id);
        if (result.error) return json({ message: result.error }, 400);
        // What changed, never the key itself.
        await audit(env, request, { orgId, action: "workspace.ai_settings_changed", actor: await actorOf(env, session), details: {
          model: body.model ?? undefined,
          openaiKey: body.openaiKey === undefined ? undefined : (body.openaiKey ? "set" : "removed"),
          typesafeKey: body.typesafeKey === undefined ? undefined : (body.typesafeKey ? "set" : "removed"),
          geminiKey: body.geminiKey === undefined ? undefined : (body.geminiKey ? "set" : "removed"),
        } });
      }
      return json({ orgId, canEdit, ...(await aiStatus(env, orgId)) });
    }
    if (url.pathname === "/orgs/ai/budget" && request.method === "PUT") {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ message: "Invalid JSON body." }, 400);
      const orgId = body.orgId;
      if (!orgId || typeof orgId !== "string") return json({ message: "orgId is required" }, 400);
      if (!(await isMember(env.DB, orgId, session.github_id))) return json({ message: "not a member of this org" }, 403);
      { const held = await policyDenial(env, session, orgId); if (held) return json(held.body, held.status); }
      const canEdit = membershipIsOurs(orgId) && await allowed(env.DB, orgId, session.github_id, "workspace.ai_settings");
      if (!canEdit) return json({ message: "Only an admin of this workspace can change its AI usage limit." }, 403);
      const result = await saveWorkspaceAIBudget(env.DB, orgId, body, session.github_id);
      if (result.error) return json({ message: result.error }, result.status || 400);
      await audit(env, request, { orgId, action: "workspace.ai_budget_changed", actor: await actorOf(env, session), details: {
        dailyLimitUsd: body.dailyLimitUsd, weeklyLimitUsd: body.weeklyLimitUsd, monthlyLimitUsd: body.monthlyLimitUsd, action: body.action,
      } });
      return json({ orgId, canEdit, ...(await aiStatus(env, orgId)) });
    }
    const grokCallback = url.pathname.match(/^\/teammates\/grok-bot\/callback\/([0-9a-f-]{36})$/);
    if (grokCallback && request.method === "POST") {
      const limited = await enforce(env, request, "grok-bot-callback");
      if (limited) return limited;
      return handleGrokBotCallback(request, env, grokCallback[1]);
    }
    if (url.pathname === "/teammates/grok-bot/mcp") {
      const limited = await enforce(env, request, "grok-bot-mcp");
      if (limited) return limited;
      return handleGrokBotMcp(request, env);
    }

    // AI teammates (teammates.js): an admin sets one up and turns it on;
    // anyone in the workspace sees whether it is there and what it has
    // spent this month. Keys never come back out.
    if (url.pathname === "/teammates" && (request.method === "GET" || request.method === "PUT")) {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = request.method === "PUT" ? await request.json().catch(() => null) : null;
      if (request.method === "PUT" && (!body || typeof body !== "object")) return json({ message: "Invalid JSON body." }, 400);
      const orgId = request.method === "GET" ? url.searchParams.get("orgId") : body.orgId;
      const provider = (request.method === "GET" ? url.searchParams.get("provider") : body.provider) || "claude";
      if (!orgId || typeof orgId !== "string") return json({ message: "orgId is required" }, 400);
      if (!PROVIDERS[provider]) return json({ message: "Unknown teammate." }, 400);
      if (!(await isMember(env.DB, orgId, session.github_id))) return json({ message: "not a member of this org" }, 403);
      { const held = await policyDenial(env, session, orgId); if (held) return json(held.body, held.status); }
      const canEdit = membershipIsOurs(orgId) && await allowed(env.DB, orgId, session.github_id, "workspace.ai_settings");
      if (request.method === "PUT") {
        if (!canEdit) return json({ message: "Only an admin of this workspace can set up AI teammates." }, 403);
        const me = await getUserByGithubId(env.DB, session.github_id);
        const org = await env.DB.prepare("SELECT name FROM orgs WHERE id = ?1").bind(orgId).first().catch(() => null);
        const members = await listMembers(env.DB, orgId, session.github_id).catch(() => []);
        const before = await loadTeammate(env.DB, orgId, provider, env);
        const result = await saveTeammate(env, orgId, provider, body, { login: me?.login || String(session.github_id), workspaceName: org?.name || "Workspace", members });
        if (result.error) return json({ message: result.error }, 400);
        // What changed, never a key.
        await audit(env, request, { orgId, action: "workspace.teammate_changed", actor: await actorOf(env, session), entity: { type: "teammate", id: provider, name: PROVIDERS[provider].name }, details: {
          enabled: Boolean(result.teammate?.enabled), wasEnabled: Boolean(before?.enabled),
          apiKey: body.apiKey === undefined ? undefined : (body.apiKey ? "set" : "removed"),
          githubToken: body.githubToken === undefined ? undefined : (body.githubToken ? "set" : "removed"),
          repos: body.repos === undefined ? undefined : result.teammate?.repos,
          channels: body.channels === undefined ? undefined : (result.teammate?.channels === null ? "all" : result.teammate?.channels?.length),
          monthlyLimit: body.monthlyLimit !== undefined ? body.monthlyLimit : body.monthlyLimitUsd,
          account: body.account === undefined ? undefined : (body.account ? "set" : "removed"),
          webhookUrl: body.webhookUrl === undefined ? undefined : (body.webhookUrl ? "set" : "removed"),
          tools: body.tools === undefined ? undefined : (result.teammate?.tools || []).map((t) => t.name),
        } });
      }
      const t = await loadTeammate(env.DB, orgId, provider, env);
      return json({ orgId, canEdit, teammate: toClientTeammate(t, provider, await spentThisMonth(env.DB, orgId, provider), canEdit, grokBotMcpEndpoint(env)) });
    }
    // The workspace's mark. Anyone can see it (the id is unguessable, like a
    // card's video); its admins set and remove it.
    const iconMatch = url.pathname.match(/^\/orgs\/icon\/([^/]+)$/);
    if (iconMatch && request.method === "GET") {
      return serveOrgIcon(decodeURIComponent(iconMatch[1]), env);
    }
    if (url.pathname === "/orgs/icon" && (request.method === "POST" || request.method === "DELETE")) {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const orgId = url.searchParams.get("orgId") || "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      if (!(await isMember(env.DB, orgId, session.github_id))) return json({ message: "not a member of this org" }, 403);
      { const held = await policyDenial(env, session, orgId); if (held) return json(held.body, held.status); }
      if (!membershipIsOurs(orgId) || !(await allowed(env.DB, orgId, session.github_id, "workspace.icon"))) return json({ message: "Only an admin of this workspace can change its logo." }, 403);
      if (request.method === "DELETE") {
        await removeOrgIcon(env, orgId);
        await audit(env, request, { orgId, action: "workspace.icon_changed", actor: await actorOf(env, session), details: { removed: true } });
        return json({ orgId, icon: null });
      }
      const result = await uploadOrgIcon(request, env, orgId);
      if (result.error) return json({ message: result.error }, result.status || 400);
      await audit(env, request, { orgId, action: "workspace.icon_changed", actor: await actorOf(env, session) });
      return json({ orgId, icon: iconUrl(url.origin, result.mediaId) });
    }
    // The workspace's own emoji. Its members list, add and use them; the
    // pictures are served like the logo, by an id only members are given.
    const emojiImg = url.pathname.match(/^\/emoji\/img\/([^/]+)$/);
    if (emojiImg && request.method === "GET") {
      return serveEmoji(decodeURIComponent(emojiImg[1]), env);
    }
    if (url.pathname === "/emoji" && ["GET", "POST", "DELETE"].includes(request.method)) {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const orgId = url.searchParams.get("orgId") || "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      if (!(await isMember(env.DB, orgId, session.github_id))) return json({ message: "not a member of this org" }, 403);
      { const held = await policyDenial(env, session, orgId); if (held) return json(held.body, held.status); }
      if (request.method === "GET") return json({ orgId, emoji: await listEmoji(env.DB, orgId, url.origin) });
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (request.method === "POST") {
        if (await isGuest(env.DB, orgId, session.github_id)) return json({ message: "A guest cannot add emoji." }, 403);
        const result = await addEmoji(request, env, { orgId, login: user?.login || null, name: url.searchParams.get("name"), origin: url.origin });
        if (result.error) return json({ message: result.error }, result.status || 400);
        await audit(env, request, { orgId, action: "emoji.added", actor: person(user), entity: { type: "emoji", id: result.emoji?.name, name: `:${result.emoji?.name}:` } });
        return json({ orgId, emoji: result.emoji }, 201);
      }
      const name = url.searchParams.get("name") || "";
      const result = await removeEmoji(env, { orgId, name, login: user?.login || null, isAdmin: await allowed(env.DB, orgId, session.github_id, "emoji.remove_others") });
      if (result.error) return json({ message: result.error }, result.status || 400);
      await audit(env, request, { orgId, action: "emoji.removed", actor: person(user), entity: { type: "emoji", id: name, name: `:${name}:` } });
      return json({ orgId, ...result });
    }
    // Deleting the workspace: an owner, signed in within the hour, typing its
    // name. Thirty days to take it back (workspaceDeletion.js).
    if ((url.pathname === "/orgs/delete" && (request.method === "POST" || request.method === "GET")) || (url.pathname === "/orgs/delete/cancel" && request.method === "POST")) {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = request.method === "GET" ? { orgId: url.searchParams.get("orgId") } : await request.json().catch(() => ({}));
      const orgId = typeof body.orgId === "string" ? body.orgId : "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const { memberGate, reauthDenial } = await import("./policy.js");
      const refused = await memberGate(env, session, orgId);
      if (refused) return refused;
      if (!(await allowed(env.DB, orgId, session.github_id, "workspace.delete"))) return json({ message: "Only an owner can delete the workspace." }, 403);
      if (request.method === "GET") {
        const { deletionDue } = await import("./workspaceDeletion.js");
        return json({ dueAt: await deletionDue(env.DB, orgId) });
      }
      const stale = await reauthDenial(env, session, orgId, { owner: true });
      if (stale) return json(stale.body, stale.status);
      const { scheduleDeletion, cancelDeletion, GRACE_DAYS } = await import("./workspaceDeletion.js");
      const actor = await actorOf(env, session);
      if (url.pathname === "/orgs/delete/cancel") {
        const outcome = await cancelDeletion(env, request, { orgId, actor });
        if (outcome === "cancelled") return json({ cancelled: true });
        if (outcome === "started") return json({ message: "This workspace is already being deleted and can no longer be kept.", code: "deletion-started" }, 409);
        return json({ message: "This workspace is not being deleted." }, 409);
      }
      const name = (await env.DB.prepare("SELECT name FROM orgs WHERE id = ?1").bind(orgId).first().catch(() => null))?.name || orgId;
      if (String(body.confirm || "").trim() !== name) return json({ message: `Type the workspace's name, ${name}, to delete it.`, code: "confirm-name", name }, 400);
      const dueAt = await scheduleDeletion(env, request, { orgId, by: session.github_id, actor });
      return json({ dueAt, graceDays: GRACE_DAYS }, 202);
    }
    if (url.pathname === "/orgs/name" && request.method === "PUT") {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = await request.json().catch(() => ({}));
      if (body.orgId) {
        const { memberGate } = await import("./policy.js");
        const refused = await memberGate(env, session, body.orgId);
        if (refused) return refused;
      }
      const result = await renameTeam(env.DB, { orgId: body.orgId, actorId: session.github_id, name: body.name });
      if (result.error) return json({ message: result.error }, result.status || 400);
      await audit(env, request, { orgId: body.orgId, action: "workspace.renamed", actor: await actorOf(env, session), entity: { type: "workspace", id: body.orgId, name: result.name || null } });
      return json(result);
    }

    // Who is here, and what is still out. Both scoped to one org and both
    // requiring membership of it — the team is not public, and neither is the
    // list of ways into it.
    if (url.pathname === "/members" && request.method === "GET") {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const orgId = url.searchParams.get("orgId");
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      // A workspace made before owners existed is given one the first time
      // anyone looks at who is in it.
      const assigned = await ensureOwner(env.DB, orgId);
      if (assigned) {
        const owner = await getUserByGithubId(env.DB, assigned).catch(() => null);
        await audit(env, request, { orgId, action: "owner.assigned", actor: { type: "system" }, entity: { type: "user", id: owner?.login || null, name: owner?.name || null } });
      }
      return json({
        members: await listMembersForClient(env.DB, orgId, session.github_id),
        // An offer to hand the workspace on, when one is standing.
        ownerTransfer: await transferFor(env.DB, orgId, session.github_id),
        // Whether this list is ours to change. A repository-backed org's
        // members are its collaborators, so the screen shows them and says
        // where they are actually decided rather than offering a button that
        // the next org-graph load would undo.
        editable: membershipIsOurs(orgId),
        // What the team calls itself, and whether this person may change it.
        name: await teamName(env.DB, orgId),
        canRename: await canRename(env.DB, orgId, session.github_id),
        // And its mark, when it has one.
        icon: iconUrl(url.origin, (await getOrgIcon(env.DB, orgId))?.mediaId),
      });
    }

    if (url.pathname === "/members/departure" && request.method === "GET") {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const orgId = url.searchParams.get("orgId"), ref = url.searchParams.get("ref");
      if (!orgId || !ref) return json({ message: "orgId and ref are required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      if (ref !== await memberRef(orgId, String(session.github_id))) {
        const recent = await requireRecentAuth(env, request, orgId);
        if (recent) return recent;
      }
      const result = await previewMemberDeparture(env, { orgId, actorId: session.github_id, ref });
      if (result.error) return json({ message: result.error, code: result.code }, result.status || 400);
      return json(result);
    }

    if (url.pathname === "/members" && request.method === "DELETE") {
      const limited = await enforce(env, request, "oauth/token");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = await request.json().catch(() => ({}));
      if (!body.orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, body.orgId);
      if (denied) return denied;
      // Removing someone else is an admin action; leaving is not.
      const leaving = !body.userId && body.ref && body.ref === await memberRef(body.orgId, String(session.github_id));
      if (!leaving && !(body.userId && String(body.userId) === String(session.github_id))) {
        const again = await requireRecentAuth(env, request, body.orgId);
        if (again) return again;
      }
      const result = await removeMember(env, {
        orgId: body.orgId,
        actorId: session.github_id,
        // `ref` is what a client holds; `userId` is what the server itself
        // has, and the iOS build in the field still sends it.
        targetId: body.userId,
        ref: body.ref,
        transferTo: body.transferTo,
        previewVersion: body.previewVersion,
      });
      if (result.error) return json({ message: result.error, code: result.code }, result.status || 400);
      // Out of the table is not out of the room. A socket is authorized once,
      // at join, so the one they are already holding keeps receiving this
      // org's cards until something else drops it.
      await evictMember(env, body.orgId, result.login);
      const removedName = (await getUserByLogin(env.DB, result.login).catch(() => null))?.name || null;
      await audit(env, request, result.left
        ? { orgId: body.orgId, action: "member.left", actor: await actorOf(env, session), details: result.handoff || {} }
        : { orgId: body.orgId, action: "member.removed", actor: await actorOf(env, session), entity: { type: "user", id: result.login, name: removedName }, details: result.handoff || {} });
      return json(result);
    }

    // An admin changes someone's role — a guest made a member, a member an
    // admin — or which channels a guest is in.
    if (url.pathname === "/members/role" && request.method === "PUT") {
      const limited = await enforce(env, request, "oauth/token");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = await request.json().catch(() => ({}));
      if (!body.orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, body.orgId);
      if (denied) return denied;
      const again = await requireRecentAuth(env, request, body.orgId);
      if (again) return again;
      const result = await changeRole(env, { orgId: body.orgId, actorId: session.github_id, ref: body.ref, role: body.role, channels: body.channels });
      if (result.error) {
        if (result.status === 403) await audit(env, request, { orgId: body.orgId, action: "security.permission_denied", actor: await actorOf(env, session), entity: { type: "resource", id: "member_role", name: "a member's role" }, outcome: "denied" });
        return json({ message: result.error, code: result.code }, result.status || 400);
      }
      const actor = await actorOf(env, session);
      const entity = { type: "user", id: result.login, name: result.name };
      if (result.from !== result.to) await audit(env, request, { orgId: body.orgId, action: "member.role_changed", actor, entity, details: { from: result.from, to: result.to } });
      // Owners are critical, and every owner hears about it.
      if (result.from !== result.to && (result.to === "owner" || result.from === "owner")) {
        const added = result.to === "owner";
        await audit(env, request, { orgId: body.orgId, action: added ? "owner.added" : "owner.removed", actor, entity });
        const name = (await teamName(env.DB, body.orgId)) || "your workspace";
        await mailOwners(env, body.orgId, {
          subject: added ? `${result.name} is now an owner of ${name}` : `${result.name} is no longer an owner of ${name}`,
          text: `${actor?.name || "An owner"} ${added ? "made" : "took owner away from"} ${result.name}${added ? " an owner" : ""} of ${name}.`,
        });
      }
      if (result.channels) await audit(env, request, { orgId: body.orgId, action: "member.channels_changed", actor, entity, details: { channels: result.channels } });
      if (result.from !== result.to) await evictMember(env, body.orgId, result.login);
      return json({ ok: true, role: result.to, channels: result.channels || null });
    }

    if (url.pathname === "/invites" && request.method === "GET") {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const orgId = url.searchParams.get("orgId");
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      return json({ invites: await listInvites(env, { orgId, viewerId: session.github_id }) });
    }

    if (url.pathname === "/invites" && request.method === "DELETE") {
      const limited = await enforce(env, request, "oauth/token");
      if (limited) return limited;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401);
      const body = await request.json().catch(() => ({}));
      if (!body.orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, body.orgId);
      if (denied) return denied;
      const result = await revokeInvite(env, {
        orgId: body.orgId,
        viewerId: session.github_id,
        code: body.code,
        ref: body.ref,
      });
      if (result.error) return json({ message: result.error }, result.status || 400);
      await audit(env, request, { orgId: body.orgId, action: "invite.revoked", actor: await actorOf(env, session), entity: { type: "invite", id: body.ref || null, name: null } });
      return json(result);
    }

    // What the iPhone app should be on. The newest version comes from the
    // App Store itself; this says only the oldest one the service still
    // works with (IOS_MIN_VERSION), and where to get it if the lookup
    // cannot say (IOS_APP_STORE_URL). No sign-in: a build too old to sign
    // in is exactly the one that needs to hear it.
    if (url.pathname === "/app/ios" && request.method === "GET") {
      const version = (v) => (typeof v === "string" && /^\d+(\.\d+){0,3}$/.test(v.trim()) ? v.trim() : null);
      const store = typeof env.IOS_APP_STORE_URL === "string" && /^https:\/\/apps\.apple\.com\//.test(env.IOS_APP_STORE_URL) ? env.IOS_APP_STORE_URL : null;
      return new Response(JSON.stringify({ minimumVersion: version(env.IOS_MIN_VERSION), storeUrl: store }), {
        headers: { "content-type": "application/json", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" },
      });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      const sealed = encryptionReady(env);
      return json({
        // Where encryption is required (production), not ok without it: the
        // deploy's check fails rather than serving plaintext.
        ok: sealed.all || !requiresEncryption(env),
        encryption: sealed,
        githubOAuth: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
        githubOAuthWeb: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && env.GITHUB_WEB_REDIRECT_URI),
        aiRouting: Boolean(env.OPENAI_API_KEY || env.OPENROUTER_API_KEY),
        systemOne: Boolean(env.TYPESAFE_API_KEY),
        aiModel: env.OPENAI_API_KEY
          ? env.OPENAI_MODEL || "gpt-4o-mini"
          : env.OPENROUTER_API_KEY
            ? env.OPENROUTER_MODEL || "inclusionai/ling-3.0-flash:free"
            : "fallback",
        push: isConfigured(env),
        // Android phones (FCM), beside iPhones (`push`, APNs).
        fcm: isFcmConfigured(env),
        webPush: isWebPushConfigured(env),
        email: isMailConfigured(env),
        // Invite links and notification links need the web's own address.
        inviteLinks: Boolean(inviteLink(env, "probe")),
        // What still stands between a stranger and a working account. None
        // of this is secret: it is whether a thing is set, not what it is.
        // Mail from the shared Resend sender reaches only the Resend
        // account's own address, so until a domain is verified nobody else
        // can receive a sign-in code.
        mailSender: env.NOTIFY_EMAIL_FROM && !/resend\.dev/i.test(env.NOTIFY_EMAIL_FROM) ? "verified" : "shared",
        connectors: Boolean(env.COMPOSIO_API_KEY),
        billing: Boolean(env.REVENUECAT_SECRET_KEY),
        githubOAuthNative: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
        // Where the web app is: the phone app opens a Jam there, in its own
        // web view. Public already — every invite link carries it.
        webUrl: env.APP_WEB_URL ? String(env.APP_WEB_URL).replace(/\/$/, "") : null,
      });
    }
    if (url.pathname === "/agui/tools" && request.method === "GET") {
      return json(toolManifest());
    }
    if (url.pathname === "/ai/route" && request.method === "POST") {
      const limited = await enforce(env, request, "ai/route");
      if (limited) return limited;
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ message: "Invalid JSON body." }, 400);
      // The whole body becomes a prompt. An instruction is a sentence or a
      // paragraph; anything longer is not one, and on a paid, unmetered tier
      // it is somebody else's model context on our key.
      if (typeof body.text !== "string" || !body.text.trim()) {
        return json({ message: "text is required." }, 400);
      }
      if (body.text.length > MAX_INSTRUCTION_CHARS) {
        return json({ message: `That instruction is too long (over ${MAX_INSTRUCTION_CHARS} characters).` }, 400);
      }
      if (typeof body.senderContext === "string" && body.senderContext.length > MAX_INSTRUCTION_CHARS) {
        return json({ message: "senderContext is too long." }, 400);
      }
      const userKey = request.headers.get("x-ai-key") || undefined;
      // The route is usable without a session (guests), but only a session can
      // be metered — and an unmetered guest must not spend our AI budget.
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const allowance = await allowanceFor(env, body.organization?.orgId || body.orgId, {
        githubId: session ? String(session.github_id) : null,
        userKey,
      });

            // Build the org from real memberships when we can, so routing sees the
      // whole team (and cannot be spoofed by the client). Fall back to whatever
      // the client sent only when there is no session/org to look up.
      let organization = body.organization;
      let teamContext;
      let lookups;
      const routeOrgId = body.organization?.orgId || body.orgId;
      // A mention is a choice: "@Kenji, approve the price" is for Kenji.
      // One mention names the recipient outright; several leave it to the
      // router, which then sees the whole member list.
      const mentions = Array.isArray(body.mentions) ? body.mentions.filter((m) => typeof m === "string" && m.trim()).slice(0, 10) : [];
      if (mentions.length > 1) body.memberReferences = true;
      const chosenId = body.recipientUserID !== undefined
        ? body.recipientUserID
        : (mentions.length === 1 ? (mentions[0].startsWith("member:") ? mentions[0] : `member:${mentions[0]}`) : undefined);
      if (chosenId !== undefined && (typeof chosenId !== "string" || !chosenId.trim())) {
        return json({ message: "Choose a workspace member." }, 400);
      }
      if ((chosenId !== undefined || body.memberReferences === true) && (!session || !routeOrgId)) {
        return json({ message: "Sign in to a workspace before choosing a teammate." }, 401);
      }
      let routeMembers = [];
      let chosenMember;
      if (session && routeOrgId) {
        // Naming an org is not belonging to it. Everything else that reads an
        // organization checks this; this route did not, and it answers with a
        // recipient and an agent route built from that org's real membership
        // rows — so any signed-in account could name a team it had no part in
        // (a repository org is just "owner/repo") and be told, by name, who is
        // on it. The reply is small; the list it is drawn from is not public.
        //
        // Through authorizeOrgAccess rather than the membership table alone,
        // for the reason that function documents: the table is written when
        // somebody loads the org graph, so a GitHub account routing before it
        // has ever done so is a member GitHub knows about and this database
        // does not. Asking GitHub is what the socket does on join.
        const allowed = await authorizeOrgAccess(env, session, routeOrgId);
        if (!allowed.ok) return json({ message: "not a member of this org" }, 403);
        if (chosenId !== undefined || body.memberReferences === true) {
          routeMembers = await listMembers(env.DB, routeOrgId, session.github_id);
          if (chosenId !== undefined) {
            chosenMember = routeMembers.find(m => chosenId === `member:${m.ref}` || chosenId === m.login);
            if (!chosenMember) return json({ message: "That recipient is not a current member of this workspace." }, 400);
          }
        }
        const nodes = await listOrgNodes(env.DB, routeOrgId);
        if (nodes.length) {
          organization = { ...(body.organization || {}), orgId: routeOrgId, nodes };
        }
        // The org's businesses, so the router can file the card under one.
        // From the table, never the client: a slug the router returns must be
        // one the feed can filter by.
        const businesses = await listBusinesses(env.DB, routeOrgId, { viewer: session ? (await getUserByGithubId(env.DB, session.github_id))?.login || null : null });
        if (businesses.length) organization = { ...(organization || {}), orgId: routeOrgId, businesses };
        // What the team is carrying and what it decided lately. The router
        // used to see roles and nothing else — "their priorities and current
        // situation", which the product promises to weigh, were never in the
        // prompt. Two queries, both bounded, both optional: a failure here is
        // a card routed the old way, not a card not routed.
        // What the sender could open themselves, and nothing of the team's for
        // a guest.
        const routeAccess = await cardAccess(env, request, routeOrgId);
        try {
          const [load, recent, playbook] = routeAccess.guest ? [[], [], []] : await Promise.all([
            recipientLoad(env.DB, routeOrgId),
            recentDecisions(env.DB, routeOrgId, { access: routeAccess }),
            // The rules this team has set, the ones that bear on this
            // instruction first.
            relevantMemories(env.DB, routeOrgId, body.text),
          ]);
          if (load.length || recent.length || playbook.length) teamContext = { load, recent, playbook };
        } catch (err) {
          console.error("team context failed", err?.message || err);
        }
        // And the one thing the model may look up before it writes: what
        // this team already decided about the same thing.
        const lookupOrg = routeOrgId;
        lookups = { searchDecisions: (query) => searchDecisions(env.DB, lookupOrg, query, { access: routeAccess }) };
        // And the person's own connected tools, when they have them.
        try {
          const routeSession = await getSession(env.DB, request.headers.get("x-session-token"));
          const sources = await connectedSources(env, routeSession, lookupOrg);
          Object.assign(lookups, lookupsFor(env, routeSession, lookupOrg, sources));
        } catch (err) {
          console.error("connected sources failed", err?.message || err);
        }
      }

      if (chosenMember) {
        // The sender too, so the card names them as they go by here rather
        // than by a name made from their login.
        const self = routeMembers.find((m) => m.mine && m.login !== chosenMember.login);
        organization = { ...organization, nodes: [{ id: chosenMember.login, kind: "person",
          role: chosenMember.title || chosenMember.role, label: `${chosenMember.name} · ${chosenMember.title || chosenMember.role}` },
          ...(self ? [{ id: self.login, kind: "person", role: self.title || self.role, label: `${self.name} · ${self.title || self.role}` }] : [])], edges: [] };
      }
      // The sender's own "how I work", from the workspace's stored row when
      // the client did not carry it — a browser that never wrote one locally
      // still routes with what the phone saved.
      let senderContext = typeof body.senderContext === "string" ? body.senderContext : undefined;
      if (!senderContext && session && routeOrgId) {
        try {
          const user = await getUserByGithubId(env.DB, session.github_id);
          const stored = user ? (await loadContexts(env.DB, routeOrgId))[user.login] : undefined;
          if (typeof stored?.text === "string" && stored.text.trim()) senderContext = stored.text;
        } catch (err) {
          console.error("stored context failed", err?.message || err);
        }
      }
      const routeProvider = allowance.allowed ? await providerFor(env, routeOrgId, userKey) : undefined;
      // The router's own words on the card ("Approval needed") when it has no
      // model to write them, in the reader's language.
      if (typeof body.readerLanguage === "string") await loadCopy(env, body.readerLanguage, { orgId: routeOrgId });
      const result = await routeInstruction({
        text: body.text,
        sender: body.sender,
        organization,
        priorityOverride: body.priorityOverride,
        readerLanguage: body.readerLanguage,
        senderContext,
        teamContext,
        lookups,
        // No provider means the local keyword router — the graceful degradation.
        openRouter: routeProvider,
        // System One decides for a fraction of a cent, allowance or not; the
        // language model is the second opinion, within the allowance. But
        // only for someone signed in: a guest is unmetered, and unmetered
        // must mean spending nothing, however little.
        systemOne: session ? await jevFor(env, routeOrgId) : undefined,
      });
      if (chosenMember) {
        result.recipientUserID = chosenMember.login;
        result.routingReason = serverText(typeof body.readerLanguage === "string" ? body.readerLanguage : "en", "route.selectedByYou");
        // The name this person goes by here, not the one a client made up
        // from the login.
        const me = routeMembers.find((m) => m.mine);
        result.agentRoute = `${me?.name || body.sender?.name || "You"} → ${chosenMember.name}`;
      }
      // Settle every completed provider call before any response validation
      // can return an error. The model already answered, so rejecting its
      // proposed member reference does not make the provider usage free.
      const modelAnswered = allowance.allowed && result.aiCalled === true;
      if (modelAnswered && allowance.metered) await allowance.consume();
      if (session && routeOrgId) {
        await settleUsage(env.DB, routeProvider, { orgId: routeOrgId, githubId: session.github_id, byok: Boolean(userKey) },
          result.systemOneUsage ? [jevEntry("route", result.systemOneUsage)] : []);
      }
      if (body.memberReferences === true) {
        const recipient = routeMembers.find(m => m.login === result.recipientUserID);
        if (!recipient) return json({ message: "Choose a current workspace member." }, 400);
        result.recipientUserID = recipient.mine ? recipient.login : `member:${recipient.ref}`;
      }
      // Internal to the meter. Stripped so the wire format is unchanged.
      delete result.aiCalled;
      delete result.systemOneUsage;

      return json(allowance.quotaExceeded ? { ...result, quotaExceeded: true } : result);
    }
    if (url.pathname === "/oauth/github/config" && request.method === "GET") {
      if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
        return json({ message: "Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET as Worker secrets" }, 503);
      }
      // The app comes back through its own URL scheme; the web through a page
      // on its own origin. Each is a callback URL registered on the GitHub
      // OAuth app, and the web one is offered only where it has been set.
      if (url.searchParams.get("client") === "web") {
        if (!env.GITHUB_WEB_REDIRECT_URI) {
          return json({ message: "GitHub sign-in on the web is not set up on this deployment (GITHUB_WEB_REDIRECT_URI)." }, 503);
        }
        return json({ clientId: env.GITHUB_CLIENT_ID, redirectUri: env.GITHUB_WEB_REDIRECT_URI, scope: env.GITHUB_OAUTH_SCOPE || "repo" });
      }
      return json({
        clientId: env.GITHUB_CLIENT_ID,
        redirectUri: env.GITHUB_REDIRECT_URI || "tiktokforwork://oauth/callback",
        scope: env.GITHUB_OAUTH_SCOPE || "repo",
      });
    }
    // Minted here, spent on the callback. The client puts it on the authorize
    // URL as `state` and refuses a callback that comes back with a different
    // one; we refuse a code that arrives without a nonce we issued.
    if (url.pathname === "/oauth/github/state" && request.method === "GET") {
      const limited = await enforce(env, request, "oauth/state");
      if (limited) return limited;
      return json({ state: await createOAuthState(env.DB) });
    }
    if (url.pathname === "/oauth/github/token" && request.method === "POST") {
      const limited = await enforce(env, request, "oauth/token");
      if (limited) return limited;
      const { code, state, redirectUri } = await request.json().catch(() => ({}));
      // The redirect the code was issued for. GitHub checks it against the
      // authorize step, and we check it against the two we registered, so a
      // caller cannot exchange a code through an address of their own.
      const appRedirect = env.GITHUB_REDIRECT_URI || "tiktokforwork://oauth/callback";
      const allowedRedirects = new Set([appRedirect, env.GITHUB_WEB_REDIRECT_URI].filter(Boolean));
      const redirect = typeof redirectUri === "string" && redirectUri ? redirectUri : appRedirect;
      if (!allowedRedirects.has(redirect)) return json({ message: "That is not a sign-in address this deployment knows." }, 400);
      if (!(await consumeOAuthState(env.DB, state))) {
        return json({ message: "This sign-in has expired. Try again." }, 400);
      }
      const ghRes = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: redirect,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const data = await ghRes.json();
      if (!data.access_token) {
        return json({ message: data.error_description || "token exchange failed" }, 400);
      }
      const userRes = await fetch("https://api.github.com/user", {
        headers: { authorization: `Bearer ${data.access_token}`, "user-agent": "tiktokforwork" },
        signal: AbortSignal.timeout(20_000),
      });
      const ghUser = await userRes.json();
      if (!ghUser?.id) return json({ message: "GitHub did not identify this token" }, 502);
      // The user row used to appear only when someone loaded the org graph,
      // which happens after the socket connects — so the relay could not name
      // the person who had just signed in. Identity is established here, where
      // it is first known.
      // Seeded from the device's language on first sign-in only: upsertUser
      // keeps a stored locale when none is passed, and an explicit choice made
      // through PUT /me is the only thing that changes it after that.
      const existing = await getUserByGithubId(env.DB, ghUser.id);
      await upsertUser(env.DB, {
        githubId: ghUser.id, login: ghUser.login, name: ghUser.name,
        avatarUrl: ghUser.avatar_url, locale: existing ? undefined : localeFromRequest(request),
      });
      const sessionToken = await createSession(env.DB, String(ghUser.id), data.access_token);
      await signedIn(env, request, sessionToken, String(ghUser.id), "github");
      // The GitHub token is not handed back. It carries `repo` scope — every
      // repository this person can reach, code included — and the app does six
      // things with it, all of which now go through /github. A session cannot
      // be replayed against api.github.com; an access token can.
      // The workspaces this account already belongs to, so a returning person
      // lands in one instead of the repository picker.
      const orgs = (await listUserOrgs(env.DB, String(ghUser.id)).catch(() => [])).map((o) => o?.id).filter(Boolean);
      return json({ tokenType: "bearer", sessionToken, login: ghUser.login, orgs });
    }
    if (url.pathname === "/media" && request.method === "POST") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const limited = await enforce(env, request, "media");
      if (limited) return limited;
      // A workspace named is one the caller belongs to; the video is then
      // kept under it. An app that names none gets the bare id, as before.
      const orgId = url.searchParams.get("orgId") || null;
      if (orgId) {
        const { memberGate } = await import("./policy.js");
        const refused = await memberGate(env, session, orgId);
        if (refused) return refused;
      }
      return uploadMedia(request, env, url, { orgId });
    }
    // A card's video, by a signed address for someone who may read the card.
    if (url.pathname === "/media/video" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object" || typeof body.cardId !== "string") return json({ message: "Invalid JSON body." }, 400);
      const who = await caller(env, request, body.orgId);
      if (who.denied) return who.denied;
      const out = await cardVideoUrl(env, { orgId: body.orgId, login: who.user.login, cardId: body.cardId });
      return out ? json(out) : json({ message: "No such video." }, 404);
    }
    // New addresses for files whose addresses ran out (mediaToken.js).
    if (url.pathname === "/media/urls" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ message: "Invalid JSON body." }, 400);
      const who = await caller(env, request, body.orgId);
      if (who.denied) return who.denied;
      return json({ files: await freshFileUrls(env, { orgId: body.orgId, login: who.user.login, ids: body.ids }) });
    }
    const mediaMatch = url.pathname.match(/^\/media\/([^/]+)$/);
    if (mediaMatch && (request.method === "GET" || request.method === "HEAD")) {
      return serveMedia(mediaMatch[1], env, request, url);
    }
    // The businesses an organization runs. Read by the feed for its filter
    // chips and by the router for its enum; written when someone names a new
    // one — from here, or by tagging a card with a name nobody has typed
    // before. `orgId` is a query or body field rather than a path segment
    // because a personal org id is not "owner/repo".
    // The room is told only the public channels, and whether there are
    // private ones — a member of one asks again for their own list. With a
    // guest in the workspace not even those: a guest reads only the public
    // channels they were let into, so everyone asks for their own list.
    const tellRoom = async (orgId) => {
      const guests = await hasGuests(env.DB, orgId);
      return announceEvents(env, orgId, [customEvent("businesses", {
        businesses: guests ? [] : await listBusinesses(env.DB, orgId),
        partial: guests || await hasPrivateBusinesses(env.DB, orgId),
      })]);
    };
    const viewerLogin = async () => {
      const s = await getSession(env.DB, request.headers.get("x-session-token"));
      return s ? (await getUserByGithubId(env.DB, s.github_id))?.login || null : null;
    };
    if (url.pathname === "/businesses" && request.method === "GET") {
      const orgId = url.searchParams.get("orgId");
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      return json({ businesses: await listBusinesses(env.DB, orgId, { viewer: await viewerLogin() }) });
    }
    if (url.pathname === "/businesses" && request.method === "POST") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = await request.json().catch(() => ({}));
      if (!body.orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, body.orgId);
      if (denied) return denied;
      if (!businessSlug(body.name)) return json({ message: "A business needs a name." }, 400);
      const me = await getUserByGithubId(env.DB, session.github_id);
      if (await isGuest(env.DB, body.orgId, session.github_id)) return json({ message: "A guest cannot create channels." }, 403);
      if (body.private === true) {
        // A private channel is made, never found: a name already taken —
        // public or private, seen or not — is somebody else's channel.
        const members = await listMembers(env.DB, body.orgId, session.github_id);
        const refs = Array.isArray(body.members) ? body.members.map(String) : [];
        if(refs.some(ref=>!members.some(member=>member.ref===ref)))return json({message:"Selected members changed. Reload and choose the members again."},409);
        const chosen=members.filter(m=>m.userId===String(session.github_id) || refs.includes(m.ref));
        const created=await createPrivateBusiness(env.DB,body.orgId,{name:body.name,actorId:session.github_id,actorLogin:me?.login,members:chosen});
        if (!created) return json({message:"That channel name is unavailable or workspace membership changed. Choose another name or reload and choose the members again."},409);
        const {business,logins}=created;
        await tellMembers(env, body.orgId, logins);
        await tellRoom(body.orgId);
        await audit(env, request, { orgId: body.orgId, action: "channel.created", actor: person(me), entity: { type: "channel", id: business.slug, name: `#${business.name}` }, details: { private: true } });
        return json({ business: { ...business, private: true }, businesses: await listBusinesses(env.DB, body.orgId, { viewer: me.login }) });
      }
      const existed = await env.DB.prepare("SELECT 1 FROM businesses WHERE org_id = ?1 AND slug = ?2").bind(body.orgId, businessSlug(body.name)).first();
      const business = await upsertBusiness(env.DB, body.orgId, { name: body.name, createdBy: String(session.github_id) });
        if (!business) return json({message:"A channel by that name already exists."},409);
      if (!existed && business) await audit(env, request, { orgId: body.orgId, action: "channel.created", actor: person(me), entity: { type: "channel", id: business.slug, name: `#${business.name}` } });
      // Everyone with the workspace open sees the new channel now.
      await tellRoom(body.orgId);
      return json({ business, businesses: await listBusinesses(env.DB, body.orgId, { viewer: me?.login || null }) });
    }
    // A channel's new name. Any member: a channel is the team's, like a
    // card is.
    if (url.pathname === "/businesses" && request.method === "PUT") {
      const body = await request.json().catch(() => ({}));
      if (!body.orgId || !body.slug) return json({ message: "orgId and slug are required" }, 400);
      const denied = await requireMember(env, request, body.orgId);
      if (denied) return denied;
      const who = await viewerLogin();
      // A private channel is its members' to rename; to anybody else it is
      // not there.
      if (!(await canTouchChannel(env.DB, body.orgId, String(body.slug), who))) return json({ message: "A channel needs a name, and this one must exist." }, 400);
      const before = await env.DB.prepare("SELECT name FROM businesses WHERE org_id = ?1 AND slug = ?2").bind(body.orgId, String(body.slug)).first();
      if (typeof body.name !== 'string' || !body.name.trim()) return json({message:"A channel needs a name, and this one must exist."},400);
      const renamingSession = await getSession(env.DB, request.headers.get("x-session-token"));
      const change = await archiveManagedRoom(env.DB, body.orgId, `b:${String(body.slug)}`, {actorId:renamingSession.github_id,name:body.name.trim().slice(0,120),version:body.version});
      if (change.error) return json({message:change.error},change.status);
      const renamed = change.managed ? {slug:String(body.slug),name:body.name.trim().slice(0,120)} : await renameBusiness(env.DB, body.orgId, String(body.slug), body.name);
      if (!renamed) return json({ message: "A channel needs a name, and this one must exist." }, 400);
      if (before?.name !== renamed.name) {
        const session = await getSession(env.DB, request.headers.get("x-session-token"));
        const me = await getUserByGithubId(env.DB, session.github_id);
        await audit(env, request, { orgId: body.orgId, action: "channel.renamed", actor: person(me), entity: { type: "channel", id: renamed.slug, name: `#${renamed.name}` }, details: { from: before?.name || null } });
      }
      await tellRoom(body.orgId);
      return json({ business: renamed, businesses: await listBusinesses(env.DB, body.orgId, { viewer: who }) });
    }
    // Channels nobody talks in: no message from a person, no canvas, no
    // bookmark — most of them made when cards were filed under names the
    // AI made up, before it only chose among the team's own channels. The
    // candidates to tidy away, with how many cards each holds.
    if (url.pathname === "/businesses/unused" && request.method === "GET") {
      const orgId = url.searchParams.get("orgId");
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      // Check the current role and room privacy in the same snapshot as activity.
      // A failed read offers no candidates. A single room skips the grouping sort.
      // The unary + preserves bound-parameter equality for numeric JSON values.
      const preview = await env.DB.prepare(
        `WITH viewer AS MATERIALIZED (
           SELECT role FROM memberships WHERE org_id = ?1 AND user_github_id = ?2
         ), unused AS MATERIALIZED (
           SELECT b.slug, b.name, b.created_at
           FROM businesses b
           WHERE b.org_id = ?1 AND b.private = 0 AND b.archived_at IS NULL
             AND EXISTS (SELECT 1 FROM viewer WHERE LOWER(TRIM(role)) <> 'guest')
             AND NOT EXISTS (SELECT 1 FROM channel_messages WHERE org_id = ?1 AND channel = 'b:' || b.slug AND kind = 'message' AND deleted_at IS NULL)
             AND NOT EXISTS (SELECT 1 FROM channel_canvases WHERE org_id = ?1 AND channel = 'b:' || b.slug)
             AND NOT EXISTS (SELECT 1 FROM channel_bookmarks WHERE org_id = ?1 AND channel = 'b:' || b.slug)
         ), card_counts AS (
           SELECT json_extract(data, '$.business') AS slug, COUNT(*) AS cards
           FROM cards
           WHERE org_id = ?1 AND EXISTS (SELECT 1 FROM unused LIMIT 1 OFFSET 1)
             AND json_extract(data, '$.business') IN (SELECT +slug FROM unused)
           GROUP BY json_extract(data, '$.business')
         )
         SELECT viewer.role, unused.slug, unused.name, unused.created_at AS createdAt,
                CASE WHEN (SELECT COUNT(*) FROM unused) = 1 THEN (
                  SELECT COUNT(*) FROM cards WHERE org_id = ?1 AND json_extract(data, '$.business') = +unused.slug
                ) ELSE COALESCE(card_counts.cards, 0) END AS cards
         FROM viewer LEFT JOIN unused ON TRUE LEFT JOIN card_counts ON card_counts.slug = unused.slug
         ORDER BY unused.created_at, unused.slug`
      ).bind(orgId, String(session.github_id)).all().catch(() => null);
      if (!preview?.results) return json({ channels: [] });
      const [viewer] = preview.results;
      if (!viewer) return json({ message: "not a member of this org" }, 403);
      if (viewer.role.trim().toLowerCase() === "guest") return json({ message: "A guest sees only the decisions they are on." }, 403);
      return json({ channels: preview.results.filter((row) => row.slug !== null).map(({ slug, name, createdAt, cards }) => ({ slug, name, createdAt, cards })) });
    }
    // Archive channels: out of every list, their cards and history kept.
    // Anyone but a guest, as deleting one is.
    if (url.pathname === "/businesses/archive" && request.method === "POST") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = await request.json().catch(() => ({}));
      if (!body.orgId || !Array.isArray(body.slugs)) return json({ message: "orgId and slugs are required" }, 400);
      const denied = await requireMember(env, request, body.orgId);
      if (denied) return denied;
      if (await isGuest(env.DB, body.orgId, session.github_id)) return json({ message: "A guest cannot archive channels." }, 403);
      const who = await viewerLogin();
      const me = await getUserByGithubId(env.DB, session.github_id);
      const now = new Date().toISOString();
      let archived = 0;
      for (const slug of body.slugs.map(String).slice(0, 100)) {
        const row = await env.DB.prepare("SELECT name FROM businesses WHERE org_id = ?1 AND slug = ?2 AND archived_at IS NULL").bind(body.orgId, slug).first();
        if (!row) continue;
        const change = await archiveManagedRoom(env.DB, body.orgId, `b:${slug}`, {actorId:session.github_id, archived:true});
        if (change.error) return json({message:change.error},change.status);
        if (!change.managed) {
          if (!(await canTouchChannel(env.DB, body.orgId, slug, who))) continue;
          const updated = await env.DB.prepare("UPDATE businesses SET archived_at = ?3 WHERE org_id = ?1 AND slug = ?2 AND NOT EXISTS(SELECT 1 FROM hx_room_access WHERE org_id=?1 AND channel='b:'||?2)").bind(body.orgId, slug, now).run();
          if (!updated.meta?.changes) return json({message:"Room roles changed. Reload before saving."},409);
        }
        await audit(env, request, { orgId: body.orgId, action: "channel.archived", actor: person(me), entity: { type: "channel", id: slug, name: `#${row.name}` } });
        archived += 1;
      }
      if (archived) await tellRoom(body.orgId);
      return json({ archived, businesses: await listBusinesses(env.DB, body.orgId, { viewer: who }) });
    }
    // The archived channels you may see — a private one only to its members —
    // newest first, so one archived by mistake can be brought back.
    if (url.pathname === "/businesses/archived" && request.method === "GET") {
      const orgId = url.searchParams.get("orgId");
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const who = await viewerLogin();
      const { results } = await env.DB.prepare(
        "SELECT slug, name, COALESCE(private, 0) AS private, archived_at FROM businesses WHERE org_id = ?1 AND archived_at IS NOT NULL ORDER BY archived_at DESC LIMIT 200"
      ).bind(orgId).all();
      const channels = [];
      for (const r of results || []) {
        if (r.private && !(await canTouchChannel(env.DB, orgId, r.slug, who))) continue;
        channels.push({ slug: r.slug, name: r.name, private: Boolean(r.private), archivedAt: r.archived_at });
      }
      return json({ channels });
    }
    // Bring an archived channel back, with everything it held. Whoever may
    // archive one may restore it.
    if (url.pathname === "/businesses/unarchive" && request.method === "POST") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = await request.json().catch(() => ({}));
      if (!body.orgId || !body.slug) return json({ message: "orgId and slug are required" }, 400);
      const denied = await requireMember(env, request, body.orgId);
      if (denied) return denied;
      if (await isGuest(env.DB, body.orgId, session.github_id)) return json({ message: "A guest cannot restore channels." }, 403);
      const who = await viewerLogin();
      const slug = String(body.slug);
      const row = await env.DB.prepare("SELECT name FROM businesses WHERE org_id = ?1 AND slug = ?2 AND archived_at IS NOT NULL").bind(body.orgId, slug).first();
      if (!row) return json({ message: "That channel is not archived." }, 404);
      const change = await archiveManagedRoom(env.DB, body.orgId, `b:${slug}`, {actorId:session.github_id, archived:false});
      if (change.error) return json({message:change.error},change.status);
      if (!change.managed) {
        if (!(await canTouchChannel(env.DB, body.orgId, slug, who))) return json({ message: "That channel is not archived." }, 404);
        const updated = await env.DB.prepare("UPDATE businesses SET archived_at = NULL WHERE org_id = ?1 AND slug = ?2 AND NOT EXISTS(SELECT 1 FROM hx_room_access WHERE org_id=?1 AND channel='b:'||?2)").bind(body.orgId, slug).run();
        if (!updated.meta?.changes) return json({message:"Room roles changed. Reload before saving."},409);
      }
      const me = await getUserByGithubId(env.DB, session.github_id);
      await audit(env, request, { orgId: body.orgId, action: "channel.unarchived", actor: person(me), entity: { type: "channel", id: slug, name: `#${row.name}` } });
      await tellRoom(body.orgId);
      return json({ restored: true, businesses: await listBusinesses(env.DB, body.orgId, { viewer: who }) });
    }
    if (url.pathname === "/businesses" && request.method === "DELETE") {
      const body = await request.json().catch(() => ({}));
      if (!body.orgId || !body.slug) return json({ message: "orgId and slug are required" }, 400);
      const denied = await requireMember(env, request, body.orgId);
      if (denied) return denied;
      const who = await viewerLogin();
      const managed = (await roomRoleState(env.DB, body.orgId, `b:${String(body.slug)}`, {includeArchived:true}))?.managed;
      if (!managed && !(await canTouchChannel(env.DB, body.orgId, String(body.slug), who))) return json({ businesses: await listBusinesses(env.DB, body.orgId, { viewer: who }), unfiled: 0 });
      const gone = await env.DB.prepare("SELECT name,private,created_at FROM businesses WHERE org_id = ?1 AND slug = ?2").bind(body.orgId, String(body.slug)).first();
      let wasPrivate = Boolean(gone?.private);
      let insiders = wasPrivate ? await membersOf(env.DB, body.orgId, `b:${body.slug}`) : [];
      // Public Simple channels retain their unfile behavior. A private room
      // keeps a closed tombstone and its cards, including in Simple mode.
      const deletingSession = await getSession(env.DB, request.headers.get("x-session-token"));
      const deletion = await deleteManagedRoom(env.DB, body.orgId, `b:${String(body.slug)}`, {actorId:deletingSession.github_id,version:body.version});
      if (deletion.error) return json({message:deletion.error}, deletion.status);
      if(deletion.managed){wasPrivate=deletion.wasPrivate;insiders=wasPrivate?deletion.formerMembers:[];}
      let unfiled=[];
      if (!deletion.managed) {
        const removed=await removeBusiness(env.DB, body.orgId, body.slug,{actorId:deletingSession.github_id,createdAt:gone?.created_at,wasPrivate});
        if (!removed) return json({message:"Room roles changed. Reload before deleting."},409);
        unfiled=removed.unfiled;
        if(wasPrivate)insiders=removed.formerMembers;
      }
      // Deleted managed rooms and private legacy rooms retain tombstones.
      // A managed public Jam can include people without membership rows, so
      // evict everyone before later audit/list refreshes can fail. A legacy
      // public slug can be recreated immediately and must not evict its Jam.
      if(deletion.managed || wasPrivate)await evictRoomJam(env,body.orgId,`b:${body.slug}`);
      if (gone) {
        const session = await getSession(env.DB, request.headers.get("x-session-token"));
        const me = await getUserByGithubId(env.DB, session.github_id);
        await audit(env, request, { orgId: body.orgId, action: "channel.deleted", actor: person(me), entity: { type: "channel", id: String(body.slug), name: `#${gone.name}` }, details: { private: wasPrivate, unfiled: unfiled.length } });
      }
      await tellRoom(body.orgId);
      if (wasPrivate) {
        await tellMembers(env, body.orgId, insiders);
      }
      if (unfiled.length) await announceCards(env, body.orgId, unfiled, { isNew: false });
      return json({ businesses: await listBusinesses(env.DB, body.orgId, { viewer: who }), unfiled: unfiled.length });
    }

    // The record: every decision, per business, as it stands right now.
    // JSON for the client, Markdown (?format=md) for pasting anywhere else.
    if (url.pathname === "/record" && request.method === "GET") {
      const orgId = url.searchParams.get("orgId");
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const me = await getUserByGithubId(env.DB, session.github_id);
      const locale = normalizeLocale(url.searchParams.get("locale")) || me?.locale || "en";
      // ?channel=b:slug: that channel only, with its context written out.
      const wanted = String(url.searchParams.get("channel") || "");
      const channel = /^b:[^\s]+$/.test(wanted) ? wanted.slice(2) : null;
      const record = await buildRecord(env.DB, orgId, { locale, viewer: me?.login || null, channel });
      let context = null;
      if (channel && record.businesses.length) {
        const { channelContext } = await import("./channelContext.js");
        context = await channelContext(env, { orgId, key: `b:${channel}`, locale, viewer: me?.login || null, githubId: session.github_id, refresh: url.searchParams.get("refresh") === "1" })
          .catch((err) => { console.error("channel context failed", err?.message || err); return null; });
      }
      if (channel && !record.businesses.length) return json({ message: "No such channel." }, 404);
      if (url.searchParams.get("format") === "md") {
        return new Response(recordToMarkdown(record, locale, { context: context?.markdown || null }), {
          headers: { "content-type": "text/markdown; charset=utf-8", "access-control-allow-origin": "*" },
        });
      }
      return json(context ? { ...record, context: context.markdown, contextAt: context.generatedAt, contextNote: context.noModel ? "noModel" : context.quota ? "quota" : null } : record);
    }

    // What this account can spend, and what there is to buy. Read by the
    // plan screen; also what tells the feed how many free routes are left.
    if (url.pathname === "/billing/redeem" && request.method === "POST") {
      const headers = { "cache-control": "no-store" };
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "Please sign in." }, 401, headers);
      const retryAfter = await limitRedemption(env, request, session.github_id);
      if (retryAfter) return json({ message: "Too many attempts. Try again shortly." }, 429,
        { ...headers, "retry-after": String(retryAfter) });
      if (!complimentaryAvailable(env)) return json({ message: "Code redemption is unavailable right now." }, 503, headers);
      const code = await readRedemptionCode(request);
      if (!(await redeemComplimentaryAccess(env, session.github_id, code))) {
        return json({ message: "This code is not valid." }, 400, headers);
      }
      const status = await billingStatus(env, session.github_id);
      if (status.complimentarySyncPending) {
        return json({ ...status, message: "Free access is saved. iOS activation is pending; refresh your plan to retry." }, 503, headers);
      }
      return json(status, 200, headers);
    }

    if (url.pathname === "/billing/status" && request.method === "GET") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const orgId = url.searchParams.get("orgId") || "";
      if (orgId && !(await isMember(env.DB, orgId, session.github_id))) return json({ message: "not a member of this org" }, 403);
      if (orgId) { const held = await policyDenial(env, session, orgId); if (held) return json(held.body, held.status); }
      return json(await billingStatus(env, session.github_id, orgId || undefined), 200, { "cache-control": "no-store" });
    }

    // Who am I, and how do I want to be told. The locale here is the language
    // every notification to this person is written in, whichever channel
    // carries it — set explicitly by the app's language toggle or the browser,
    // seeded from Accept-Language on the first sign-in.
    if (url.pathname === "/me" && request.method === "GET") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (!user) return json({ message: "unknown user" }, 409);
      const lang = await loadCopy(env, user.locale || "en");
      return json({
        login: user.login,
        userId: user.github_id,
        orgId: await primaryOrgId(env.DB, session.github_id),
        name: user.name,
        handle: user.handle || null,
        avatarUrl: user.avatar_url || null,
        locale: user.locale || "en",
        email: user.email || null,
        ...(await emailCapability(env, user)),
        aliases: parseAliases(user.aliases),
        notifyEmail: Number(user.notify_email ?? 1) !== 0,
        pushWhileActive: Boolean(user.push_while_active),
        translateMessages: Number(user.translate_messages ?? 1) !== 0,
        ...quietFields(user),
        supportedLocales: SUPPORTED_LOCALES,
        // The words of the notification a browser tab shows by itself, in
        // this person's language — which the page's own tables may not have.
        notificationCopy: {
          locale: lang,
          newDecision: t(lang, "tabNewDecision"),
          from: t(lang, "tabFrom", { name: "{name}" }),
        },
        // What the router will assume you decide, and what you may change it
        // to. This is the description, not the standing: an admin who says
        // they are a designer is still an admin.
        role: url.searchParams.get("orgId")
          ? await ownTitle(env.DB, url.searchParams.get("orgId"), session.github_id)
          : null,
        assignableRoles: SELF_ASSIGNABLE_ROLES,
        // Where this person works. Without it a client that has lost its
        // stored orgId — a second browser, a cleared cache, a sign-in on a
        // borrowed laptop — had nothing to ask and fell back to a placeholder
        // nobody is a member of, so the relay refused the socket and the feed
        // never arrived.
        orgs: await (async () => {
          const orgs = await listUserOrgs(env.DB, session.github_id);
          const icons = await iconsFor(env.DB, orgs.map((o) => o.id));
          return orgs.map((o) => ({ ...o, icon: iconUrl(url.origin, icons[o.id]) }));
        })(),
      });
    }
    // How this person works, as the router should know it — stored per
    // person, per workspace, on the server. The same row the app's relay
    // writes (`context_updated`), so a phone and a browser see one answer.
    // Nothing here crosses a workspace: the row is read by (org, login) and
    // only for an org the caller belongs to.
    if (url.pathname === "/me/context" && (request.method === "GET" || request.method === "PUT")) {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = request.method === "PUT" ? await request.json().catch(() => null) : null;
      if (request.method === "PUT" && (!body || typeof body !== "object")) {
        return json({ message: "Invalid JSON body." }, 400);
      }
      const orgId = request.method === "GET" ? url.searchParams.get("orgId") : body.orgId;
      if (!orgId || typeof orgId !== "string" || !orgId.trim()) return json({ message: "orgId is required" }, 400);
      if (!(await isMember(env.DB, orgId, session.github_id))) {
        return json({ message: "not a member of this org" }, 403);
      }
      { const held = await policyDenial(env, session, orgId); if (held) return json(held.body, held.status); }
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (!user) return json({ message: "unknown user" }, 409);
      if (request.method === "PUT") {
        if (typeof body.text !== "string") return json({ message: "text must be a string" }, 400);
        if (body.text.length > MAX_INSTRUCTION_CHARS) return json({ message: "That context is too long." }, 400);
        const existing = await loadContexts(env.DB, orgId);
        const isNew = !(user.login in existing);
        const context = { ...(existing[user.login] || {}), text: body.text };
        await saveContext(env.DB, orgId, user.login, context);
        // Tell this person's own open sockets, as the relay does: "How I
        // work" is theirs, never the workspace's.
        await announceTo(env, orgId, contextEvents(user.login, context, { isNew }).map((event) => ({ to: user.login, event })));
        return json({ orgId, text: body.text });
      }
      const contexts = await loadContexts(env.DB, orgId);
      const mine = contexts[user.login];
      // `saved`: whether any text was ever kept, an empty one included. An
      // empty one was cleared on purpose, on some device; a browser's older
      // copy must not be sent up over it as if it had never been saved.
      return json({ orgId, text: typeof mine?.text === "string" ? mine.text : "", saved: typeof mine?.text === "string" });
    }
    if (url.pathname === "/me" && request.method === "PUT") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = await request.json().catch(() => ({}));
      if (body.locale !== undefined) {
        if (!normalizeLocale(body.locale)) return json({ message: "locale must be a language tag like en or ja-JP" }, 400);
        await setUserLocale(env.DB, session.github_id, body.locale);
      }
      if (body.notifyEmail !== undefined) {
        await setUserNotifyEmail(env.DB, session.github_id, Boolean(body.notifyEmail));
      }
      // "Pause notifications": minutes from now, a time, or null to resume.
      if (body.pauseMinutes !== undefined || body.pausedUntil !== undefined) {
        const until = pauseUntil(body.pauseMinutes !== undefined ? Number(body.pauseMinutes) || null : body.pausedUntil);
        await env.DB.prepare("UPDATE users SET notify_paused_until = ?2 WHERE github_id = ?1").bind(String(session.github_id), until).run();
      }
      // The hours notifications may come.
      if (body.notifySchedule !== undefined) {
        await env.DB.prepare("UPDATE users SET notify_schedule = ?2 WHERE github_id = ?1").bind(String(session.github_id), JSON.stringify(cleanSchedule(body.notifySchedule))).run();
      }
      // Words that notify you wherever they are said.
      if (body.notifyKeywords !== undefined) {
        await env.DB.prepare("UPDATE users SET notify_keywords = ?2 WHERE github_id = ?1").bind(String(session.github_id), JSON.stringify(cleanKeywords(body.notifyKeywords))).run();
      }
      // Push the phone even while at the app on another device.
      if (body.pushWhileActive !== undefined) {
        await env.DB.prepare("UPDATE users SET push_while_active = ?2 WHERE github_id = ?1").bind(String(session.github_id), body.pushWhileActive ? 1 : 0).run();
      }
      // Messages in another language, shown in yours. On by default.
      if (body.translateMessages !== undefined) {
        await env.DB.prepare("UPDATE users SET translate_messages = ?2 WHERE github_id = ?1").bind(String(session.github_id), body.translateMessages ? 1 : 0).run();
      }
      // What you are called, and the username @ finds you by.
      if (body.name !== undefined) {
        const name = cleanName(body.name);
        if (!name) return json({ message: `A name is 1 to ${MAX_NAME_CHARS} characters.` }, 400);
        await setUserName(env.DB, session.github_id, name);
      }
      if (body.handle !== undefined) {
        const checked = checkHandle(body.handle);
        if (checked.error) return json({ message: checked.error, field: "handle" }, 400);
        const taken = await setUserHandle(env.DB, session.github_id, checked.handle);
        if (taken.error) return json({ message: taken.error, field: "handle" }, 409);
      }
      if (body.aliases !== undefined) {
        const aliases = normalizeAliases(body.aliases);
        if (!aliases) return json({ message: "aliases must be a list of names" }, 400);
        await setUserAliases(env.DB, session.github_id, aliases);
      }
      // Where email falls back to. A GitHub account has none unless it says
      // so here; an email account's address is its login and cannot change.
      const current = body.email !== undefined ? await getUserByGithubId(env.DB, session.github_id) : null;
      const unchanged = typeof body.email === "string" && body.email.trim().toLowerCase() === String(current?.email || "");
      if (body.email !== undefined && !unchanged) {
        // Whether a workspace requires its SSO of someone is read from their
        // address. An address one of their workspaces holds to SSO stays put:
        // moving it elsewhere and signing in with a code there was a way
        // round the requirement, and past the company switching them off.
        if (await ssoHoldsEmail(env, session.github_id)) {
          return json({ message: "Your company manages this address through its single sign-on." }, 403);
        }
        const result = await setUserEmail(env.DB, session.github_id, body.email);
        if (result.error) return json({ message: result.error }, 400);
      }
      // What you do, as the router understands it. Scoped to one org because
      // that is where it lives, and it changes no standing — see setOwnTitle.
      let role;
      if (body.role !== undefined) {
        if (!body.orgId) return json({ message: "orgId is required to set a role" }, 400);
        const { memberGate } = await import("./policy.js");
        const refused = await memberGate(env, session, body.orgId);
        if (refused) return refused;
        const result = await setOwnTitle(env.DB, body.orgId, session.github_id, body.role);
        if (result.error) return json({ message: result.error }, 400);
        role = result.role;
      }
      const user = await getUserByGithubId(env.DB, session.github_id);
      return json({
        ok: true,
        locale: user?.locale || "en",
        email: user?.email || null,
        notifyEmail: Number(user?.notify_email ?? 1) !== 0,
        pushWhileActive: Boolean(user?.push_while_active),
        ...quietFields(user),
        aliases: parseAliases(user?.aliases),
        name: user?.name || null,
        handle: user?.handle || null,
        ...(role ? { role } : {}),
      });
    }

    // Web Push. The public key is what a browser subscribes with; the
    // subscription it gets back is posted here, bound to the person on the
    // session — never to a login the browser claims.
    if (url.pathname === "/push/vapid" && request.method === "GET") {
      if (!isWebPushConfigured(env)) return json({ message: "Web push is not configured on this deployment." }, 503);
      return json({ publicKey: env.VAPID_PUBLIC_KEY });
    }
    if (url.pathname === "/push/subscriptions" && request.method === "POST") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = await request.json().catch(() => ({}));
      const subscription = parseSubscription(body);
      if (!subscription) return json({ message: "A push subscription with endpoint and keys is required." }, 400);
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (!user?.login) return json({ message: "unknown user" }, 409);
      await registerSubscription(env.DB, {
        ...subscription,
        githubId: session.github_id,
        login: user.login,
        userAgent: (request.headers.get("user-agent") || "").slice(0, 200),
      });
      return json({ ok: true });
    }
    if (url.pathname === "/push/subscriptions" && request.method === "DELETE") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = await request.json().catch(() => ({}));
      // Yours, not anyone's. The endpoint is high-entropy, but the query was
      // keyed on it alone, so a signed-in account that learned another's could
      // unsubscribe them.
      if (typeof body.endpoint === "string") await removeSubscription(env.DB, body.endpoint, session.github_id);
      return json({ ok: true });
    }
    // Registered after the user grants permission, and re-registered on every
    // launch — APNs and FCM both reissue tokens, and a stale one is a silent
    // no-op. `platform` says which service the token is for: "ios" (APNs, and
    // what an older iPhone app means by saying nothing) or "android" (FCM).
    if (url.pathname === "/devices" && request.method === "POST") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = await request.json().catch(() => ({}));
      if (!body.deviceToken) return json({ message: "deviceToken is required" }, 400);
      const platform = body.platform === undefined || body.platform === null ? "ios" : body.platform;
      if (platform !== "ios" && platform !== "android") {
        return json({ message: "platform is ios or android." }, 400);
      }
      // Shape-checked here rather than trusted: an iPhone's token ends up in
      // the path of a request to Apple, signed with our provider token, and an
      // Android one in a message sent as our Firebase project.
      if (platform === "ios" && !isDeviceToken(body.deviceToken)) {
        return json({ message: "That is not an APNs device token." }, 400);
      }
      if (platform === "android" && !isFcmToken(body.deviceToken)) {
        return json({ message: "That is not an FCM registration token." }, 400);
      }
      // Which app the token is for, and from which APNs environment: the
      // Expo build is a different bundle id from the App Store app, and a
      // development build's token only works against the sandbox. Only apps
      // this deployment sends for; an iPhone that names no app keeps the
      // deployment's topic, and goes through the gateway it says its token
      // is from (apns.js targetFor).
      const { allowedAppIds } = await import("./apns.js");
      const appId = typeof body.appId === "string" && body.appId ? body.appId : null;
      if (appId && platform === "ios" && !allowedAppIds(env).includes(appId)) {
        return json({ message: "That app is not one this server sends to." }, 400);
      }
      if (body.environment !== undefined && body.environment !== null && !["production", "sandbox"].includes(body.environment)) {
        return json({ message: "environment is production or sandbox." }, 400);
      }
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (!user?.login) return json({ message: "unknown user" }, 409);
      await registerDevice(env.DB, {
        deviceToken: body.deviceToken,
        githubId: session.github_id,
        login: user.login,
        environment: body.environment,
        platform,
        appId: platform === "ios" ? appId : null,
      });
      return json({ ok: true });
    }
    if (url.pathname === "/devices" && request.method === "DELETE") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = await request.json().catch(() => ({}));
      if (typeof body.deviceToken === "string") await removeDevice(env.DB, body.deviceToken, session.github_id);
      return json({ ok: true });
    }
    // Everything we hold about the caller, as a download. Deletion without
    // export is half of what a person is owed — GDPR/APPI portability is the
    // other half.
    if (url.pathname === "/account/export" && request.method === "GET") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const user = await getUserByGithubId(env.DB, session.github_id);
      const data = await exportAccount(env.DB, session.github_id, user?.login || null);
      // What was said in a workspace whose rules refuse this request — from
      // outside its networks, or without its SSO — stays in the workspace;
      // the export says which were left out and why.
      const { policyDenial } = await import("./policy.js");
      const withheld = [];
      for (const m of data.memberships || []) {
        const held = await policyDenial(env, session, m.org_id);
        if (held) withheld.push({ orgId: m.org_id, code: held.body?.code || "session-policy" });
      }
      // A workspace this person has left keeps what was said in it, and what
      // happened to their cards after they went: only the workspaces they are
      // in now are exported.
      const current = new Set((data.memberships || []).map((m) => m.org_id));
      const former = new Set();
      for (const rows of Object.values(data)) {
        if (!Array.isArray(rows)) continue;
        for (const r of rows) if (r && typeof r === "object" && r.org_id != null && !current.has(r.org_id)) former.add(r.org_id);
      }
      for (const orgId of former) withheld.push({ orgId, code: "not-a-member" });
      if (withheld.length) {
        const out = new Set(withheld.map((w) => w.orgId));
        for (const [key, rows] of Object.entries(data)) {
          if (Array.isArray(rows)) data[key] = rows.filter((r) => !r || typeof r !== "object" || !out.has(r.org_id));
        }
        data.withheld = withheld;
      }
      if (!(await auditEverywhere(env, request, session.github_id, { action: "data.account_exported", actor: person(user) }))) {
        return json({ message: "The audit log could not be written, so nothing was exported. Try again shortly.", code: "audit-unavailable" }, 503);
      }
      return new Response(JSON.stringify(data, null, 2), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-disposition": `attachment; filename="honmaru-export-${new Date().toISOString().slice(0, 10)}.json"`,
        },
      });
    }
    if (url.pathname === "/account" && request.method === "DELETE") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const user = await getUserByGithubId(env.DB, session.github_id);
      // Nobody walks away from a workspace other people are still in and that
      // nobody else holds: it could never be run again.
      const holding = await soleOwnerships(env.DB, session.github_id);
      if (holding.length) {
        return json({
          message: "You are the only owner of a workspace other people are in. Make someone else an owner of it first.",
          code: "last-owner",
          workspaces: holding.map((w) => ({ id: w.orgId, name: w.name })),
        }, 409, { "cache-control": "no-store" });
      }
      // Where they were, before the rows saying so are deleted. A socket is
      // authorized once, at join, so a deleted account's open connection would
      // otherwise go on receiving its old team's cards.
      const wasIn = await listUserOrgs(env.DB, session.github_id);
      if (!(await prepareComplimentaryDeletion(env, session.github_id))) {
        return json({ message: "Account deletion could not finish. Please try again shortly." }, 503,
          { "cache-control": "no-store" });
      }
      // Finish workspace storage cleanup while membership and login still
      // exist, so a failed RPC can be retried without orphaning personal data.
      if (env.WORKSPACE && user?.login) {
        try {
          for (const org of wasIn) {
            await env.WORKSPACE.get(env.WORKSPACE.idFromName(org.id)).forgetAccount({ login: user.login });
          }
        } catch {
          return json({ message: "Account deletion could not finish. Please try again shortly." }, 503,
            { "cache-control": "no-store" });
        }
      }
      // Their app connections, here and at Smithery, before the rows that
      // say whose they were are gone.
      await forgetAppConnections(env, { githubId: session.github_id }).catch((err) => console.error("app connections not ended", err?.message || err));
      // Their Sign in with Apple authorization for the app, which Apple asks
      // to end with the account (src/apple.js). Apple saying no, or not
      // answering, is logged and does not keep the account alive.
      await import("./apple.js")
        .then(({ revokeAppleTokens }) => revokeAppleTokens(env, session.github_id))
        .catch((err) => console.error("apple tokens not revoked", err?.message || err));
      await deleteAccount(env.DB, session.github_id, user?.login || null);
      // Their entries in every audit log become unreadable: the rows stay and
      // still verify, and who they were goes with the key.
      const shredded = await shredPerson(env, user?.login || null).catch((err) => {
        console.error("audit shred failed", err?.message || err);
        return [];
      });
      for (const s of shredded) {
        await audit(env, null, { orgId: s.orgId, action: "audit.principal_shredded", actor: { type: "system" }, details: { principal: s.principal } });
      }
      for (const org of wasIn) await evictMember(env, org.id, user?.login || null);
      return json({ ok: true });
    }
    const orgGraphMatch = url.pathname.match(/^\/orgs\/([^/]+)\/([^/]+)\/graph$/);
    if (orgGraphMatch && request.method === "GET") {
      const [, owner, repo] = orgGraphMatch;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const orgId = `${owner}/${repo}`;
      // An email account has no GitHub token, so this call would return a 401
      // and we would hand back GitHub's wording for a problem that is ours to
      // explain. The limitation is real — a repo-backed org's membership comes
      // from GitHub — so say that, at the point where we still know why.
      if (!isGitHubSession(session)) {
        return json({
          message: "This organization's members come from a GitHub repository. Sign in with GitHub to view them.",
        }, 400);
      }
      let collaborators;
      try {
        collaborators = await fetchCollaborators(session.github_access_token, owner, repo);
      } catch (err) {
        return json({ message: err.message }, 502);
      }
      const graph = buildOrgGraph(collaborators, { owner, repo });
      // With GitHub's door closed by an owner, the list only updates the
      // members already in; it brings nobody new.
      const { governanceOf, githubAutoJoin } = await import("./governance.js");
      const opens = githubAutoJoin(await governanceOf(env.DB, orgId));
      for (const c of collaborators) {
        if (!opens && !(await isMember(env.DB, orgId, c.id))) continue;
        // No locale: the graph knows who is on the team, not what they read.
        await upsertUser(env.DB, { githubId: c.id, login: c.login, name: c.login, avatarUrl: c.avatar_url });
        await upsertMembership(env.DB, orgId, c.id, roleName(c.permissions));
        await upsertAgent(env.DB, orgId, c.id, `${c.login}'s AI`);
      }
      // GitHub has just told us who the collaborators are. Anyone in the table
      // who is not on that list is not one any more — and until this line, that
      // never became false anywhere: the relay trusts this table, so being
      // removed from the repository did not remove you from the organization.
      // This is the moment we have the authoritative answer, so it is the
      // moment to act on it.
      const pruned = await retainMemberships(env.DB, orgId, collaborators.map((c) => c.id));
      // And out of the room, not only out of the table. A socket is authorized
      // once, at join, so somebody removed from the repository kept receiving
      // this org's cards on the connection they already had — the table said
      // they were gone and the open socket never asked it again.
      for (const login of pruned.logins) {
        await evictMember(env, orgId, login);
        // Their pending decisions go back to whoever asked for them. GitHub
        // removing somebody orphans a card exactly the way leaving does.
        await returnOrphanedCards(env, orgId, login);
      }
      return json(graph);
    }
    const cardEventsMatch = url.pathname.match(/^\/orgs\/([^/]+)\/([^/]+)\/cards\/([^/]+)\/events$/);
    if (cardEventsMatch && request.method === "GET") {
      const [, owner, repo, cardId] = cardEventsMatch;
      const orgId = `${owner}/${repo}`;
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      // A card gone is judged by its last snapshot: its history stays its
      // readers', not every member's.
      { const card = (await cardsByIdForEvents(env.DB, orgId, [cardId])).get(cardId);
        if (card && await hiddenCard(env, request, orgId, card)) return json({ message: "no such card" }, 404);
        if (!card && (await cardAccess(env, request, orgId)).guest) return json({ message: "no such card" }, 404);
        // Nothing to judge it by: nothing of it is shown.
        if (!card) return json({ events: [] }); }
      return json({ events: await withActorNames(env.DB, await listCardEvents(env.DB, orgId, cardId)) });
    }
    if (url.pathname === "/connectors" && request.method === "GET") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      if (!env.COMPOSIO_API_KEY) return json({ message: "connector not configured" }, 503);

      let accounts = [];
      try {
        accounts = await listConnectedAccounts(env.COMPOSIO_API_KEY, String(session.github_id));
      } catch (err) {
        return json({ message: err.message }, 502);
      }
      const active = new Set(
        accounts
          .filter((a) => String(a.status).toUpperCase() === "ACTIVE")
          .map((a) => (typeof a.toolkit === "string" ? a.toolkit : a.toolkit?.slug))
      );
      // What this person has connected, remembered, so the cron syncs them
      // between visits. Both clients load this list on the Tools screen.
      try {
        await rememberConnections(env.DB, session.github_id, availableConnectors(env).map((c) => c.id), active);
      } catch (err) {
        console.error("remembering connections failed", err?.message || err);
      }
      // Where this person's pulls land. Each person's tools are their own,
      // and so is the workspace they feed — named, so the screen can say so.
      const pullOrg = await ingestWorkspaceOf(env.DB, session.github_id);
      return json({
        connectors: availableConnectors(env).map((c) => ({
          id: c.id, label: c.label, status: active.has(c.id) ? "active" : "none",
        })),
        pullsInto: pullOrg ? { orgId: pullOrg, name: await teamName(env.DB, pullOrg).catch(() => null) } : null,
      });
    }

    // Whether the GitHub sync this deployment advertises can actually run here.
    //
    // The Tools screen listed it as "Always on · Built in" for everybody, and
    // for most people it is neither: syncing a decision to an Issue needs a
    // repository to put it in and a GitHub token to write with, and an email
    // account in the `personal:` workspace it was given at sign-up has
    // neither. Saying so is the whole of this route — it is separate from
    // GET /connectors because that one refuses outright without a Composio
    // key, and this answer does not depend on Composio at all.
    // Connect your GitHub: the same journey as Gmail or Slack — a page
    // opens, GitHub asks, you say yes — hosted by Composio.
    if (url.pathname === "/connectors/github/connect" && request.method === "POST") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      if (!env.COMPOSIO_API_KEY) return json({ message: "connector not configured" }, 503);
      try {
        const link = await githubConnectLink(env, session.github_id);
        if (link.error) return json({ message: link.error }, 503);
        return json(link);
      } catch (err) {
        return json({ message: err.message }, 502);
      }
    }
    // The repositories your connected GitHub can write to — to pick one for
    // the workspace.
    if (url.pathname === "/connectors/github/repos" && request.method === "GET") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      if (!env.COMPOSIO_API_KEY) return json({ message: "connector not configured" }, 503);
      if (!(await myGithubAccount(env, session.github_id))) return json({ message: "Connect your GitHub first." }, 409);
      try {
        return json({ repos: await listMyRepositories(env, session.github_id) });
      } catch (err) {
        return json({ message: err.message }, 502);
      }
    }

    // GitHub, for any workspace. A repository workspace syncs as the person's
    // own account from the phone (`builtIn`); any workspace can name a
    // repository and hold a token, and then the Worker writes the issues.
    if (url.pathname === "/connectors/github" && (request.method === "GET" || request.method === "PUT" || request.method === "DELETE")) {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = request.method === "GET" ? null : await request.json().catch(() => ({}));
      const orgId = request.method === "GET" ? (url.searchParams.get("orgId") || "") : String(body?.orgId || "");
      if (!orgId) return json({ message: "orgId is required" }, 400);
      if (!(await isMember(env.DB, orgId, session.github_id))) return json({ message: "not a member of this org" }, 403);
      { const held = await policyDenial(env, session, orgId); if (held) return json(held.body, held.status); }
      const isAdmin = await allowed(env.DB, orgId, session.github_id, "workspace.integrations");
      // Connecting with your own GitHub is yours to do as a member — it is
      // your credential, and the issues are written as you. A pasted token
      // and a disconnect are the workspace's, so an admin's (or the person
      // who connected it).
      // Never a guest's; and a member's own GitHub connects a repository only
      // where none is, or replaces their own — not one an admin chose.
      const current = request.method === "GET" ? null : await getWorkspaceGitHub(env.DB, orgId);
      const guest = membershipIsOurs(orgId) && await isGuest(env.DB, orgId, session.github_id);
      const canEdit = !guest && (isAdmin || Boolean(env.COMPOSIO_API_KEY) || isGitHubSession(session));
      if (request.method !== "GET") {
        if (!canEdit) return json({ message: "Only an admin of this workspace can connect its repository." }, 403);
        if (!isAdmin && current && String(current.connectedBy) !== String(session.github_id)) {
          return json({ message: "Only an admin, or whoever connected it, can change this repository." }, 403);
        }
        if (request.method === "DELETE") {
          await disconnectWorkspaceGitHub(env.DB, orgId);
        } else {
          // A token they entered; else their GitHub connected through the
          // OAuth journey; else a GitHub sign-in's own token.
          const token = typeof body.token === "string" && body.token.trim()
            ? body.token.trim()
            : null;
          let result;
          if (token) {
            if (!isAdmin) return json({ message: "Only an admin of this workspace can connect it with a token." }, 403);
            result = await connectWorkspaceGitHub(env, { orgId, repo: String(body.repo || "").trim(), token, byGithubId: session.github_id });
          } else if (env.COMPOSIO_API_KEY && (await myGithubAccount(env, session.github_id))) {
            result = await connectWorkspaceGitHubAs(env, { orgId, repo: String(body.repo || "").trim(), githubId: session.github_id });
          } else if (isGitHubSession(session)) {
            result = await connectWorkspaceGitHub(env, { orgId, repo: String(body.repo || "").trim(), token: session.github_access_token, byGithubId: session.github_id });
          } else {
            return json({ message: "Connect your GitHub first, or enter a token." }, 400);
          }
          if (result.error) return json({ message: result.error }, 400);
        }
      }
      return json(await githubStatus(env, { session, orgId, canEdit, isGitHubSession: isGitHubSession(session) }));
    }

    const connectMatch = url.pathname.match(/^\/connectors\/([^/]+)\/connect$/);
    if (connectMatch && request.method === "POST") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      if (!env.COMPOSIO_API_KEY) return json({ message: "connector not configured" }, 503);

      const connector = connectorById(connectMatch[1]);
      if (!connector) return json({ message: "unknown connector" }, 404);
      const authConfig = authConfigFor(env, connector);
      // Nothing to send them to. Said plainly rather than passing a null to
      // Composio, which answers with something about a malformed request.
      if (!authConfig) {
        return json({ message: `${connector.label} is not set up on this deployment yet.` }, 503);
      }

      try {
        const link = await createConnectLink(
          env.COMPOSIO_API_KEY, String(session.github_id), authConfig
        );
        return json({ redirectUrl: link.redirect_url, connectedAccountId: link.connected_account_id });
      } catch (err) {
        return json({ message: err.message }, 502);
      }
    }

    if (url.pathname === "/connectors/notion/databases" && request.method === "GET") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      if (!env.COMPOSIO_API_KEY) return json({ message: "connector not configured" }, 503);
      try {
        // filter_property:"object" + filter_value:"database" is what the live
        // API needs to return only databases; a bare filter_value lets pages
        // through (README, Notion verified 2026-08-10).
        const payload = await executeTool(
          env.COMPOSIO_API_KEY, "NOTION_SEARCH_NOTION_PAGE",
          String(session.github_id),
          { query: "", filter_value: "database", filter_property: "object" }
        );
        const rows = payload?.data?.results ?? payload?.data?.databases ?? [];
        const databases = rows.map((d) => ({
          id: d.id,
          // A database title is a rich-text array, never a plain string.
          title: Array.isArray(d.title)
            ? d.title.map((t) => t.plain_text || "").join("").trim() || "Untitled"
            : (d.title || "Untitled"),
        }));
        return json({ databases });
      } catch (err) {
        return json({ message: err.message }, 502);
      }
    }

    if (url.pathname === "/connectors/notion/config" && request.method === "PUT") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const body = await request.json().catch(() => ({}));
      if (typeof body.databaseId !== "string" || !body.databaseId) return json({ message: "databaseId is required" }, 400);
      // Beside what the connector already remembers (that it is connected),
      // not instead of it: this used to drop the `connected` flag, and the
      // person disappeared from the cron until the next time they opened Tools.
      const existing = await getConnectorConfig(env.DB, session.github_id, "notion");
      await setConnectorConfig(env.DB, session.github_id, "notion", { ...(existing || {}), databaseId: body.databaseId });
      return json({ ok: true });
    }

    if (url.pathname === "/connectors/notion/config" && request.method === "GET") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      // Chosen-nothing is a normal state, not a 404: the app persists locally but
      // must be able to recover the server's truth on a fresh install or a second
      // device. Always return the same key the PUT accepts, null when unset, so
      // the client reads one field and never special-cases a status code.
      const config = await getConnectorConfig(env.DB, session.github_id, "notion");
      return json({ databaseId: config?.databaseId ?? null });
    }

    const syncMatch = url.pathname === "/connectors/sync"
      || url.pathname.match(/^\/connectors\/([^/]+)\/sync$/);
    if (syncMatch && request.method === "POST") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      if (!env.COMPOSIO_API_KEY) return json({ message: "connector not configured" }, 503);
      const limited = await enforce(env, request, "connectors/sync");
      if (limited) return limited;

      const body = await request.json().catch(() => ({}));
      if (!body.orgId) return json({ message: "orgId is required" }, 400);

      // Membership is checked here for the same reason the relay checks it on
      // join: this route writes cards into an organization. Without it, any
      // valid session could name any org — and the recipient login came
      // straight off the request body, so it could name any person too. That
      // is card injection into a team you do not belong to, over plain HTTP,
      // around the whole trust boundary the socket enforces.
      const denied = await requireMember(env, request, body.orgId);
      if (denied) return denied;

      // Whose cards these are is decided by the session, never by the caller.
      // `body.userId` is still read by older builds' payloads; it is ignored.
      const me = await getUserByGithubId(env.DB, session.github_id);
      if (!me?.login) return json({ message: "unknown user" }, 409);
      // Where this person's own tools land from now on, the scheduled pull
      // included: the workspace they pulled from, not one guessed for them.
      await rememberPullWorkspace(env.DB, session.github_id, body.orgId);

      // A single-connector path keeps TestFlight build 28 working; it shipped
      // calling /connectors/gmail/sync and returns the flat shape.
      const only = typeof syncMatch === "object" ? connectorById(syncMatch[1]) : null;
      if (typeof syncMatch === "object" && !only) return json({ message: "unknown connector" }, 404);

      const startedAt = new Date().toISOString();
      const syncProvider = await providerFor(env, body.orgId);
      // Only the tools this person connected. The list of what they hold is
      // remembered whenever the Tools screen loads; with nothing remembered
      // yet, every tool is tried and "no connected account" is a skip, not
      // an error — a pull used to fail loudly over the two tools somebody
      // had never connected.
      let chosen = only ? [only] : availableConnectors(env);
      if (!only) {
        const held = [];
        for (const c of chosen) {
          const cfg = await getConnectorConfig(env.DB, session.github_id, c.id);
          if (cfg?.connected || (c.requiresConfig && cfg)) held.push(c);
        }
        if (held.length) chosen = held;
      }
      const results = await syncAll(chosen, {
        env, session,
        orgId: body.orgId, userId: me.login,
        readerLanguage: body.readerLanguage,
        provider: syncProvider,
      });
      await settleUsage(env.DB, syncProvider, { orgId: body.orgId, githubId: session.github_id });
      // The sync wrote to D1; the sockets live in the Durable Object and heard
      // nothing about it. Announcing here is what puts a card someone just
      // pulled in front of them, instead of on their next reconnect.
      const pulled = [];
      for (const c of await cardsCreatedSince(env.DB, body.orgId, me.login, startedAt)) {
        pulled.push(await localizeForRecipient(env, body.orgId, c, { payerGithubId: session.github_id }));
      }
      await announceCards(env, body.orgId, pulled);

      if (only) {
        const r = results[0];
        return r.error ? json({ message: r.error }, 502) : json({ scanned: r.scanned, created: r.created });
      }
      return json({ results });
    }
    // A question about a card, answered from what the team already knows.
    // Not a card: nobody is asked to decide anything, and nothing is stored
    // but the fact that the question was asked.
    if (url.pathname === "/ai/ask" && request.method === "POST") {
      const limited = await enforce(env, request, "ai/route");
      if (limited) return limited;
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ message: "Invalid JSON body." }, 400);
      const orgId = typeof body.orgId === "string" ? body.orgId : "";
      const cardId = typeof body.cardId === "string" ? body.cardId : "";
      const question = typeof body.question === "string" ? body.question.trim() : "";
      if (!orgId || !cardId) return json({ message: "orgId and cardId are required" }, 400);
      if (!question) return json({ message: "question is required" }, 400);
      if (question.length > 1000) return json({ message: "That question is too long (over 1000 characters)." }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const card = await getCard(env.DB, orgId, cardId);
      if (await hiddenCard(env, request, orgId, card)) return json({ message: "no such card" }, 404);
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const userKey = request.headers.get("x-ai-key") || undefined;
      const provider = await providerFor(env, orgId, userKey);
      if (!provider) return json({ message: "Your AI has no model to answer with on this deployment." }, 503);
      const allowance = await allowanceFor(env, orgId, { githubId: String(session.github_id), userKey });
      if (!allowance.allowed) {
        if (allowance.workspaceBudgetExceeded || allowance.workspaceBudgetCheckUnavailable) return json({ message: allowance.message, workspaceBudgetExceeded: Boolean(allowance.workspaceBudgetExceeded), workspaceBudgetCheckUnavailable: Boolean(allowance.workspaceBudgetCheckUnavailable) }, 429);
        return json({ message: "You have used today's AI answers. Tomorrow, or Pro, brings more.", quotaExceeded: true }, 429);
      }
      let related = [];
      let recent = [];
      let sources = [];
      let playbook = [];
      let talk = [];
      try {
        const terms = searchTermsFor(question, card);
        const available = await connectedSources(env, session, orgId);
        // Only what the asker could open themselves: a guest's own cards, a
        // private channel's to its members.
        const access = await cardAccess(env, request, orgId);
        const [decisionsHit, recentHit, notionHit, githubHit, playbookHit, talkHit] = await Promise.all([
          searchDecisions(env.DB, orgId, terms, { viewer: access.login || null, access }),
          recentDecisions(env.DB, orgId, { limit: 8, access }),
          available.notion ? searchNotion(env, session.github_id, terms).catch((err) => { console.error("notion search failed", err?.message || err); return []; }) : [],
          available.github ? searchGithubIssues(session, orgId, terms, env).catch((err) => { console.error("github search failed", err?.message || err); return []; }) : [],
          relevantMemories(env.DB, orgId, `${card.title || ""} ${question}`),
          // What the card's channel has been saying: the conversation the
          // decision came out of is often the answer.
          card.business ? recentBusinessTalk(env.DB, orgId, [card.business], { limit: 12 }).catch(() => []) : [],
        ]);
        const visible = (h) => mayReadCard({ recipientUserID: h.recipient, senderUserID: h.sender, business: h.business }, access);
        talk = card.business && mayRead(`b:${card.business}`, access) ? talkHit : [];
        playbook = access.guest ? [] : playbookHit;
        related = decisionsHit.filter(visible);
        recent = recentHit.filter(visible);
        sources = [...notionHit, ...githubHit, ...talk.map((m) => ({ app: "Channel", title: `${m.channel} · ${m.who}`, snippet: m.text, when: m.when }))];
      } catch (err) {
        console.error("ask context failed", err?.message || err);
      }
      const result = await answerQuestion({
        provider, card, question, readerLanguage: body.readerLanguage, recent, related, sources, playbook,
      });
      if (result.called && allowance.metered) await allowance.consume();
      await settleUsage(env.DB, provider, { orgId, githubId: session.github_id, byok: Boolean(userKey) });
      if (!result.answer) return json({ message: "Your AI could not answer that just now." }, 502);
      const user = await getUserByGithubId(env.DB, session.github_id);
      await appendCardEvent(env.DB, orgId, {
        cardId, type: "asked", actorUserId: user?.login || null, note: question.slice(0, 500), snapshot: card,
      });
      return json({
        answer: result.answer,
        related: related.slice(0, 5).map((d) => ({ title: d.title, status: d.status, decidedAt: d.decidedAt, recipient: d.recipient })),
        sources: sources.slice(0, 6).map((r) => ({ app: r.app, title: r.title, url: r.url })),
      });
    }

    // A reply draft's changed span is held privately for that member and
    // exact Agent, then included once with their next direct message to it.
    // It is never sent externally. The member can inspect its queued state
    // or discard it before that message.
    if (url.pathname === "/ai/draft-edits" && ["GET", "POST", "DELETE"].includes(request.method)) {
      const limited = await enforce(env, request, request.method === "POST" ? "ai/route" : "team");
      if (limited) return limited;
      const body = request.method === "POST" ? await request.json().catch(() => null) : null;
      if (request.method === "POST" && (!body || typeof body !== "object")) return json({ message: "Invalid JSON body." }, 400);
      const orgId = request.method === "POST" ? String(body.orgId || "") : String(url.searchParams.get("orgId") || "");
      const cardId = request.method === "POST" ? String(body.cardId || "") : String(url.searchParams.get("cardId") || "");
      if (!orgId || !cardId) return json({ message: "orgId and cardId are required." }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session?.github_id) return json({ message: "Sign in to continue." }, 401);
      const card = await getCard(env.DB, orgId, cardId);
      if (!card) return json({ message: "No such card." }, 404);
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (user?.login !== card.recipientUserID && user?.login !== card.senderUserID) return json({ message: "Only people on this card can share its edits with the Agent." }, 403);
      const agentId = typeof card.sourceAgentId === "string" ? card.sourceAgentId : "";
      if (!agentId) return json({ message: "This card has no stable originating Agent, so its edits cannot be routed safely." }, 409);
      if (request.method === "GET") {
        const pending = await env.DB.prepare(`SELECT created_at,expires_at FROM hx_agent_draft_edit_pending
          WHERE org_id=?1 AND user_github_id=?2 AND agent_id=?3 AND card_id=?4 AND expires_at>?5`)
          .bind(orgId,String(session.github_id),agentId,cardId,new Date().toISOString()).first();
        return json({ queued: Boolean(pending), expiresAt: pending?.expires_at || null });
      }
      if (request.method === "DELETE") return json({ removed: await discardDraftEdit(env.DB,{orgId,githubId:session.github_id,cardId}) });
      const original = typeof body.original === "string" ? body.original : "";
      const revised = typeof body.revised === "string" ? body.revised : "";
      if (!original.trim() || !revised.trim() || original.length > 4000 || revised.length > 4000) return json({ message: "Provide the original and edited draft (up to 4,000 characters each)." },400);
      if (!card.decision || card.status === "pending") return json({ message: "Decide first; the reply follows the decision." },409);
      const delta = draftEditDelta(original,revised);
      if (delta?.tooLarge) return json({ message: "The changed section is too long to share safely. Shorten the edit and try again." },413);
      if (!delta) return json({ queued: false, unchanged: true });
      const result = await queueDraftEdit(env.DB,{orgId,githubId:session.github_id,agentId,cardId,delta});
      if (!result.queued) return json({ message: "Could not queue this edit for the Agent." },409);
      return json({ queued: true, expiresAt: result.expiresAt });
    }

    // A person's draft-style preferences are private to their account and
    // workspace. This legacy explicit control stores only allowlisted style
    // signals, never the draft text.
    if (url.pathname === "/ai/draft-preferences" && ["GET", "POST", "DELETE"].includes(request.method)) {
      const limited = await enforce(env, request, request.method === "POST" ? "ai/route" : "team");
      if (limited) return limited;
      const body = request.method === "POST" ? await request.json().catch(() => null) : null;
      if (request.method === "POST" && (!body || typeof body !== "object")) return json({ message: "Invalid JSON body." }, 400);
      const orgId = request.method === "POST" ? String(body.orgId || "") : String(url.searchParams.get("orgId") || "");
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session?.github_id) return json({ message: "Sign in to continue." }, 401);
      if (request.method === "GET") {
        const sourceParam = url.searchParams.get("sourceApp");
        const sourceApp = !sourceParam || sourceParam === "all" ? null : sourceParam;
        return json({ preferences: await listDraftPreferences(env.DB, { orgId, githubId: session.github_id, sourceApp }) });
      }
      if (request.method === "DELETE") {
        const sourceParam = url.searchParams.get("sourceApp");
        const key = url.searchParams.get("key") || undefined;
        const removed = await forgetDraftPreferences(env.DB, { orgId, githubId: session.github_id, sourceApp: !sourceParam || sourceParam === "all" ? null : sourceParam, key });
        return json({ removed });
      }
      const cardId = typeof body.cardId === "string" ? body.cardId : "";
      const original = typeof body.original === "string" ? body.original : "";
      const revised = typeof body.revised === "string" ? body.revised : "";
      if (!cardId || !original.trim() || !revised.trim() || original.length > 4000 || revised.length > 4000) {
        return json({ message: "Provide the original and edited draft (up to 4,000 characters each)." }, 400);
      }
      const card = await getCard(env.DB, orgId, cardId);
      if (!card) return json({ message: "no such card" }, 404);
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (user?.login !== card.recipientUserID && user?.login !== card.senderUserID) return json({ message: "Only the people on this card can teach a draft preference." }, 403);
      if (!card.decision || card.status === "pending") return json({ message: "Decide first; the reply follows the decision." }, 409);
      const result = await rememberDraftPreferences(env.DB, {
        orgId, githubId: session.github_id, sourceApp: card.sourceApp || "general", cardId,
        original, revised,
      });
      return json({ ...result, preferences: await listDraftPreferences(env.DB, { orgId, githubId: session.github_id, sourceApp: card.sourceApp || "general" }) });
    }

    // The message back to whoever asked, drafted from the decision. Only the
    // two people on the card can speak for it, and only once it is decided:
    // a reply to a pending card is a promise nobody has made.
    if (url.pathname === "/ai/draft" && request.method === "POST") {
      const limited = await enforce(env, request, "ai/route");
      if (limited) return limited;
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ message: "Invalid JSON body." }, 400);
      const orgId = typeof body.orgId === "string" ? body.orgId : "";
      const cardId = typeof body.cardId === "string" ? body.cardId : "";
      if (!orgId || !cardId) return json({ message: "orgId and cardId are required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const card = await getCard(env.DB, orgId, cardId);
      if (!card) return json({ message: "no such card" }, 404);
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (user?.login !== card.recipientUserID && user?.login !== card.senderUserID) {
        return json({ message: "Only the people on this card can draft its reply." }, 403);
      }
      if (!card.decision || card.status === "pending") {
        return json({ message: "Decide first; the reply follows the decision." }, 409);
      }
      const userKey = request.headers.get("x-ai-key") || undefined;
      const provider = await providerFor(env, orgId, userKey);
      if (!provider) return json({ message: "Your AI has no model to draft with on this deployment." }, 503);
      const allowance = await allowanceFor(env, orgId, { githubId: String(session.github_id), userKey });
      if (!allowance.allowed) {
        if (allowance.workspaceBudgetExceeded || allowance.workspaceBudgetCheckUnavailable) return json({ message: allowance.message, workspaceBudgetExceeded: Boolean(allowance.workspaceBudgetExceeded), workspaceBudgetCheckUnavailable: Boolean(allowance.workspaceBudgetCheckUnavailable) }, 429);
        return json({ message: "You have used today's AI answers. Tomorrow, or Pro, brings more.", quotaExceeded: true }, 429);
      }
      const playbook = await relevantMemories(env.DB, orgId, `${card.title || ""} ${card.summary || ""}`, { limit: 6 });
      const draftPreferences = await listDraftPreferences(env.DB, { orgId, githubId: session.github_id, sourceApp: card.sourceApp || "general" }).catch(() => []);
      const result = await draftReply({
        provider, card, decider: user?.name || user?.login, readerLanguage: body.readerLanguage, playbook, draftPreferences,
      });
      if (result.called && allowance.metered) await allowance.consume();
      await settleUsage(env.DB, provider, { orgId, githubId: session.github_id, byok: Boolean(userKey) });
      if (!result.draft) return json({ message: "Your AI could not draft that just now." }, 502);
      await appendCardEvent(env.DB, orgId, {
        cardId, type: "drafted", actorUserId: user?.login || null, note: result.draft.slice(0, 500), snapshot: card,
      });
      return json({ draft: result.draft, language: result.language });
    }

    // The reply, sent back the way the request came: on the Gmail thread, in
    // the Slack thread. Only for a card this person's own sync made from a
    // message — the ingested record, which no client can write, is the link
    // — and only once it is decided. The text is the person's: the draft,
    // read and changed by them.
    const replyMatch = url.pathname.match(/^\/cards\/([^/]+)\/reply$/);
    if (replyMatch && request.method === "POST") {
      const limited = await enforce(env, request, "ai/route");
      if (limited) return limited;
      const cardId = decodeURIComponent(replyMatch[1]);
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ message: "Invalid JSON body." }, 400);
      const orgId = typeof body.orgId === "string" ? body.orgId : "";
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      if (!text) return json({ message: "text is required" }, 400);
      if (text.length > 4000) return json({ message: "That reply is too long (over 4000 characters)." }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const card = await getCard(env.DB, orgId, cardId);
      if (!card) return json({ message: "no such card" }, 404);
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (user?.login !== card.recipientUserID && user?.login !== card.senderUserID) {
        return json({ message: "Only the people on this card can reply for it." }, 403);
      }
      if (!card.decision || card.status === "pending") {
        return json({ message: "Decide first; the reply follows the decision." }, 409);
      }
      if (!env.COMPOSIO_API_KEY) return json({ message: "Connected apps are not on this deployment. Copy the reply and send it yourself." }, 503);
      const item = await ingestedItemForCard(env.DB, cardId, session.github_id, orgId);
      if (!item) return json({ message: "This card did not come from a connected app. Copy the reply and send it yourself." }, 409);
      const connector = connectorById(item.connector);
      const tool = connector?.replyTool ? connector.replyTool(card.source || {}, text) : null;
      if (!tool) return json({ message: `A reply cannot go back through ${connector?.label || item.connector} from here. Copy it and send it yourself.` }, 409);
      try {
        await executeTool(env.COMPOSIO_API_KEY, tool.slug, String(session.github_id), tool.args);
      } catch (err) {
        console.error("reply send failed", safe(err?.message || err));
        return json({ message: `${connector.label} did not take the reply. Copy it and send it yourself.` }, 502);
      }
      await appendCardEvent(env.DB, orgId, {
        cardId, type: "replied", actorUserId: user?.login || null, note: text.slice(0, 500), snapshot: card,
      });
      return json({ sent: true, via: connector.label });
    }

    // The team's decisions, by keyword — what the command palette shows
    // under the cards the browser already has. The same search the router
    // and "Ask anything" use, for a person.
    if (url.pathname === "/search" && request.method === "GET") {
      const orgId = url.searchParams.get("orgId") || "";
      const q = (url.searchParams.get("q") || "").trim().slice(0, 200);
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const access = await cardAccess(env, request, orgId);
      const found = q ? await searchDecisions(env.DB, orgId, q, { limit: 20, viewer: access.login || null, access }) : [];
      const hits = found.filter((h) => mayReadCard({ recipientUserID: h.recipient, senderUserID: h.sender, business: h.business }, access)).slice(0, 12);
      return json({ hits });
    }

    // A card in the reader's language, on request. The relay translates for
    // the recipient when a card is made; everyone else — a teammate reading
    // the feed, the sender after switching languages, a recipient whose
    // language changed — asks here. Stored on the card, so the next reader
    // of that language pays nothing, and re-broadcast so every open device
    // shows the same words.
    const localizeMatch = url.pathname.match(/^\/cards\/([^/]+)\/localize$/);
    if (localizeMatch && request.method === "POST") {
      const limited = await enforce(env, request, "cards/localize");
      if (limited) return limited;
      const cardId = decodeURIComponent(localizeMatch[1]);
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ message: "Invalid JSON body." }, 400);
      const orgId = typeof body.orgId === "string" ? body.orgId : "";
      // Any language a person reads, not only the five the notification
      // chrome is written in: the card's words are the model's to translate.
      const locale = primaryLanguage(typeof body.locale === "string" ? body.locale.slice(0, 16) : "");
      if (!orgId || !locale) return json({ message: "orgId and locale are required" }, 400);
      if (!languageName(locale)) return json({ message: "That is not a language the relay knows." }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const card = await getCard(env.DB, orgId, cardId);
      if (await hiddenCard(env, request, orgId, card)) return json({ message: "no such card" }, 404);
      if (!needsLocalizing(card, locale)) {
        return json({ localized: card.localized?.[locale] || null, already: true });
      }
      const provider = await providerFor(env, orgId, request.headers.get("x-ai-key") || undefined);
      if (!provider) return json({ message: "Your AI has no model to translate with on this deployment." }, 503);
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const allowance = await allowanceFor(env, orgId, { githubId: String(session.github_id), userKey: request.headers.get("x-ai-key") || undefined });
      if (!allowance.allowed) return json({ message: allowance.message || "You have used today's AI answers.", quotaExceeded: true, ...(allowance.workspaceBudgetExceeded ? { workspaceBudgetExceeded: true } : {}), ...(allowance.workspaceBudgetCheckUnavailable ? { workspaceBudgetCheckUnavailable: true } : {}) }, 429);
      // A translation is a convenience the client asks for on its own; it
      // must not spend the last of a metered day's allowance, which the
      // person needs for the instruction they are about to type.
      if (allowance.metered && allowance.remaining !== undefined && allowance.remaining <= 1) {
        return json({ message: "Today's AI answers are nearly used up; the card stays in its own language.", quotaExceeded: true }, 429);
      }
      const localized = await localizeCard(card, { provider, locale, allowance });
      await settleUsage(env.DB, provider, { orgId, githubId: session.github_id, byok: Boolean(request.headers.get("x-ai-key")) });
      if (!localized) return json({ message: "Your AI could not translate that just now." }, 502);
      // Only the new words are written: the card may have been decided while
      // the model was translating, and that decision must survive.
      await saveCardLocalization(env.DB, orgId, cardId, locale, localized.localized[locale]);
      const fresh = (await getCard(env.DB, orgId, cardId)) || localized;
      await announceCards(env, orgId, [fresh], { isNew: false });
      return json({ localized: localized.localized[locale] });
    }

    // One card, for any member of its org: what a search hit older than the
    // socket's snapshot opens from. The socket sends the recent window; the
    // palette's "Decided before" reaches past it.
    // The thread under a card: what people said, and one-emoji reactions.
    // Members of the card's workspace only; the author is the session,
    // never the body.
    const commentsMatch = url.pathname.match(/^\/cards\/([^/]+)\/comments$/);
    if (commentsMatch && (request.method === "GET" || request.method === "POST")) {
      const limited = request.method === "POST" ? await enforce(env, request, "team") : null;
      if (limited) return limited;
      const cardId = decodeURIComponent(commentsMatch[1]);
      const body = request.method === "POST" ? await request.json().catch(() => null) : null;
      if (request.method === "POST" && (!body || typeof body !== "object")) return json({ message: "Invalid JSON body." }, 400);
      const orgId = request.method === "GET" ? (url.searchParams.get("orgId") || "") : (typeof body.orgId === "string" ? body.orgId : "");
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (!user) return json({ message: "unknown user" }, 409);
      if (request.method === "GET") {
        const card = await getCard(env.DB, orgId, cardId);
        if (await hiddenCard(env, request, orgId, card)) return json({ message: "no such card" }, 404);
        return json({
          comments: await listComments(env.DB, orgId, cardId),
          reactions: await listReactions(env.DB, orgId, cardId, user.login),
          available: REACTIONS,
          maxChars: MAX_COMMENT_CHARS,
        });
      }
      if (await hiddenCard(env, request, orgId, await getCard(env.DB, orgId, cardId))) return json({ message: "no such card" }, 404);
      const result = await addComment(env.DB, { orgId, cardId, authorLogin: user.login, body: body.body });
      if (result.error) return json({ message: result.error }, result.status || 400);
      const { comment, card, mentioned } = result;
      // Everyone with the workspace open sees the comment now and the
      // card's count with it; everyone it concerns hears about it.
      after(ctx, async () => {
        await announceCardEvents(env, orgId, card, [customEvent("comment", { cardId, comment })]);
        await announceCards(env, orgId, [card], { isNew: false });
        if (!anyChannelConfigured(env)) return;
        const who = { author: user.login, name: user.name || null, text: comment.body };
        const told = new Set([user.login]);
        for (const login of mentioned) {
          if (told.has(login)) continue;
          told.add(login);
          await notifyCard(env, { card, kind: "mentioned", toLogin: login, comment: who, orgId, payerGithubId: session.github_id });
        }
        for (const login of [card.recipientUserID, card.senderUserID]) {
          if (!login || told.has(login) || login === "deleted-user") continue;
          told.add(login);
          await notifyCard(env, { card, kind: "commented", toLogin: login, comment: who, orgId, payerGithubId: session.github_id });
        }
      });
      return json({ comment, card }, 201);
    }
    const reactionsMatch = url.pathname.match(/^\/cards\/([^/]+)\/reactions$/);
    if (reactionsMatch && request.method === "POST") {
      const limited = await enforce(env, request, "team");
      if (limited) return limited;
      const cardId = decodeURIComponent(reactionsMatch[1]);
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ message: "Invalid JSON body." }, 400);
      const orgId = typeof body.orgId === "string" ? body.orgId : "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const user = await getUserByGithubId(env.DB, session.github_id);
      if (!user) return json({ message: "unknown user" }, 409);
      if (await hiddenCard(env, request, orgId, await getCard(env.DB, orgId, cardId))) return json({ message: "no such card" }, 404);
      const result = await toggleReaction(env.DB, { orgId, cardId, login: user.login, emoji: String(body.emoji || "") });
      if (result.error) return json({ message: result.error }, result.status || 400);
      after(ctx, async () => {
        await announceCardEvents(env, orgId, result.card, [customEvent("reaction", { cardId, emoji: body.emoji, on: result.on, by: user.login, reactions: result.card.reactions })]);
        await announceCards(env, orgId, [result.card], { isNew: false });
      });
      return json({ on: result.on, reactions: result.reactions, card: result.card });
    }

    if (url.pathname === "/cards" && request.method === "GET") {
      const orgId = url.searchParams.get("orgId") || "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const me = session && await getUserByGithubId(env.DB, session.github_id);
      if (!me?.login) return json({ message: "invalid session" }, 401);
      if (url.searchParams.get("count") === "1") {
        return json({ decidedCount: await countDecidedCards(env.DB, orgId, me.login) });
      }
      const cursor = url.searchParams.get("before");
      let before = null;
      if (cursor !== null) {
        try { before = JSON.parse(cursor); } catch { /* checked below */ }
        if (!Array.isArray(before) || before.length !== 2 || !Number.isFinite(before[0]) || typeof before[1] !== "string" || !before[1]) {
          return json({ message: "invalid history cursor" }, 400);
        }
      }
      const limit = Math.min(100, Math.max(1, Math.trunc(Number(url.searchParams.get("limit"))) || 50));
      const page = await cardHistoryPage(env.DB, orgId, me.login, limit, before);
      // Only the people on each card can browse it here, even in a private room.
      return json({ ...page, cards: page.cards.filter((card) => card.recipientUserID === me.login || card.senderUserID === me.login) });
    }

    const cardById = url.pathname.match(/^\/cards\/([^/]+)(\/approval-history)?$/);
    if (cardById && request.method === "GET") {
      const cardId = decodeURIComponent(cardById[1]);
      const orgId = url.searchParams.get("orgId") || "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const card = await getCard(env.DB, orgId, cardId);
      if (!card) return json({ message: "no such card" }, 404);
      const access = await cardAccess(env, request, orgId);
      if (!mayReadCard(card, access)) return json({ message: "no such card" }, 404);
      if (cardById[2]) {
        if (card.recipientUserID !== access.login) return json({ message: "no such card" }, 404);
        return json({ actions: await previousMatchingCardActions(env.DB, orgId, card) });
      }
      return json({ card });
    }

    // One card's history, for any member of its org. The older route is
    // keyed by owner/repo and cannot name a personal or email workspace;
    // this one takes the org id every other route takes.
    const cardEventsById = url.pathname.match(/^\/cards\/([^/]+)\/events$/);
    if (cardEventsById && request.method === "GET") {
      const cardId = decodeURIComponent(cardEventsById[1]);
      const orgId = url.searchParams.get("orgId") || "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      // A card gone is judged by its last snapshot: its history stays its
      // readers', not every member's.
      { const card = (await cardsByIdForEvents(env.DB, orgId, [cardId])).get(cardId);
        if (card && await hiddenCard(env, request, orgId, card)) return json({ message: "no such card" }, 404);
        if (!card && (await cardAccess(env, request, orgId)).guest) return json({ message: "no such card" }, 404);
        // Nothing to judge it by: nothing of it is shown.
        if (!card) return json({ events: [] }); }
      return json({ events: await withActorNames(env.DB, await listCardEvents(env.DB, orgId, cardId)) });
    }

    // What a person thought of a card. The one signal that turns "the AI
    // routed it wrong" from a feeling into a row the eval set can be built
    // from. Sender or recipient only: they are the two who can know.
    const feedbackMatch = url.pathname.match(/^\/cards\/([^/]+)\/feedback$/);
    if (feedbackMatch && request.method === "POST") {
      const cardId = decodeURIComponent(feedbackMatch[1]);
      const body = await request.json().catch(() => ({}));
      const orgId = typeof body.orgId === "string" ? body.orgId : "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      if (!FEEDBACK_VERDICTS.has(body.verdict)) return json({ message: "verdict must be right or wrong" }, 400);
      if (body.reason !== undefined && body.reason !== null && !FEEDBACK_REASONS.has(body.reason)) {
        return json({ message: "unknown reason" }, 400);
      }
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const user = await getUserByGithubId(env.DB, session.github_id);
      const card = await getCard(env.DB, orgId, cardId);
      if (!card) return json({ message: "no such card" }, 404);
      if (card.recipientUserID !== user?.login && card.senderUserID !== user?.login) {
        return json({ message: "Only the sender or the recipient can rate this card." }, 403);
      }
      await recordFeedback(env.DB, {
        orgId, cardId, githubId: session.github_id,
        verdict: body.verdict, reason: body.reason || null, note: body.note || null,
      });
      await appendCardEvent(env.DB, orgId, {
        cardId, type: "feedback", action: body.verdict, actorUserId: user?.login || null,
        note: body.reason || null, snapshot: card,
      });
      return json({ ok: true });
    }

    // How the feed is doing for this team, from the cards themselves.
    if (url.pathname === "/metrics" && request.method === "GET") {
      const orgId = url.searchParams.get("orgId") || "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const guest = await guestRefused(env, request, orgId);
      if (guest) return guest;
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      const includeAIByMember = Boolean(session && membershipIsOurs(orgId) && await allowed(env.DB, orgId, session.github_id, "workspace.ai_settings"));
      return json(await orgMetrics(env.DB, orgId, { days: url.searchParams.get("days"), aiDays: url.searchParams.get("aiDays"), includeAIByMember,
        includeAIByAutomation: includeAIByMember, includeAIByRoom: includeAIByMember, includeAIByAgent: includeAIByMember, includeAIByApp: includeAIByMember }));
    }

    // Real cards, with their verdicts, in the shape the eval harness reads.
    if (url.pathname === "/eval/export" && request.method === "GET") {
      const orgId = url.searchParams.get("orgId") || "";
      if (!orgId) return json({ message: "orgId is required" }, 400);
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      const guest = await guestRefused(env, request, orgId);
      if (guest) return guest;
      return json({ entries: await exportGolden(env.DB, orgId, { limit: url.searchParams.get("limit") }) });
    }

    const orgEventsMatch = url.pathname.match(/^\/orgs\/([^/]+)\/([^/]+)\/events$/);
    if (orgEventsMatch && request.method === "GET") {
      const [, owner, repo] = orgEventsMatch;
      const orgId = `${owner}/${repo}`;
      const denied = await requireMember(env, request, orgId);
      if (denied) return denied;
      { const guest = await guestRefused(env, request, orgId); if (guest) return guest; }
      // Positive, or the default. `Number("-1") || 50` is -1, and SQLite
      // reads a negative LIMIT as "no limit" — every event the org has ever
      // logged, each with a full card snapshot, in one response.
      const asked = Number.parseInt(url.searchParams.get("limit") || "", 10);
      const limit = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 200) : 50;
      // The workspace's log, as this person may read it: another person's
      // mail card or a private room's card is not theirs to see here either.
      const access = await cardAccess(env, request, orgId);
      return json({ events: await readableEvents(env.DB, orgId, await listOrgEvents(env.DB, orgId, limit), access) });
    }
    // GitHub, reached through us. The app used to hold the access token and
    // call GitHub directly; it now holds a session and calls this, which
    // forwards exactly the six things the app does and nothing else.
    if (url.pathname === "/github" || url.pathname.startsWith("/github/")) {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const limited = await enforce(env, request, "github");
      if (limited) return limited;
      return proxyGitHub(request, env, url, session);
    }

    // Mail arrives here rather than being fetched. Everything after arrival is
    // the same path Gmail and Slack take: triage, a card, an announcement to
    // whoever has the app open, and a notification to whoever does not.
    if (url.pathname === "/webhooks/email" && request.method === "POST") {
      const limited = await enforce(env, request, "webhooks/email");
      if (limited) return limited;

      let fields;
      try {
        const type = request.headers.get("content-type") || "";
        fields = type.includes("application/json")
          ? new Map(Object.entries(await request.json()))
          : await request.formData();
      } catch {
        return json({ message: "Unreadable webhook body." }, 400);
      }
      const read = (n) => (fields.get ? fields.get(n) : undefined);

      if (!(await verifyMailgunWebhook(env, {
        timestamp: read("timestamp"), token: read("token"), signature: read("signature"),
      }))) {
        return json({ message: "Invalid webhook signature." }, 401);
      }

      const message = parseMailgunWebhook(fields);
      if (!message) return json({ message: "No message in the webhook." }, 400);

      // The address carries a per-user secret, not an id. No token, nothing to
      // do — answered 200 because Mailgun retries a non-2xx, and retrying will
      // not make the address resolve.
      if (!inboundTokenFromAddress(message.recipient)) return json({ status: "unroutable" });
      const user = await userForInboundAddress(env, message.recipient);
      if (!user?.login) return json({ status: "unknown recipient" });
      const githubId = user.github_id;

      // Where this person works, by the same rule a sign-in uses. `LIMIT 1`
      // with no ordering picked whichever membership row the database reached
      // first — invisible while almost everybody was in exactly one
      // organization, and wrong the moment joining a team became ordinary: a
      // forwarded email would land in a workspace by accident of insertion
      // order rather than in the one they actually work in.
      // The same one workspace their connected apps pull into.
      const orgId = await ingestWorkspaceOf(env.DB, githubId);
      if (!orgId) return json({ status: "no organization" });

      // A redelivered webhook is the same mail, not a second decision.
      if (await isIngested(env.DB, "email", message.id, githubId)) {
        return json({ status: "duplicate" });
      }
      // Mailgun sends again when it does not hear back in time, and triage
      // takes seconds: a second delivery arriving meanwhile passed the check
      // above too, and the same mail became two cards, two notifications and
      // two model calls. Only the delivery that claims it judges it.
      const claimed = await claimItem(env.DB, "email", message.id, githubId, orgId);
      if (!claimed) return json({ status: "duplicate" });
      try {
        if (await isIngested(env.DB, "email", message.id, githubId)) return json({ status: "duplicate" });

        const allowance = await allowanceFor(env, orgId, { githubId: String(githubId) });
        const provider = allowance.allowed ? await providerFor(env, orgId) : undefined;
        const result = provider
          ? await triageMessage(message, { provider, readerLanguage: user.locale || "en", sourceLabel: "Email" })
          : { called: false, card: null };
        if (result.called && allowance.metered) await allowance.consume();
        // No call made: its place in the day goes back (gate.js).
        await allowance.release();
        await settleUsage(env.DB, provider, { orgId, githubId });

        let cardId = null;
        if (result.card) {
          cardId = crypto.randomUUID();
          const filing = await allowanceFor(env, orgId, { githubId: String(githubId) });
          const business = await fileCardUnderBusiness(env, {
            orgId, provider, githubId,
            card: { ...result.card, sourceDetail: `${message.from} · ${message.subject}` },
            allowance: filing,
          });
          await filing.release();
          const card = {
            id: cardId,
            ...(business ? { business } : {}),
            recipientUserID: user.login,
            senderUserID: user.login,
            type: result.card.cardType,
            format: "approve",
            title: result.card.title,
            summary: result.card.summary,
            context: result.card.context,
            priority: result.card.priority,
            status: "pending",
            createdAt: new Date().toISOString(),
            sourceApp: "Email",
            sourceDetail: `${message.from} · ${message.subject}`,
          };
          await saveCard(env.DB, orgId, card);
          const shown = await localizeForRecipient(env, orgId, card, { payerGithubId: githubId });
          await announceCards(env, orgId, [shown]);
          // notifyCard never throws, and this handler has no ctx to defer with.
          await notifyCard(env, { card: shown, kind: "created", excludeLogin: null });
        }

        await markIngested(env.DB, {
          connector: "email", externalId: message.id, githubId, orgId, cardId,
        });
        return json({ status: cardId ? "card created" : "no decision needed" });
      } finally {
        await releaseItem(env.DB, "email", message.id, githubId, orgId);
      }
    }

    // Where to send mail so it reaches you. The address carries a secret only
    // this account can have minted, which is what makes routing an inbound
    // message safe at all.
    if (url.pathname === "/connectors/email/address" && request.method === "GET") {
      const session = await getSession(env.DB, request.headers.get("x-session-token"));
      if (!session) return json({ message: "invalid session" }, 401);
      const address = await inboundAddressFor(env, session.github_id);
      return address
        ? json({ address })
        : json({ message: "Inbound email is not configured on this deployment." }, 503);
    }

    if (request.headers.get("Upgrade") === "websocket") {
      // A socket belongs to one workspace, named by the client. There is no
      // default: a client that has lost its orgId asks /me for its
      // workspaces, it does not land in a shared placeholder team.
      const orgId = url.searchParams.get("orgId");
      if (!orgId || !orgId.trim()) return json({ message: "orgId is required" }, 400);
      const id = env.ORG_RELAY.idFromName(orgId);
      const stub = env.ORG_RELAY.get(id);
      return stub.fetch(request);
    }
    return new Response("not found", { status: 404 });
}

// Allow browser clients (the web app) to call this API. Native apps are not
// subject to CORS, so this was never needed until the web client. Every JSON
// response carries these — including the ones that are not built here, like a
// rate limiter's 429, or a browser cannot read the body that says when to
// come back.
export const CORS_HEADERS = Object.freeze({
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, x-session-token, x-ai-key",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
});

/// D1's refusal once the account is past its free tier's daily row reads or
/// writes ("Your account has exceeded D1's free tier daily row read limit…").
export function isDatabaseLimit(err) {
  return /exceeded D1's free tier daily row/i.test(String(err?.message || err || ""));
}

/// Where to play a card's video from, for someone who may read the card:
/// a signed address on the media origin when it is on, else the address
/// the card was saved with. Only the video the card itself names.
///
/// A video belongs to the first card it came on. Another card naming the
/// same video — anyone can paste an address into a new card — plays it only
/// for someone who may also read that first one, so a reader who lost a
/// private channel does not get the channel's videos back through a card of
/// their own.
async function cardVideoUrl(env, { orgId, login, cardId }) {
  const card = await getCard(env.DB, orgId, cardId);
  const access = await accessFor(env.DB, orgId, login);
  if (!card?.videoURL || !mayReadCard(card, access)) return null;
  const m = /\/media\/([0-9a-fA-F-]{36})(?:\?o=([^&#]+))?/.exec(String(card.videoURL));
  if (!m) return { url: card.videoURL, expiresAt: null };
  const stored = m[2] ? decodeURIComponent(m[2]) : null;
  if (stored && stored !== orgId) return null;
  const first = await env.DB.prepare(
    "SELECT card_id FROM cards WHERE org_id = ?1 AND instr(lower(json_extract(data, '$.videoURL')), ?2) > 0 ORDER BY rowid LIMIT 1"
  ).bind(orgId, `/media/${m[1].toLowerCase()}`).first();
  if (first?.card_id && first.card_id !== cardId && !mayReadCard(await getCard(env.DB, orgId, first.card_id), access)) return null;
  if (mediaOriginOn(env)) {
    const signed = await signVideoUrl(env, { orgId: stored, id: m[1] });
    if (signed) return signed;
  }
  // Without the media origin, an address the API signs, so the bare one can
  // be retired either way (MEDIA_LEGACY_VIDEO = "off").
  const { signedQuery } = await import("./addressSigning.js");
  const signed = await signedQuery(env, "v1", stored || "", m[1]);
  if (!signed) return { url: card.videoURL, expiresAt: null };
  const where = new URL(card.videoURL);
  where.search = `${stored ? `o=${encodeURIComponent(stored)}&` : ""}${signed.query}`;
  return { url: where.toString(), expiresAt: signed.until * 1000 };
}

export function json(body, status = 200, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      // Nothing this API answers with JSON is for a cache: session tokens,
      // a person's settings, a team's invite codes. `/media` sets its own.
      "cache-control": "no-store",
      ...(extraHeaders || {}),
      "content-type": "application/json",
      ...CORS_HEADERS,
    },
  });
}
