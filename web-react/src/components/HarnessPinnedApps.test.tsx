import React from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { HarnessAppIcon } from './HarnessAppIcon'
import { HarnessPinnedApps } from './HarnessPinnedApps'

const props = { httpBase: 'https://example.test', orgId: 'workspace', sessionToken: 'first' }
const windowEvents = new EventTarget()
const documentEvents = Object.assign(new EventTarget(), { visibilityState: 'visible' })
const fetchMock = vi.fn<typeof fetch>()
const one = { id: 'one', name: 'First', icon: '📅' }
const two = { id: 'two', name: 'Second', icon: '📊' }
let tree: ReturnType<typeof create>

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', Object.assign(windowEvents, { setInterval, clearInterval }))
  vi.stubGlobal('document', documentEvents)
  vi.stubGlobal('fetch', fetchMock.mockReset())
})

afterEach(() => {
  if (tree) act(() => tree.unmount())
  documentEvents.visibilityState = 'visible'
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function render() {
  await act(async () => { tree = create(<HarnessPinnedApps {...props} />) })
}

const titles = () => tree.root.findAllByType('button').map(button => button.props.title)

test('compact pins keep pin order and icons, and refresh without duplicate requests', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ pins: ['two', 'one'], apps: [one, two] }))
  await render()
  expect(titles()).toEqual(['Second', 'First'])
  expect(tree.root.findAllByType(HarnessAppIcon).map(icon => icon.props.icon)).toEqual(['📊', '📅'])
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
    'https://example.test/hx/app-pins?orgId=workspace&view=rail',
  ])

  fetchMock.mockResolvedValueOnce(Response.json({ pins: [], apps: [] }))
  await act(async () => {
    windowEvents.dispatchEvent(new Event('focus'))
    documentEvents.dispatchEvent(new Event('visibilitychange'))
  })
  expect(titles()).toEqual([])
  expect(fetchMock).toHaveBeenCalledTimes(2)

  documentEvents.visibilityState = 'hidden'
  await act(async () => { vi.advanceTimersByTime(30000) })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  documentEvents.visibilityState = 'visible'
  fetchMock.mockResolvedValueOnce(Response.json({ pins: ['one'], apps: [one] }))
  await act(async () => { vi.advanceTimersByTime(30000) })
  expect(titles()).toEqual(['First'])
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

test('legacy Worker fallback reads the apps directory only for nonempty pins', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ pins: ['two', 'one'] }))
    .mockResolvedValueOnce(Response.json({ apps: [one, two, { id: 'other', name: 'Unpinned', icon: '⚡' }] }))
  await render()
  expect(titles()).toEqual(['Second', 'First'])
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(fetchMock.mock.calls[1][0]).toBe('https://example.test/apps?orgId=workspace')

  fetchMock.mockResolvedValueOnce(Response.json({ pins: [] }))
  await act(async () => { windowEvents.dispatchEvent(new Event('honmaru:app-pins')) })
  expect(titles()).toEqual([])
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

test.each(['compact', 'legacy'])('a stalled %s refresh expires and late replies are ignored', async mode => {
  const legacy = mode === 'legacy'
  const pins = (app: typeof one) => Response.json(legacy ? { pins: [app.id] } : { pins: [app.id], apps: [app] })
  fetchMock.mockResolvedValueOnce(pins(one))
  if (legacy) fetchMock.mockResolvedValueOnce(Response.json({ apps: [one] }))
  await render()
  expect(titles()).toEqual(['First'])

  let finishStalled!: (response: Response) => void
  if (legacy) fetchMock.mockResolvedValueOnce(pins(one))
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishStalled = resolve }))
  await act(async () => { vi.advanceTimersByTime(30000) })
  const stalled = fetchMock.mock.calls.at(-1)?.[1]?.signal
  expect(stalled?.aborted).toBe(false)

  let finishRetry!: (response: Response) => void
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishRetry = resolve }))
  await act(async () => {
    vi.advanceTimersByTime(30000)
    windowEvents.dispatchEvent(new Event('focus'))
    documentEvents.dispatchEvent(new Event('visibilitychange'))
  })
  expect(titles()).toEqual([])
  expect(stalled?.aborted).toBe(true)
  expect(fetchMock).toHaveBeenCalledTimes(legacy ? 5 : 3)

  if (legacy) fetchMock.mockResolvedValueOnce(Response.json({ apps: [two] }))
  await act(async () => { finishRetry(pins(two)) })
  expect(titles()).toEqual(['Second'])
  await act(async () => { finishStalled(legacy ? Response.json({ apps: [one] }) : pins(one)) })
  expect(titles()).toEqual(['Second'])
  expect(fetchMock).toHaveBeenCalledTimes(legacy ? 6 : 3)
})

test('account changes, failed refreshes and stale responses cannot retain private pins', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ pins: ['one'], apps: [one] }))
  await render()
  expect(titles()).toEqual(['First'])

  let finishOld!: (response: Response) => void
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
  await act(async () => { windowEvents.dispatchEvent(new Event('focus')) })
  fetchMock.mockResolvedValueOnce(Response.json({ pins: ['two'], apps: [two] }))
  await act(async () => { windowEvents.dispatchEvent(new Event('honmaru:app-pins')) })
  expect(titles()).toEqual(['Second'])

  let finishNew!: (response: Response) => void
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve }))
  await act(async () => { tree.update(<HarnessPinnedApps {...props} sessionToken="second" />) })
  expect(titles()).toEqual([])
  await act(async () => { finishOld(Response.json({ pins: ['one'], apps: [one] })) })
  expect(titles()).toEqual([])
  await act(async () => { finishNew(Response.json({ pins: ['two'], apps: [two] })) })
  expect(titles()).toEqual(['Second'])

  fetchMock.mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 503 }))
  await act(async () => { windowEvents.dispatchEvent(new Event('focus')) })
  expect(titles()).toEqual([])
  expect(fetchMock).toHaveBeenCalledTimes(5)
})
