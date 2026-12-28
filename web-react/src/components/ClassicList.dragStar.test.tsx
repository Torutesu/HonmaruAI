import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import { ClassicList } from './ClassicList'

test('dragging a channel onto Starred stars it, even with nothing starred yet', async () => {
  // Signed in to this server, so the sidebar loads and saves.
  const saved = new Map<string, string>([['sessionToken', 'session'], ['userId', 'reader'], ['host', 'example.test']])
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

  let sidebar: unknown = { starred: [], sections: [] }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/channels/sidebar')) {
      if (init?.method === 'PUT') sidebar = JSON.parse(String(init.body)).sidebar
      return Response.json({ sidebar, version: 'v' })
    }
    if (url.includes('/channels/messages?')) return Response.json({ messages: [], more: false })
    return new Response(null, { status: 404 })
  }))

  let tree: ReactTestRenderer | undefined
  try {
    const noOp = () => {}
    const changeChannel = async () => null
    await act(async () => {
      tree = create(<ClassicList
        jamStates={{}} userId="reader" orgName="Test" pending={[]} sent={[]} decided={[]}
        businesses={[{ slug: 'general', name: 'General' }, { slug: 'research', name: 'Research' }]} presence={{}}
        forwardMessage={async () => {}}
        api={{ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'session' }}
        onOpen={noOp} onNudge={noOp} onDecide={noOp} onSearch={noOp} onCompose={noOp}
        onTellAI={noOp} onImmersive={noOp} renderCard={() => null} onWorkspace={noOp}
        onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
      />)
    })
    const root = tree!.root
    const starred = () => root.findAll((n) => n.type === 'section' && n.props['data-section'] === 'starred')
    const research = root.findAll((n) => n.type === 'li' && n.props.draggable && String(n.props['data-view']).includes('research'))[0]
    const view = research.props['data-view'] as string
    expect(starred()).toHaveLength(0)

    const data = { types: ['text/x-honmaru-view'], setData: vi.fn(), getData: () => view, effectAllowed: '', dropEffect: '' }
    const event = { dataTransfer: data, preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: { contains: () => false }, relatedTarget: null }
    act(() => research.props.onDragStart(event))
    expect(starred()).toHaveLength(1)
    act(() => starred()[0].props.onDragOver(event))
    expect(event.preventDefault).toHaveBeenCalled()
    expect(starred()[0].props.className).toContain('drop-into')
    await act(async () => starred()[0].props.onDrop(event))

    expect(starred()).toHaveLength(1)
    expect(starred()[0].findAll((n) => n.type === 'li' && n.props['data-view'] === view)).toHaveLength(1)
    expect((sidebar as { starred: string[] }).starred).toEqual([view])
  } finally {
    act(() => tree?.unmount())
    vi.unstubAllGlobals()
  }
})
