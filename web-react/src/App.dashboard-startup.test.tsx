import React from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, expect, test, vi } from 'vitest'
import App from './App'

const { loadDashboard } = vi.hoisted(() => ({ loadDashboard: vi.fn() }))

vi.mock('./components/Dashboard', async () => {
  await loadDashboard()
  return { Dashboard: ({ userId }: { userId: string }) => <div>{`Workspace for ${userId}`}</div> }
})
vi.mock('./screens/Welcome', () => ({
  Welcome: ({ onSignIn }: { onSignIn: () => void }) => <button onClick={onSignIn}>Sign in</button>,
}))
vi.mock('./screens/SignIn', () => ({
  SignIn: ({ onSignedIn }: { onSignedIn: (token: string, user: string, org: string) => void }) =>
    <button onClick={() => onSignedIn('verified-token', 'member', 'workspace')}>Finish sign-in</button>,
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('expiry does not start Dashboard and a stalled sign-in offers Reload without clearing the session', async () => {
  const values = new Map([['sessionToken', 'expired-token'], ['userId', 'member'], ['orgId', 'workspace']])
  const location = { hash: '', search: '', protocol: 'http:', reload: vi.fn() }
  vi.stubGlobal('location', location)
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  vi.stubGlobal('navigator', { onLine: true, language: 'en' })
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  vi.stubGlobal('fetch', vi.fn(async (_url: string, options?: RequestInit) =>
    new Headers(options?.headers).get('x-session-token') === 'expired-token'
      ? new Response('{}', { status: 401 })
      : Response.json({ login: 'member', orgs: [{ id: 'workspace' }] }),
  ))

  let tree!: ReturnType<typeof create>
  await act(async () => { tree = create(<App />) })
  try {
    await vi.dynamicImportSettled()
    expect(loadDashboard).not.toHaveBeenCalled()
    expect(values.has('sessionToken')).toBe(false)

    let finishLoading!: () => void
    loadDashboard.mockReturnValue(new Promise<void>(resolve => { finishLoading = resolve }))
    vi.useFakeTimers()
    act(() => tree.root.findByType('button').props.onClick())
    await act(async () => { tree.root.findByType('button').props.onClick() })

    expect(tree.root.findByProps({ role: 'status' }).children).toEqual(['Loading…'])
    expect(tree.root.findAllByType('button')).toHaveLength(0)
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000) })
    const reload = tree.root.findByType('button')
    expect(reload.children).toEqual(['Reload'])
    expect(location.reload).not.toHaveBeenCalled()
    act(() => reload.props.onClick())
    expect(location.reload).toHaveBeenCalledTimes(1)
    expect(values.get('sessionToken')).toBe('verified-token')

    await act(async () => { finishLoading(); await vi.dynamicImportSettled() })
    expect(JSON.stringify(tree.toJSON())).toContain('Workspace for member')
    expect(tree.root.findAllByType('button')).toHaveLength(0)
  } finally {
    act(() => tree.unmount())
  }
})
