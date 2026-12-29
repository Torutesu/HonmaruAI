import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import { ClassicList } from './ClassicList'
import * as appLinks from '../utils/appLinks'

test('Room and thread agent progress update without reformatting messages', async () => {
  const location = { hash: '' }
  const events = Object.assign(new EventTarget(), {
    location, history: { state: null, pushState() {}, go() {} },
    matchMedia: (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }),
  })
  vi.stubGlobal('window', events)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { querySelector: () => null, visibilityState: 'visible', hasFocus: () => true }))
  vi.stubGlobal('location', location)
  const storage = { getItem: () => null, setItem() {}, removeItem() {} }
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('sessionStorage', { ...storage, getItem: (key: string) => key === 'list.open' ? 'channel:general' : null })
  vi.stubGlobal('requestAnimationFrame', vi.fn())
  vi.useFakeTimers()

  const channel = 'b:general'
  const parent = {
    id: 'parent', channel, body: 'Room text', kind: 'message',
    authorName: 'Mate', authorRef: 'mate', createdAt: '2026-12-18T12:00:00Z', replyCount: 1,
  }
  const reply = { ...parent, id: 'reply', body: 'Reply text', parentId: parent.id, replyCount: 0 }
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/channels/messages?')) {
      return Response.json({ messages: [parent], more: false })
    }
    if (url.includes('/channels/thread?')) return Response.json({ parent, replies: [reply], more: false })
    return new Response(null, { status: 404 })
  }))

  const parseLink = vi.spyOn(appLinks, 'parseAppLink')
  const noOp = () => {}
  const changeChannel = async () => null
  const room = (key: string) => <ClassicList
    key={key} jamStates={{}} userId="reader" orgName="Fixture" pending={[]} sent={[]} decided={[]}
    businesses={[{ slug: 'general', name: 'General' }]} presence={{}}
    api={{ httpBase: 'https://example.test', orgId: 'fixture', sessionToken: 'session' }}
    onOpen={noOp} onNudge={noOp} onDecide={noOp} onSearch={noOp} onCompose={noOp}
    onTellAI={noOp} onImmersive={noOp} renderCard={() => null} onWorkspace={noOp}
    onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
  />
  const agent = { id: 'agent', name: 'Fixture agent' }
  const progress = (step: string, parentId: string | null = null, id = agent.id) => act(() => {
    events.dispatchEvent(new CustomEvent('honmaru:channel-progress', {
      detail: { channel, step, parentId, agent: { ...agent, id }, activity: { kind: 'thinking', title: 'Thinking' } },
    }))
  })

  let tree: ReactTestRenderer | undefined
  try {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const commits: string[] = []
    const concurrent = { unstable_isConcurrent: true } as Parameters<typeof create>[1]
    await act(async () => {
      tree = create(<React.Profiler id="room" onRender={() => {
        commits.push(JSON.stringify(tree?.toJSON()) || '')
      }}>{room('first')}</React.Profiler>, concurrent)
    })
    const lines = () => tree!.root.findAllByProps({ role: 'status' }).filter(node => node.props.className === 'slk-typing slk-agent-typing')
    const labels = () => lines().map(line => line.findAll(node => node.type === 'div' && Boolean(node.props['data-agent-writing']))
      .map(node => node.children.filter(child => typeof child === 'string').join('').trim()))

    expect(parseLink).toHaveBeenCalledWith(parent.body)
    parseLink.mockClear()
    progress('agent')
    expect(labels()).toEqual([['Fixture agent is writing…']])
    expect(parseLink).not.toHaveBeenCalled()

    await act(async () => tree!.root.findByProps({ className: 'slk-thread-link' }).props.onClick())
    expect(parseLink).toHaveBeenCalledWith(reply.body)
    parseLink.mockClear()
    for (let i = 0; i < 8; i++) progress('agent_progress', parent.id)
    progress('agent_progress', 'other-thread')
    expect(labels()).toEqual([['Fixture agent is writing…', 'Thinking…'], ['Thinking…']])
    progress('done', 'other-thread')
    expect(labels()).toEqual([['Fixture agent is writing…'], ['Thinking…']])
    expect(parseLink).not.toHaveBeenCalled()

    act(() => { vi.advanceTimersByTime(90_000) })
    progress('agent_progress', parent.id)
    act(() => { vi.advanceTimersByTime(30_000) })
    expect(labels()).toEqual([['Thinking…']])

    commits.length = 0
    act(() => {
      events.dispatchEvent(new CustomEvent('honmaru:channel-message', {
        detail: { ...reply, id: 'answer', kind: 'agent', agent, body: 'Final answer' },
      }))
      events.dispatchEvent(new CustomEvent('honmaru:channel-progress', {
        detail: { channel, step: 'done', parentId: parent.id, agent },
      }))
    })
    expect(commits.length).toBeGreaterThan(0)
    expect(commits.every(frame => frame.includes('Thinking…') || frame.includes('Final answer'))).toBe(true)
    expect(commits.at(-1)).toContain('Final answer')
    expect(labels()).toEqual([])
    progress('agent_progress', parent.id)
    progress('done', parent.id)
    expect(labels()).toEqual([])
    progress('agent')
    await act(async () => tree!.update(room('reset')))
    expect(labels()).toEqual([])
    progress('agent')
    expect(labels()).toEqual([['Fixture agent is writing…']])
    act(() => { vi.advanceTimersByTime(120_000) })
    expect(labels()).toEqual([])
  } finally {
    act(() => tree?.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  }
})
