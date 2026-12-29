import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import * as dates from '../utils/dateFormat'
import { ClassicList } from './ClassicList'

test('phone DMs reuse row formatting when opening a conversation and refresh when activity changes', async () => {
  const saved = new Map<string, string>()
  const storage = {
    get length() { return saved.size },
    key: (index: number) => [...saved.keys()][index] ?? null,
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  }
  const location = { hash: '' }
  const window = Object.assign(new EventTarget(), {
    location,
    history: { state: null, pushState() {}, go() {} },
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
  })
  vi.stubGlobal('window', window)
  vi.stubGlobal('location', location)
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    querySelector: () => null, visibilityState: 'visible', hasFocus: () => true,
  }))
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('sessionStorage', storage)
  vi.stubGlobal('requestAnimationFrame', vi.fn())

  const members = ['Ada', 'Grace'].map(name => ({ ref: name, name, loginHash: name }))
  const lastAt = '2025-01-01T00:00:00Z'
  let activity = members.map(({ ref }) => ({
    channel: 'dm:' + ref, lastAt, lastBy: 'me', preview: 'Hello', originalPreview: 'Hello',
  }))
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const { pathname } = new URL(input)
    if (pathname === '/channels') return Response.json({ members, activity })
    if (pathname === '/channels/messages') return Response.json({ messages: [], more: false })
    return new Response(null, { status: 404 })
  }))
  const format = vi.spyOn(dates, 'formatDate')

  let tree: ReactTestRenderer | undefined
  try {
    const noOp = () => {}
    const changeChannel = async () => null
    await act(async () => {
      tree = create(<ClassicList
        jamStates={{}} userId="reader" orgName="Test" pending={[]} sent={[]} decided={[]}
        businesses={[]} presence={{}} translationEnabled={false}
        api={{ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'session' }}
        onOpen={noOp} onNudge={noOp} onDecide={noOp} onSearch={noOp} onCompose={noOp}
        onTellAI={noOp} onImmersive={noOp} renderCard={() => null} onWorkspace={noOp}
        onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
      />)
    })
    const root = tree!.root
    const rows = () => root.findAll(node => node.type === 'button' && /^cl-dm(?: |$)/.test(node.props.className ?? ''))
    await act(async () => root.findByProps({ 'data-phone-tab': 'dms' }).props.onClick())
    expect(rows().map(row => row.findByType('b').children.join(''))).toEqual(['Your AI', 'Ada', 'Grace'])
    expect(format.mock.calls.some(([value]) => Number(value) === Date.parse(lastAt))).toBe(true)

    const scrollIntoView = vi.fn()
    const focus = vi.fn()
    await act(async () => rows()[1].props.onClick({ detail: 0, currentTarget: { isConnected: true, focus, parentElement: { scrollIntoView } } }))
    expect(focus).not.toHaveBeenCalled()
    format.mockClear()
    await act(async () => root.findAllByProps({ className: 'slk-back' })[0].props.onClick())
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(format.mock.calls.filter(([value]) => Number(value) === Date.parse(lastAt))).toHaveLength(0)

    activity = activity.map(item => item.channel === 'dm:Grace'
      ? { ...item, lastAt: '2025-01-02T00:00:00Z', lastBy: 'them', originalPreview: 'New activity' }
      : item)
    await act(async () => {
      window.dispatchEvent(new Event('honmaru:members-changed'))
    })
    expect(rows()[1].findByType('b').children).toEqual(['Grace'])
    expect(rows()[1].props.className).toBe('cl-dm unread')
    expect(rows()[1].findByProps({ className: 'cl-dm-said' }).children).toEqual(['New activity'])
  } finally {
    act(() => tree?.unmount())
    format.mockRestore()
    vi.unstubAllGlobals()
  }
})
