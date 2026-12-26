import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import { ClassicList } from './ClassicList'

test('only Simple requests an automation count, retries a failed read and accepts full details from older Workers', async () => {
  const storage = {
    getItem: (key: string) => key === 'list.open' ? 'channel:general' : null,
    setItem: () => {},
    removeItem: () => {},
  }
  const location = { hash: '' }
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('sessionStorage', storage)
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    location, history: { state: null }, setInterval, clearInterval,
    matchMedia: (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }),
  }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    querySelector: () => null, visibilityState: 'visible', hasFocus: () => true,
  }))
  vi.stubGlobal('location', location)
  vi.stubGlobal('requestAnimationFrame', vi.fn())

  const details = vi.fn<(url: URL) => Promise<Response>>()
    .mockRejectedValueOnce(new TypeError('Connection lost'))
    .mockResolvedValueOnce(Response.json({ counts: { automations: 2 }, members: { people: [] } }))
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/channels/details') return details(url)
    if (url.pathname === '/channels/messages') return Response.json({ messages: [], more: false })
    return new Response(null, { status: 404 })
  }))

  const noOp = () => {}
  const changeChannel = async () => null
  const list = (harness: boolean) => <ClassicList
    harness={harness} jamStates={{}} userId="reader" orgName="Test" pending={[]} sent={[]} decided={[]}
    businesses={[{ slug: 'general', name: 'General' }]} presence={{}}
    api={{ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'session' }}
    onOpen={noOp} onNudge={noOp} onDecide={noOp} onSearch={noOp} onCompose={noOp}
    onTellAI={noOp} onImmersive={noOp} renderCard={() => null} onWorkspace={noOp}
    onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
  />

  let tree: ReactTestRenderer | undefined
  try {
    await act(async () => { tree = create(list(true)) })
    expect(details).not.toHaveBeenCalled()

    await act(async () => tree!.update(list(false)))
    expect(details).toHaveBeenCalledOnce()
    expect(Object.fromEntries(details.mock.calls[0][0].searchParams)).toEqual({
      orgId: 'org', channel: 'b:general', summary: 'automations',
    })
    expect(tree!.root.findByProps({ 'aria-label': 'Automations (0)' })).toBeDefined()

    await act(async () => tree!.update(list(true)))
    expect(details).toHaveBeenCalledOnce()
    await act(async () => tree!.update(list(false)))
    expect(details).toHaveBeenCalledTimes(2)
    expect(tree!.root.findByProps({ 'aria-label': 'Automations (2)' })).toBeDefined()

    await act(async () => tree!.update(list(true)))
    await act(async () => tree!.update(list(false)))
    expect(details).toHaveBeenCalledTimes(2)
    expect(tree!.root.findByProps({ 'aria-label': 'Automations (2)' })).toBeDefined()
  } finally {
    act(() => tree?.unmount())
    vi.unstubAllGlobals()
  }
})
