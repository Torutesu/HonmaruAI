import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { WebSocketClient } from './WebSocketClient'

// Minimal WebSocket stand-in: WebSocketClient only touches onopen/onmessage/
// onerror/onclose, send(), close(), and readyState — no need for a real
// socket or a DOM environment to exercise its logic.
class FakeWebSocket {
  static OPEN = 1
  static CLOSED = 3

  readyState = FakeWebSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  // A real CloseEvent carries the code and reason, and the client reads them:
  // 1008 is the relay refusing, which is not something to retry.
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null
  sent: any[] = []

  constructor(public url: string) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string) {
    // The heartbeat is a bare "ping"; everything else is JSON.
    this.sent.push(data === 'ping' ? data : JSON.parse(data))
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  }

  // Test helper: simulate the relay sending a message.
  emit(message: any) {
    this.onmessage?.({ data: JSON.stringify(message) })
  }

  static instances: FakeWebSocket[] = []
  static reset() {
    FakeWebSocket.instances = []
  }
}

beforeEach(() => {
  FakeWebSocket.reset()
  vi.stubGlobal('WebSocket', FakeWebSocket)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/// A client whose join the relay has accepted: open, and answered with a
/// snapshot. Anything sent before that answer is held, because the relay
/// closes a socket that speaks before it has joined.
async function connectedClient(userId = 'user-alice', { snapshot = true } = {}) {
  const client = new WebSocketClient()
  const connectPromise = client.connect('ws://test', userId, 'core-team')
  const socket = FakeWebSocket.instances[0]
  socket.onopen?.()
  await connectPromise
  if (snapshot) socket.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: {} } })
  return { client, socket }
}

describe('reconnect resync', () => {
  const joinStarted = { type: 'RUN_STARTED', threadId: 'user-alice', runId: 'join-run' }
  const snapshot = { type: 'STATE_SNAPSHOT', snapshot: { cardsById: {} } }

  async function openRetry() {
    const count = FakeWebSocket.instances.length
    await vi.advanceTimersToNextTimerAsync()
    expect(FakeWebSocket.instances).toHaveLength(count + 1)
    const socket = FakeWebSocket.instances[count]
    socket.onopen?.()
    return socket
  }

  it('asks for room history once after the relay accepts a slow reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const { client, socket } = await connectedClient(undefined, { snapshot: false })
    const resync = vi.fn()
    client.onReconnectResync = resync
    socket.emit(snapshot)
    await vi.advanceTimersByTimeAsync(2000)
    expect(resync).not.toHaveBeenCalled()

    socket.close()
    const next = await openRetry()
    await vi.advanceTimersByTimeAsync(750)
    next.emit({ type: 'STATE_SNAPSHOT', snapshot: {} })
    expect(resync).not.toHaveBeenCalled()
    next.emit(snapshot)
    expect(resync).toHaveBeenCalledTimes(1)
    expect(resync).toHaveBeenCalledWith(750, expect.any(Function))
    next.emit(snapshot)
    await vi.advanceTimersByTimeAsync(2000)
    expect(resync).toHaveBeenCalledTimes(1)
    client.disconnect()
  })

  it('reads on the join start while a large card snapshot is still in flight', async () => {
    vi.useFakeTimers()
    const target = new EventTarget()
    vi.stubGlobal('window', target)
    const { client, socket } = await connectedClient()
    const resync = vi.fn((joinWaitMs: number | undefined, socketIsCurrent: () => boolean) => {
      target.dispatchEvent(new CustomEvent('honmaru:resync', { detail: { joinWaitMs, socketIsCurrent } }))
    })
    const synced = vi.fn()
    client.onReconnectResync = resync
    client.onSynced = synced
    socket.close()
    const next = await openRetry()

    next.emit({ ...joinStarted, threadId: 'another-user' })
    next.emit({ ...joinStarted, runId: '' })
    expect(resync).not.toHaveBeenCalled()

    client.sendNudge('card-1')
    next.emit(joinStarted)
    expect(resync).toHaveBeenCalledTimes(1)
    const [, socketIsCurrent] = resync.mock.calls[0]
    expect(socketIsCurrent()).toBe(true)
    expect(synced).not.toHaveBeenCalled()
    expect(next.sent.map(message => message.type)).toEqual(['join'])

    next.emit(joinStarted)
    await vi.advanceTimersByTimeAsync(1999)
    expect(next.sent).not.toContain('ping')
    await vi.advanceTimersByTimeAsync(1)
    expect(next.sent.filter(message => message === 'ping')).toHaveLength(1)
    next.emit(snapshot)
    expect(resync).toHaveBeenCalledTimes(1)
    expect(synced).toHaveBeenCalledTimes(1)
    expect(next.sent.filter(message => message !== 'ping').map(message => message.type)).toEqual(['join', 'nudge'])
    client.disconnect()
    expect(socketIsCurrent()).toBe(false)
  })

  it('falls back once without a snapshot, then fills any remaining gap after a late join', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const { client, socket } = await connectedClient()
    const resync = vi.fn()
    client.onReconnectResync = resync
    socket.close()
    const next = await openRetry()

    await vi.advanceTimersByTimeAsync(2000)
    expect(resync).toHaveBeenCalledTimes(1)
    expect(resync).toHaveBeenNthCalledWith(1, undefined, expect.any(Function))
    await vi.advanceTimersByTimeAsync(4000)
    expect(resync).toHaveBeenCalledTimes(1)
    next.emit(joinStarted)
    next.emit(snapshot)
    expect(resync).toHaveBeenCalledTimes(2)
    expect(resync).toHaveBeenNthCalledWith(2, 6000, expect.any(Function))
    client.disconnect()
  })

  it('waits for a surviving retry after the previous reconnect drops before joining', async () => {
    vi.useFakeTimers()
    const { client, socket } = await connectedClient()
    const resync = vi.fn()
    client.onReconnectResync = resync
    socket.close()
    const dropped = await openRetry()
    dropped.close()
    const next = await openRetry()

    dropped.emit(joinStarted)
    dropped.emit(snapshot)
    dropped.onclose?.()
    expect(resync).not.toHaveBeenCalled()
    next.emit(snapshot)
    expect(resync).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(8000)
    expect(FakeWebSocket.instances).toHaveLength(3)
    expect(resync).toHaveBeenCalledTimes(1)
    client.disconnect()
  })

  it.each(['workspace switch', 'account switch', 'refusal'])('cancels a pending reconnect resync on %s', async (reason) => {
    vi.useFakeTimers()
    const { client, socket } = await connectedClient()
    const resync = vi.fn()
    client.onReconnectResync = resync
    socket.close()
    const old = await openRetry()
    const synced = vi.fn()
    const refused = vi.fn()
    client.onSynced = synced
    client.onRefused = refused

    if (reason !== 'refusal') {
      const nextUser = reason === 'account switch' ? 'user-bob' : 'user-alice'
      const nextWorkspace = reason === 'workspace switch' ? 'other-team' : 'core-team'
      const connecting = client.connect('ws://test', nextUser, nextWorkspace, 'replacement-token')
      const current = FakeWebSocket.instances[2]
      current.onopen?.()
      await connecting
      old.emit(joinStarted)
      old.emit(snapshot)
      old.onclose?.({ code: 1008 })
      current.emit({ ...joinStarted, threadId: nextUser })
      current.emit(snapshot)
    } else {
      old.onclose?.({ code: 1008 })
      old.emit(joinStarted)
      old.emit(snapshot)
    }

    await vi.advanceTimersByTimeAsync(4000)
    expect(resync).not.toHaveBeenCalled()
    expect(synced).toHaveBeenCalledTimes(reason === 'refusal' ? 0 : 1)
    expect(refused).toHaveBeenCalledTimes(reason === 'refusal' ? 1 : 0)
    expect(FakeWebSocket.instances).toHaveLength(reason === 'refusal' ? 2 : 3)
    client.disconnect()
  })
})

describe('WebSocketClient', () => {
  it('sends a join message with the given userId/orgId on connect', async () => {
    const { socket } = await connectedClient('user-alice')
    expect(socket.sent[0]).toEqual({
      type: 'join',
      payload: { userId: 'user-alice', orgId: 'core-team', protocol: 'agui/1' },
    })
  })

  it('STATE_SNAPSHOT replaces state with a new object reference (not a mutation)', async () => {
    const { client, socket } = await connectedClient()
    const states: any[] = []
    client.onStateChange = (s) => states.push(s)

    const before = client.getState()
    socket.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: { c1: { id: 'c1' } } } })

    expect(states).toHaveLength(1)
    // Reference must differ from the pre-snapshot state, or React's
    // setState(newState) would see Object.is(prev, next) === true and skip
    // the re-render entirely — this was silently broken before.
    expect(states[0]).not.toBe(before)
    expect(states[0].cardsById.c1).toEqual({ id: 'c1' })
  })

  it('copies just the state and card map for whole-card updates', async () => {
    const { client, socket } = await connectedClient()
    socket.emit({
      type: 'STATE_SNAPSHOT',
      snapshot: { cardsById: { stable: { id: 'stable', options: [{ id: 'keep' }] } } },
    })
    socket.emit({ type: 'STATE_DELTA', delta: [{ op: 'add', path: '/context', value: { user: { name: 'Aki' } } }] })

    const before = client.getState()
    const stable = Object.freeze(before.cardsById.stable)
    const context = Object.freeze(before.context)
    function freezeState() {
      const state = client.getState()
      Object.freeze(state.cardsById)
      return Object.freeze(state)
    }
    freezeState()
    const changes: unknown[] = []
    client.onStateChange = state => changes.push(state)
    client.onCardCreated = card => changes.push(['created', card])
    client.onCardUpdated = card => changes.push(['updated', card])
    client.onCardDeleted = id => changes.push(['deleted', id])

    const id = 'slash/tilde~'
    const path = '/cardsById/slash~1tilde~0'
    socket.emit({ type: 'STATE_DELTA', delta: [{ op: 'add', path, value: { id, title: 'First' } }] })
    const added = freezeState()
    Object.freeze(added.cardsById[id])
    socket.emit({ type: 'STATE_DELTA', delta: [{ op: 'replace', path, value: { id, title: 'Second' } }] })
    const updated = freezeState()
    Object.freeze(updated.cardsById[id])
    socket.emit({ type: 'STATE_DELTA', delta: [{ op: 'remove', path }] })
    const removed = client.getState()

    expect(changes).toEqual([
      added, ['created', { id, title: 'First' }],
      updated, ['updated', { id, title: 'Second' }],
      removed, ['deleted', id],
    ])
    expect(new Set([before, added, updated, removed]).size).toBe(4)
    expect(new Set([before.cardsById, added.cardsById, updated.cardsById, removed.cardsById]).size).toBe(4)
    expect(before.cardsById[id]).toBeUndefined()
    expect(removed.cardsById[id]).toBeUndefined()
    for (const state of [added, updated, removed]) {
      expect(state.cardsById.stable).toBe(stable)
      expect(state.context).toBe(context)
    }
  })

  it('keeps nested, mixed and unusual deltas on the immutable patch path', async () => {
    const { client, socket } = await connectedClient()
    socket.emit({
      type: 'STATE_SNAPSHOT',
      snapshot: { cardsById: { one: { id: 'one', localized: { ja: { title: 'Before' } } } } },
    })
    socket.emit({ type: 'STATE_DELTA', delta: [{ op: 'add', path: '/context', value: { user: { name: 'Aki' } } }] })
    const before = client.getState()
    Object.freeze(before.cardsById.one.localized!.ja)
    Object.freeze(before.context.user)
    const updated = vi.fn()
    client.onCardUpdated = updated

    socket.emit({ type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/cardsById/one/localized/ja/title', value: 'After' }] })
    const nested = client.getState()
    expect(before.cardsById.one.localized?.ja.title).toBe('Before')
    expect(nested.cardsById.one.localized?.ja.title).toBe('After')
    expect(updated).toHaveBeenCalledExactlyOnceWith(nested.cardsById.one)

    socket.emit({ type: 'STATE_DELTA', delta: [
      { op: 'replace', path: '/context/user/name', value: 'Ren' },
      { op: 'add', path: '/cardsById/two', value: { id: 'two' } },
    ] })
    expect(nested.context.user.name).toBe('Aki')
    expect(client.getState().context.user.name).toBe('Ren')
    expect(client.getCard('two')).toEqual({ id: 'two' })
    const mixed = client.getState()

    socket.emit({ type: 'STATE_DELTA', delta: [{ op: 'copy', from: '/cardsById/two', path: '/cardsById/copy' }] })
    expect(mixed.cardsById.copy).toBeUndefined()
    expect(client.getCard('copy')).toEqual({ id: 'two' })
    expect(client.getCard('copy')).not.toBe(client.getCard('two'))
  })

  it('keeps array patch semantics for a malformed card map', async () => {
    const { client, socket } = await connectedClient()
    socket.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: [{ id: 'one' }, { id: 'two' }] } })
    const before = client.getState()
    Object.freeze(before.cardsById)

    socket.emit({ type: 'STATE_DELTA', delta: [{ op: 'remove', path: '/cardsById/0' }] })

    expect(client.getState().cardsById).toEqual([{ id: 'two' }])
    expect(before.cardsById).toEqual([{ id: 'one' }, { id: 'two' }])
  })

  it('keeps state and callbacks untouched when a delta fails', async () => {
    const { client, socket } = await connectedClient()
    const before = client.getState()
    const changed = vi.fn()
    const created = vi.fn()
    client.onStateChange = changed
    client.onCardCreated = created
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      socket.emit({ type: 'STATE_DELTA', delta: [{ op: 'add', path: '/cardsById/__proto__', value: { id: 'blocked' } }] })
      socket.emit({ type: 'STATE_DELTA', delta: [null] })
      socket.emit({ type: 'STATE_DELTA', delta: [
        { op: 'add', path: '/cardsById/valid', value: { id: 'valid' } },
        { op: 'replace', path: '/cardsById/missing/title', value: 'Invalid' },
      ] })

      expect(reported).toHaveBeenCalledTimes(3)
      expect(changed).not.toHaveBeenCalled()
      expect(created).not.toHaveBeenCalled()
      expect(client.getState()).toBe(before)
      expect(before.cardsById).toEqual({})
    } finally {
      reported.mockRestore()
    }
  })

  it('a request_decision tool call produces a new cardsById object, not a mutated one', async () => {
    const { client, socket } = await connectedClient()
    const states: any[] = []
    client.onStateChange = (s) => states.push(s)

    socket.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: {} } })
    const afterSnapshot = client.getState()

    socket.emit({ type: 'TOOL_CALL_START', toolCallId: 'call-1', toolCallName: 'request_decision' })
    socket.emit({
      type: 'TOOL_CALL_ARGS',
      toolCallId: 'call-1',
      delta: JSON.stringify({ card: { id: 'card-1', recipientUserID: 'user-alice', status: 'pending' } }),
    })
    socket.emit({ type: 'TOOL_CALL_END', toolCallId: 'call-1' })

    const afterToolCall = client.getState()
    expect(afterToolCall).not.toBe(afterSnapshot)
    expect(afterToolCall.cardsById['card-1']).toBeTruthy()
    expect(afterToolCall.cardsById).not.toBe(afterSnapshot.cardsById)
  })

  it('forwards workspace AI budget notices to the active app only with a valid scope', async () => {
    const target = new EventTarget()
    vi.stubGlobal('window', target)
    const received: any[] = []
    target.addEventListener('honmaru:workspace-ai-budget-reached', (event: Event) => received.push((event as CustomEvent).detail))
    const { socket } = await connectedClient()

    socket.emit({ type:'CUSTOM', name:'workspace_ai_budget_reached', value:{orgId:'core-team',periods:['24h'],revision:3} })
    socket.emit({ type:'CUSTOM', name:'workspace_ai_budget_reached', value:{orgId:'core-team',periods:'24h',revision:3} })
    socket.emit({ type:'CUSTOM', name:'workspace_ai_budget_reached', value:{orgId:'core-team',periods:['24h']} })
    socket.emit({ type:'CUSTOM', name:'workspace_ai_budget_reached', value:{orgId:'core-team',periods:['24h'],revision:-1} })

    expect(received).toEqual([{orgId:'core-team',periods:['24h'],revision:3}])
  })

  it('sendDecision attributes the decision to the userId passed to connect(), not localStorage', async () => {
    const { client, socket } = await connectedClient('user-bob')
    socket.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: { 'card-1': { id: 'card-1' } } } })

    client.sendDecision('card-1', 'approve')

    const sent = socket.sent.find((m) => m.type === 'tool_result')
    expect(sent.payload.content.actorUserID).toBe('user-bob')
  })

  it('links a tool_result to the toolCallId from the original request_decision', async () => {
    const { client, socket } = await connectedClient()

    socket.emit({ type: 'TOOL_CALL_START', toolCallId: 'call-42', toolCallName: 'request_decision' })
    socket.emit({
      type: 'TOOL_CALL_ARGS',
      toolCallId: 'call-42',
      delta: JSON.stringify({ card: { id: 'card-1', recipientUserID: 'user-alice', status: 'pending' } }),
    })
    socket.emit({ type: 'TOOL_CALL_END', toolCallId: 'call-42' })

    client.sendDecision('card-1', 'approve')

    const sent = socket.sent.find((m) => m.type === 'tool_result')
    expect(sent.payload.toolCallId).toBe('call-42')
  })

  it('reconnects automatically after an unexpected close, but not after an explicit disconnect()', async () => {
    vi.useFakeTimers()
    const { client, socket } = await connectedClient()
    const connectionEvents: boolean[] = []
    client.onConnectionChange = (connected) => connectionEvents.push(connected)

    // Unexpected close (e.g. relay restart) -> should schedule a reconnect.
    socket.onclose?.()
    expect(connectionEvents).toEqual([false])
    await vi.advanceTimersByTimeAsync(2100)
    expect(FakeWebSocket.instances.length).toBe(2)

    // Explicit disconnect() -> must NOT reconnect.
    client.disconnect()
    await vi.advanceTimersByTimeAsync(5000)
    expect(FakeWebSocket.instances.length).toBe(2)
  })

  it('drops a socket that stopped answering — asleep, or after a network switch — and dials again', async () => {
    vi.useFakeTimers()
    const { socket } = await connectedClient()
    // Asked every 25 s; the relay answers "pong" itself.
    await vi.advanceTimersByTimeAsync(25_000)
    expect(socket.sent).toContain('ping')
    socket.onmessage?.({ data: 'pong' } as MessageEvent)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(FakeWebSocket.instances.length).toBe(1)
    // Next time nothing comes back: it is dead though it never closed.
    await vi.advanceTimersByTimeAsync(25_000 + 10_000)
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED)
    await vi.advanceTimersByTimeAsync(2_100)
    expect(FakeWebSocket.instances.length).toBe(2)
  })

  it('stops retrying when the relay says the door will not open', async () => {
    vi.useFakeTimers()
    const { client, socket } = await connectedClient()
    const refusals: Array<[string, string | undefined]> = []
    client.onRefused = (message, code) => refusals.push([message, code])

    // The relay refuses, then closes with 1008 — policy, not a dead network.
    // Nothing read that code before, so being removed from a workspace meant a
    // browser retrying against the refusal for as long as the tab was open.
    socket.onmessage?.({
      data: JSON.stringify({ type: 'RUN_ERROR', message: 'You are no longer a member of this workspace.', code: 'not-a-member' }),
    } as MessageEvent)
    socket.onclose?.({ code: 1008, reason: 'You are no longer a member of this workspace.' })

    expect(refusals).toEqual([['You are no longer a member of this workspace.', 'not-a-member']])
    const before = FakeWebSocket.instances.length
    await vi.advanceTimersByTimeAsync(60000)
    expect(FakeWebSocket.instances.length).toBe(before)
  })

  it('does not send a decision when not connected', async () => {
    const client = new WebSocketClient()
    // Never connected — sendDecision must no-op, not throw.
    expect(() => client.sendDecision('card-1', 'approve')).not.toThrow()
  })

  it('says when the relay has answered, once per socket', async () => {
    const client = new WebSocketClient()
    let synced = 0
    client.onSynced = () => { synced += 1 }
    const connecting = client.connect('ws://test', 'user-alice', 'core-team')
    const socket = FakeWebSocket.instances[0]
    socket.onopen?.()
    await connecting
    expect(synced).toBe(0)
    socket.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: {} } })
    socket.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: {} } })
    expect(synced).toBe(1)
  })

  it('holds a decision made while the relay is down and delivers it, in order, after the next join', async () => {
    vi.useFakeTimers()
    const { client, socket } = await connectedClient('user-alice')
    const pending: number[] = []
    client.onOutboxChange = (n) => pending.push(n)

    // The network dies. Two things happen before it comes back.
    socket.onclose?.()
    client.sendDecision('card-1', 'approve')
    client.sendNudge('card-2')
    expect(pending).toEqual([1, 2])
    expect(client.pendingCount).toBe(2)

    // Reconnect. The join goes out first; nothing else until the relay
    // answers it — a message before that closes the socket.
    await vi.advanceTimersByTimeAsync(2100)
    const next = FakeWebSocket.instances[1]
    next.onopen?.()
    expect(next.sent.map((m) => m.type)).toEqual(['join'])

    next.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: {} } })
    expect(next.sent.map((m) => m.type)).toEqual(['join', 'tool_result', 'nudge'])
    expect(next.sent[1].payload.content).toMatchObject({ cardId: 'card-1', action: 'approve', actorUserID: 'user-alice' })
    expect(pending[pending.length - 1]).toBe(0)
    expect(client.pendingCount).toBe(0)

    // And not again on the next snapshot.
    next.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: {} } })
    expect(next.sent.length).toBe(3)
  })

  it('holds a message sent after the socket opens but before the relay has answered the join', async () => {
    const { client, socket } = await connectedClient('user-alice', { snapshot: false })
    client.sendRollback('card-1')
    expect(socket.sent.map((m) => m.type)).toEqual(['join'])
    socket.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: {} } })
    expect(socket.sent.map((m) => m.type)).toEqual(['join', 'rollback'])
  })

  it('says someone is typing now or not at all: never held for a later socket', async () => {
    const early = await connectedClient('user-alice', { snapshot: false })
    expect(early.client.sendTyping('b:general', null)).toBe(false)
    early.socket.emit({ type: 'STATE_SNAPSHOT', snapshot: { cardsById: {} } })
    expect(early.socket.sent.map((m) => m.type)).toEqual(['join'])

    expect(early.client.sendTyping('b:general', 'm-1')).toBe(true)
    expect(early.client.sendTyping('b:general', 'm-1', true)).toBe(true)
    expect(early.socket.sent.slice(1)).toEqual([
      { type: 'typing', payload: { channel: 'b:general', parentId: 'm-1' } },
      { type: 'typing_stop', payload: { channel: 'b:general', parentId: 'm-1' } },
    ])
  })

  it('hands on who is typing, and nothing that does not say where or who', async () => {
    const { client, socket } = await connectedClient()
    const heard: any[] = []
    client.onTyping = (e) => heard.push(e)
    const value = { channel: 'dm:r-aki', parentId: null, who: { ref: 'r-aki', name: 'Aki' } }
    socket.emit({ type: 'CUSTOM', name: 'typing', value })
    socket.emit({ type: 'CUSTOM', name: 'typing', value: { channel: 'dm:r-aki' } })
    socket.emit({ type: 'CUSTOM', name: 'typing', value: { who: { ref: 'r-aki', name: 'Aki' } } })
    expect(heard).toEqual([value])
  })

  it('turns a private Agent access event into an authorized-view refresh signal', async () => {
    const { socket } = await connectedClient()
    const target = new EventTarget()
    const details: unknown[] = []
    const refresh = vi.fn()
    target.addEventListener('honmaru:agent-access-changed', event => details.push((event as CustomEvent).detail))
    target.addEventListener('honmaru:agents-changed', refresh)
    vi.stubGlobal('window', target)

    socket.emit({ type: 'CUSTOM', name: 'agent_access_changed', value: { agentId: 'agent-a', version: 9 } })
    socket.emit({ type: 'CUSTOM', name: 'agent_access_changed', value: { version: 10 } })

    expect(details).toEqual([{ agentId: 'agent-a', version: 9 }])
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('emits an activity refresh for a generic event without an app identifier', async () => {
    const { socket } = await connectedClient()
    const target = new EventTarget()
    const refresh = vi.fn()
    const details: unknown[] = []
    target.addEventListener('honmaru:app-activity-changed', event => { refresh(); details.push((event as CustomEvent).detail) })
    vi.stubGlobal('window', target)
    socket.emit({ type: 'CUSTOM', name: 'app_activity_changed', value: {} })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(details).toEqual([{}])
  })

  it('forwards the targeted personal display preference to the active workspace hook', async () => {
    const { socket } = await connectedClient()
    const target = new EventTarget()
    const details: unknown[] = []
    target.addEventListener('honmaru:display-preference-changed', event => details.push((event as CustomEvent).detail))
    vi.stubGlobal('window', target)

    const preference = { orgId: 'core-team', simpleOnly: true, revision: 4 }
    socket.emit({ type: 'CUSTOM', name: 'display_preference_changed', value: preference })
    socket.emit({ type: 'CUSTOM', name: 'display_preference_changed', value: { simpleOnly: false } })

    expect(details).toEqual([preference])
  })

  it('forwards a private dictation vocabulary revision without its contents', async () => {
    const { socket } = await connectedClient()
    const target = new EventTarget()
    const details: unknown[] = []
    target.addEventListener('honmaru:dictation-vocabulary-changed', event => details.push((event as CustomEvent).detail))
    vi.stubGlobal('window', target)
    const event = { orgId: 'core-team', revision: 3 }
    socket.emit({ type: 'CUSTOM', name: 'dictation_vocabulary_changed', value: event })
    socket.emit({ type: 'CUSTOM', name: 'dictation_vocabulary_changed', value: { ...event, revision: '4', vocabulary: ['private'] } })
    expect(details).toEqual([event])
  })

  it('forwards versioned personal view changes to the active app only when complete', async () => {
    const { socket } = await connectedClient()
    const target = new EventTarget()
    const details: unknown[] = []
    target.addEventListener('honmaru:personal-views-changed', event => details.push((event as CustomEvent).detail))
    vi.stubGlobal('window', target)

    const change = { orgId: 'core-team', appId: 'app_tasks', revision: 7 }
    socket.emit({ type: 'CUSTOM', name: 'personal_views_changed', value: change })
    socket.emit({ type: 'CUSTOM', name: 'personal_views_changed', value: { ...change, revision: '7' } })
    socket.emit({ type: 'CUSTOM', name: 'personal_views_changed', value: { appId: 'app_tasks', revision: 8 } })

    expect(details).toEqual([change])
  })
})
