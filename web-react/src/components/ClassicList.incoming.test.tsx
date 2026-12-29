import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import { ClassicList } from './ClassicList'
import * as appLinks from '../utils/appLinks'

test.each([false, true])('keeps visible formatting through other-room traffic (harness=%s)', async (harness) => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => key === 'list.open' ? 'channel:general' : null })
  const location = { hash: '' }
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    location, history: { state: null }, setInterval, clearInterval,
    matchMedia: (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }),
  }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    querySelector: () => null, visibilityState: 'visible', hasFocus: () => true,
  }))
  vi.stubGlobal('location', location)
  vi.stubGlobal('requestAnimationFrame', vi.fn())

  const visible = {
    id: 'visible', channel: 'b:general', body: 'Stable room body', kind: 'message',
    authorRef: 'mate', authorName: 'Mate', createdAt: '2026-12-18T12:00:00Z',
    contentVersion: 1,
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/channels/messages?')) return Response.json({ messages: [visible], more: false })
    return new Response(null, { status: 404 })
  }))
  // Inline chat formatting checks every text token for app links.
  const format = vi.spyOn(appLinks, 'parseAppLink')
  const formatted = (text: string) => format.mock.calls.some(([token]) => token === text)
  const receive = (message: typeof visible) => act(() => {
    window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: message }))
  })
  let tree: ReactTestRenderer | undefined
  try {
    const noop = () => {}
    const changeRoom = async () => null
    await act(async () => {
      tree = create(<ClassicList
        harness={harness} jamStates={{}} userId="reader" orgName="Test" pending={[]} sent={[]} decided={[]}
        businesses={[{ slug: 'general', name: 'General' }, { slug: 'elsewhere', name: 'Elsewhere' }]} presence={{}}
        api={{ httpBase: 'https://example.test', orgId: 'incoming-test', sessionToken: String(harness) }}
        onOpen={noop} onNudge={noop} onDecide={noop} onSearch={noop} onCompose={noop}
        onTellAI={noop} onImmersive={noop} renderCard={() => null} onWorkspace={noop}
        onCreateChannel={changeRoom} onRenameChannel={changeRoom} onDeleteChannel={changeRoom}
      />)
    })

    expect(formatted(visible.body)).toBe(true)
    format.mockClear()
    for (let i = 0; i < 8; i++) {
      receive({ ...visible, id: 'background-' + i, channel: 'b:elsewhere', body: 'Background message' })
    }
    const room = tree!.root.findAllByProps({ 'data-view': 'b:elsewhere' }).find(node => node.props.className?.includes('unread'))
    expect(room).toBeDefined()
    expect(format.mock.calls.filter(([token]) => token === visible.body)).toHaveLength(0)

    const edit = { ...visible, body: 'Selected room edit', contentVersion: 2 }
    receive(edit)
    expect(formatted(edit.body)).toBe(true)
    const row = tree!.root.findByProps({ id: 'msg-visible' })
    expect(row.findAll(node => node.children.includes(edit.body))).toHaveLength(1)
  } finally {
    act(() => tree?.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
