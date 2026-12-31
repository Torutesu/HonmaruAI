import type { ChannelMessage } from '../types/card'
import { applyPatch, type Operation } from 'fast-json-patch'
import type { StateSnapshot, StateDelta, ToolCallResult } from '../types/agui'
import type { AppState, DecisionCard } from '../types/card'
import type { TypingEvent } from '../utils/typing'

const RECONNECT_MIN_MS = 2000
const RECONNECT_MAX_MS = 30000
const RECONNECT_RESYNC_WAIT_MS = 2000
/// A socket can die without closing — a laptop asleep, a Wi-Fi switch — and
/// then looks connected while nothing arrives: no message, no notification,
/// no sound, until TCP gives up minutes later. So it is asked every so often
/// (the relay answers "pong" itself, worker/src/relay.js), and one that
/// stays silent past the deadline is dropped and dialled again.
const HEARTBEAT_MS = 25_000
const SILENT_DEADLINE_MS = 10_000

export class WebSocketClient {
  private ws: WebSocket | null = null
  private state: AppState = { cardsById: {} }
  private pendingToolCalls: Record<string, { name: string; args: string }> = {}
  private toolCallIdsByCard: Record<string, string> = {}

  // Set at connect() time and used for every subsequent send/reconnect —
  // not read from localStorage per-call, which could silently diverge from
  // whichever user this socket actually joined as.
  private currentUserId: string | null = null
  private lastConnectParams: { url: string; orgId: string; sessionToken?: string } | null = null
  private intentionalDisconnect = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private joinResyncTimer: ReturnType<typeof setTimeout> | null = null
  // Grows on each failed retry (2s → 4s → 8s … capped) so a server that is
  // down is not hammered every 2s, and resets to the minimum on a success.
  private reconnectDelay = RECONNECT_MIN_MS
  /// How far this machine's clock is from the relay's, from the server's
  /// time on each event. A computer a minute fast or slow otherwise judged
  /// every message "old" and stayed silent (Dashboard.tsx).
  private clockOffset = 0
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private deadline: ReturnType<typeof setTimeout> | null = null
  private wakeListening = false
  // Set when the relay closes with 1008. It means "you are not allowed in",
  // not "the network died", and reconnecting to it is a loop that can only
  // ever end the same way.
  private refused = false
  private refusal: { message: string; code?: string } | null = null
  // What this browser tried to send while the socket was down. A decision
  // made on a train used to vanish: sendDecision returned early when the
  // socket was not open and nothing said so, so the card stayed on the
  // screen looking undecided and the person swiped it again — or did not,
  // and the sender waited for an answer that had been given. Held here, in
  // order, and delivered once the relay has accepted the next join.
  private outbox: Array<{ type: string; payload: unknown }> = []
  // True once the relay has answered a join with its snapshot on the current
  // socket. Sending before that point is refused by the relay — it closes the
  // socket — so the outbox waits for it rather than for `onopen`.
  private joined = false

  onStateChange?: (state: AppState) => void
  onCardCreated?: (card: DecisionCard) => void
  onCardUpdated?: (card: DecisionCard) => void
  onCardDeleted?: (cardId: string) => void
  onPresence?: (userId: string, status: string) => void
  /// Somebody said something under a card, or reacted to one. The card's
  /// own counts arrive as a card update; these carry the words.
  /// Something said in a channel this person can see, in their own terms.
  onChannelMessage?: (message: ChannelMessage, inboxScoped?: boolean) => void
  /// The server's word that a message is for this person: what a phone is pushed for.
  onMessageForYou?: (v: { id: string; reason: string }) => void
  /// What the AI is doing with a message it was asked to make a decision of.
  onChannelProgress?: (progress: { channel: string; parentId: string | null; messageId: string; step: string; cardId?: string; recipientName?: string | null; agent?: { id: string; handle: string; name: string; emoji: string | null; avatarUrl?: string | null }; activity?: { kind: 'reply'|'thinking'|'tool'|'plan'; title: string; status?: 'pending'|'in_progress'|'completed'|'failed'; steps?: Array<{title:string;status:'pending'|'in_progress'|'completed'}>; updatedAt?: number } }) => void
  onComment?: (cardId: string, comment: { id: string; author: string; authorName?: string | null; body: string; mentions: string[]; createdAt: string }) => void
  onReaction?: (cardId: string, emoji: string, on: boolean, by: string, reactions: Record<string, number>) => void
  /// A Jam: who is talking where, this browser's place in one, the signals
  /// its calls need, and a channel's description changing.
  onJam?: (name: string, value: any) => void
  /// Somebody typing in a conversation, or a thread, this person can read —
  /// or done with it.
  onTyping?: (typing: TypingEvent) => void
  /// The workspace's channels changed: somebody made, renamed or deleted one.
  /// `partial`: the room was told only the public channels; ask for yours.
  onBusinesses?: (businesses: Array<{ slug: string; name: string; private?: boolean }>, partial?: boolean) => void
  /// A group DM you are now in.
  onChannelGroup?: (group: { view: string; refs: string[] }) => void
  onError?: (message: string) => void
  /// The relay refused this socket and will refuse the next one too. `code` is
  /// the machine-readable reason — `not-a-member`, `sign-in-required`,
  /// `client-too-old` — and retrying is not the answer to any of them.
  onRefused?: (message: string, code?: string) => void
  onToolCallResult?: (toolCallId: string, result: any) => void
  onConnectionChange?: (isConnected: boolean) => void
  /// Room history needs a read after the relay accepts a reconnect. A relay
  /// that sends neither join frame still gets one bounded fallback read.
  onReconnectResync?: (joinWaitMs: number | undefined, socketIsCurrent: () => boolean) => void
  /// The relay has accepted this socket and sent everything it knows. Until
  /// this fires the feed has nothing to show — not "nothing", nothing yet.
  onSynced?: () => void
  /// How many messages are waiting for the relay to come back. Zero means
  /// everything this browser did has reached it.
  onOutboxChange?: (pending: number) => void

  connect(
    url: string,
    userId: string,
    orgId: string = 'core-team',
    sessionToken?: string
  ): Promise<void> {
    this.disconnect()
    return this.open(url, userId, orgId, sessionToken, false)
  }

  private open(url: string, userId: string, orgId: string, sessionToken: string | undefined, reconnecting: boolean): Promise<void> {
    this.intentionalDisconnect = false
    // A fresh connect is a fresh verdict: joining a different workspace after
    // being refused by one must not inherit the refusal.
    this.refused = false
    this.refusal = null
    this.joined = false
    this.currentUserId = userId
    this.lastConnectParams = { url, orgId, sessionToken }

    return new Promise((resolve, reject) => {
      try {
        // The relay reads orgId from the URL query string, not the join
        // payload. Without it the server refuses the socket outright: there
        // is no default workspace.
        const wsUrl = new URL(url)
        wsUrl.searchParams.set('orgId', orgId)
        const ws = new WebSocket(wsUrl.toString())
        this.ws = ws
        const socketIsCurrent = () => this.ws === ws && ws.readyState === WebSocket.OPEN
        let reconnectOpenedAt: number | undefined

        ws.onopen = () => {
          if (this.ws !== ws) return
          this.startHeartbeat(ws)
          try {
            const joinPayload = {
              type: 'join',
              payload: {
                userId,
                orgId,
                protocol: 'agui/1',
                ...(sessionToken && { sessionToken })
              }
            }
            ws.send(JSON.stringify(joinPayload))
            if (reconnecting) {
              reconnectOpenedAt = performance.now()
              this.joinResyncTimer = setTimeout(() => {
                if (this.ws !== ws) return
                this.joinResyncTimer = null
                if (ws.readyState !== WebSocket.OPEN) return
                if (reconnectOpenedAt === undefined) this.probe(ws)
                else this.onReconnectResync?.(undefined, socketIsCurrent)
              }, RECONNECT_RESYNC_WAIT_MS)
            }
            this.onConnectionChange?.(true)
            resolve()
          } catch (error) {
            reject(error)
          }
        }

        ws.onmessage = (event) => {
          if (this.ws !== ws) return
          // Anything heard means the socket is alive.
          this.heard()
          if (event.data === 'pong') return
          try {
            const json = JSON.parse(event.data)
            const wasJoined = this.joined
            this.handleEvent(json)
            if (this.ws !== ws) return
            const joinedWithSnapshot = !wasJoined && this.joined
            if (joinedWithSnapshot) this.clearJoinResyncTimer()
            if (reconnectOpenedAt === undefined) return
            // The relay's join reply starts with RUN_STARTED for this login.
            // Room history can begin before the card snapshot finishes downloading.
            const joinStarted = json.type === 'RUN_STARTED' && json.threadId === userId &&
              typeof json.runId === 'string' && json.runId.length > 0
            if (!joinStarted && !joinedWithSnapshot) return
            const joinWaitMs = performance.now() - reconnectOpenedAt
            reconnectOpenedAt = undefined
            // A fallback read may have missed messages sent before acceptance.
            this.onReconnectResync?.(joinWaitMs, socketIsCurrent)
          } catch (error) {
            console.error('Failed to parse message:', error)
          }
        }

        ws.onerror = (error) => {
          reject(error)
        }

        // The event is optional here on purpose. A browser always supplies a
        // CloseEvent, but this handler is also called directly — by tests, and
        // by any harness standing in for a socket — and a close handler that
        // throws on a missing argument turns a disconnect into an unhandled
        // error instead of a reconnect.
        ws.onclose = (event?: { code?: number; reason?: string }) => {
          if (this.ws !== ws) return
          this.stopHeartbeat()
          this.clearJoinResyncTimer()
          this.ws = null
          this.joined = false
          this.onConnectionChange?.(false)
          // 1008 is the relay saying the door will not open: not a member, no
          // valid session, a client too old to speak to it. It sends that code
          // precisely so this is distinguishable from a dead network — and
          // until now nothing here read it, so being removed from a workspace
          // meant a browser retrying, forever, against a refusal.
          if (event?.code === 1008) {
            this.refused = true
            const said = this.refusal || { message: event?.reason || 'This workspace is no longer open to you.' }
            this.onRefused?.(said.message, said.code)
            return
          }
          this.scheduleReconnect()
        }
      } catch (error) {
        reject(error)
      }
    })
  }

  private clearJoinResyncTimer(): void {
    if (this.joinResyncTimer !== null) clearTimeout(this.joinResyncTimer)
    this.joinResyncTimer = null
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat()
    this.listenForWake()
    this.heartbeat = setInterval(() => this.probe(ws), HEARTBEAT_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null }
    if (this.deadline) { clearTimeout(this.deadline); this.deadline = null }
  }

  private heard(): void {
    if (this.deadline) { clearTimeout(this.deadline); this.deadline = null }
  }

  /// Ask; no answer in time and the socket is dead, whatever it says.
  private probe(ws: WebSocket): void {
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || this.deadline) return
    try { ws.send('ping') } catch { /* closing already */ }
    this.deadline = setTimeout(() => {
      this.deadline = null
      if (this.ws !== ws) return
      this.reconnectDelay = RECONNECT_MIN_MS
      try { ws.close() } catch { /* already gone */ }
      // A socket that never got as far as closing still gets a new one.
      if (this.ws === ws) {
        this.stopHeartbeat()
        this.clearJoinResyncTimer()
        this.ws = null
        this.joined = false
        this.onConnectionChange?.(false)
        this.scheduleReconnect()
      }
    }, SILENT_DEADLINE_MS)
  }

  /// Back online, or back at the machine: find out now rather than at the
  /// next heartbeat, and dial at once if there is no socket at all.
  checkConnection(): void {
    if (this.refused || this.intentionalDisconnect || !this.lastConnectParams) return
    if (this.ws && this.ws.readyState === WebSocket.OPEN) { this.probe(this.ws); return }
    if (!this.ws) {
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
      this.reconnectDelay = 0
      this.scheduleReconnect()
    }
  }

  private listenForWake(): void {
    if (this.wakeListening || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    this.wakeListening = true
    const check = () => this.checkConnection()
    window.addEventListener('online', check)
    // Dashboard.tsx: back after a while away (a closed lid, a locked screen).
    window.addEventListener('honmaru:resync', event => {
      // A join start can refresh Rooms before the snapshot finishes. Keep
      // the liveness probe at the usual deadline while that frame is in flight.
      if (!this.joined && event instanceof CustomEvent && Number.isFinite(event.detail?.joinWaitMs)) return
      check()
    })
  }

  private scheduleReconnect(): void {
    if (this.refused) return
    if (this.intentionalDisconnect || !this.lastConnectParams || !this.currentUserId) return
    if (this.reconnectTimer) return // already scheduled

    const { url, orgId, sessionToken } = this.lastConnectParams
    const userId = this.currentUserId
    const delay = this.reconnectDelay
    // Next attempt waits longer, up to the cap.
    this.reconnectDelay = Math.min(Math.max(this.reconnectDelay * 2, RECONNECT_MIN_MS), RECONNECT_MAX_MS)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.open(url, userId, orgId, sessionToken, true).catch(() => {
        // onclose (fired by the failed attempt) schedules the next retry —
        // nothing further to do here.
      })
    }, delay)
  }

  disconnect(): void {
    this.intentionalDisconnect = true
    this.stopHeartbeat()
    this.clearJoinResyncTimer()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const ws = this.ws
    this.ws = null
    this.joined = false
    ws?.close()
  }

  /// Now, by the relay's clock.
  serverNow(): number {
    return Date.now() - this.clockOffset
  }

  private handleEvent(json: any): void {
    if (typeof json?.timestamp === 'number' && Number.isFinite(json.timestamp)) this.clockOffset = Date.now() - json.timestamp
    const type = json.type as string

    switch (type) {
      case 'STATE_SNAPSHOT':
        this.handleSnapshot(json as StateSnapshot)
        break
      case 'STATE_DELTA':
        this.handleDelta(json as StateDelta)
        break
      case 'TOOL_CALL_START':
        this.handleToolCallStart(json)
        break
      case 'TOOL_CALL_ARGS':
        this.handleToolCallArgs(json)
        break
      case 'TOOL_CALL_END':
        this.handleToolCallEnd(json)
        break
      case 'TOOL_CALL_RESULT':
        this.handleToolCallResult(json as ToolCallResult)
        break
      case 'CUSTOM':
        this.handleCustom(json)
        break
      case 'RUN_ERROR':
        // Held, not acted on: the refusal arrives just before the close, and
        // the close is what says whether this was fatal.
        this.refusal = { message: json.message, code: json.code }
        this.onError?.(json.message)
        break
      default:
        // Ignore unknown event types
        break
    }
  }

  private handleSnapshot(event: StateSnapshot): void {
    if (!event.snapshot?.cardsById) return
    // A successful join resets the backoff, so the next disconnect retries
    // quickly rather than inheriting a long delay from an earlier outage.
    this.reconnectDelay = RECONNECT_MIN_MS
    // New top-level object, not a mutation of the existing one — passing
    // the same reference to a React setState call gets dropped by
    // Object.is, so old cards would never clear (e.g. after clear_store).
    this.state = { ...this.state, cardsById: event.snapshot.cardsById }
    this.onStateChange?.(this.state)
    if (!this.joined) {
      this.joined = true
      this.onSynced?.()
      this.flushOutbox()
    }
  }

  /// A Jam message goes now or not at all: an offer or a candidate kept for
  /// a later socket belongs to a call that socket is not in.
  sendJam(type: string, payload: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.joined) return false
    this.ws.send(JSON.stringify({ type, payload }))
    return true
  }

  /// Typing, or done typing, in a conversation or a thread in it. Now or not
  /// at all, as a Jam's signals: "typing" kept for a later socket would say
  /// so long after it stopped being true.
  sendTyping(channel: string, parentId: string | null, stop = false): boolean {
    return this.sendJam(stop ? 'typing_stop' : 'typing', { channel, parentId: parentId || null })
  }

  sendDesktopJoin(jobId: string): boolean {
    return this.sendJam('desktop_join', { jobId })
  }

  /// Send now if the relay will take it, otherwise keep it for when it will.
  private post(message: { type: string; payload: unknown }): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.joined) {
      this.ws.send(JSON.stringify(message))
      return
    }
    this.outbox.push(message)
    this.onOutboxChange?.(this.outbox.length)
  }

  private flushOutbox(): void {
    if (this.outbox.length === 0) return
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    const queued = this.outbox
    this.outbox = []
    for (const message of queued) this.ws.send(JSON.stringify(message))
    this.onOutboxChange?.(0)
  }

  /// Messages this browser has not been able to deliver yet.
  get pendingCount(): number {
    return this.outbox.length
  }

  private handleDelta(event: StateDelta): void {
    if (!event.delta) return

    try {
      const patch = event.delta as Operation[]
      const operation = Array.isArray(patch) && patch.length === 1 ? patch[0] : undefined
      const cardsById = this.state?.cardsById
      const wholeCard = typeof operation?.path === 'string'
        && /^\/cardsById\/(?:[^/~]|~[01])+$/.test(operation.path)
        && (operation.op === 'remove'
          || ((operation.op === 'add' || operation.op === 'replace') && operation.value !== undefined))
        && cardsById != null
        && Object.getPrototypeOf(cardsById) === Object.prototype
        && Object.getPrototypeOf(this.state) === Object.prototype

      // A whole-card operation only writes to the map. Copy it and the state
      // before applying the patch so published snapshots stay immutable.
      const result = wholeCard
        ? applyPatch({ ...this.state, cardsById: { ...cardsById } }, patch, false, true)
        : applyPatch(this.state, patch, false, false)
      this.state = result.newDocument
      this.onStateChange?.(this.state)

      // Extract card operations for detailed callbacks
      for (const operation of event.delta) {
        if (!operation.path?.startsWith('/cardsById/')) continue

        const cardId = this.extractCardId(operation.path)
        if (!cardId) continue

        switch (operation.op) {
          case 'add':
          case 'replace': {
            const card = this.state.cardsById[cardId]
            if (card) {
              operation.op === 'add'
                ? this.onCardCreated?.(card)
                : this.onCardUpdated?.(card)
            }
            break
          }
          case 'remove':
            this.onCardDeleted?.(cardId)
            break
        }
      }
    } catch (error) {
      console.error('Failed to apply patch:', error)
    }
  }

  private handleToolCallStart(event: any): void {
    const id = event.toolCallId as string
    const name = event.toolCallName as string
    if (id && name) {
      this.pendingToolCalls[id] = { name, args: '' }
    }
  }

  private handleToolCallArgs(event: any): void {
    const id = event.toolCallId as string
    const chunk = event.delta as string
    if (id && this.pendingToolCalls[id]) {
      this.pendingToolCalls[id].args += chunk
    }
  }

  private handleToolCallEnd(event: any): void {
    const id = event.toolCallId as string
    if (!id || !this.pendingToolCalls[id]) return

    const { name, args } = this.pendingToolCalls[id]
    delete this.pendingToolCalls[id]

    if (name !== 'request_decision') return

    try {
      const parsed = JSON.parse(args)
      const card = parsed.card as DecisionCard

      if (card?.id) {
        this.toolCallIdsByCard[card.id] = id
        // Same reference-identity concern as handleSnapshot/handleDelta.
        this.state = { ...this.state, cardsById: { ...this.state.cardsById, [card.id]: card } }
        this.onCardCreated?.(card)
        this.onStateChange?.(this.state)
      }
    } catch (error) {
      console.error('Failed to parse tool call args:', error)
    }
  }

  private handleToolCallResult(event: ToolCallResult): void {
    const toolCallId = event.toolCallId
    this.onToolCallResult?.(toolCallId, event.payload?.content)
  }

  private handleCustom(event: any): void {
    if (['browser_frame','browser_frame_ready','browser_frame_unavailable','browser_control_queued','browser_control_rejected'].includes(event.name) && typeof window !== 'undefined') {
      if (event.name !== 'browser_frame' || (typeof event.value?.jobId === 'string' && typeof event.value?.image === 'string'))
        window.dispatchEvent(new CustomEvent(`honmaru:${event.name.replaceAll('_','-')}`, { detail: event.value }))
    } else if (event.name === 'workspace_ai_budget_reached' && typeof event.value?.orgId === 'string' && Array.isArray(event.value?.periods)
      && Number.isSafeInteger(event.value?.revision) && event.value.revision >= 0) {
      // A budget notice is sent only to current workspace owners/admins. Keep
      // it as a small local event so the active client can show a settings link.
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('honmaru:workspace-ai-budget-reached', { detail: event.value }))
    } else if (event.name === 'presence' && event.value) {
      this.onPresence?.(event.value.userId, event.value.status)
    } else if (event.name === 'comment' && event.value?.comment) {
      this.onComment?.(event.value.cardId, event.value.comment)
    } else if (event.name === 'businesses' && Array.isArray(event.value?.businesses)) {
      this.onBusinesses?.(event.value.businesses, Boolean(event.value.partial))
    } else if (event.name === 'channel_group' && event.value?.view) {
      this.onChannelGroup?.({ view: String(event.value.view), refs: Array.isArray(event.value.refs) ? event.value.refs : [] })
    } else if (event.name === 'channel_message' && event.value?.message) {
      this.onChannelMessage?.(event.value.message, event.value.inboxScoped === true)
    } else if (event.name === 'channel_inbox_changed' && event.value) {
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('honmaru:channel-inbox-changed', { detail: event.value }))
    } else if (event.name === 'message_for_you' && typeof event.value?.id === 'string') {
      this.onMessageForYou?.({ id: event.value.id, reason: String(event.value.reason || '') })
    } else if (event.name === 'channel_ai_progress' && event.value?.channel) {
      this.onChannelProgress?.(event.value)
    } else if (event.name === 'typing' && event.value?.channel && event.value?.who) {
      this.onTyping?.(event.value)
    } else if (typeof event.name === 'string' && (event.name.startsWith('jam_') || event.name === 'channel_described' || event.name === 'channel_bookmarks' || event.name === 'channel_canvas' || event.name === 'workspace_files_changed') && event.value) {
      this.onJam?.(event.name, event.value)
    } else if (event.name === 'app_activity_changed') {
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('honmaru:app-activity-changed', { detail: event.value }))
    } else if (event.name === 'reads_changed' && event.value) {
      // Read on another of your devices: every list here agrees at once.
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('honmaru:reads-changed', { detail: event.value }))
    } else if (event.name === 'members_changed') {
      // Somebody joined or left: every list of the team is read again.
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('honmaru:members-changed'))
        window.dispatchEvent(new Event('honmaru:agents-changed'))
      }
    } else if (event.name === 'agent_access_changed' && typeof event.value?.agentId === 'string') {
      // A private invalidation: each recipient reloads its own authorized
      // Agent view and an open access dialog, without receiving role data.
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('honmaru:agent-access-changed', { detail: event.value }))
        window.dispatchEvent(new Event('honmaru:agents-changed'))
      }
    } else if (event.name === 'display_preference_changed' && typeof event.value?.orgId === 'string') {
      // Personal presentation choice: the relay addresses this event to the
      // signed-in user's devices only, never to other workspace members.
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('honmaru:display-preference-changed', { detail: event.value }))
    } else if (event.name === 'dictation_vocabulary_changed' && typeof event.value?.orgId === 'string' && Number.isSafeInteger(event.value?.revision)) {
      // Personal dictation vocabulary is private and addressed only to this
      // member's devices; consumers reload it without broadcasting its words.
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('honmaru:dictation-vocabulary-changed', { detail: event.value }))
    } else if (event.name === 'personal_views_changed' && typeof event.value?.orgId === 'string' && typeof event.value?.appId === 'string' && Number.isSafeInteger(event.value?.revision)) {
      // Saved views and column layout are private to this member. The relay
      // targets the same user's devices; each open App reloads only its own
      // authorized snapshot when it can do so without interrupting an edit.
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('honmaru:personal-views-changed', { detail: event.value }))
    } else if (event.name === 'reaction' && event.value) {
      this.onReaction?.(event.value.cardId, event.value.emoji, Boolean(event.value.on), event.value.by, event.value.reactions || {})
    }
  }

  private extractCardId(path: string): string | null {
    const match = path.match(/\/cardsById\/([^/]+)/)
    if (!match?.[1]) return null

    const escaped = match[1]
    return escaped
      .replace(/~1/g, '/')
      .replace(/~0/g, '~')
  }

  sendDecision(
    cardId: string,
    action: string,
    options?: {
      optionId?: string
      replyText?: string
      note?: string
    }
  ): void {
    if (!this.currentUserId) return

    const toolCallId = this.toolCallIdsByCard[cardId]
    const content = {
      cardId,
      action,
      actorUserID: this.currentUserId,
      decidedAt: new Date().toISOString(),
      ...options
    }

    const payload: any = { content }
    if (toolCallId) {
      payload.toolCallId = toolCallId
    }

    this.post({ type: 'tool_result', payload })
  }

  sendRollback(cardId: string): void {
    this.post({ type: 'rollback', payload: { cardId } })
  }

  // Send a newly created card into the org feed. The relay stamps the sender
  // from the session, persists it, and broadcasts it to every member.
  sendCardCreated(card: any): void {
    this.post({ type: 'card_created', payload: { card } })
  }

  // File a card under a business (a slug, or a new name), or null to clear.
  // The relay accepts this from the sender or the recipient.
  /// Delete a card: the relay takes it out of everyone's feed.
  sendDeleteCard(cardId: string): void {
    this.post({ type: 'card_deleted', payload: { cardId } })
  }

  /// A card's importance, changed by hand: the AI's was a first guess.
  sendSetPriority(cardId: string, priority: string): void {
    this.post({ type: 'set_priority', payload: { cardId, priority } })
  }

  sendSetBusiness(cardId: string, business: string | null): void {
    this.post({ type: 'set_business', payload: { cardId, business } })
  }

  // Re-alert the recipient of a card you sent that is still pending.
  sendNudge(cardId: string): void {
    this.post({ type: 'nudge', payload: { cardId } })
  }

  getState(): AppState {
    return this.state
  }

  getCard(cardId: string): DecisionCard | null {
    return this.state.cardsById[cardId] || null
  }
}
