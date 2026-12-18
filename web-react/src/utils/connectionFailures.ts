import { perfSample, type PerfKind } from './perfSamples'

// When this browser could not reach the server, what kind of failure it was
// and how long it lasted, sent as perf samples once it can reach it again.
//
// An outage is noticed by the app's own requests — the sign-in check when
// the page opens, and the relay socket while it is open — and is not seen
// by the server at all, so without this nobody can tell a blocked network
// from a server that answered badly. It is kept in localStorage because the
// page that could not connect is often closed or reloaded before it can.
//
// What leaves is a kind and a number of milliseconds, like any other perf
// sample: no address, no person, no workspace, no message.

export type FailureKind = 'network' | 'unreadable' | 'server' | 'timeout' | 'socket'
type Source = 'http' | 'relay'
type Open = { kind: FailureKind; since: number; fixed?: boolean }
type Stored = { open: Partial<Record<Source, Open>>; done: { k: PerfKind; v: number }[] }

const KEY = 'honmaru.connectionFailures'
/// Shorter than this is a blip a retry already hid; not worth a sample.
const MIN_MS = 2_000
/// The server takes up to a week; an outage "open" longer than that is a
/// browser that was put away, not a week of failure.
const MAX_MS = 7 * 86_400_000
const MAX_DONE = 20
const PROBE_MS = 10_000

const empty = (): Stored => ({ open: {}, done: [] })

function load(): Stored {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || 'null')
    if (!raw || typeof raw !== 'object') return empty()
    return { open: raw.open && typeof raw.open === 'object' ? raw.open : {}, done: Array.isArray(raw.done) ? raw.done : [] }
  } catch { return empty() }
}

function save(state: Stored) {
  try {
    if (!Object.keys(state.open).length && !state.done.length) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, JSON.stringify(state))
  } catch { /* private mode or full: this one goes unrecorded */ }
}

const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false

/// What answers at the server's /health, from this browser: the server
/// itself (and whether it is well), something that is not it (an error page
/// or a filter that sends no CORS header, so the browser hides it), nothing
/// at all, or nothing in time.
export async function probe(httpBase: string): Promise<FailureKind | 'ok'> {
  if (typeof fetch !== 'function') return 'network'
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = setTimeout(() => controller?.abort(), PROBE_MS)
  try {
    const res = await fetch(`${httpBase}/health`, { cache: 'no-store', signal: controller?.signal })
    return res.ok ? 'ok' : 'server'
  } catch {
    if (controller?.signal.aborted) return 'timeout'
    try {
      await fetch(`${httpBase}/health`, { mode: 'no-cors', cache: 'no-store', signal: controller?.signal })
      return 'unreadable'
    } catch {
      return controller?.signal.aborted ? 'timeout' : 'network'
    }
  } finally { clearTimeout(timer) }
}

/// A request to the server failed. `known` when the caller already knows
/// what kind (the server answered 5xx, or nothing came in time); otherwise
/// /health is asked to tell. An outage already open for this source keeps
/// its start. Offline is the device's own state, not a failure to reach us.
export async function connectionFailed(source: Source, httpBase: string, known?: FailureKind, since = Date.now()) {
  if (offline()) return
  const state = load()
  if (state.open[source]) return
  state.open[source] = { kind: known || 'network', since, fixed: !!known }
  save(state)
  if (known) return
  const found = await probe(httpBase).catch(() => 'network' as const)
  const now = load()
  const open = now.open[source]
  if (!open || open.since !== since || open.fixed) return
  // The HTTP side is well: for the socket that means only the socket fails.
  // For a request, it means the failure has passed already.
  if (found === 'ok') {
    if (source === 'relay') open.kind = 'socket'
    else delete now.open[source]
  } else open.kind = found
  open.fixed = true
  save(now)
}

/// The server answered again: the outage this source had, if any, is over.
export function connectionRecovered(source: Source, now = Date.now()) {
  const state = load()
  const open = state.open[source]
  if (!open) return
  delete state.open[source]
  const ms = now - open.since
  if (ms >= MIN_MS && ms <= MAX_MS && state.done.length < MAX_DONE) state.done.push({ k: `conn.${open.kind}` as PerfKind, v: Math.round(ms) })
  save(state)
  drainConnectionFailures()
}

/// The app stopped trying on purpose (another workspace, signed out): an
/// outage open now is not one that ends when the next attempt succeeds.
export function connectionAbandoned(source: Source) {
  const state = load()
  if (!state.open[source]) return
  delete state.open[source]
  save(state)
}

/// Hand what ended to the perf samples, once they are being taken.
export function drainConnectionFailures() {
  const state = load()
  if (!state.done.length) return
  const left = state.done.filter((s) => !perfSample(s.k, s.v))
  if (left.length === state.done.length) return
  state.done = left
  save(state)
}

/// For tests.
export function storedConnectionFailures(): Stored { return load() }
