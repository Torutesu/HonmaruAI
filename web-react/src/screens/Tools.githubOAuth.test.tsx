import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, test, vi } from 'vitest'
import { Tools } from './Tools'

vi.mock('../utils/i18n', () => ({
  useT: () => (value: string, args?: { app: string }) => value.replace('{app}', args?.app ?? ''),
}))
vi.mock('../components/SmitheryApps', () => ({ SmitheryApps: () => null }))
vi.mock('../components/Dialog', () => ({
  Dialog: ({ children, onClose }: { children: React.ReactNode; onClose: () => void }) => (
    <div>{children}<button onClick={onClose}>Close dialog</button></div>
  ),
}))

let tree: ReactTestRenderer | undefined
afterEach(() => {
  act(() => tree?.unmount())
  tree = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const props = { httpBase: 'https://api.example', orgId: 'workspace', sessionToken: 'session', onClose: () => {} }
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const button = (label: string) => tree!.root.findAllByType('button').find((node) => node.children.includes(label))!
const waiting = () => tree!.root.findAllByType('span').some((node) =>
  node.children.includes('Finish in the tab that opened. This page updates by itself.'),
)
const repoPicker = () => tree!.root.findAllByProps({ className: 'row-select github-pick' })[0]

async function connect({ ready = 3080, statusDelay = 45, failAt, hangAt }: {
  ready?: number; statusDelay?: number; failAt?: number; hangAt?: number
} = {}) {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const tab = { location: { href: '' }, close: vi.fn() }
  const opener = Object.assign(new EventTarget(), {
    location: { hash: '' },
    open: vi.fn(() => tab),
  })
  const removeListener = vi.spyOn(opener, 'removeEventListener')
  vi.stubGlobal('window', opener)
  vi.stubGlobal('document', new EventTarget())

  const statusStarts: number[] = []
  const repoStarts: number[] = []
  const signals: Array<AbortSignal | undefined> = []
  let active = 0
  let peak = 0
  let started = false
  vi.stubGlobal('fetch', vi.fn(async (target: string, options?: RequestInit) => {
    const url = new URL(target)
    const now = Date.now()
    const status = (mine: boolean) => Response.json({ mine, oauth: true, canEdit: true })
    switch (url.pathname) {
      case '/connectors/github/connect':
        started = true
        await delay(30)
        return Response.json({ redirectUrl: 'https://provider.example/connect' })
      case '/connectors/github/repos':
        repoStarts.push(now)
        await delay(35)
        return Response.json({ repos: [{ repo: 'example/project' }] })
      case '/connectors/github':
        if (!started || url.searchParams.get('orgId') !== props.orgId ||
          (options?.headers as Record<string, string>)['x-session-token'] !== props.sessionToken) return status(false)
        statusStarts.push(now)
        signals.push(options?.signal ?? undefined)
        active++
        peak = Math.max(peak, active)
        if (now === hangAt) await new Promise<void>(() => {})
        await delay(statusDelay)
        active--
        if (now === failAt) throw new Error('Connection dropped')
        return status(now >= ready)
      case '/connectors':
        return Response.json({ connectors: [] })
      default:
        return new Response(null, { status: 404 })
    }
  }))
  await act(async () => { tree = create(<Tools {...props} />) })
  act(() => tree!.root.findByProps({ 'aria-label': 'GitHub settings' }).props.onClick())
  act(() => button('Connect with GitHub').props.onClick())
  await advance(30)
  expect(tab.location.href).toBe('https://provider.example/connect')
  return {
    statusStarts, repoStarts, signals, removeListener, get peak() { return peak },
    focus(count = 1) {
      act(() => {
        for (let i = 0; i < count; i++) opener.dispatchEvent(new Event('focus'))
      })
    },
  }
}

test('loads repositories on return just after a poll missed the connection', async () => {
  const flow = await connect()
  await advance(3070)
  expect(flow.statusStarts).toEqual([3030])
  expect(waiting()).toBe(true)
  flow.focus(20)
  await advance(79)
  expect(repoPicker()).toBeUndefined()
  await advance(1)
  expect(repoPicker()?.props.value).toBe('example/project')
  expect(flow.repoStarts).toEqual([3145])
  expect(waiting()).toBe(false)
  expect(flow.peak).toBe(1)
  expect(flow.removeListener).toHaveBeenCalledWith('focus', expect.any(Function))
  expect(vi.getTimerCount()).toBe(0)
  flow.focus()
  expect(flow.statusStarts).toEqual([3030, 3100])
})

test('does not start another status request when focus returns during a slow poll', async () => {
  const flow = await connect({ ready: 3000, statusDelay: 170 })
  await advance(3030)
  flow.focus(20)
  await advance(175)
  expect(repoPicker()?.props.value).toBe('example/project')
  expect(flow.statusStarts).toEqual([3030])
  expect(flow.peak).toBe(1)
})

test.each([false, true])('keeps polling when the return check finds no connection or drops (%s)', async (dropped) => {
  const flow = await connect({ ready: dropped ? 3090 : 5200, failAt: dropped ? 3100 : undefined })
  await advance(3070)
  flow.focus()
  await advance(46)
  flow.focus(20)
  expect(waiting()).toBe(true)
  expect(flow.statusStarts).toEqual([3030, 3100])
  await advance(3009)
  expect(flow.statusStarts).toEqual([3030, 3100, 6075])
  expect(repoPicker()?.props.value).toBe('example/project')
})

test('runs a due poll after an overlapping focus check misses the connection', async () => {
  const flow = await connect({ ready: 6075 })
  await advance(6030)
  flow.focus()
  await advance(125)
  expect(flow.statusStarts).toEqual([3030, 6060, 6105])
  expect(flow.peak).toBe(1)
  expect(repoPicker()?.props.value).toBe('example/project')
})

test('keeps the interval fallback when no focus event arrives', async () => {
  const flow = await connect({ ready: 2900 })
  await advance(3080)
  expect(repoPicker()?.props.value).toBe('example/project')
  expect(flow.statusStarts).toEqual([3030])
})

test('times out and releases a status request that never settles', async () => {
  const flow = await connect({ hangAt: 3030 })
  await advance(180_000)
  flow.focus()
  expect(waiting()).toBe(false)
  expect(flow.statusStarts).toEqual([3030])
  expect(flow.signals[0]?.aborted).toBe(true)
  expect(flow.removeListener).toHaveBeenCalledWith('focus', expect.any(Function))
  expect(vi.getTimerCount()).toBe(0)
})

test.each(['dialog', 'unmount', 'token', 'workspace'])('cleans up pending OAuth when %s changes', async (exit) => {
  const flow = await connect({ ready: 3030, statusDelay: 500 })
  await advance(3000)
  await act(async () => {
    if (exit === 'dialog') button('Close dialog').props.onClick()
    else if (exit === 'unmount') { tree!.unmount(); tree = undefined }
    else tree!.update(<Tools {...props} {...(exit === 'token' ? { sessionToken: 'new' } : { orgId: 'new' })} />)
  })
  expect(flow.signals[0]?.aborted).toBe(true)
  expect(flow.removeListener).toHaveBeenCalledWith('focus', expect.any(Function))
  flow.focus()
  await advance(7000)
  expect(flow.statusStarts).toEqual([3030])
  expect(flow.repoStarts).toEqual([])
  if (tree) expect(waiting()).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})
