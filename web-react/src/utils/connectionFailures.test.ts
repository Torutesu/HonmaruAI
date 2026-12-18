import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configurePerfSamples, pendingPerfSamples } from './perfSamples'
import { connectionAbandoned, connectionFailed, connectionRecovered, drainConnectionFailures, probe, storedConnectionFailures } from './connectionFailures'

// When this browser could not reach the server: why, and for how long.

const base = 'https://api.test'
beforeEach(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v) }, removeItem: (k: string) => { values.delete(k) } })
})
afterEach(() => { configurePerfSamples(null); vi.unstubAllGlobals() })

/// A fetch whose answers depend on the mode it was asked in.
function answers(cors: 'ok' | 503 | 'throw', opaque: 'ok' | 'throw' = 'throw') {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.mode === 'no-cors') { if (opaque === 'throw') throw new TypeError('Failed to fetch'); return new Response(null) }
    if (cors === 'throw') throw new TypeError('Failed to fetch')
    return new Response('{}', { status: cors === 'ok' ? 200 : cors })
  })
}

describe('probe', () => {
  it('tells nothing answering from something that is not the server, and the server unwell from well', async () => {
    vi.stubGlobal('fetch', answers('throw', 'throw'))
    expect(await probe(base)).toBe('network')
    vi.stubGlobal('fetch', answers('throw', 'ok'))
    expect(await probe(base)).toBe('unreadable')
    vi.stubGlobal('fetch', answers(503))
    expect(await probe(base)).toBe('server')
    vi.stubGlobal('fetch', answers('ok'))
    expect(await probe(base)).toBe('ok')
  })
})

describe('an outage', () => {
  it('is kept with its start and why until the server answers, then becomes one sample', async () => {
    vi.stubGlobal('fetch', answers('throw', 'ok'))
    await connectionFailed('http', base, undefined, 1_000)
    expect(storedConnectionFailures().open.http).toMatchObject({ kind: 'unreadable', since: 1_000 })
    // Retries while it lasts do not move its start.
    await connectionFailed('http', base, 'server', 5_000)
    expect(storedConnectionFailures().open.http).toMatchObject({ kind: 'unreadable', since: 1_000 })
    connectionRecovered('http', 61_000)
    expect(storedConnectionFailures()).toEqual({ open: {}, done: [{ k: 'conn.unreadable', v: 60_000 }] })
  })

  it('is sent only once samples are taken, as a kind and a number', async () => {
    await connectionFailed('http', base, 'timeout', 0)
    connectionRecovered('http', 30_000)
    expect(pendingPerfSamples()).toEqual([])
    configurePerfSamples({ httpBase: base, sessionToken: 's' })
    drainConnectionFailures()
    expect(pendingPerfSamples()).toEqual([{ k: 'conn.timeout', v: 30_000 }])
    expect(localStorage.getItem('honmaru.connectionFailures')).toBeNull()
  })

  it('survives the page closing', async () => {
    await connectionFailed('relay', base, 'network', 0)
    // A reload reads it back from storage, not memory.
    expect(JSON.parse(localStorage.getItem('honmaru.connectionFailures')!).open.relay.since).toBe(0)
    connectionRecovered('relay', 10_000)
    expect(storedConnectionFailures().done).toEqual([{ k: 'conn.network', v: 10_000 }])
  })

  it('of the socket alone, while HTTP answers, is a socket failure', async () => {
    vi.stubGlobal('fetch', answers('ok'))
    await connectionFailed('relay', base, undefined, 0)
    expect(storedConnectionFailures().open.relay?.kind).toBe('socket')
  })

  it('of a request that the server then answers was already over', async () => {
    vi.stubGlobal('fetch', answers('ok'))
    await connectionFailed('http', base, undefined, 0)
    expect(storedConnectionFailures().open).toEqual({})
  })

  it('is not one when the device is offline, too short to matter, or put away', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    await connectionFailed('http', base, 'network', 0)
    expect(storedConnectionFailures().open).toEqual({})
    vi.stubGlobal('navigator', { onLine: true })
    await connectionFailed('http', base, 'network', 0)
    connectionRecovered('http', 1_500)
    await connectionFailed('relay', base, 'network', 0)
    connectionRecovered('relay', 8 * 86_400_000)
    await connectionFailed('relay', base, 'network', 0)
    connectionAbandoned('relay')
    connectionRecovered('relay', 60_000)
    expect(storedConnectionFailures()).toEqual({ open: {}, done: [] })
  })

  it('tolerates storage that is broken', async () => {
    localStorage.setItem('honmaru.connectionFailures', '{not json')
    await connectionFailed('http', base, 'server', 0)
    connectionRecovered('http', 5_000)
    expect(storedConnectionFailures().done).toEqual([{ k: 'conn.server', v: 5_000 }])
  })
})
