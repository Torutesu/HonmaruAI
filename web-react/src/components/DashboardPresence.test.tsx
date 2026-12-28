import React, { Profiler } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, test, vi } from 'vitest'
import { Dashboard } from './Dashboard'
import { ClassicList, type Presence } from './ClassicList'

vi.mock('../utils/harness', () => ({
  harnessApi: () => ({}),
  useWorkspaceMode: () => ({ mode: 'simple', loaded: true }),
}))
vi.mock('./FloatingAppWorkspace', () => ({
  FloatingAppWorkspace: ({ children }: React.PropsWithChildren) => children,
}))
vi.mock('./ClassicList', () => ({
  ClassicList: ({ presence, api }: { presence: Presence; api: { sessionToken: string } }) => {
    React.useLayoutEffect(() => { observePresence?.(presence, api.sessionToken) }, [presence, api.sessionToken])
    return null
  },
}))

class Socket {
  static readonly OPEN = 1
  readyState = 0
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void

  constructor() { sockets.push(this) }

  open() {
    this.readyState = Socket.OPEN
    this.onopen?.()
  }

  send() {}

  receive(userId: string, status = 'online') {
    this.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'presence', value: { userId, status } }) })
  }

  close() { this.readyState = 3 }

  drop() {
    this.close()
    this.onclose?.({ code: 1006 })
  }
}

const sockets: Socket[] = []
const callbacks = { onLeft() {}, onLogout() {}, onSwitchOrg() {} }
let tree: ReactTestRenderer | undefined
let observePresence: ((presence: Presence, sessionToken: string) => void) | undefined

async function mount(search = '') {
  const location = { hash: '#/list', search }
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  vi.stubEnv('VITE_DEBUG', 'false')
  vi.stubGlobal('location', location)
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location }))
  vi.stubGlobal('document', doc)
  vi.stubGlobal('localStorage', { getItem: () => null })
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }))
  vi.stubGlobal('WebSocket', Socket)

  let renders = 0
  async function render(orgId = 'one', userId = 'reader', sessionToken = 'session', key = orgId + ':' + userId) {
    const view = <Profiler id="dashboard" onRender={() => { renders++ }}>
      <Dashboard key={key} {...callbacks} userId={userId} orgId={orgId} relayUrl="wss://fixture.invalid" sessionToken={sessionToken} />
    </Profiler>
    await act(async () => {
      if (tree) tree.update(view)
      else tree = create(view)
    })
    const socket = sockets.at(-1)!
    act(() => socket.open())
    return socket
  }

  return {
    socket: await render(), render, doc, renders: () => renders,
    presence: (): Presence => tree!.root.findByType(ClassicList).props.presence,
  }
}

afterEach(() => {
  act(() => tree?.unmount())
  tree = undefined
  sockets.length = 0
  observePresence = undefined
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms) })
}

test('shows the first status immediately and batches later socket tasks', async () => {
  vi.useFakeTimers()
  const ui = await mount()
  const initialRenders = ui.renders()
  for (let i = 0; i < 10; i++) {
    setTimeout(() => ui.socket.receive(`person-${i}`), i * 3)
  }
  setTimeout(() => ui.socket.receive('person-0', 'offline'), 28)

  for (let i = 0; i < 9; i++) advance(3)
  advance(2)
  expect(ui.presence()).toEqual({ 'person-0': 'online', 'person-1': 'online', 'person-2': 'online' })
  expect(ui.renders()).toBe(initialRenders + 2)
  advance(5)
  expect(Object.keys(ui.presence())).toHaveLength(10)
  expect(ui.presence()['person-0']).toBe('offline')
  expect(ui.renders()).toBe(initialRenders + 3)

  const firstBatch = ui.presence()
  act(() => ui.socket.receive('person-1'))
  advance(32)
  expect(ui.presence()).toBe(firstBatch)
})

test('finishes a fast join burst in 8 ms and keeps the 32 ms window open', async () => {
  vi.useFakeTimers()
  const ui = await mount()
  const initialRenders = ui.renders()
  for (let i = 0; i < 20; i++) act(() => ui.socket.receive(`peer-${i}`))
  expect(ui.presence()).toEqual({ 'peer-0': 'online' })

  advance(8)
  expect(Object.keys(ui.presence())).toHaveLength(20)
  expect(ui.renders()).toBe(initialRenders + 2)

  advance(12)
  act(() => ui.socket.receive('paced'))
  expect(ui.presence().paced).toBeUndefined()
  advance(12)
  expect(ui.presence().paced).toBe('online')
})

test('keeps batching across windows and shows a new idle burst immediately', async () => {
  vi.useFakeTimers()
  const ui = await mount()
  act(() => ui.socket.receive('first'))
  expect(ui.presence()).toEqual({ first: 'online' })
  const renders = ui.renders()

  advance(20)
  act(() => ui.socket.receive('second'))
  expect(ui.renders()).toBe(renders)
  advance(13)
  expect(ui.presence()).toEqual({ first: 'online', second: 'online' })

  act(() => ui.socket.receive('third'))
  advance(20)
  act(() => ui.socket.receive('fourth'))
  expect(ui.renders()).toBe(renders + 1)
  advance(11)
  expect(ui.presence()).toEqual({ first: 'online', second: 'online', third: 'online', fourth: 'online' })
  expect(ui.renders()).toBe(renders + 2)

  advance(32)
  act(() => ui.socket.receive('after-idle'))
  expect(ui.presence()['after-idle']).toBe('online')
})

test('drop clears displayed and queued presence before the next join', async () => {
  vi.useFakeTimers()
  const ui = await mount()
  act(() => ui.socket.receive('before-drop'))
  expect(ui.presence()).toEqual({ 'before-drop': 'online' })

  act(() => ui.socket.receive('pending-at-drop'))
  act(() => ui.socket.drop())
  expect(ui.presence()).toEqual({})
  act(() => ui.socket.receive('late-while-disconnected'))
  advance(32)
  expect(ui.presence()).toEqual({})

  advance(2000)
  const next = sockets.at(-1)!
  expect(next).not.toBe(ui.socket)
  act(() => next.open())
  act(() => next.receive('after-reconnect'))
  expect(ui.presence()).toEqual({ 'after-reconnect': 'online' })
})

test('workspace, account, and token changes discard pending presence', async () => {
  vi.useFakeTimers()
  const ui = await mount()
  act(() => { ui.socket.receive('initial'); ui.socket.receive('old-workspace') })
  const workspace = await ui.render('two')
  act(() => { workspace.receive('initial'); workspace.receive('old-account') })
  const account = await ui.render('two', 'other-reader')
  act(() => { account.receive('initial'); account.receive('old-session') })
  const session = await ui.render('two', 'other-reader', 'new-session')
  act(() => ui.socket.receive('old-socket'))
  act(() => session.receive('new-session'))
  expect(ui.presence()).toEqual({ 'new-session': 'online' })
  act(() => session.receive('pending-at-unmount'))
  act(() => tree?.unmount())
  tree = undefined
  const renders = ui.renders()
  advance(32)
  expect(ui.renders()).toBe(renders)
  expect(vi.getTimerCount()).toBe(0)
})

test('the first commit with a new session hides the previous presence', async () => {
  vi.useFakeTimers()
  const ui = await mount()
  act(() => ui.socket.receive('old-visible'))
  act(() => ui.socket.receive('old-pending'))
  expect(ui.presence()).toEqual({ 'old-visible': 'online' })

  const committed: Presence[] = []
  observePresence = (presence, token) => {
    if (token === 'new-session') committed.push(presence)
  }
  const next = await ui.render('one', 'reader', 'new-session')
  expect(committed[0]).toEqual({})
  act(() => next.receive('new-visible'))
  advance(32)
  expect(ui.presence()).toEqual({ 'new-visible': 'online' })
})

test.each(['session change', 'heartbeat timeout'])('keeps current presence after an old socket closes following a %s', async (reason) => {
  vi.useFakeTimers()
  const ui = await mount()
  act(() => ui.socket.receive('old'))

  let replacement: Socket
  if (reason === 'session change') {
    replacement = await ui.render('one', 'reader', 'new-session')
  } else {
    advance(35_000)
    expect(ui.presence()).toEqual({})
    advance(2000)
    expect(sockets).toHaveLength(2)
    replacement = sockets[1]
    act(() => replacement.open())
  }

  act(() => replacement.receive('current'))
  act(() => ui.socket.receive('obsolete'))
  act(() => ui.socket.drop())
  act(() => replacement.receive('followup'))
  advance(32)
  expect(ui.presence()).toEqual({ current: 'online', followup: 'online' })
  advance(2000)
  expect(sockets).toHaveLength(2)

  act(() => replacement.drop())
  expect(ui.presence()).toEqual({})
})

test('a visible tab flushes presence without waiting for a throttled timer', async () => {
  vi.useFakeTimers()
  const ui = await mount()
  ui.doc.visibilityState = 'hidden'
  act(() => { ui.doc.dispatchEvent(new Event('visibilitychange')) })
  act(() => ui.socket.receive('while-hidden'))
  expect(ui.presence()).toEqual({})

  ui.doc.visibilityState = 'visible'
  act(() => { ui.doc.dispatchEvent(new Event('visibilitychange')) })
  expect(ui.presence()).toEqual({ 'while-hidden': 'online' })
  const renders = ui.renders()
  advance(32)
  expect(ui.renders()).toBe(renders)
})

test('resuming after hidden reconnects releases an empty presence window', async () => {
  vi.useFakeTimers()
  const ui = await mount()
  ui.doc.visibilityState = 'hidden'
  act(() => { ui.doc.dispatchEvent(new Event('visibilitychange')) })

  let socket = ui.socket
  for (const [index, delay] of [2000, 4000].entries()) {
    act(() => socket.receive(`previous-${index}`))
    act(() => socket.drop())
    expect(ui.presence()).toEqual({})
    advance(delay)
    expect(sockets).toHaveLength(index + 2)
    socket = sockets.at(-1)!
    act(() => socket.open())
  }

  act(() => socket.receive('peer'))
  advance(32)
  expect(ui.presence()).toEqual({ peer: 'online' })
  // Model suspension while an empty window's timer is still pending.
  vi.setSystemTime(Date.now() + 60_001)
  ui.doc.visibilityState = 'visible'
  act(() => { ui.doc.dispatchEvent(new Event('visibilitychange')) })
  act(() => socket.receive('peer', 'offline'))
  expect(ui.presence()).toEqual({ peer: 'offline' })
})

test('the debug panel still records each presence event in order', async () => {
  vi.useFakeTimers()
  const ui = await mount('?debug')
  act(() => ui.socket.receive('person'))
  act(() => ui.socket.receive('person', 'offline'))
  advance(32)
  expect(ui.presence()).toEqual({ person: 'offline' })
  const entries = tree!.root.findAllByProps({ className: 'log-message' }).map((entry) => entry.children.join(''))
  expect(entries.filter((entry) => entry.startsWith('Presence:'))).toEqual([
    'Presence: person → online',
    'Presence: person → offline',
  ])
})

// Run with DASHBOARD_PRESENCE_BENCHMARK=1 and vitest -t 'measures presence' --disableConsoleIntercept.
// Each frame gets its own task and React flush. Proxy pacing is simulated at
// the WebSocket boundary, with the real parser and Dashboard on the client.
test.runIf(process.env.DASHBOARD_PRESENCE_BENCHMARK === '1')('measures presence under paced delivery and drops', async () => {
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  const nextTask = () => new Promise<void>((resolve) => setImmediate(resolve))
  const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(2)
  for (const [scenario, peers, group, gap, drop] of [
    ['ordinary', 20, 20, 0, false], ['huge', 2500, 2500, 0, false],
    ['slow proxy', 200, 10, 20, false], ['drop and rejoin', 200, 20, 12, true],
  ] as const) {
    const samples: Array<{
      cpuMs: number
      commits: number
      firstMs: number
      tailMs: number
      fullMs: number
    }> = []
    for (let run = 0; run < 6; run++) {
      const ui = await mount()
      let socket = ui.socket
      const initialRenders = ui.renders()
      let firstArrival = 0, firstVisible = 0, lastArrival = 0, lastVisible = 0
      const lastPeer = `peer-${peers - 1}`
      const cpuStart = process.threadCpuUsage()
      observePresence = (presence) => {
        if (!firstVisible && presence['peer-0'] === 'online') firstVisible = performance.now()
        if (!lastVisible && presence[lastPeer] === 'online') lastVisible = performance.now()
      }
      const deliver = async (count: number, prefix: string) => {
        for (let i = 0; i < count; i++) {
          if (i && i % group === 0 && gap) await pause(gap)
          await nextTask()
          if (prefix === 'peer-') {
            if (i === 0) firstArrival = performance.now()
            if (i === count - 1) lastArrival = performance.now()
          }
          act(() => socket.receive(`${prefix}${i}`))
        }
      }
      if (drop) {
        await deliver(25, 'lost-')
        act(() => socket.drop())
        expect(ui.presence()).toEqual({})
        act(() => { window.dispatchEvent(new Event('online')) })
        await pause(5)
        socket = sockets.at(-1)!
        expect(socket).not.toBe(ui.socket)
        act(() => socket.open())
      }
      await deliver(peers, 'peer-')
      for (let wait = 0; !lastVisible && wait < 100; wait++) await pause(1)
      const cpu = process.threadCpuUsage(cpuStart)
      expect(Object.keys(ui.presence())).toHaveLength(peers)
      expect(firstVisible).toBeGreaterThanOrEqual(firstArrival)
      if (run) samples.push({ cpuMs: (cpu.user + cpu.system) / 1000, commits: ui.renders() - initialRenders,
        firstMs: firstVisible - firstArrival, tailMs: lastVisible - lastArrival, fullMs: lastVisible - firstArrival })
      act(() => tree?.unmount())
      tree = undefined
    }
    console.log(scenario, Object.fromEntries((['cpuMs', 'commits', 'firstMs', 'tailMs', 'fullMs'] as const)
      .map((key) => [key, median(samples.map((sample) => sample[key]))])))
  }
}, 30_000)
