import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import { ClassicList } from './ClassicList'
import * as messageParts from './MessageParts'

test('earlier history reports progress without redrawing loaded messages and retries after a dropped read', async () => {
  const saved = new Map<string, string>()
  const storage = {
    get length() { return saved.size },
    key: (i: number) => [...saved.keys()][i] ?? null,
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  }
  const location = { hash: '' }
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('sessionStorage', { ...storage, getItem: (key: string) => key === 'list.open' ? 'channel:general' : null })
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    location, history: { state: null },
    matchMedia: (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }),
  }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    querySelector: () => null, visibilityState: 'visible', hasFocus: () => true,
  }))
  vi.stubGlobal('location', location)
  vi.stubGlobal('requestAnimationFrame', vi.fn())

  const message = { id: 'recent', channel: 'b:general', body: 'Recent message', kind: 'message', createdAt: '2026-12-27T00:00:00Z' }
  let drop!: (error: Error) => void
  let respond!: (response: Response) => void
  const readOlder = vi.fn((_url: string) => new Promise<Response>((resolve, reject) => {
    drop = reject
    respond = resolve
  }))
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/channels/messages?')) {
      if (url.includes('beforeId=')) return readOlder(url)
      return Response.json({ messages: [message], more: true })
    }
    return new Response(null, { status: 404 })
  }))
  const renderRich = vi.spyOn(messageParts, 'renderRich')
  let tree: ReactTestRenderer | undefined
  try {
    const noop = () => {}
    const changeChannel = async () => null
    await act(async () => {
      tree = create(<ClassicList
        jamStates={{}} userId="reader" orgName="Test" pending={[]} sent={[]} decided={[]}
        businesses={[{ slug: 'general', name: 'General' }]} presence={{}}
        api={{ httpBase: 'https://example.test', orgId: 'history-test', sessionToken: 'session' }}
        onOpen={noop} onNudge={noop} onDecide={noop} onSearch={noop} onCompose={noop}
        onTellAI={noop} onImmersive={noop} renderCard={() => null} onWorkspace={noop}
        onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
      />)
    })
    expect(renderRich).toHaveBeenCalledWith(message.body, expect.any(Function))
    const root = tree!.root
    const pager = () => root.findByProps({ className: 'slk-older' })
    const button = () => pager().findByType('button')
    const status = () => pager().findByProps({ role: 'status' })
    const control = button()
    const click = control.props.onClick

    renderRich.mockClear()
    act(() => { click(); click() })
    expect(status().children.join('')).toBe('Loading earlier messages…')
    expect(readOlder).toHaveBeenCalledTimes(1)
    expect(renderRich).not.toHaveBeenCalled()
    expect(button()).toBe(control)
    expect(control.props['aria-disabled']).toBe(true)

    await act(async () => drop(new TypeError('Network error')))
    expect(button().children.join('')).toBe('Earlier messages')
    expect(status().children.join('')).toBe('')
    expect(renderRich).not.toHaveBeenCalled()
    expect(button()).toBe(control)
    expect(control.props['aria-disabled']).toBeUndefined()

    act(() => button().props.onClick())
    expect(readOlder).toHaveBeenCalledTimes(2)
    expect(readOlder).toHaveBeenNthCalledWith(1, expect.stringContaining('beforeId=recent'))
    expect(readOlder).toHaveBeenNthCalledWith(2, readOlder.mock.calls[0][0])
    const older = { ...message, id: 'older', body: 'Older message', createdAt: '2026-12-26T00:00:00Z' }
    await act(async () => respond(Response.json({ messages: [older, message], more: false })))
    expect(root.findAllByProps({ className: 'slk-older' })).toHaveLength(0)
    expect(root.findAllByType('article').map(row => row.props.id)).toEqual(['msg-older', 'msg-recent'])
  } finally {
    act(() => tree?.unmount())
    renderRich.mockRestore()
    vi.unstubAllGlobals()
  }
})
