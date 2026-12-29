import React from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, expect, test, vi } from 'vitest'
import App from './App'
import { ErrorBoundary } from './components/ErrorBoundary'

vi.mock('./components/Dashboard', () => { throw new TypeError('Failed to fetch dynamically imported module') })
vi.mock('./screens/Welcome', () => ({ Welcome: () => <div>Signed out</div> }))
afterEach(() => { vi.unstubAllGlobals() })

test('an offline shell missing Dashboard keeps the session and handles revocation on reconnect', async () => {
  const values = new Map([['sessionToken', 'saved'], ['userId', 'member'], ['orgId', 'team']])
  const location = { hash: '#/c/b%3Aroom', search: '', protocol: 'http:', reload: vi.fn() }
  vi.stubGlobal('location', location)
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  const network = { onLine: false, language: 'en' }
  vi.stubGlobal('navigator', network)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  vi.stubGlobal('fetch', vi.fn(async () => {
    if (!network.onLine) throw new Error('offline')
    return new Response('{}', { status: 401 })
  }))
  let tree!: ReturnType<typeof create>
  await act(async () => { tree = create(<ErrorBoundary><App /></ErrorBoundary>) })
  try {
    await act(async () => { await vi.dynamicImportSettled() })
    expect(JSON.stringify(tree.toJSON())).toContain('Check your connection and reload the workspace.')
    expect(location.reload).not.toHaveBeenCalled()
    expect(values.get('sessionToken')).toBe('saved')
    act(() => tree.root.findByType('button').props.onClick())
    expect(location.reload).toHaveBeenCalledTimes(1)
    network.onLine = true
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(values.has('sessionToken')).toBe(false)
    expect(JSON.stringify(tree.toJSON())).toContain('Signed out')
  } finally {
    act(() => tree.unmount())
  }
})
