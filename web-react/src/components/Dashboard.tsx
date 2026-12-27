import {useJamSnapshot} from '../utils/useJamSnapshot'
import {sessionFence} from '../utils/sessionFence'
import { isWorkspaceBudgetNoticeContextCurrent, shouldRestoreWorkspaceBudgetNotice, workspaceBudgetNoticeDismissalKey } from '../utils/workspaceBudgetNotice'
import {WorkspaceModeLoading} from './WorkspaceModeLoading'
import { FloatingAppWorkspace } from './FloatingAppWorkspace'
import { HarnessRail } from './HarnessRail'
import { HarnessVoiceInput } from './HarnessVoiceInput'
const HarnessGateways = React.lazy(() => import('../screens/HarnessGateways'))
import { channelMessageCache } from '../utils/channelMessageCache'
import { setQuietState, getQuietState, onQuietChange, type QuietState } from '../utils/quiet'
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { WebSocketClient } from '../services/WebSocketClient'
import { Feed } from './Feed'
import { ClassicList, type Presence as PresenceByUser } from './ClassicList'
import { WorkspaceSwitcher, workspaceLabel, type Workspace } from './WorkspaceSwitcher'
import { Inbox } from './Inbox'
import { Palette } from './Palette'
import type { PaletteAction } from './Palette'
import { WorkspaceFilesPanel } from './WorkspaceFilesPanel'
import { workspaceFileApi } from '../utils/workspaceFiles'
import { Icon } from './Icon'
import { CreateDecision } from './CreateDecision'
import { RecordSheet } from './RecordSheet'
import type { FlagReason, Answer } from './Feed'
import { NotificationsButton } from './NotificationsBanner'
import { StatusPopover } from './StatusPopover'
import { notifyDecisionReply, notifyNewDecision, notifyMessage, closeCardNotifications, closeMessageNotifications, watchWorkspace, setNotificationCopy, setTabBadge } from '../utils/notifications'
import type { AppState, Business, DecisionCard } from '../types/card'
import './Dashboard.css'
import { useT } from '../utils/i18n'
import { getLocale } from '../utils/locale'
import { displayName } from '../utils/names'
import { bringForward, pageShowing } from '../utils/desktop'
import { useRoute, useDesktop, useMinWidth, hashForCard, hashForMode, hashForScreen, hashForView, hashForWorkflow, hashForApp } from '../utils/route'
import { loadCardCache, saveCardCache } from '../utils/cardCache'
import { reconnectWatch, wakeWatch } from '../utils/resync'
import { needsLocalizing } from '../utils/language'
import { aiHeaders } from '../utils/aiKey'
import type { Screen, Mode } from '../utils/route'
import { playSound, soundForMessage, getOpenView, levelOf } from '../utils/sound'
import { loadMembers, mentionedRefs, mentionsEveryone } from '../utils/mentions'
import { loadRecent, rememberRecent } from '../utils/places'
import type { Place } from '../utils/places'
import { isMacPlatform, formatCombo, hasPrimaryMod, composing } from '../utils/keys'
import { tabWithin, TAB_STOPS } from '../utils/focusTrap'
import type { ChannelMessage } from '../types/card'
import { ForYou } from '../utils/forYou'
import { harnessApi, useWorkspaceMode } from '../utils/harness'
import { openAppActivityPush } from './DashboardPushNavigation'
import { connectionAbandoned, connectionFailed, connectionRecovered } from '../utils/connectionFailures'
import { useCardHistory } from '../utils/useCardHistory'

// The screens a person opens now and then load when they are opened: the
// first page is the conversation, not the settings behind it.
const Team = React.lazy(() => import('../screens/Team').then((m) => ({ default: m.Team })))
const Tools = React.lazy(() => import('../screens/Tools').then((m) => ({ default: m.Tools })))
const History = React.lazy(() => import('../screens/History').then((m) => ({ default: m.History })))
const NotificationSettings = React.lazy(() => import('../screens/NotificationSettings').then((m) => ({ default: m.NotificationSettings })))
const Plans = React.lazy(() => import('../screens/Plans').then((m) => ({ default: m.Plans })))
const Profile = React.lazy(() => import('../screens/Profile').then((m) => ({ default: m.Profile })))
const Insights = React.lazy(() => import('../screens/Insights').then((m) => ({ default: m.Insights })))
const Automations = React.lazy(() => import('../screens/Automations').then((m) => ({ default: m.Automations })))
const Playbook = React.lazy(() => import('../screens/Playbook').then((m) => ({ default: m.Playbook })))
const Agents = React.lazy(() => import('../screens/Agents').then((m) => ({ default: m.Agents })))
// The harness screens (docs/kylon-gap-plan.md): loaded only when opened.
const HarnessHome = React.lazy(() => import('../screens/HarnessHome').then((m) => ({ default: m.HarnessHome })))
const HarnessHub = React.lazy(() => import('../screens/Harness').then((m) => ({ default: m.HarnessHub })))
const HarnessApps = React.lazy(() => import('../screens/Harness').then((m) => ({ default: m.HarnessApps })))
const HarnessTemplateImport = React.lazy(() => import('../screens/Harness').then((m) => ({ default: m.HarnessTemplateImport })))
const HarnessApprovals = React.lazy(() => import('../screens/Harness').then((m) => ({ default: m.HarnessApprovals })))
const HarnessWorkflows = React.lazy(() => import('../screens/HarnessWorkflows').then((m) => ({ default: m.HarnessWorkflows })))
const HarnessSkills = React.lazy(() => import('../screens/HarnessAgents').then((m) => ({ default: m.HarnessSkills })))
const HarnessSkillImport = React.lazy(() => import('../screens/HarnessAgents').then((m) => ({ default: m.HarnessSkillImport })))
const HarnessAgents = React.lazy(() => import('../screens/HarnessAgents').then((m) => ({ default: m.HarnessAgents })))


interface Props {
  userId: string
  orgId: string
  relayUrl: string
  sessionToken: string
  onLogout: () => void
  onAccountDeleted?: () => void
  onSwitchOrg: (orgId: string) => void
  /// This account is no longer in the workspace on screen. The shell finds
  /// them another one.
  onLeft: () => void
}

type Panel = null | 'compose' | 'record'
// A full screen over the feed, as opposed to a sheet. These are the design's
// own screens — Tools, History, Notifications, Plan, You — and each one owns
// the viewport while it is open. Which one is open, and which card the feed
// is on, live in the URL (utils/route.ts): a reload, the back button and a
// pasted link all mean what they say.

// ⌘ on a Mac, Ctrl everywhere else, in every key the shell prints.
const isMac = isMacPlatform()

// What just happened, said back. English keys, translated where read.
const DECIDED_WORD: Record<string, string> = {
  approve: 'Approved', decline: 'Declined', reply: 'Replied', revise: 'Revision asked',
  choose: 'Chose', acknowledge: 'Acknowledged', delegate: 'Delegated', later: 'Deferred',
}

/// The shell around the feed. The feed is the screen; everything else —
/// telling your AI something, what you sent, what you decided, the team —
/// is a sheet over it that closes back to the feed.
const HARNESS_SCREENS = new Set<Screen>(['home', 'harness', 'apps', 'workflows', 'approvals', 'skills', 'hxagents', 'gateways'])
type Presence = { scope: symbol; entries: PresenceByUser } | { scope?: undefined }
const EMPTY_PRESENCE: PresenceByUser = {}
const PRESENCE_BATCH_MS = 32
const PRESENCE_FIRST_FLUSH_MS = 8

function debugEnabled() {
  return import.meta.env.VITE_DEBUG === 'true' || (typeof location !== 'undefined' && location.search.includes('debug'))
}

export const Dashboard: React.FC<Props> = ({ userId, orgId, relayUrl, sessionToken, onLogout, onAccountDeleted, onSwitchOrg, onLeft }) => {
  const t = useT()
  // The last snapshot this browser saw, until the relay sends a new one —
  // and instead of nothing when it cannot.
  const [state, setState] = useState<AppState>(() => ({ cardsById: loadCardCache(orgId) }))
  const [isConnected, setIsConnected] = useState(false)
  // A sound for a message that just arrived — decided here, where the
  // socket is, so it is heard whichever view is on screen. The same event
  // carries edits, reactions and pins; only a message new to this tab and
  // written in the last minute is news.
  const heard = useRef<Set<string>>(new Set())
  // What the server said is for this person, paired with the message
  // (forYou.ts): the desktop's notifications follow the phone's pushes.
  const forYou = useRef(new ForYou<ChannelMessage>())
  // By the relay's clock, not this machine's: one a minute off judged every
  // message too old to announce.
  const serverNow = () => wsClientRef.current?.serverNow() ?? Date.now()
  const soundFor = async (message: ChannelMessage) => {
    // Unsent: whatever this browser showed of it comes off the screen.
    if (message?.id && message.deleted) { closeMessageNotifications([message.id]); return }
    if (!message?.id || heard.current.has(message.id)) return
    heard.current.add(message.id)
    if (serverNow() - Date.parse(message.createdAt) > 60_000) return
    const people = await loadMembers(relayUrl.replace(/^ws/, 'http'), orgId, sessionToken).catch(() => [])
    const me = people.find((p) => p.mine)
    const mine = message.mine || Boolean(me && message.authorRef === me.ref)
    // Named, or everyone called with @channel / @all / @here.
    const mentionsMe = Boolean(me) && (mentionedRefs(message.body || '', people).includes(me!.ref) || mentionsEveryone(message.body || ''))
    const open = getOpenView() === message.channel && pageShowing() && document.hasFocus()
    const kind = soundForMessage({ mine, channel: message.channel, mentionsMe, kind: message.kind, parentId: message.parentId }, { level: levelOf(orgId, message.channel), open })
    if (kind) playSound(kind)
    // A direct message or an @mention, seen here: shown at once. Whatever
    // else the server says is for this person arrives as its own word and
    // is shown the same way (banner).
    if (kind === 'mention') banner(message)
  }
  // On the screen now, rather than a push's delay later, while nobody is
  // looking at this workspace. Only a person's message or an agent's answer
  // (not the AI's own notes), not yours, not a muted conversation's, and
  // once; one tab decides (notifications.ts).
  const banner = (message: ChannelMessage) => {
    if (message.deleted || message.mine) return
    // The AI's answer too: it is pushed to whoever asked (pushes.js).
    if (message.kind !== 'message' && message.kind !== 'agent' && message.kind !== 'ai') return
    if (serverNow() - Date.parse(message.createdAt) > 60_000) return
    if (levelOf(orgId, message.channel) === 'mute') return
    if (!forYou.current.take(message.id)) return
    const business = message.channel.startsWith('b:') ? businessesRef.current.find((b) => `b:${b.slug}` === message.channel) : undefined
    notifyMessage({
      id: message.id, orgId, channel: message.channel,
      author: message.authorName || message.agent?.name || t('a teammate'),
      where: business ? `#${business.name}` : null,
      body: message.body || '', hasFiles: Boolean(message.files?.length), createdAt: message.createdAt,
      thread: message.parentId || null,
    })
  }
  // The relay has sent its snapshot at least once. Before that the feed says
  // it is opening, not that it is empty — "All clear" on a cold start, half a
  // second before three cards arrive, is a lie told to exactly the person who
  // opened the app to see what is waiting.
  const [synced, setSynced] = useState(false)
  // Messages this browser could not deliver yet — a decision made while the
  // relay was unreachable. Shown, so the person knows it is on its way.
  const [unsent, setUnsent] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [workspaceBudgetNoticeRevision, setWorkspaceBudgetNoticeRevision] = useState<number | null>(null)
  const dismissedBudgetNoticeKeyRef = useRef<string | null>(null)
  // The decision just made, for six seconds: long enough to take it back. A
  // swipe is fast and a card leaves the screen the moment it is decided, so
  // without this a slip of the thumb is an approval nobody meant.
  const [undo, setUndo] = useState<{ cardId: string; action: string; title: string } | null>(null)
  const [panel, setPanel] = useState<Panel>(null)
  // ⌘K: one box that goes anywhere and finds anything.
  const [palette, setPalette] = useState(false)
  // The conversations it jumps to, as the list last told them: kept, not
  // drawn, so the list saying so on every change repaints nothing here.
  const placesRef = useRef<Place[]>([])
  const onPlaces = useCallback((next: Place[]) => { placesRef.current = next }, [])
  // Where you were lately, read as the palette opens.
  const recent = useMemo(() => (palette ? loadRecent(orgId) : []), [palette, orgId])
  const { route, navigate } = useRoute()
  const desktop = useDesktop()
  const screen: Screen | null = route.screen
  const [roomAgentProfile,setRoomAgentProfile]=useState<string|null>(null)
  const [businesses, setBusinesses] = useState<Business[]>([])
  // For a notification's "#channel", read from the socket's handler.
  const businessesRef = useRef<Business[]>([])
  businessesRef.current = businesses
  // Who is here right now, by login — the relay's word, shown as a dot.
  const [presence, setPresence] = useState<Presence>({})
  // The team's name, for the list's header. From /members, which is the one
  // read that carries it and is already membership-checked.
  const [orgName, setOrgName] = useState('')
  const [debugLog, setDebugLog] = useState<Array<{ timestamp: string; message: string }>>([])
  const showDebug = debugEnabled()
  // Bumped when the language changes, so cards re-read their localized text.
  const [localeVersion, setLocaleVersion] = useState(0)
  // The language changed from elsewhere — another device, adopted on focus.
  useEffect(() => {
    const on = () => setLocaleVersion((v) => v + 1)
    window.addEventListener('honmaru:locale', on)
    return () => window.removeEventListener('honmaru:locale', on)
  }, [])
  // Cards is one decision per screen; Classic is the same decisions as a list
  // you can scan. Remembered, because it is a way of working, not a detour.
  const storedMode: Mode = (() => {
    try { return localStorage.getItem('mode') === 'classic' ? 'classic' : 'cards' } catch { return 'cards' }
  })()
  const mode: Mode = route.mode ?? storedMode
  const switchMode = (next: Mode) => {
    try { localStorage.setItem('mode', next) } catch {}
    navigate(hashForMode(next))
  }
  // Where a screen's back button goes: to You when You opened it — the
  // chevron on Automations used to drop you on the feed, two steps from
  // where you were — and to the feed otherwise.
  // Words written in the list's "Your AI" conversation, sent through the
  // same composer everything else is.
  // A conversation open on a phone takes the whole screen, as a chat app's
  // does: no mode switch above it, no tab bar under its composer.
  const [immersive, setImmersive] = useState(false)
  const [composeSeed, setComposeSeed] = useState<{ id: string; text: string } | null>(null)
  const returnTo = useRef<Screen | null>(null)
  // The screens this app opened on top of where you were, in order: closing
  // the top one is a step back through history, as the browser's Back is,
  // so Back after closing does not open it again.
  const opened = useRef<string[]>([])
  useEffect(() => {
    const here = typeof location !== 'undefined' ? location.hash : ''
    while (opened.current.length && opened.current[opened.current.length - 1] !== here) opened.current.pop()
  }, [route])
  const setScreen = useCallback((next: Screen | null, from: Screen | null = null) => {
    returnTo.current = from
    if (next) opened.current.push(hashForScreen(next))
    navigate(next ? hashForScreen(next) : hashForMode(mode))
  }, [navigate, mode])
  const closeScreen = useCallback(() => {
    const back = returnTo.current
    const stack = opened.current
    const top = stack[stack.length - 1]
    // One step back lands exactly where closing should: on what was there
    // before this one screen, or on the screen that opened it.
    const toBase = !back && stack.length === 1
    const toOpener = Boolean(back && back !== screen && stack.length >= 2 && stack[stack.length - 2] === hashForScreen(back as Screen))
    if (top && top === location.hash && (toBase || toOpener)) {
      stack.pop()
      history.back()
      return
    }
    setScreen(back && back !== screen ? back : null)
  }, [setScreen, screen])
  // The card the URL names — from a notification tap, a pasted link, or a
  // row picked in the inbox.
  const focusCardId = route.cardId
  // A Jam to join — the phone app opens this in its own web view: the list
  // opens on the conversation and joins its Jam.
  useEffect(() => {
    const view = route.jamView
    if (!view) return
    try { localStorage.setItem('mode', 'classic'); sessionStorage.setItem('list.jamView', view) } catch {}
    window.dispatchEvent(new CustomEvent('honmaru:join-jam', { detail: view }))
    navigate(hashForMode('classic'), true)
  }, [route.jamView, navigate])
  // A conversation to open — "Message" on an agent: the list opens on it.
  useEffect(() => {
    const view = route.openView
    if (!view) return
    // In another workspace: switched to first, below, once they are known.
    if (route.openOrg && route.openOrg !== orgId) return
    try { localStorage.setItem('mode', 'classic'); sessionStorage.setItem('list.openView', view) } catch {}
    window.dispatchEvent(new CustomEvent('honmaru:open-view', { detail: view }))
    if(!route.fileId)navigate(hashForMode('classic'), true)
  }, [route.openView, route.openOrg, route.fileId, orgId, navigate])
  // A `?card=` link from before the hash routes: turned into one, once.
  useEffect(() => {
    try {
      const url = new URL(window.location.href)
      const legacy = url.searchParams.get('card')
      if (!legacy) return
      url.searchParams.delete('card')
      history.replaceState(null, '', url.pathname + url.search + hashForCard(legacy))
      navigate(hashForCard(legacy), true)
    } catch { /* nothing to translate */ }
  }, [navigate])

  const wsClientRef = useRef<WebSocketClient | null>(null)
  if (wsClientRef.current === null) wsClientRef.current = new WebSocketClient()

  // Hide the old socket's dots as soon as the session changes, before the
  // socket effect runs its cleanup and starts the next connection.
  const presenceScope = useMemo(() => Symbol(), [relayUrl, userId, orgId, sessionToken])
  const currentPresence = presence.scope === presenceScope ? presence.entries : EMPTY_PRESENCE

  const addDebugLog = useCallback((message: string) => {
    if (!debugEnabled()) return
    setDebugLog((logs) => [...logs.slice(-199), { timestamp: new Date().toLocaleTimeString(), message }])
  }, [])

  const relayHttpUrl = relayUrl.replace(/^ws/, 'http')
  const cardHistory = useCardHistory(relayHttpUrl, orgId, sessionToken)
  const { reset: resetHistory, remove: removeHistoryCard } = cardHistory
  useEffect(() => {
    if (screen === 'history' && cardHistory.next === undefined && cardHistory.status === 'idle') void cardHistory.load(state.cardsById)
  }, [screen, cardHistory.next, cardHistory.status, cardHistory.load, state.cardsById])
  // Simple or harness (docs/kylon-gap-plan.md): what the rail offers.
  const jamSnapshot=useJamSnapshot(JSON.stringify([relayUrl,userId,orgId,sessionToken]))
  const { mode: workspaceMode, simpleOnly, loaded: workspaceModeLoaded,offline:workspaceModeOffline,error:workspaceModeError,retry:retryWorkspaceMode,setSimpleOnly } = useWorkspaceMode(relayHttpUrl, orgId, sessionToken)
  const voiceApi = useMemo(() => harnessApi(relayHttpUrl, orgId, sessionToken), [relayHttpUrl, orgId, sessionToken])
  const workspaceBudgetNoticeScope = JSON.stringify([relayHttpUrl, orgId, userId, sessionToken])
  const workspaceBudgetNoticeContextRef = useRef({ scope: workspaceBudgetNoticeScope, workspaceMode, simpleOnly, workspaceModeLoaded })
  workspaceBudgetNoticeContextRef.current = { scope: workspaceBudgetNoticeScope, workspaceMode, simpleOnly, workspaceModeLoaded }
  const workspaceBudgetRequestRef = useRef(0)
  const restoreWorkspaceBudgetNotice = useCallback(async () => {
    const request = ++workspaceBudgetRequestRef.current
    if (!workspaceModeLoaded || workspaceMode !== 'harness' || simpleOnly || !orgId || !sessionToken) return
    const fence = sessionFence(relayHttpUrl, sessionToken)
    try {
      const response = await fetch(`${relayHttpUrl}/orgs/ai?orgId=${encodeURIComponent(orgId)}`, {
        headers: { 'x-session-token': sessionToken },
      })
      if (!response.ok || !fence.current() || request !== workspaceBudgetRequestRef.current) return
      const status = await response.json()
      const current = workspaceBudgetNoticeContextRef.current
      const revision = status?.aiBudget?.revision
      if (!fence.current() || !isWorkspaceBudgetNoticeContextCurrent({
        request, latestRequest: workspaceBudgetRequestRef.current, expectedScope: workspaceBudgetNoticeScope,
        currentScope: current.scope, workspaceMode: current.workspaceMode, simpleOnly: current.simpleOnly,
        workspaceModeLoaded: current.workspaceModeLoaded,
      })
        || !Number.isSafeInteger(revision)) return
      const shouldShow = shouldRestoreWorkspaceBudgetNotice({
        workspaceMode, simpleOnly, canEdit: status?.canEdit, aiBudget: status?.aiBudget,
      })
      const dismissalKey = workspaceBudgetNoticeDismissalKey(workspaceBudgetNoticeScope, revision)
      setWorkspaceBudgetNoticeRevision(shouldShow && dismissedBudgetNoticeKeyRef.current !== dismissalKey ? revision : null)
    } catch { /* relay may be offline; the durable status will be retried on resync */ }
    finally { fence.release() }
  }, [relayHttpUrl, orgId, userId, sessionToken, workspaceMode, simpleOnly, workspaceModeLoaded, workspaceBudgetNoticeScope])
  useEffect(() => {
    setWorkspaceBudgetNoticeRevision(null)
    void restoreWorkspaceBudgetNotice()
    return () => { workspaceBudgetRequestRef.current++ }
  }, [restoreWorkspaceBudgetNotice])
  useEffect(() => {
    window.addEventListener('honmaru:resync', restoreWorkspaceBudgetNotice)
    return () => window.removeEventListener('honmaru:resync', restoreWorkspaceBudgetNotice)
  }, [restoreWorkspaceBudgetNotice])
  const dismissWorkspaceBudgetNotice = useCallback(() => {
    if (workspaceBudgetNoticeRevision !== null) dismissedBudgetNoticeKeyRef.current = workspaceBudgetNoticeDismissalKey(workspaceBudgetNoticeScope, workspaceBudgetNoticeRevision)
    setWorkspaceBudgetNoticeRevision(null)
  }, [workspaceBudgetNoticeScope, workspaceBudgetNoticeRevision])
  useEffect(()=>{if(route.appSource && route.appOrg===orgId && workspaceModeLoaded && workspaceMode!=='harness')navigate(hashForMode('classic'),true)},[route.appSource,route.appOrg,orgId,workspaceModeLoaded,workspaceMode,navigate])
  useEffect(() => {
    if (simpleOnly && screen && screen !== 'harness' && HARNESS_SCREENS.has(screen)) closeScreen()
  }, [simpleOnly, screen, closeScreen])
  // Harness starts in chat; explicit conversation and tool links still work.
  const [harnessNewRequest, setHarnessNewRequest] = useState(0)
  const [harnessHomeRequest, setHarnessHomeRequest] = useState(0)
  const [paletteFile, setPaletteFile] = useState<{id:string;scope:string}|null>(null)
  const paletteFilesApi = useMemo(() => workspaceFileApi(relayHttpUrl, orgId, sessionToken), [relayHttpUrl, orgId, sessionToken])
  const landedHome = useRef(false)
  useEffect(() => {
    if (workspaceMode !== 'harness' || landedHome.current) return
    landedHome.current = true
    const initialPlace = window.location.hash.replace(/^#\/?/, '')
    if (!initialPlace || initialPlace === 'home') navigate(hashForMode('classic'))
  }, [workspaceMode, setScreen])

  // Cards waiting on you: counted on the tab, and a card that stops waiting
  // (decided here, on a phone, or taken back) takes its notification with it.
  const waitingIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    const cards = Object.values(state.cardsById || {})
    const pending = cards.filter((c) => c.status === 'pending' && c.recipientUserID === userId)
    const now = new Set(pending.map((c) => c.id))
    closeCardNotifications([...waitingIds.current].filter((id) => !now.has(id)))
    waitingIds.current = now
    setTabBadge(pending.length)
    return () => setTabBadge(0)
  }, [state, userId])
  // This tab takes part in choosing which tab notifies for the workspace,
  // and clears what came in while away once it is looked at again.
  useEffect(() => watchWorkspace(orgId), [orgId])
  useEffect(() => {
    if (synced) saveCardCache(orgId, state.cardsById || {})
  }, [state, synced, orgId])

  useEffect(() => {
    const wsClient = wsClientRef.current!
    let ignore = false
    let presenceConnected = false
    let pendingPresence: PresenceByUser | null = null
    let presenceTimer: ReturnType<typeof setTimeout> | null = null
    const clearPresenceTimer = () => {
      if (presenceTimer !== null) clearTimeout(presenceTimer)
      presenceTimer = null
    }
    const discardPresenceBatch = () => {
      clearPresenceTimer()
      pendingPresence = null
    }
    const publishPresence = () => {
      const batch = pendingPresence
      pendingPresence = null
      if (ignore || !batch) return
      setPresence((previous) => {
        const entries = previous.scope === presenceScope ? previous.entries : EMPTY_PRESENCE
        return Object.keys(batch).some((who) => entries[who] !== batch[who])
          ? { scope: presenceScope, entries: { ...entries, ...batch } }
          : previous
      })
    }
    const flushPresence = () => {
      clearPresenceTimer()
      if (ignore || !pendingPresence) return
      // Keep collecting after every flush. An empty window ends the burst.
      presenceTimer = setTimeout(flushPresence, PRESENCE_BATCH_MS)
      publishPresence()
    }
    const flushFirstPresence = () => {
      // Fast joins can finish early. Keep the rest of the first window open
      // even when no peers arrived, so paced frames still share a batch.
      presenceTimer = setTimeout(flushPresence, PRESENCE_BATCH_MS - PRESENCE_FIRST_FLUSH_MS)
      publishPresence()
    }
    const flushVisiblePresence = () => {
      // Background timers can be throttled. Show the latest dots on return.
      if (document.visibilityState === 'visible' && pendingPresence) flushPresence()
    }
    document.addEventListener('visibilitychange', flushVisiblePresence)
    let previousCards: AppState['cardsById'] | null = null
    wsClient.onStateChange = (newState) => {
      if (ignore) return
      // The first snapshot is a baseline; subsequent snapshots also catch
      // requests and replies received while this socket was reconnecting.
      if (previousCards) for (const card of Object.values(newState.cardsById || {})) {
        const prior = previousCards[card.id]
        const title = card.localized?.[getLocale()]?.title || card.title
        // A reminder is addressed to yourself, and is still news.
        const reminder = Boolean((card as { reminder?: unknown }).reminder)
        if (!prior && card.recipientUserID === userId && (card.senderUserID !== userId || reminder) && card.status === 'pending') {
          notifyNewDecision(title, card.requestedBy?.name || displayName(card.senderUserID), card.id, orgId)
        }
        if (card.senderUserID === userId && card.decision && card.decision.actorUserID !== userId &&
          card.decision.decidedAt !== prior?.decision?.decidedAt) {
          notifyDecisionReply(title, card.id, orgId)
          if (serverNow() - Date.parse(card.decision.decidedAt) < 60_000) playSound('reply')
        }
      }
      previousCards = newState.cardsById
      setState(newState)
    }
    wsClient.onSynced = () => {
      if (ignore) return
      setSynced(true)
      resetHistory()
      setFetched(null)
      jamSnapshot.reset()
      // A new socket is in no Jam: a call this tab was in joins again.
      window.dispatchEvent(new CustomEvent('honmaru:jam', { detail: { name: 'reset', value: {} } }))
    }
    wsClient.onJam = (name, value) => {
      if (!ignore) {jamSnapshot.receive(name,value);window.dispatchEvent(new CustomEvent('honmaru:jam', { detail: { name, value } }))}
    }
    wsClient.onOutboxChange = (n) => { if (!ignore) setUnsent(n) }
    wsClient.onCardCreated = (card) => {
      if (ignore) return
      addDebugLog(`Card created: ${card.id}`)
      if (card.recipientUserID === userId && card.status === 'pending') {
        // Your own note to yourself does not need announcing to you — but a
        // reminder you asked for does.
        if (card.senderUserID !== userId || (card as { reminder?: unknown }).reminder) playSound('decision')
      }
    }
    wsClient.onCardUpdated = (card) => { if (!ignore) addDebugLog(`Card updated: ${card.id}`) }
    wsClient.onCardDeleted = (cardId) => {
      if (ignore) return
      removeHistoryCard(cardId)
      setFetched((previous) => previous?.id === cardId ? { id: cardId, card: null } : previous)
      addDebugLog(`Card deleted: ${cardId}`)
    }
    wsClient.onPresence = (who, status) => {
      if (ignore || !presenceConnected) return
      addDebugLog(`Presence: ${who} → ${status}`)
      const batch = pendingPresence ??= Object.create(null)
      batch[who] = status === 'online' ? 'online' : 'offline'
      // A join sends one frame per peer. Show the first status as soon as
      // it arrives in a visible tab, then collect frames in fixed windows.
      if (presenceTimer !== null) return
      if (document.visibilityState === 'visible') {
        presenceTimer = setTimeout(flushFirstPresence, PRESENCE_FIRST_FLUSH_MS)
        publishPresence()
      } else presenceTimer = setTimeout(flushPresence, PRESENCE_BATCH_MS)
    }
    // A comment or a reaction: the thread under the open card listens for
    // its own card; the counts ride in on the card update that follows.
    wsClient.onComment = (cardId, comment) => {
      if (ignore) return
      window.dispatchEvent(new CustomEvent('honmaru:comment', { detail: { cardId, comment } }))
    }
    wsClient.onBusinesses = (list, partial) => {
      if (ignore) return
      // Told only the public channels: ask for our own list, private ones too.
      if (partial) window.dispatchEvent(new Event('honmaru:reload-businesses'))
      else setBusinesses(list)
    }
    wsClient.onChannelGroup = (group) => {
      if (!ignore) window.dispatchEvent(new CustomEvent('honmaru:channel-group', { detail: group }))
    }
    // Something said in a channel: the list listens for its own.
    wsClient.onChannelMessage = (message, inboxScoped) => {
      if (ignore) return
      window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: inboxScoped ? { ...message, inboxScoped } : message }))
      if (message?.id && !message.deleted) {
        const ready = forYou.current.message(message)
        if (ready) banner(ready)
      }
      void soundFor(message)
    }
    wsClient.onMessageForYou = ({ id, reason }) => {
      if (ignore) return
      const ready = forYou.current.flag(id, reason)
      if (ready) banner(ready)
    }
    wsClient.onChannelProgress = (progress) => {
      if (ignore) return
      window.dispatchEvent(new CustomEvent('honmaru:channel-progress', { detail: progress }))
    }
    // Somebody typing: the list shows it where they are typing.
    wsClient.onTyping = (typing) => {
      if (!ignore) window.dispatchEvent(new CustomEvent('honmaru:typing', { detail: typing }))
    }
    wsClient.onReaction = (cardId, emoji, on, by, reactions) => {
      if (ignore) return
      window.dispatchEvent(new CustomEvent('honmaru:reaction', { detail: { cardId, emoji, on, by, reactions } }))
    }
    wsClient.onError = (message) => { if (!ignore) { setError(message); addDebugLog(`Error: ${message}`) } }
    // The relay will not have this socket, and will not have the next one
    // either. Retrying is not the answer to any of these — where the answer is
    // "you belong somewhere else now", go there; otherwise say so and stop.
    wsClient.onRefused = (message, code) => {
      if (ignore) return
      // Refused is an answer, not a failure to reach the relay.
      connectionAbandoned('relay')
      setError(message)
      addDebugLog(`Refused: ${code || 'no code'} — ${message}`)
      if (code === 'not-a-member' || code === 'sign-in-required') onLeft()
      // This workspace's login rules have ended the sign-in: out, with why.
      if (code === 'session-policy' || code === 'sso-required' || code === 'sso-reauth') {
        const base=relayUrl.replace(/^ws/, 'http')
        const fence=sessionFence(base,sessionToken)
        try {
          if (fence.current() && code === 'session-policy') window.dispatchEvent(new CustomEvent('honmaru:session-policy', { detail: { orgId,base } }))
          if (fence.current() && (code === 'sso-required' || code === 'sso-reauth')) window.dispatchEvent(new CustomEvent('honmaru:sso-required', { detail: { orgId,base,start: `/sso/start?orgId=${encodeURIComponent(orgId)}` } }))
        } finally { fence.release() }
      }
    }
    wsClient.onToolCallResult = (toolCallId) => { if (!ignore) addDebugLog(`Tool result: ${toolCallId}`) }
    // Back after a drop: what was said in the channels meanwhile did not
    // come over the socket, and the join does not replay it. The list reads
    // it again.
    const back = reconnectWatch()
    wsClient.onConnectionChange = (connected) => {
      if (ignore) return
      presenceConnected = connected
      setIsConnected(connected)
      if (connected) setError(null)
      // Cut off, nobody is known to be here: presence only moves when
      // someone comes or goes, and whoever went while the socket was down
      // would stay green. The relay says who is here again on the next join.
      else {
        discardPresenceBatch()
        setPresence({})
      }
      // How long the relay could not be reached, and why, kept until it can
      // be sent (connectionFailures.ts). Every failed retry lands here too;
      // only the first opens the outage.
      if (connected) connectionRecovered('relay')
      else void connectionFailed('relay', relayUrl.replace(/^ws/, 'http'))
      addDebugLog(connected ? `Connected to ${relayUrl}` : 'Disconnected — will retry')
      if (back(connected)) window.dispatchEvent(new Event('honmaru:resync'))
    }
    setSynced(false)
    jamSnapshot.reset()
    // Another workspace's socket: its people, not the last one's.
    setPresence({})
    wsClient.connect(relayUrl, userId, orgId, sessionToken).catch((err) => {
      if (ignore) return
      // A socket that fails hands back an Event, not an Error, and "[object
      // Event]" tells nobody anything. Offline is the usual reason, and has
      // its own sentence.
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false
      const message = err instanceof Error ? err.message : ''
      setError(offline
        ? t('You are offline. What you decide will be sent when you are back.')
        : (message ? t('Could not connect: {why}', { why: message }) : t('Could not connect. Retrying.')))
    })
    const jamSend = (e: Event) => {
      const { type, payload } = (e as CustomEvent<{ type: string; payload: unknown }>).detail || {}
      if (type) wsClient.sendJam(type, payload)
    }
    window.addEventListener('honmaru:jam-send', jamSend)
    const desktopJoin = (e: Event) => {
      const { jobId } = (e as CustomEvent<{ jobId: string }>).detail || {}
      if (jobId) wsClient.sendDesktopJoin(jobId)
    }
    window.addEventListener('honmaru:desktop-join', desktopJoin)
    const desktopControl = (e: Event) => {
      const { jobId, action } = (e as CustomEvent<{ jobId: string; action: unknown }>).detail || {}
      if (jobId && action) wsClient.sendJam('desktop_control', { jobId, action })
    }
    window.addEventListener('honmaru:desktop-control', desktopControl)
    const typingSend = (e: Event) => {
      const { channel, parentId, stop } = (e as CustomEvent<{ channel: string; parentId: string | null; stop: boolean }>).detail || {}
      if (channel) wsClient.sendTyping(channel, parentId ?? null, Boolean(stop))
    }
    window.addEventListener('honmaru:typing-send', typingSend)
    return () => {
      ignore = true
      discardPresenceBatch()
      document.removeEventListener('visibilitychange', flushVisiblePresence)
      connectionAbandoned('relay')
      window.removeEventListener('honmaru:jam-send', jamSend)
      window.removeEventListener('honmaru:desktop-join', desktopJoin)
      window.removeEventListener('honmaru:desktop-control', desktopControl)
      window.removeEventListener('honmaru:typing-send', typingSend)
      wsClient.disconnect()
    }
  }, [relayUrl, userId, orgId, sessionToken, presenceScope, addDebugLog, onLeft, resetHistory, removeHistoryCard])

  // Using the app, here: the relay is told at most every thirty seconds, so
  // a message for you reaches your phone only when you are not at a screen.
  // A tab left open in the background is not using it.
  useEffect(() => {
    let last = 0
    const seen = () => {
      if (!pageShowing()) return
      const now = Date.now()
      if (now - last < 30_000) return
      if (wsClientRef.current?.sendJam('activity', { client: 'web' })) last = now
    }
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'focus'] as const
    for (const e of events) window.addEventListener(e, seen, { passive: true })
    document.addEventListener('visibilitychange', seen)
    return () => {
      for (const e of events) window.removeEventListener(e, seen)
      document.removeEventListener('visibilitychange', seen)
    }
  }, [])
  // Back after a while away — a closed lid, a locked phone — the socket may
  // have slept through what was said without ever dropping: the list reads
  // it again, as after a reconnect.
  useEffect(() => {
    const woke = wakeWatch()
    const on = () => { if (woke(pageShowing(), Date.now())) window.dispatchEvent(new Event('honmaru:resync')) }
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])

  // A notification tapped while a tab is open: the service worker tells us
  // which card, rather than opening a second tab.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const onMessage = (event: MessageEvent) => {
      if (openAppActivityPush(event.data, { bringForward, closePanel: () => setPanel(null), navigate })) return
      // In the desktop app the window may be in the tray: out it comes.
      if (event.data?.type === 'open-card' || event.data?.type === 'open-message') bringForward()
      if (event.data?.type === 'open-card' && event.data.cardId) { setPanel(null); navigate(hashForCard(event.data.cardId, typeof event.data.orgId === 'string' ? event.data.orgId : null)) }
      // The worker sends the message's address with its workspace, so one
      // from another workspace switches to it rather than finding nothing.
      if (event.data?.type === 'open-message' && event.data.messageId) { setPanel(null); window.location.hash = typeof event.data.hash === 'string' && event.data.hash.startsWith('#/m/') ? event.data.hash : `#/m/${encodeURIComponent(event.data.messageId)}` }
    }
    navigator.serviceWorker.addEventListener('message', onMessage)
    return () => navigator.serviceWorker.removeEventListener('message', onMessage)
  }, [navigate])

  // The language is the account's, not this browser's: it is read from the
  // Worker when the app opens (App.tsx) and written only when the person
  // chooses one. Pushing the browser's language on every load overwrote a
  // choice made on the phone, and the screens stayed in English.

  // The org's businesses, for turning a slug on a card into its name. Nobody
  // picks one; the AI files every card in the background.
  const loadBusinesses = useCallback(async () => {
    try {
      const res = await fetch(`${relayHttpUrl}/businesses?orgId=${encodeURIComponent(orgId)}`, {
        headers: { 'x-session-token': sessionToken },
      })
      if (res.ok) setBusinesses((await res.json()).businesses || [])
    } catch { /* a label is a convenience */ }
  }, [relayHttpUrl, orgId, sessionToken])
  useEffect(() => { loadBusinesses() }, [loadBusinesses])
  useEffect(() => {
    const on = () => { void loadBusinesses() }
    window.addEventListener('honmaru:reload-businesses', on)
    return () => window.removeEventListener('honmaru:reload-businesses', on)
  }, [loadBusinesses])
  // Every workspace this person is in, with its name and mark, for the
  // switcher at the top of the rail. Re-read when the team screen changes
  // a name or a logo (it says so through a window event).
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  // Your own name and photo, for the rail.
  const [myFace, setMyFace] = useState<{ name: string; url: string | null }>({ name: '', url: null })
  // Your status, open from your avatar: the top bar's on a phone, the one
  // at the foot of the rail on a laptop — where the top bar's is not drawn,
  // and the rail's opens this instead of the You screen, which the popover
  // still leads to. On a phone in the list neither is drawn: the list's own
  // You tab, along the bottom, opens it there.
  const [statusFrom, setStatusFrom] = useState<null | 'top' | 'rail' | 'tabs'>(null)
  const avatarButton = useRef<HTMLButtonElement>(null)
  const railAvatar = useRef<HTMLButtonElement>(null)
  const listYou = useRef<HTMLElement | null>(null)
  const railed = useMinWidth(720)
  // It belongs to where it was opened: going somewhere else — another
  // workspace, a screen, the other view, a card from a link — closes it,
  // as does the window crossing 720px, where the avatar it sits beside
  // is hidden and another drawn.
  useEffect(() => { setStatusFrom(null) }, [orgId, screen, mode, focusCardId, railed])
  // Notifications paused: said at the top, with a way out.
  const [quiet, setQuiet] = useState<QuietState>(getQuietState())
  useEffect(() => onQuietChange(() => setQuiet({ ...getQuietState() })), [])
  useEffect(() => {
    if (!quiet.pausedUntil) return
    const left = Date.parse(quiet.pausedUntil) - Date.now()
    if (left <= 0) return
    const id = setTimeout(() => setQuiet({ ...getQuietState() }), Math.min(left + 500, 2 ** 31 - 1))
    return () => clearTimeout(id)
  }, [quiet.pausedUntil])
  const resumeNotifications = async () => {
    const res = await fetch(`${relayHttpUrl}/me`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-session-token': sessionToken }, body: JSON.stringify({ pausedUntil: null }) }).catch(() => null)
    if (res?.ok) setQuietState({ ...getQuietState(), pausedUntil: null })
  }
  const translationOwner = JSON.stringify([relayHttpUrl, sessionToken, userId])
  const translationOwnerRef = useRef(translationOwner)
  translationOwnerRef.current = translationOwner
  const [translationPreference, setTranslationPreference] = useState<{ owner: string; enabled: boolean; revision: number } | null>(null)
  const translationPreferenceVersion = useRef(0)
  const savedTranslationPreference = (enabled: boolean) => {
    if (translationOwnerRef.current !== translationOwner) return
    translationPreferenceVersion.current += 1
    setTranslationPreference({ owner: translationOwner, enabled, revision: translationPreferenceVersion.current })
  }
  const loadWorkspaces = useCallback(async () => {
    const preferenceVersion = translationPreferenceVersion.current

    try {
      const res = await fetch(`${relayHttpUrl}/me`, { headers: { 'x-session-token': sessionToken } })
      if (!res.ok) return
      const me = await res.json()
      if (translationOwnerRef.current !== translationOwner) return
      if (preferenceVersion === translationPreferenceVersion.current) {
        translationPreferenceVersion.current += 1
        setTranslationPreference({ owner: translationOwner, enabled: me.translateMessages !== false, revision: translationPreferenceVersion.current })
      }
      if (Array.isArray(me.orgs)) setWorkspaces(me.orgs)
      setQuietState({ pausedUntil: me.notifyPausedUntil || null, schedule: me.notifySchedule || null })
      setNotificationCopy(me.notificationCopy)
      setMyFace({ name: me.name || '', url: me.avatarUrl || null })
    } catch { /* the switcher shows what it last knew */ }
    // Read again when the language changes, for the notification words, and
    // on every switch: a workspace just made or joined is in the list at once.
  }, [relayHttpUrl, sessionToken, localeVersion, orgId, translationOwner])
  useEffect(() => { void loadWorkspaces() }, [loadWorkspaces])
  useEffect(() => {
    const onChange = () => { void loadWorkspaces() }
    window.addEventListener('honmaru:workspace', onChange)
    return () => window.removeEventListener('honmaru:workspace', onChange)
  }, [loadWorkspaces])
  // A channel made, renamed or deleted: the reply carries the whole list,
  // and the room hears it as well (below), so every open list agrees.
  const channelCall = useCallback(async (method: 'POST' | 'PUT' | 'DELETE', body: Record<string, unknown>): Promise<string | null> => {
    try {
      const res = await fetch(`${relayHttpUrl}/businesses`, {
        method,
        headers: { 'content-type': 'application/json', 'x-session-token': sessionToken },
        body: JSON.stringify({ orgId, ...body }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) return data.message || t('That did not save.')
      if (Array.isArray(data.businesses)) setBusinesses(data.businesses)
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }, [relayHttpUrl, orgId, sessionToken, t])
  useEffect(() => {
    let ignore = false
    fetch(`${relayHttpUrl}/members?orgId=${encodeURIComponent(orgId)}`, { headers: { 'x-session-token': sessionToken } })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (!ignore && data && typeof data.name === 'string') setOrgName(data.name) })
      .catch(() => { /* the header falls back to a generic name */ })
    return () => { ignore = true }
  }, [relayHttpUrl, orgId, sessionToken])
  useEffect(() => {
    const known = new Set(businesses.map((b) => b.slug))
    if (Object.values(state.cardsById || {}).some((c) => c.business && !known.has(c.business))) loadBusinesses()
  }, [state, businesses, loadBusinesses])
  // A link to a conversation in another of your workspaces: go there, and
  // the list opens it once that workspace has loaded. One you are not in
  // opens nothing: a `b:general` here is not the one the link meant.
  useEffect(() => {
    const view = route.openView
    const org = route.openOrg
    if (!view || !org || org === orgId) return
    if (!workspaces.length) return
    if (workspaces.some((w) => w.id === org)) {
      try { localStorage.setItem('mode', 'classic'); sessionStorage.setItem('list.openView', view) } catch {}
      if(!route.fileId)navigate(hashForMode('classic'), true)
      onSwitchOrg(org)
      return
    }
    navigate(hashForMode('classic'), true)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.openView, route.openOrg, workspaces.length, orgId, navigate])
  useEffect(() => {
    if (!route.appId || !route.appOrg || route.appOrg === orgId || !workspaces.length) return
    if (workspaces.some(w => w.id === route.appOrg)) onSwitchOrg(route.appOrg)
    else navigate('#/apps', true)
  }, [route.appId, route.appOrg, orgId, workspaces, onSwitchOrg, navigate])
  useEffect(() => {
    if (!route.workflowId || !route.workflowOrg || route.workflowOrg === orgId || !workspaces.length) return
    if (workspaces.some(w => w.id === route.workflowOrg)) onSwitchOrg(route.workflowOrg)
    else navigate('#/workflows', true)
  }, [route.workflowId, route.workflowOrg, orgId, workspaces, onSwitchOrg, navigate])
  useEffect(() => {
    if (!route.threadId || !route.threadOrg || route.threadOrg === orgId || !workspaces.length) return
    if (workspaces.some(w => w.id === route.threadOrg)) onSwitchOrg(route.threadOrg)
    else navigate('#/list', true)
  }, [route.threadId, route.threadOrg, orgId, workspaces, onSwitchOrg, navigate])
  // A card in another of your workspaces (a notification from there): go
  // there, and the card opens once it has loaded. One you are not in drops
  // the workspace and looks here, as a plain card link does.
  useEffect(() => {
    const id = route.cardId
    const org = route.cardOrg
    if (!id || !org) return
    if (org !== orgId) {
      if (!workspaces.length) return
      if (workspaces.some((w) => w.id === org)) onSwitchOrg(org)
    }
    navigate(hashForCard(id), true)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.cardId, route.cardOrg, workspaces.length, orgId, navigate])
  // A link to a message: the list opens where it is, then the address goes
  // back to the list's own, so a reload does not jump again.
  useEffect(() => {
    const id = route.messageId
    if (!id) return
    // Said in another of your workspaces: go there first; the list finds
    // the message once that workspace has loaded. Until your workspaces are
    // known, wait for them.
    const org = route.messageOrg
    if (org && org !== orgId) {
      if (!workspaces.length) return
      if (workspaces.some((w) => w.id === org)) {
        try { localStorage.setItem('mode', 'classic'); sessionStorage.setItem('list.jumpId', id) } catch {}
        navigate(hashForMode('classic'), true)
        onSwitchOrg(org)
        return
      }
    }
    try { localStorage.setItem('mode', 'classic'); sessionStorage.setItem('list.jumpId', id) } catch {}
    window.dispatchEvent(new CustomEvent('honmaru:open-message-id', { detail: id }))
    navigate(hashForMode('classic'), true)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.messageId, route.messageOrg, workspaces.length, orgId, navigate])

  // ⌘/ — every key the app answers to, in one place.
  const [shortcuts, setShortcuts] = useState(false)
  // It takes focus when it opens, so its own Escape is heard, and hands it
  // back when it closes — unless something else has taken it since.
  const shortcutsSheet = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!shortcuts) return
    const before = document.activeElement as HTMLElement | null
    shortcutsSheet.current?.focus()
    return () => {
      const now = document.activeElement
      if (!now || now === document.body || shortcutsSheet.current?.contains(now)) before?.focus?.()
    }
  }, [shortcuts])
  useEffect(() => {
    const on = () => setShortcuts(true)
    window.addEventListener('honmaru:shortcuts', on)
    return () => window.removeEventListener('honmaru:shortcuts', on)
  }, [])

  // Escape closes whatever is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      // Native dialogs own Escape, including after a file picker returns focus
      // to the document. Their cancel event closes the dialog, not this screen.
      if (e.key === 'Escape' && (e.defaultPrevented || document.querySelector('dialog[open]'))) return
      const mod = hasPrimaryMod(e, isMac)
      // The shortcuts sheet is on top. ⌘K must not open the palette over it.
      if (shortcuts) {
        const sheet = shortcutsSheet.current
        if (mod && (e.key === 'k' || e.key === 'K' || e.key === '/')) { e.preventDefault(); setShortcuts(false); return }
        if (e.key === 'Escape') setShortcuts(false)
        else if (e.key === 'Tab' && sheet && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault()
          const stops = Array.from(sheet.querySelectorAll<HTMLElement>(TAB_STOPS))
          const to = tabWithin(stops, document.activeElement as HTMLElement | null, e.shiftKey) ?? sheet
          to.focus()
        }
        return
      }
      if (mod && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); setPalette((p) => !p); return }
      if (mod && e.key === '/') { e.preventDefault(); setShortcuts((o) => !o); return }
      if (palette) return
      if (e.key === 'Escape' && !composing(e)) { setPanel(null); if (screen) closeScreen() }
      else if (e.key === 'n' && !panel && !screen && !(e.target as HTMLElement)?.matches('input, textarea')) { e.preventDefault(); setPanel('compose') }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [panel, screen, setScreen, closeScreen, palette, shortcuts])
  const pickFromPalette = useCallback((action: PaletteAction) => {
    setPalette(false)
    setPanel(null)
    if (action.kind === 'card') { try { localStorage.setItem('mode', 'cards') } catch {}; navigate(hashForCard(action.cardId)) }
    else if (action.kind === 'screen') navigate(hashForScreen(action.screen))
    else if (action.kind === 'feed') { try { localStorage.setItem('mode', 'cards') } catch {}; navigate(hashForMode('cards')) }
    else if (action.kind === 'list') { try { localStorage.setItem('mode', 'classic') } catch {}; navigate(hashForMode('classic')) }
    else if (action.kind === 'compose') { navigate(hashForMode('cards')); setPanel('compose') }
    // A conversation opens the way a link to one does (and "Message" on an
    // agent): the list picks it up whether or not it is on screen yet. With
    // the list already here it is told directly: a link's #/c/… would be a
    // step in the history that the address at once turns back into #/list,
    // and Back would go nowhere.
    else if (action.kind === 'view') {
      if (mode !== 'classic') { navigate(hashForView(action.view)); return }
      try { sessionStorage.setItem('list.openView', action.view) } catch {}
      window.dispatchEvent(new CustomEvent('honmaru:open-view', { detail: action.view }))
      if (screen) navigate(hashForMode('classic'))
    }
    else if (action.kind === 'message') {
      // The list opens the conversation and goes to the message; if it is
      // not mounted yet it picks the target up when it is.
      const target = { view: action.view, id: action.id, parentId: action.parentId || null }
      try { localStorage.setItem('mode', 'classic'); sessionStorage.setItem('list.jump', JSON.stringify(target)) } catch {}
      navigate(hashForMode('classic'))
      setTimeout(() => window.dispatchEvent(new CustomEvent('honmaru:open-message', { detail: target })), 150)
    }
    else if (action.kind === 'appRecord') navigate(hashForApp(action.appId, orgId, { tableId: action.tableId, rowId: action.rowId }, 'data'))
    else if (action.kind === 'file') setPaletteFile({id:action.fileId,scope:action.scope})
  }, [navigate, mode, screen, orgId])

  // A toast that stays until clicked is a banner. Errors clear themselves.
  useEffect(() => {
    if (!error) return
    const id = setTimeout(() => setError(null), 8000)
    return () => clearTimeout(id)
  }, [error])
  useEffect(() => {
    if (!undo) return
    const id = setTimeout(() => setUndo(null), 6000)
    return () => clearTimeout(id)
  }, [undo])
  useEffect(() => {
    const onWorkspaceBudget = (event: Event) => {
      const detail = (event as CustomEvent<{ orgId?: string; revision?: number }>).detail
      if (detail?.orgId !== orgId || !Number.isSafeInteger(detail?.revision)
        || !workspaceModeLoaded || workspaceMode !== 'harness' || simpleOnly) return
      const dismissalKey = workspaceBudgetNoticeDismissalKey(workspaceBudgetNoticeScope, detail.revision!)
      if (dismissedBudgetNoticeKeyRef.current !== dismissalKey) setWorkspaceBudgetNoticeRevision(detail.revision!)
    }
    window.addEventListener('honmaru:workspace-ai-budget-reached', onWorkspaceBudget)
    return () => window.removeEventListener('honmaru:workspace-ai-budget-reached', onWorkspaceBudget)
  }, [orgId, workspaceModeLoaded, workspaceMode, simpleOnly, workspaceBudgetNoticeScope])

  /// "Ask anything" on a card: a question, answered from the card and what
  /// the team decided before — not routed to somebody as a new card. The
  /// answer lands under the card; nothing is created.
  const [answers, setAnswers] = useState<Record<string, Answer>>({})
  const handleAsk = useCallback(async (text: string, card: DecisionCard) => {
    setAnswers((prev) => ({ ...prev, [card.id]: { question: text, answer: null, related: [], busy: true } }))
    try {
      const res = await fetch(`${relayHttpUrl}/ai/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session-token': sessionToken, ...aiHeaders() },
        body: JSON.stringify({ orgId, cardId: card.id, question: text, readerLanguage: getLocale() }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const why = res.status === 503
          ? t('Your AI has no model to answer with on this deployment.')
          : res.status === 429
            ? t("You have used today's AI answers.")
            : (data.message || t('Your AI could not answer that just now.'))
        setAnswers((prev) => ({ ...prev, [card.id]: { question: text, answer: null, related: [], busy: false, error: why } }))
        return
      }
      setAnswers((prev) => ({ ...prev, [card.id]: { question: text, answer: data.answer, related: data.related || [], sources: data.sources || [], busy: false } }))
      addDebugLog(`Asked about ${card.id}`)
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      setAnswers((prev) => ({ ...prev, [card.id]: { question: text, answer: null, related: [], busy: false, error: why } }))
    }
  }, [relayHttpUrl, orgId, sessionToken, addDebugLog, t])

  const handleDecision = useCallback(async (cardId: string, action: string, options?: any) => {
    const client = wsClientRef.current!
    client.sendDecision(cardId, action, options)
    addDebugLog(`Sent decision: ${cardId} → ${action}`)
    const card = client.getCard(cardId)
    const title = card?.localized?.[getLocale()]?.title || card?.title || ''
    setUndo({ cardId, action, title })
    // The third yes in a row to the same kind of request from the same person
    // can become a standing approval, even if the earlier decisions are old.
    if (action !== 'approve' || !card?.senderUserID || card.senderUserID === userId ||
        card.format === 'fyi' || card.report || card.proposal) return
    const askedKey = `autorule.asked:${orgId}:${card.senderUserID}|${card.type}|${card.business || ''}`
    const fence = sessionFence(relayHttpUrl, sessionToken)
    try {
      if (localStorage.getItem(askedKey)) return
      const query = new URLSearchParams({ orgId })
      const response = await fetch(`${relayHttpUrl}/cards/${encodeURIComponent(cardId)}/approval-history?${query}`, {
        headers: { 'x-session-token': sessionToken },
      })
      if (!response.ok) return
      const { actions } = await response.json()
      if (!fence.current() || wsClientRef.current !== client || localStorage.getItem(askedKey)) return
      if (actions?.length === 2 && actions.every((previous: string | null) => previous === 'approve')) {
        localStorage.setItem(askedKey, '1')
        setSuggestRule({ cardId, sender: card.requestedBy?.name || displayName(card.senderUserID), business: card.business || null })
      }
    } catch { /* deciding does not depend on having a suggestion */ }
    finally { fence.release() }
  }, [addDebugLog, userId, orgId, relayHttpUrl, sessionToken])
  const [suggestRule, setSuggestRule] = useState<{ cardId: string; sender: string; business: string | null } | null>(null)
  const acceptRule = useCallback(async () => {
    if (!suggestRule) return
    const res = await fetch(`${relayHttpUrl}/channels/auto-rules`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-session-token': sessionToken },
      body: JSON.stringify({ orgId, cardId: suggestRule.cardId }),
    }).catch(() => null)
    setSuggestRule(null)
    if (!res?.ok) setError(t('That did not save.'))
  }, [suggestRule, relayHttpUrl, sessionToken, orgId, t])
  // The conversation open in the list: the record shows that channel.
  const [listView, setListView] = useState<{ view: string; name: string } | null>(null)
  const onListView = useCallback((view: string | null, name: string | null, opened: boolean) => {
    setListView(view ? { view, name: name || view } : null)
    // Opened by you: the most recent place you were, for ⌘K with nothing
    // typed. Not the one the list put up as it loaded — that is not where
    // you were, and ⌘K then Enter would go back to it.
    if (view && opened) rememberRecent(orgId, view)
  }, [orgId])
  const handleDelete = useCallback((cardId: string) => {
    wsClientRef.current?.sendDeleteCard(cardId)
    addDebugLog(`Deleted: ${cardId}`)
    // Open on screen, it goes back to the feed rather than a card that is gone.
    if (route.cardId === cardId) navigate(hashForMode('cards'), true)
  }, [addDebugLog, route.cardId, navigate])
  /// A card's importance, changed by hand: the relay keeps it and tells
  /// everyone on the card, here included, with the card as it now is.
  const handleSetPriority = useCallback((cardId: string, priority: string) => {
    wsClientRef.current?.sendSetPriority(cardId, priority)
    addDebugLog(`Priority of ${cardId}: ${priority}`)
  }, [addDebugLog])
  const handleRollback = useCallback((cardId: string) => {
    wsClientRef.current!.sendRollback(cardId)
    addDebugLog(`Rolled back: ${cardId}`)
    setUndo(null)
  }, [addDebugLog])
  /// A verdict on a card. Sent straight to the Worker — it is a row, not a
  /// relay event — and answered with one line so the person knows it landed.
  const handleFlag = useCallback(async (cardId: string, reason: FlagReason) => {
    try {
      const res = await fetch(`${relayHttpUrl}/cards/${encodeURIComponent(cardId)}/feedback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session-token': sessionToken },
        body: JSON.stringify({ orgId, verdict: 'wrong', reason }),
      })
      if (!res.ok) setError((await res.json().catch(() => ({}))).message || t('That did not save.'))
      addDebugLog(`Flagged ${cardId}: ${reason}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [relayHttpUrl, orgId, sessionToken, addDebugLog, t])
  const handleNudge = useCallback((cardId: string) => {
    wsClientRef.current!.sendNudge(cardId)
    addDebugLog(`Nudged: ${cardId}`)
  }, [addDebugLog])

  // Cards in this reader's language. The relay translates for the recipient
  // when a card is made; for everyone else — a teammate, the sender after a
  // language switch — the Worker is asked here, once per card and language,
  // and the words are kept on the card for the next reader. A deployment
  // with no model says so once, and is not asked again this session.
  const [translations, setTranslations] = useState<Record<string, Record<string, { title: string; summary?: string; context?: string }>>>({})
  // A card the URL names that the socket never sent — a search hit from
  // months ago. Fetched once; `card: null` remembers a miss.
  const [fetched, setFetched] = useState<{ id: string; card: DecisionCard | null } | null>(null)
  const askedFor = useRef(new Set<string>())
  const noTranslator = useRef(false)
  const locale = getLocale()
  const rawCards = useMemo(() => Object.values({ ...cardHistory.cardsById, ...state.cardsById }), [cardHistory.cardsById, state.cardsById])
  const olderDecisions = cardHistory.next !== null ? (
    <button type="button" className="pill-btn" disabled={cardHistory.status === 'loading'} onClick={() => void cardHistory.load(state.cardsById)}>
      {t(cardHistory.status === 'loading' ? 'Loading…' : cardHistory.status === 'error' ? 'Try again' : 'Load more')}
    </button>
  ) : null
  useEffect(() => {
    if (noTranslator.current) return
    // Only what is on screen, and the card in front first: a workspace full
    // of cards in another language must not spend a metered day's allowance
    // before the person has typed anything. The Worker keeps the last call
    // of a metered day for them regardless.
    const mine = rawCards.filter((c) => c.recipientUserID === userId || c.senderUserID === userId)
    const inFront = focusCardId ? mine.filter((c) => c.id === focusCardId) : []
    const wanted = [...inFront, ...mine.filter((c) => c.status === 'pending' && c.recipientUserID === userId && c.id !== focusCardId)]
      .filter((c) => needsLocalizing(c, locale) && !translations[c.id]?.[locale] && !askedFor.current.has(`${c.id}|${locale}`))
      .slice(0, 2)
    for (const card of wanted) {
      askedFor.current.add(`${card.id}|${locale}`)
      fetch(`${relayHttpUrl}/cards/${encodeURIComponent(card.id)}/localize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session-token': sessionToken, ...aiHeaders() },
        body: JSON.stringify({ orgId, locale }),
      })
        .then(async (r) => {
          if (r.status === 503 || r.status === 429) { noTranslator.current = true; return }
          if (!r.ok) return
          const data = await r.json().catch(() => ({}))
          if (data.localized?.title) setTranslations((prev) => ({ ...prev, [card.id]: { ...(prev[card.id] || {}), [locale]: data.localized } }))
        })
        .catch(() => { /* the card reads in its own language */ })
    }
  }, [rawCards, locale, userId, relayHttpUrl, orgId, sessionToken, translations, localeVersion, focusCardId])
  const cards = rawCards.map((c) => (translations[c.id] ? { ...c, localized: { ...(c.localized || {}), ...translations[c.id] } } : c))
  const byUrgency = { urgent: 0, high: 1, medium: 2, low: 3 } as Record<string, number>
  // What is waiting on me, most urgent first, then oldest first: the order
  // the AI would read them to you.
  const pendingCards = cards
    .filter((c) => c.status === 'pending' && c.recipientUserID === userId)
    .sort((a, b) => (byUrgency[a.priority] ?? 2) - (byUrgency[b.priority] ?? 2) || a.createdAt.localeCompare(b.createdAt))
  const decidedCards = cards
    .filter((c) => c.recipientUserID === userId && (c.status !== 'pending' || c.decision))
    .sort((a, b) => (b.decision?.decidedAt || b.createdAt).localeCompare(a.decision?.decidedAt || a.createdAt))
  const liveDecidedCount = useMemo(() => Object.values(state.cardsById).filter(
    (c) => c.recipientUserID === userId && (c.status !== 'pending' || c.decision),
  ).length, [state.cardsById, userId])
  const [decidedCount, setDecidedCount] = useState<number | null>(null)
  useEffect(() => {
    if (screen !== 'profile') return
    const controller = new AbortController()
    const query = new URLSearchParams({ orgId, count: '1' })
    fetch(`${relayHttpUrl}/cards?${query}`, {
      signal: controller.signal,
      headers: { 'x-session-token': sessionToken },
    }).then(async (response) => {
      if (!response.ok) return
      const result = await response.json()
      if (!controller.signal.aborted && typeof result.decidedCount === 'number') setDecidedCount(result.decidedCount)
    }).catch(() => { /* show the count of cards we have while offline */ })
    return () => { controller.abort(); setDecidedCount(null) }
  }, [screen, orgId, relayHttpUrl, sessionToken, liveDecidedCount, isConnected])
  const sentCards = cards
    .filter((c) => c.senderUserID === userId && c.recipientUserID !== userId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))

  // The laptop workbench: the inbox on the left, one card on the right. The
  // URL names the card; with none named, the first thing waiting.
  const workbench = desktop && mode === 'cards'
  const inboxCards = [...pendingCards, ...decidedCards]
  // A card the URL names opens whatever list it is on — sent, decided by
  // someone else, or older than the socket's snapshot and fetched below.
  // Only with no card named does the pane fall back to the first thing
  // waiting: a "Decided before" hit must not silently show something else.
  const named = focusCardId ? cards.find((c) => c.id === focusCardId) ?? (fetched?.id === focusCardId ? fetched.card : null) : null
  const selectedId = named ? named.id : (pendingCards[0]?.id ?? null)
  const selected = named ?? (selectedId ? inboxCards.find((c) => c.id === selectedId) ?? null : null)
  useEffect(() => {
    if (!focusCardId || cards.some((c) => c.id === focusCardId) || fetched?.id === focusCardId) return
    let ignore = false
    fetch(`${relayHttpUrl}/cards/${encodeURIComponent(focusCardId)}?orgId=${encodeURIComponent(orgId)}`, { headers: { 'x-session-token': sessionToken } })
      .then(async (r) => {
        if (ignore) return
        const data = r.ok ? await r.json().catch(() => ({})) : {}
        if (ignore) return
        setFetched({ id: focusCardId, card: data.card ?? null })
        if (!r.ok) setError(t('That card is not in this workspace.'))
      })
      .catch(() => { /* offline: the card the URL names is not here */ })
    return () => { ignore = true }
  }, [focusCardId, cards, fetched, relayHttpUrl, orgId, sessionToken, t])
  useEffect(() => {
    if (!workbench || panel || screen || shortcuts) return
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target as HTMLElement | null
      if (target && target.closest('input, textarea, select, [contenteditable]')) return
      if (e.key !== 'j' && e.key !== 'k' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      const i = inboxCards.findIndex((c) => c.id === selectedId)
      const next = inboxCards[i + ((e.key === 'j' || e.key === 'ArrowDown') ? 1 : -1)]
      if (next) { e.preventDefault(); navigate(hashForCard(next.id)) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [workbench, panel, screen, shortcuts, inboxCards, selectedId, navigate])
  const api = { httpBase: relayHttpUrl, orgId, sessionToken }
  const switchWorkspaceByHand = (next: string) => {
    if(next===orgId)return
    // Drop the previous workspace's object destination before Dashboard remounts.
    // External-link effects still call onSwitchOrg directly to preserve their target.
    navigate(hashForMode(mode),true)
    onSwitchOrg(next)
  }
  const workspaceSwitcher = (variant: 'rail' | 'header') => (
    <WorkspaceSwitcher
      variant={variant}
      workspaces={workspaces.length ? workspaces : [{ id: orgId, name: orgName || null, role: 'member' }]}
      currentId={orgId}
      onSwitch={switchWorkspaceByHand}
      onSettings={() => setScreen('team')}
      onCreate={() => setScreen('profile')}
      onJoin={() => setScreen('profile')}
      onLogout={onLogout}
      api={{ httpBase: relayHttpUrl, sessionToken }}
    />
  )

  if(orgId&&sessionToken&&!workspaceModeLoaded&&!simpleOnly&&!workspaceModeOffline)return <WorkspaceModeLoading error={workspaceModeError} onRetry={retryWorkspaceMode} onSimple={()=>setSimpleOnly(true)}/>

  return (
    // `screen-open` is what lets the rail stay on a laptop while a screen is
    // open: on a phone a screen owns the viewport and the tab bar goes away,
    // on a laptop navigation is a place on the page and disappearing would be
    // the app losing its own chrome.
    <div className={`shell${workspaceMode === 'harness' ? ' harness-workspace' : ''}${screen ? ' screen-open' : ''}${screen === 'home' ? ' home-open' : ''}${immersive && mode === 'classic' && !screen ? ' immersive' : ''}${mode === 'classic' && !screen ? ' list-mode' : ''}`}>
      {workspaceMode === 'harness' && !simpleOnly && <HarnessVoiceInput userId={userId} api={voiceApi}/>}
      <FloatingAppWorkspace key={`${relayHttpUrl}:${orgId}:${userId}:${sessionToken}`} httpBase={relayHttpUrl} orgId={orgId} userId={userId} sessionToken={sessionToken} enabled={workspaceMode==='harness'} interactive={!panel&&!palette&&!shortcuts}>
      {workbench ? (
        <div className="workbench">
          <Inbox
            key={`inbox-${localeVersion}`}
            pending={pendingCards}
            decided={decidedCards}
            businesses={businesses}
            selectedId={selectedId}
            olderDecisions={olderDecisions}
            onSelect={(id) => navigate(hashForCard(id))}
          />
          <Feed
            key={localeVersion}
            cards={selected ? [selected] : []}
            userId={userId}
            businesses={businesses}
            focusCardId={null}
            ready={synced || cards.length > 0}
            active={!panel && !screen && !shortcuts}
            onDecide={handleDecision}
            onAsk={handleAsk}
            onFlag={handleFlag}
            answers={answers}
            onUndo={handleRollback}
            onDelete={handleDelete}
            onSetPriority={handleSetPriority}
            api={api}
            layout="desk"
          />
        </div>
      ) : mode === 'cards' ? (
        <Feed
          key={localeVersion}
          cards={named && !pendingCards.some((c) => c.id === named.id) ? [...pendingCards, named] : pendingCards}
          userId={userId}
          businesses={businesses}
          focusCardId={focusCardId}
          ready={synced || cards.length > 0}
          active={!panel && !screen && !shortcuts}
          onDecide={handleDecision}
          onAsk={handleAsk}
          onFlag={handleFlag}
          answers={answers}
          onUndo={handleRollback}
          onDelete={handleDelete}
          onSetPriority={handleSetPriority}
          api={api}
          layout="phone"
        />
      ) : (
        <ClassicList
          key={`${localeVersion}:${channelMessageCache(api).identity}`}
          harness={workspaceMode === 'harness'}
          jamStates={jamSnapshot.states}
          newRequest={harnessNewRequest}
          homeRequest={harnessHomeRequest}
          linkedFile={route.fileId && route.openView && (!route.openOrg || route.openOrg === orgId) ? {id:route.fileId,channel:route.openView} : null}
          linkedThreadId={route.threadId && (!route.threadOrg || route.threadOrg === orgId) ? route.threadId : null}
          sourceAppId={route.appSource && route.appOrg===orgId ? route.appId : null}
          sourceAppSection={route.appSourceSection}
          sourceAppDraft={route.appDraft}
          onApps={id => { if (id) sessionStorage.setItem('hx.openApp', id); setScreen('apps') }}
          onWorkflow={id => navigate(id ? hashForWorkflow(id, orgId) : '#/workflows')}
          userId={userId}
          orgName={orgName}
          pending={pendingCards}
          sent={sentCards}
          decided={decidedCards}
          olderDecisions={olderDecisions}
          businesses={businesses}
          presence={currentPresence}
          onOpen={(id) => { try { localStorage.setItem('mode', 'cards') } catch {}; navigate(hashForCard(id)) }}
          onNudge={handleNudge}
          onDecide={(id, action) => handleDecision(id, action)}
          api={api}
          translationEnabled={translationPreference?.owner === translationOwner ? translationPreference.enabled : null}
          translationPreferenceRevision={translationPreference?.owner === translationOwner ? translationPreference.revision : 0}
          onSearch={() => setPalette(true)}
          onCompose={() => setPanel('compose')}
          onTellAI={(text) => { setComposeSeed({ id: String(Date.now()), text }); setPanel('compose') }}
          onDeleteCard={handleDelete}
          onViewChange={onListView}
          onOpenRecord={() => setPanel('record')}
          onImmersive={setImmersive}
          // The whole card — its thread, Ask, the reply draft — drawn in the
          // list's own pane, so opening a decision never leaves the list.
          renderCard={(card) => (
            <Feed
              key={`${card.id}-${card.status}-${localeVersion}`}
              cards={[card]}
              userId={userId}
              businesses={businesses}
              focusCardId={null}
              ready
              active={!panel && !screen && !palette && !shortcuts}
              onDecide={handleDecision}
              onAsk={handleAsk}
              onFlag={handleFlag}
              answers={answers}
              onUndo={handleRollback}
              onDelete={handleDelete}
              onSetPriority={handleSetPriority}
              api={api}
              layout="desk"
            />
          )}
          onWorkspace={() => setScreen('team')}
          onOpenScreen={(sc) => setScreen(sc)}
          onOpenAgentProfile={id=>{setRoomAgentProfile(id);setScreen('hxagents')}}
          onStatus={(tab) => { listYou.current = tab; setStatusFrom((f) => (f === 'tabs' ? null : 'tabs')) }}
          statusOpen={statusFrom === 'tabs'}
          active={!panel && !screen && !palette && !shortcuts}
          workspaceMenu={workspaceSwitcher('header')}
          onCreateRoom={async input=>{
            const response=await fetch(`${relayHttpUrl}/channels/rooms`,{method:'POST',headers:{'content-type':'application/json','x-session-token':sessionToken},body:JSON.stringify({orgId,...input})})
            const data=await response.json()
            if(!response.ok)throw Error(data.message||'Could not create the room.')
            if(Array.isArray(data.businesses))setBusinesses(data.businesses)
            return data.room
          }}
          onCreateChannel={(name, opts) => channelCall('POST', { name, ...(opts?.private ? { private: true } : {}) })}
          onRenameChannel={(slug, name) => channelCall('PUT', { slug, name })}
          onDeleteChannel={(slug) => channelCall('DELETE', { slug })}
          onPlaces={onPlaces}
        />
      )}

      <header className="topbar">
        {/* A phone has no rail: the workspace's mark, and the way to every
            other workspace and to adding one, sits at the top of the cards. */}
        {mode === 'cards' && <div className="topbar-ws">{workspaceSwitcher('header')}</div>}
        <div className="mode-switch" role="tablist" aria-label={t('View')}>
          <button
            role="tab"
            aria-selected={mode === 'cards'}
            className={mode === 'cards' ? 'on' : ''}
            onClick={() => switchMode('cards')}
          >
            {t('Cards')}{pendingCards.length > 0 && <span className="mode-count">{pendingCards.length}</span>}
          </button>
          <button
            role="tab"
            aria-selected={mode === 'classic'}
            className={mode === 'classic' ? 'on' : ''}
            onClick={() => switchMode('classic')}
          >
            {t('Classic')}
          </button>
        </div>
        <div className="topbar-right">
          {quiet.pausedUntil && Date.parse(quiet.pausedUntil) > Date.now() && (
            <span className="quiet-pill" role="status" data-paused="1">
              <Icon name="bell-off" size={14} />
              {t('Paused until {when}', { when: new Date(quiet.pausedUntil).toLocaleString(locale, { weekday: 'short', hour: 'numeric', minute: '2-digit' }) })}
              <button type="button" onClick={() => void resumeNotifications()} data-resume="1">{t('Resume')}</button>
            </span>
          )}
          {(!isConnected || unsent > 0) && synced && (
            <span className="link-state" role="status">
              {unsent > 0 ? t('{n} waiting to send', { n: unsent }) : t('Reconnecting…')}
            </span>
          )}
          {/* Connected is the normal state and says nothing; losing the
              connection is said in words, just before this. The marker is
              for whoever needs to know without looking — a test, a script. */}
          <span className="conn-state" data-connected={isConnected ? '1' : '0'} hidden />
          <button className="palette-button" onClick={() => setPalette(true)} aria-label={t('Search or jump to')} title={formatCombo('Mod+K', isMac)} aria-keyshortcuts="Meta+K Control+K">
            <Icon name="search" size={18} />
            {/* The search field a chat client puts across its top: words on a
                laptop, a magnifier on a phone. */}
            <span className="palette-label">{t('Search {name}', { name: workspaceLabel(workspaces.find((w) => w.id === orgId) || (orgName ? { id: orgId, name: orgName, role: 'member' } : undefined), t) })}</span>
            <kbd className="palette-kbd">{formatCombo('Mod+K', isMac)}</kbd>
          </button>
          <NotificationsButton httpBase={relayHttpUrl} sessionToken={sessionToken} />
          <button
            ref={avatarButton}
            className="avatar-button"
            onClick={() => setStatusFrom((f) => (f === 'top' ? null : 'top'))}
            aria-label={t('You')}
            aria-haspopup="dialog"
            aria-expanded={statusFrom === 'top'}
            data-status-open="top"
          >
            {(userId.replace(/^(u:|email:)/, '')[0] || '?').toUpperCase()}
          </button>
        </div>
      </header>

      <div className="toasts">
        {error && <div className="toast error" role="alert" onClick={() => setError(null)}>{error}</div>}
        {workspaceBudgetNoticeRevision !== null && <div className="toast" role="status" data-workspace-budget-notice="1">
          <span className="undo-text">{t('The shared workspace AI usage limit was reached. New deployment-key AI requests are paused.')}</span>
          <button className="undo-button" onClick={() => { dismissWorkspaceBudgetNotice(); setScreen('tools') }}>{t('Review AI usage')}</button>
          <button className="undo-button quiet" aria-label={t('Dismiss')} onClick={dismissWorkspaceBudgetNotice}>{t('Not now')}</button>
        </div>}
        {suggestRule && !error && (
          <div className="toast rule-offer" role="status" data-rule-offer="1">
            <span className="undo-text">{suggestRule.business
              ? t('Approve {name}’s requests like this in #{business} automatically from now on?', { name: suggestRule.sender, business: suggestRule.business })
              : t('Approve {name}’s requests like this automatically from now on?', { name: suggestRule.sender })}</span>
            <button className="undo-button" onClick={() => void acceptRule()}>{t('Yes, automatically')}</button>
            <button className="undo-button quiet" onClick={() => setSuggestRule(null)}>{t('Not now')}</button>
          </div>
        )}
        {undo && !error && (
          <div className="toast undo" role="status">
            <span className="undo-text">{t(DECIDED_WORD[undo.action] || 'Done')}{undo.title ? ` · ${undo.title}` : ''}</span>
            <button className="undo-button" onClick={() => handleRollback(undo.cardId)}>{t('Undo')}</button>
          </div>
        )}
      </div>

      {/* Always drawn: on a phone the sheet and its scrim cover it, on a
          laptop the rail staying put is the app keeping its own chrome. */}
      {workspaceMode === 'harness' ? <HarnessRail api={{ httpBase: relayHttpUrl, orgId, sessionToken }}
        workspace={workspaceSwitcher('rail')} screen={screen} chat={!screen && mode === 'classic'}
        onChat={() => { navigate(hashForMode('classic')); setHarnessHomeRequest(n => n + 1) }}
        onNew={() => { navigate(hashForMode('classic')); setHarnessNewRequest(n => n + 1) }}
        onSearch={() => setPalette(true)} onOpen={setScreen}
        avatar={myFace.url ? <img src={myFace.url} alt="" /> : <span>{(myFace.name || userId)[0]}</span>}
      /> : (
        <nav className="tabbar has-ws" aria-label={t('Main')}>
          {/* The workspace's mark and name, and the way into every other
              workspace — at the top of the rail on a laptop; on a phone the
              list's header and the You screen carry it. */}
          {workspaceSwitcher('rail')}
          {/* The lit tab is where you are: a screen while one is open, the
              feed otherwise. The rail used to light Feed under History. */}
          {/* A harness workspace opens on its own home; the decision feed is
              still one tap away, named for what it holds. */}

          <button
            className={!screen && mode === 'cards' ? 'tab on' : 'tab'}
            aria-current={!screen && mode === 'cards' ? 'page' : undefined}
            onClick={() => { setScreen(null); switchMode('cards') }}
            data-tab="feed"
            aria-label={t('Feed')}
          ><Icon name="home" /></button>
          <button className={screen === 'history' ? 'tab on' : 'tab'} aria-current={screen === 'history' ? 'page' : undefined} data-tab="history" onClick={() => setScreen('history')} aria-label={t('History')}><Icon name="history" /></button>
          <button className="tab compose" data-tab="compose" onClick={() => setPanel('compose')} aria-label={t('Tell your AI')} title={`${t('Tell your AI')} (N)`} aria-keyshortcuts="n">
            <span className="fab-face"><Icon name="plus" /></span>
          </button>
          {/* A harness workspace (docs/kylon-gap-plan.md) adds its apps and
              workflows to the rail; a simple one keeps the rail it had. */}
          <button className={screen === 'tools' ? 'tab on' : 'tab'} aria-current={screen === 'tools' ? 'page' : undefined} data-tab="tools" onClick={() => setScreen('tools')} aria-label={t('Tools')}><Icon name="tools" /></button>
          <button className={screen && screen !== 'history' && screen !== 'tools' && !HARNESS_SCREENS.has(screen) ? 'tab on' : 'tab'} aria-current={screen && screen !== 'history' && screen !== 'tools' && !HARNESS_SCREENS.has(screen) ? 'page' : undefined} data-tab="you" ref={railAvatar} onClick={() => (railed ? setStatusFrom((f) => (f === 'rail' ? null : 'rail')) : setScreen('profile'))} aria-label={t('You')} aria-haspopup={railed ? 'dialog' : undefined} aria-expanded={railed ? statusFrom === 'rail' : undefined}><Icon name="you" /><span className={`tab-avatar${myFace.url ? ' has-photo' : ''}`} aria-hidden="true" data-initial={((myFace.name || userId.replace(/^(u:|email:)/, ''))[0] || '?').toUpperCase()}>{myFace.url && <img src={myFace.url} alt="" referrerPolicy="no-referrer" />}</span></button>
        </nav>
      )}

      {statusFrom && (
        <StatusPopover
          httpBase={relayHttpUrl}
          orgId={orgId}
          sessionToken={sessionToken}
          me={{ name: myFace.name || displayName(userId), url: myFace.url }}
          from={statusFrom}
          anchor={statusFrom === 'rail' ? railAvatar : statusFrom === 'tabs' ? listYou : avatarButton}
          onClose={() => setStatusFrom(null)}
          onProfile={() => { setStatusFrom(null); setScreen('profile') }}
        />
      )}

      {panel && <div className="scrim" onClick={() => { setPanel(null); setComposeSeed(null) }} />}

      {shortcuts && (
        <>
          <div className="scrim" onClick={() => setShortcuts(false)} />
          <div ref={shortcutsSheet} tabIndex={-1} className="sheet shortcuts-sheet" role="dialog" aria-modal="true" aria-label={t('Keyboard shortcuts')} onKeyDown={(e) => { if (e.key === 'Escape' && !composing(e)) { e.stopPropagation(); setShortcuts(false) } }}>
            <div className="sheet-title">{t('Keyboard shortcuts')}<button className="close" onClick={() => setShortcuts(false)} aria-label={t('Close')}>×</button></div>
            {/* Each key written once, as code names it, and printed the way
                this keyboard does: ⌘⇧A on a Mac, Ctrl+Shift+A elsewhere. */}
            {([
              [t('Everywhere'), [['Mod+K', t('Search, or jump anywhere')], ['N', t('Tell your AI')], ['Mod+/', t('This list')], ['Mod+1–9', t('Switch workspace')]]],
              [t('Cards'), [['A', t('Approve')], ['D', t('Decline')], ['J / K', t('Next / previous decision')], ['← →', t('Swipe the card')]]],
              [t('List'), [['Alt+Up / Alt+Down', t('Previous / next conversation')], ['Alt+Shift+Up / Alt+Shift+Down', t('Previous / next unread conversation')], ['Mod+Shift+A', t('Activity')], ['Mod+Shift+D', t('Show or hide the sidebar')], ['Shift+Esc', t('Mark all as read')], ['Esc', t('Close the pane')]]],
              [t('Messages'), [['Up / Down', t('Previous / next message')], ['E', t('Edit message')], ['T', t('Reply in thread')], ['P', t('Pin to channel')], ['+', t('Add reaction')], ['Backspace', t('Delete message')], ['Shift+Backspace', t('Delete without asking')], ['Esc', t('Back to the message box')]]],
              [t('Writing'), [['Enter', t('Send')], ['Shift+Enter', t('New line')], ['Up', t('Edit your last message')], ['Mod+B / Mod+I', t('Bold / italic')], ['/', t('Commands')], ['@', t('Mention someone, or @AI')], ['Mod+Enter', t('Save the canvas')]]],
            ] as Array<[string, string[][]]>).map(([group, rows]) => (
              <section key={group} className="shortcuts-group">
                <h3>{group}</h3>
                {/* A cap for each alternative, so a long pair ("Alt+Shift+↑ /
                    Alt+Shift+↓") breaks between the two and leaves room
                    for what it does. */}
                <dl>{rows.map(([k, what]) => <div key={k}><dt>{formatCombo(k, isMac).split(' / ').map((one, i) => <React.Fragment key={one}>{i > 0 && '/'}<kbd>{one}</kbd></React.Fragment>)}</dt><dd>{what}</dd></div>)}</dl>
              </section>
            ))}
          </div>
        </>
      )}

      {palette && (
        <Palette
          httpBase={relayHttpUrl}
          orgId={orgId}
          sessionToken={sessionToken}
          cards={[...pendingCards, ...decidedCards, ...sentCards]}
          places={placesRef.current}
          recent={recent}
          current={mode === 'classic' && !screen ? listView?.view ?? null : null}
          businesses={businesses}
          showSearchProgress={workspaceMode==='harness'&&!simpleOnly}
          onPick={pickFromPalette}
          onClose={() => setPalette(false)}
        />
      )}

      {paletteFile && <>
        <div className="scrim palette-file-scrim" onClick={() => setPaletteFile(null)} />
        <div className="sheet sheet-side palette-file-sheet" role="dialog" aria-modal="true" aria-label={t('Files')}>
          <WorkspaceFilesPanel api={paletteFilesApi} scope={paletteFile.scope} targetFileId={paletteFile.id} allOriginsInFolders onClose={() => setPaletteFile(null)} onAttachments={() => setPaletteFile(null)} />
        </div>
      </>}

      {panel === 'compose' && (
        <div className="sheet sheet-bottom sheet-compose" role="dialog" aria-modal="true" aria-label={t('Tell your AI')}>
          <div className="sheet-title">{t('Tell your AI')}</div>
          <p className="sheet-hint">{t('compose.hint')}</p>
          <CreateDecision
            key={composeSeed?.id || 'compose'}
            relayHttpUrl={relayHttpUrl}
            orgId={orgId}
            userId={userId}
            sessionToken={sessionToken}
            initialText={composeSeed?.text}
            autoSend={Boolean(composeSeed?.text)}
            autoFocus
            onSendCard={(card) => wsClientRef.current!.sendCardCreated(card)}
            onLog={addDebugLog}
            onDone={() => { setPanel(null); setComposeSeed(null) }}
          />
        </div>
      )}

      {panel === 'record' && (
        <RecordSheet httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} channel={listView?.view.startsWith('b:') ? listView : null} onClose={() => setPanel(null)} />
      )}

      {/* The design's own screens. Each takes the viewport while it is open,
          which is what makes them screens and not sheets. */}
      <React.Suspense fallback={null}>
      {screen === 'team' && (
        <Team
          httpBase={relayHttpUrl}
          orgId={orgId}
          sessionToken={sessionToken}
          // They just walked out of this workspace, so there is nothing left
          // here to show them. Asking the server where they still belong is
          // the same question a sign-in asks.
          onLeft={() => { setScreen(null); onLeft() }}
          onClose={closeScreen}
        />
      )}
      {screen === 'tools' && (
        <Tools httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} />
      )}
      {screen === 'history' && (
        <History
          olderDecisions={olderDecisions}
          decided={decidedCards}
          sent={sentCards}
          businesses={businesses}
          userId={userId}
          onUndo={handleRollback}
          onDelete={handleDelete}
          onClose={closeScreen}
          httpBase={relayHttpUrl}
          orgId={orgId}
          sessionToken={sessionToken}
        />
      )}
      {screen === 'notifications' && (
        <NotificationSettings httpBase={relayHttpUrl} sessionToken={sessionToken} onClose={closeScreen} />
      )}
      {screen === 'insights' && (
        <Insights httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} />
      )}
      {screen === 'automations' && (
        <Automations
          httpBase={relayHttpUrl}
          orgId={orgId}
          sessionToken={sessionToken}
          // "Run now" delivers a card; the person goes to read it, in the
          // cards view, where a report is drawn as a document.
          onOpenCard={(id) => { try { localStorage.setItem('mode', 'cards') } catch {}; navigate(hashForCard(id)) }}
          onClose={closeScreen}
        />
      )}
      {screen === 'playbook' && (
        <Playbook httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} />
      )}
      {screen === 'agents' && (
        <Agents httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} onMessage={(id) => navigate(hashForView(`ag:${id}`))} />
      )}
      {screen === 'home' && (
        <HarnessHome
          httpBase={relayHttpUrl}
          orgId={orgId}
          sessionToken={sessionToken}
          businesses={businesses}
          onClose={closeScreen}
          onOpen={(where) => setScreen(where, 'home')}
          onNavigate={(hash) => navigate(hash)}
          onFeed={() => { setScreen(null); switchMode('cards') }}
        />
      )}
      {screen === 'harness' && (
        <HarnessHub httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} onOpen={(where) => setScreen(where, 'harness')} />
      )}
      {screen === 'apps' && (!route.appOrg || route.appOrg === orgId) && <HarnessApps key={`${orgId}:${sessionToken}`} requestedAppId={route.appId} initialConversation={route.appConversation} initialSection={route.appSection} initialDraft={route.appDraft} httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} />}
      {screen === 'templateImport' && <HarnessTemplateImport key={`${orgId}:${sessionToken}`} token={route.sharedTemplateToken || ''} httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} />}
      {screen === 'workflows' && (!route.workflowOrg || route.workflowOrg === orgId) && <HarnessWorkflows requestedWorkflowId={route.workflowId} onNavigateWorkflow={id => navigate(id ? hashForWorkflow(id, orgId) : '#/workflows')} httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} />}
      {screen === 'approvals' && <HarnessApprovals httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} />}
      {screen === 'skills' && <HarnessSkills httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} />}
      {screen === 'skillImport' && <HarnessSkillImport token={route.sharedSkillToken || ''} httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} />}
      {screen === 'gateways' && <HarnessGateways key={`${orgId}:${sessionToken}`} httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} />}
      {screen === 'hxagents' && <HarnessAgents key={`${orgId}:${roomAgentProfile||''}`} initialAgentId={roomAgentProfile||undefined} httpBase={relayHttpUrl} orgId={orgId} sessionToken={sessionToken} onClose={closeScreen} onMessage={id => navigate(hashForView(`ag:${id}`))} onManageAgents={() => setScreen('agents')} onManageTeam={() => setScreen('team')} />}
      {screen === 'plans' && (
        <Plans httpBase={relayHttpUrl} sessionToken={sessionToken} orgId={orgId} onClose={closeScreen} />
      )}
      {screen === 'profile' && (
        <Profile
          httpBase={relayHttpUrl}
          orgId={orgId}
          userId={userId}
          sessionToken={sessionToken}
          businesses={businesses}
          pendingCount={pendingCards.length}
          decidedCount={decidedCount ?? decidedCards.length}
          onOpen={(where) => {
            if (where === 'record') { setScreen(null); setPanel('record') }
            else setScreen(where, 'profile')
          }}
          onLocaleChange={() => setLocaleVersion((v) => v + 1)}
          onTranslationChange={savedTranslationPreference}
          onSwitchOrg={switchWorkspaceByHand}
          onLogout={onLogout}
          onAccountDeleted={onAccountDeleted}
          onClose={closeScreen}
        />
      )}
      </React.Suspense>

      {showDebug && (
        <div className="debug-log">
          <h3>{t('Event log')}</h3>
          <div className="log-entries">
            {debugLog.map((entry, i) => (
              <div key={i} className="log-entry"><span className="log-time">{entry.timestamp}</span><span className="log-message">{entry.message}</span></div>
            ))}
          </div>
        </div>
      )}
      </FloatingAppWorkspace>
    </div>
  )
}
