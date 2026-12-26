import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import type { DecisionCard } from '../types/card'
import { ClassicList } from './ClassicList'

test('typing reuses sidebar member lookups, and a refreshed member list replaces them', async () => {
  const saved = new Map([['list.open', 'channel:general']])
  const storage = {
    get length() { return saved.size },
    key: (i: number) => [...saved.keys()][i] ?? null,
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  }
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('sessionStorage', storage)
  const location = { hash: '' }
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    location, history: { state: null },
    matchMedia: (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }),
  }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { querySelector: () => null, visibilityState: 'visible', hasFocus: () => true }))
  vi.stubGlobal('location', location)
  vi.stubGlobal('requestAnimationFrame', vi.fn())

  const member = (ref: string, name: string, mine = false) => ({ ref, name, mine, loginHash: 'hash-' + name })
  const first = {
    ...member('same', 'Reader', true),
    avatarUrl: '/first.png',
    status: { emoji: '📚', text: 'Reading', until: null },
    awayUntil: '2099-01-01T00:00:00Z',
  }
  const second = { ...member('same', 'Teammate'), avatarUrl: '/second.png' }
  let refReads = 0
  const fillers = Array.from({ length: 40 }, (_, i) => ({
    ...member(`member-${i}`, `Member ${i}`),
    // Count comparisons without a time threshold or a large rendered tree.
    get ref() {
      refReads++
      return `member-${i}`
    },
  }))
  let members = [first, second, ...fillers]
  const former: DecisionCard = {
    id: 'former-decision', senderUserID: 'former@example.test', recipientUserID: 'reader',
    requestedBy: { name: 'Former teammate' }, type: 'approval', title: 'A decision', summary: '',
    context: '', status: 'pending', priority: 'normal', createdAt: '2026-12-18T12:00:00Z',
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const { pathname } = new URL(url)
    if (pathname === '/channels') return { ok: true, json: async () => ({ members }) }
    if (pathname === '/channels/messages') return Response.json({ messages: [], more: false })
    return new Response(null, { status: 404 })
  }))

  let tree: ReactTestRenderer | undefined
  try {
    const noOp = () => {}
    const changeChannel = async () => null
    await act(async () => {
      tree = create(<ClassicList
        jamStates={{}} userId="reader" orgName="Test" pending={[former]} sent={[]} decided={[]}
        businesses={[{ slug: 'general', name: 'General' }]} presence={{}}
        api={{ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'session' }}
        onOpen={noOp} onNudge={noOp} onDecide={noOp} onSearch={noOp} onCompose={noOp}
        onTellAI={noOp} onImmersive={noOp} renderCard={() => null} onWorkspace={noOp}
        onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
      />)
    })
    const root = tree!.root
    const teammateRow = () => root.find((node) => node.type === 'li' && node.props['data-view'] === 'dm:same')
    const classIn = (name: string) => teammateRow().findAllByProps({ className: name })
    expect(teammateRow().findByType('img').props.src).toBe('/first.png')
    expect(classIn('cl-status')[0].props.title).toBe('Reading')
    expect(classIn('cl-away')).toHaveLength(1)

    const formerTitle = root.find((node) => node.props.className === 'cl-title' && node.children.includes('Former teammate'))
    const formerRow = formerTitle.parent!.parent!
    expect(formerRow.props['data-view']).toBeUndefined()
    expect(formerRow.findAllByType('img')).toHaveLength(0)
    expect(formerRow.findAllByProps({ className: 'cl-status' })).toHaveLength(0)

    refReads = 0
    act(() => root.findByType('textarea').props.onChange({ target: { value: 'Typing' }, nativeEvent: { inputType: 'insertText' } }))
    expect(root.findByType('textarea').props.value).toBe('Typing')
    expect(refReads).toBe(0)

    members = [second, ...fillers]
    await act(async () => { window.dispatchEvent(new Event('honmaru:members-changed')) })
    expect(teammateRow().findByType('img').props.src).toBe('/second.png')
    expect(classIn('cl-status')).toHaveLength(0)
    expect(classIn('cl-away')).toHaveLength(0)

    members = fillers
    await act(async () => { window.dispatchEvent(new Event('honmaru:members-changed')) })
    expect(root.findAll((node) => node.type === 'li' && node.props['data-view'] === 'dm:same')).toHaveLength(0)
  } finally {
    act(() => tree?.unmount())
    vi.unstubAllGlobals()
  }
})
