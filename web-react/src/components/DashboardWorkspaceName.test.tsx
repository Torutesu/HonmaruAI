import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, test, vi } from 'vitest'
import { Dashboard } from './Dashboard'

vi.mock('../services/WebSocketClient', () => ({
  WebSocketClient: class {
    async connect() {}
    disconnect() {}
  },
}))
vi.mock('../utils/harness', () => ({
  harnessApi: () => ({}),
  useWorkspaceMode: () => ({ mode: 'simple', loaded: true }),
}))
vi.mock('./FloatingAppWorkspace', () => ({
  FloatingAppWorkspace: ({ children }: React.PropsWithChildren) => children,
}))
vi.mock('./ClassicList', () => ({
  ClassicList: ({ orgName, workspaceMenu }: { orgName: string; workspaceMenu: React.ReactNode }) =>
    <div data-classic-name={orgName}>{workspaceMenu}</div>,
}))

const callbacks = { onLeft() {}, onLogout() {}, onSwitchOrg() {} }
let tree: ReactTestRenderer | undefined

async function mount() {
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', new EventTarget())
  vi.stubGlobal('localStorage', { getItem: () => null })
  vi.stubGlobal('location', { hash: '#/list', search: '' })
  const requests: { url: URL; signal?: AbortSignal | null; respond: (body: unknown, status?: number) => void; drop: (error: Error) => void }[] = []
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const parsed = new URL(url)
    if (parsed.pathname !== '/me' && parsed.pathname !== '/members') return Promise.resolve(Response.json({}))
    return new Promise<Response>((resolve, reject) => requests.push({
      url: parsed,
      signal: init?.signal,
      respond: (body, status = 200) => resolve(Response.json(body, { status })),
      drop: reject,
    }))
  })
  async function render(orgId = 'team:one', sessionToken = 'session-one') {
    const view = <Dashboard {...callbacks} userId="reader" orgId={orgId} relayUrl="wss://fixture.invalid" sessionToken={sessionToken} />
    await act(async () => {
      if (tree) tree.update(view)
      else tree = create(view)
    })
  }
  await render()
  return {
    render,
    profile: () => requests.filter(({ url }) => url.pathname === '/me'),
    header: () => requests.filter(({ url }) => url.pathname === '/members'),
    label: () => tree!.root.findByProps({ className: 'ws ws-header' }).findByProps({ className: 'ws-name' }).children.join(''),
    classicName: () => tree!.root.findAll(node => node.type === 'div' && 'data-classic-name' in node.props)[0].props['data-classic-name'],
    refresh: () => act(async () => { window.dispatchEvent(new Event('honmaru:workspace')) }),
  }
}

afterEach(() => {
  act(() => tree?.unmount())
  tree = undefined
  vi.unstubAllGlobals()
})

const workspace = (name: string | null, id = 'team:one') => ({ id, name, role: 'member', mine: true })

test('uses the active profile name and refreshes it without another header request', async () => {
  const ui = await mount()
  expect(ui.header()).toHaveLength(1)
  expect(ui.header()[0].url.searchParams.get('view')).toBe('header')
  await act(async () => ui.profile()[0].respond({ orgs: [workspace('Other', 'team:two'), workspace('One')] }))
  expect(ui.label()).toBe('One')
  expect(ui.classicName()).toBe('One')

  await ui.refresh()
  await ui.refresh()
  await act(async () => ui.profile()[2].respond({ orgs: [workspace('Renamed')] }))
  await act(async () => ui.profile()[1].respond({ orgs: [workspace('Outdated')] }))
  expect(ui.label()).toBe('Renamed')
  await act(async () => ui.header()[0].respond({ name: 'Old header' }))
  expect(ui.classicName()).toBe('Renamed')
  expect(ui.header()).toHaveLength(1)
})

test('shows the header name while the profile is pending and after it drops', async () => {
  const ui = await mount()
  await act(async () => ui.header()[0].respond({ name: 'Header name' }))
  expect(ui.label()).toBe('Header name')
  expect(ui.classicName()).toBe('Header name')
  await act(async () => ui.profile()[0].drop(new Error('connection dropped')))
  expect(ui.classicName()).toBe('Header name')
  expect(ui.header()).toHaveLength(1)
})

test('preserves unnamed personal and repository labels from the profile', async () => {
  const ui = await mount()
  await act(async () => ui.profile()[0].respond({ orgs: [workspace(null)] }))
  expect(ui.label()).toBe('Your workspace')
  expect(ui.classicName()).toBe('')
  await ui.render('owner/repo')
  await act(async () => ui.profile()[1].respond({ orgs: [workspace(null, 'owner/repo')] }))
  expect(ui.label()).toBe('owner/repo')
  expect(ui.header()).toHaveLength(2)
})

test('ignores a late header on workspace switch', async () => {
  const ui = await mount()
  await act(async () => ui.profile()[0].drop(new Error('connection dropped')))
  expect(ui.header()).toHaveLength(1)
  expect(ui.header()[0].url.searchParams.get('orgId')).toBe('team:one')

  await ui.render('team:two')
  expect(ui.header()[0].signal?.aborted).toBe(true)
  await act(async () => ui.header()[0].respond({ name: 'Previous' }))
  expect(ui.classicName()).toBe('')
  await act(async () => ui.profile()[1].respond({ orgs: [workspace('Two', 'team:two')] }))
  expect(ui.classicName()).toBe('Two')
  expect(ui.header()).toHaveLength(2)
})

test.each([
  {},
  { orgs: [workspace('Other', 'team:two')] },
  { orgs: [{ id: 'team:one', role: 'member' }] },
])('uses the fallback label when the profile has no active name (%j)', async (profile) => {
  const ui = await mount()
  await act(async () => ui.profile()[0].respond(profile))
  expect(ui.header()).toHaveLength(1)
  await act(async () => ui.header()[0].respond({ name: 'Fallback' }))
  expect(ui.label()).toBe('Fallback')
  expect(ui.classicName()).toBe('Fallback')
  await ui.refresh()
  await act(async () => ui.profile()[1].respond({ orgs: [workspace('Current')] }))
  expect(ui.label()).toBe('Current')
  expect(ui.classicName()).toBe('Current')
  expect(ui.header()).toHaveLength(1)
})

test('ignores the previous session profile and stays generic when both reads fail', async () => {
  const ui = await mount()
  await ui.render('team:one', 'session-two')
  await act(async () => ui.profile()[0].respond({ orgs: [workspace('Old session')] }))
  expect(ui.classicName()).toBe('')
  expect(ui.header()[0].signal?.aborted).toBe(true)
  await act(async () => ui.header()[0].respond({ name: 'Old header' }))
  expect(ui.classicName()).toBe('')
  await act(async () => ui.profile()[1].respond({}, 503))
  await act(async () => ui.header()[1].respond({}, 403))
  expect(ui.classicName()).toBe('')
  expect(ui.label()).toBe('A team you joined')
})
