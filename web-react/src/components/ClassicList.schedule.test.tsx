import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import { ClassicList } from './ClassicList'

test('scheduling keeps an attached file with its draft and saves a text-only draft once', async () => {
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

  let finishSchedule!: (res: Response) => void
  const schedule = vi.fn((_body: unknown) => new Promise<Response>((resolve) => { finishSchedule = resolve }))
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/channels/files?') && init?.method === 'POST') {
      return Response.json({ file: { id: 'report', name: 'report.txt', type: 'text/plain', size: 6, url: '/files/report' } })
    }
    if (url.endsWith('/channels/messages') && init?.method === 'POST') return schedule(JSON.parse(String(init.body)))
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
        businesses={[{ slug: 'general', name: 'General' }]} presence={{}}
        forwardMessage={async () => {}}
        api={{ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'session' }}
        onOpen={noOp} onNudge={noOp} onDecide={noOp} onSearch={noOp} onCompose={noOp}
        onTellAI={noOp} onImmersive={noOp} renderCard={() => null} onWorkspace={noOp}
        onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
      />)
    })
    const root = tree!.root
    const input = () => root.findByType('textarea')
    const write = (value: string) => act(() => input().props.onChange({ target: { value }, nativeEvent: { inputType: 'insertText' } }))
    const submitCommand = (command: string) => {
      write(command)
      return act(async () => root.findByProps({ className: 'slk-composer' }).props.onSubmit({ preventDefault() {} }))
    }
    const problem = () => root.findAllByProps({ className: 'cl-problem', role: 'alert' }).flatMap((alert) => alert.children)
    const openSchedule = () => act(() => root.findByProps({ className: 'slk-send more' }).props.onClick())
    const pickTime = () => {
      openSchedule()
      return root.findAllByProps({ role: 'menuitem' }).find((item) => item.children.includes('In 30 minutes'))!.props.onClick
    }
    const checkDraft = (text: string) => {
      expect(schedule).not.toHaveBeenCalled()
      expect(input().props.value).toBe(text)
      expect(root.findByProps({ 'data-upload': 'done' })).toBeDefined()
      expect(root.findByProps({ className: 'cl-problem', role: 'alert' }).children).toContain('A scheduled message cannot carry files yet.')
    }

    await act(async () => root.findByProps({ 'data-attach': '1' }).props.onChange({
      target: { files: [new File(['report'], 'report.txt', { type: 'text/plain' })], value: '' },
    }))
    const invalidCommand = '/schedule Friday Here is the report'
    await submitCommand(invalidCommand)
    checkDraft(invalidCommand)

    write('Here is the report')
    act(pickTime())
    checkDraft('Here is the report')

    openSchedule()
    act(() => root.findByProps({ type: 'datetime-local' }).props.onChange({ target: { value: '2027-01-01T09:00' } }))
    const stopPropagation = vi.fn()
    act(() => root.findByProps({ className: 'slk-schedule-custom' }).props.onSubmit({ preventDefault() {}, stopPropagation }))
    expect(stopPropagation).toHaveBeenCalledOnce()
    checkDraft('Here is the report')

    const command = '/schedule 30m Here is the report'
    await submitCommand(command)
    checkDraft(command)

    act(() => root.findByProps({ className: 'att-x' }).props.onClick())
    for (const command of [invalidCommand, '/schedule 999999999999h Here is the report']) {
      await submitCommand(command)
      expect(input().props.value).toBe(command)
      expect(problem()).toContain('Try /schedule 30m …, /schedule 2h …, /schedule tomorrow … or /schedule monday …')
      expect(schedule).not.toHaveBeenCalled()
    }

    write('Text only')
    const pick = pickTime()
    act(() => { pick(); pick() })
    expect(schedule).toHaveBeenCalledExactlyOnceWith({
      orgId: 'org', channel: 'b:general', body: 'Text only', sendAt: expect.any(String),
    })
    expect(input().props.value).toBe('Text only')
    await act(async () => finishSchedule(Response.json({ scheduled: { id: 'later', channel: 'b:general', body: 'Text only', sendAt: '2026-12-18T12:00:00Z' } })))
    expect(input().props.value).toBe('')
    expect(root.findByProps({ className: 'slk-scheduled-toggle' })).toBeDefined()
  } finally {
    act(() => tree?.unmount())
    vi.unstubAllGlobals()
  }
})
