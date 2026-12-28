import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import { ClassicList } from './ClassicList'

test('loading older messages and waiting for an upload are said only while they happen, not as errors', async () => {
  const saved = new Map<string, string>()
  const storage = {
    get length() { return saved.size },
    key: (i: number) => [...saved.keys()][i] ?? null,
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  }
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('sessionStorage', { ...storage, getItem: (key: string) => key === 'list.open' ? 'channel:general' : null })
  const location = { hash: '' }
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    location, history: { state: null },
    matchMedia: (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }),
  }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { querySelector: () => null, visibilityState: 'visible', hasFocus: () => true }))
  vi.stubGlobal('location', location)
  vi.stubGlobal('requestAnimationFrame', vi.fn())

  let finishUpload!: (res: Response) => void
  let finishOlder!: (res: Response) => void
  const older = vi.fn()
  const message = (id: string, createdAt: string) => ({ id, channel: 'b:general', body: id, kind: 'message', author: { login: 'mate', name: 'Mate' }, createdAt })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/channels/files?') && init?.method === 'POST') return new Promise<Response>((resolve) => { finishUpload = resolve })
    if (url.includes('/channels/messages?') && url.includes('before')) { older(); return new Promise<Response>((resolve) => { finishOlder = resolve }) }
    if (url.includes('/channels/messages?')) return Response.json({ messages: [message('new', '2026-12-18T12:00:00Z')], more: true })
    return new Response(null, { status: 404 })
  }))

  let tree: ReactTestRenderer | undefined
  try {
    const noOp = () => {}
    const changeChannel = async () => null
    await act(async () => {
      tree = create(<ClassicList
        jamStates={{}} userId="reader" orgName="Test" pending={[]} sent={[]} decided={[]}
        businesses={[{ slug: 'general', name: 'General' }]} presence={{}}
        forwardMessage={async () => {}}
        api={{ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'session' }}
        onOpen={noOp} onNudge={noOp} onDecide={noOp} onSearch={noOp} onCompose={noOp}
        onTellAI={noOp} onImmersive={noOp} renderCard={() => null} onWorkspace={noOp}
        onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
      />)
    })
    const root = tree!.root
    const statuses = () => root.findAllByProps({ role: 'status' }).flatMap((node) => node.children)
    const alerts = () => root.findAllByProps({ role: 'alert' }).flatMap((node) => node.children)
    const loading = 'Loading earlier messages…'
    const waiting = 'Wait for the files to finish uploading.'

    expect(statuses()).not.toContain(loading)
    const earlier = () => root.findAllByType('button').filter((b) => b.children.includes('Earlier messages'))
    act(() => earlier()[0].props.onClick())
    expect(older).toHaveBeenCalledOnce()
    expect(statuses()).toContain(loading)
    // A page that did not come leaves a way to ask again.
    await act(async () => finishOlder(new Response(null, { status: 500 })))
    expect(statuses()).not.toContain(loading)
    act(() => earlier()[0].props.onClick())
    await act(async () => finishOlder(Response.json({ messages: [message('old', '2026-12-17T12:00:00Z')], more: false })))
    expect(statuses()).not.toContain(loading)
    expect(earlier()).toHaveLength(0)

    act(() => root.findByType('textarea').props.onChange({ target: { value: 'Here it is' }, nativeEvent: { inputType: 'insertText' } }))
    await act(async () => root.findByProps({ 'data-attach': '1' }).props.onChange({
      target: { files: [new File(['report'], 'report.txt', { type: 'text/plain' })], value: '' },
    }))
    expect(statuses()).not.toContain(waiting)
    await act(async () => root.findByProps({ className: 'slk-composer' }).props.onSubmit({ preventDefault() {} }))
    expect(statuses()).toContain(waiting)
    expect(alerts()).not.toContain(waiting)
    expect(root.findByType('textarea').props.value).toBe('Here it is')
    await act(async () => finishUpload(Response.json({ file: { id: 'report', name: 'report.txt', type: 'text/plain', size: 6, url: '/files/report' } })))
    expect(statuses()).not.toContain(waiting)
  } finally {
    act(() => tree?.unmount())
    vi.unstubAllGlobals()
  }
})
