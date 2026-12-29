import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, test, vi } from 'vitest'
import { changeLocale, localeReady } from '../utils/i18n'
import { UserGroupsManager } from './UserGroupsManager'

afterEach(async () => {
  changeLocale('en')
  await localeReady()
  vi.unstubAllGlobals()
})

test('toggling a filtered option does not reread names outside the results', async () => {
  const readName = vi.fn(() => 'Bryn')
  const members = [{ ref: 'ali', name: 'Ali', title: 'Lead' }, { ref: 'bryn', get name() { return readName() } }]
  const groups = [{ handle: 'team', name: 'Team', refs: ['bryn'] }]
  vi.stubGlobal('fetch', async (url: string) => ({
    json: async () => url.includes('/usergroups') ? { groups } : { members },
  }))
  let tree!: ReactTestRenderer
  await act(async () => {
    tree = create(<UserGroupsManager httpBase="https://example.test" orgId="test" sessionToken="session" />)
  })
  act(() => tree.root.findByProps({ 'data-group-new': '1' }).props.onClick())
  act(() => tree.root.findByProps({ 'aria-label': 'Find somebody' }).props.onChange({ target: { value: ' LEAD ' } }))
  const option = tree.root.findByProps({ role: 'option' })
  expect(option.props['aria-selected']).toBe(false)
  readName.mockClear()
  act(() => option.props.onClick())
  expect(option.props['aria-selected']).toBe(true)
  expect(readName).not.toHaveBeenCalled()
  act(() => tree.unmount())
})

test('labels follow locale, roster refresh, and saved member order', async () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  })
  const groups = [
    { handle: 'team', name: 'Team', refs: ['missing', 'ali', 'blank'] },
    { handle: 'empty', name: 'Empty', refs: [] },
  ]
  const members = [
    { ref: 'ali', name: '<Ali & Co>' },
    { ref: 'ali', name: 'Duplicate Ali' },
    { ref: 'blank', name: '' },
    { ref: 'bryn', name: 'Bryn' },
  ]
  let resolveRoster!: (value: { members: typeof members }) => void
  const pendingRoster = new Promise<{ members: typeof members }>((resolve) => { resolveRoster = resolve })
  const fetch = vi.fn(async (url: string, init: RequestInit) => ({
    ok: true,
    json: async () => {
      if (init.method === 'PUT') return { groups: [{ ...groups[0], refs: JSON.parse(String(init.body)).refs }, groups[1]] }
      if (url.includes('/usergroups')) return { groups }
      return (init.headers as Record<string, string>)['x-session-token'] === 'session' ? { members } : pendingRoster
    },
  }))
  vi.stubGlobal('fetch', fetch)
  const view = (sessionToken: string) => (
    <UserGroupsManager httpBase="https://example.test" orgId="test" sessionToken={sessionToken} />
  )
  let tree!: ReactTestRenderer
  await act(async () => { tree = create(view('session')) })
  const label = (handle: string) => tree.root.findByProps({ 'data-group': handle }).findByType('small').children.join('')
  expect(label('team')).toBe('a teammate, <Ali & Co>, a teammate')
  expect(label('empty')).toBe('Nobody yet')
  await act(async () => { changeLocale('ja'); await localeReady() })
  expect(label('team')).toBe('チームメイト, <Ali & Co>, チームメイト')
  expect(label('empty')).toBe('まだ誰もいません')
  await act(async () => {
    changeLocale('en')
    await localeReady()
    tree.update(view('refreshed'))
    resolveRoster({ members: [{ ref: 'ali', name: 'Ali renamed' }, members[2], members[3]] })
  })
  expect(label('team')).toBe('a teammate, Ali renamed, a teammate')

  const edit = () => tree.root.findByProps({ 'data-group': 'team' }).findAllByType('button')[0].props.onClick()
  const toggle = (name: string) => tree.root.findByProps({ 'data-group-person': name }).props.onClick()
  act(edit)
  act(() => toggle('Bryn'))
  act(() => tree.root.findAllByType('button').find((button) => button.children.includes('Cancel'))!.props.onClick())
  expect(fetch.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(false)
  expect(label('team')).toBe('a teammate, Ali renamed, a teammate')
  act(edit)
  act(() => toggle('Ali renamed'))
  act(() => toggle('Bryn'))
  act(() => toggle('Ali renamed'))
  await act(async () => { tree.root.findByProps({ 'data-group-save': '1' }).props.onClick() })
  const saved = fetch.mock.calls.find(([, init]) => init.method === 'PUT')?.[1]
  expect(JSON.parse(String(saved?.body)).refs).toEqual(['missing', 'blank', 'bryn', 'ali'])
  expect(label('team')).toBe('a teammate, a teammate, Bryn, Ali renamed')
  expect(tree.root.findAllByProps({ 'data-group-editor': '1' })).toHaveLength(0)
  act(() => tree.unmount())
})
