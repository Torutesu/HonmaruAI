import type { ChannelMessage } from '../types/card'
import { isTemp } from './pendingSend'
import { ViewCache } from './viewCache'
import { refreshQuotes } from './replies'
import { reconcileMessage } from './messageState'
import { ThreadMessageCache } from './threadMessageCache'
import { perfSample } from './perfSamples'

// Memory only: message contents and session identities never go to disk.
// A bounded cache survives switching away from the chat screen in this tab.
const MAX_CHANNELS = 30
const MAX_MESSAGES = 300
const FRESH_MS = 60_000
let nextIdentity = 0
export class ChannelMessageCache {
  readonly identity = ++nextIdentity
  /// Profiles, threads and lists, for the same account and workspace.
  readonly views = new ViewCache()
  readonly threads = new ThreadMessageCache()
  messages: Record<string, ChannelMessage[]> = {}
  more: Record<string, boolean> = {}
  private fetched = new Map<string, number>()
  private pending = new Map<string, { task: Promise<void>; started: number; controller: AbortController }>()
  private generation = 0
  private touched = new Map<string, number>()
  /// When each was last read, kept through invalidate(): what tells a read
  /// that only happened because the chat screen was left and re-entered
  /// (#845, finding 7) from one that was due anyway.
  private lastRead = new Map<string, { at: number; generation: number }>()
  private sequence = 0
  // A room read can outlive several linked thread visits. Only that
  // request may reconcile its own returned rows with events seen meanwhile.
  private recovering = new WeakMap<AbortController, Map<string, ChannelMessage>>()
  holdForRoom(message: ChannelMessage, controller = this.pending.get(message.channel)?.controller) {
    if (!controller || controller.signal.aborted) return
    let updates = this.recovering.get(controller)
    if (!updates) {
      updates = new Map()
      this.recovering.set(controller, updates)
    }
    updates.set(message.id, reconcileMessage(updates.get(message.id), message))
  }
  recoverRoom(channel: string, signal: AbortSignal, rows: ChannelMessage[]): ChannelMessage[] {
    const controller = this.pending.get(channel)?.controller
    if (!controller || controller.signal !== signal || signal.aborted) return rows
    return this.recoverHistory(channel, controller, rows)
  }
  recoverHistory(channel: string, controller: AbortController, rows: ChannelMessage[], onQuote?: (source: ChannelMessage) => void): ChannelMessage[] {
    const updates = this.recovering.get(controller)
    if (!updates || controller.signal.aborted) return rows
    this.recovering.delete(controller)
    return rows.map(row => {
      if (row.channel !== channel) return row
      const starter = row.parentId ? updates.get(row.parentId) : undefined
      if (starter?.deleted && !starter.parentId && !starter.replyCount) return { ...row, deleted: true, body: '' }
      const update = updates.get(row.id)
      let current = update && (update.parentId ?? null) === (row.parentId ?? null) ? reconcileMessage(row, update) : row
      for (const quote of [current.replyTo, current.threadParent]) {
        if (!quote || quote.deleted) continue
        const source = updates.get(quote.id)
        if (!source) continue
        current = refreshQuotes([current], source)[0]
        onQuote?.(source)
      }
      return current
    })
  }
  remember(messages: Record<string, ChannelMessage[]>, more: Record<string, boolean>) {
    for (const [channel, rows] of Object.entries(messages)) {
      const saved = rows.filter((m) => !isTemp(m))
      this.messages[channel] = saved.slice(-MAX_MESSAGES)
      this.more[channel] = Boolean(more[channel]) || saved.length > MAX_MESSAGES
    }
    const channels = Object.keys(this.messages).sort((a, b) => (this.touched.get(a) || 0) - (this.touched.get(b) || 0))
    for (const channel of channels.slice(0, Math.max(0, channels.length - MAX_CHANNELS))) {
      delete this.messages[channel]; delete this.more[channel]; this.fetched.delete(channel)
    }
  }
  invalidate() {
    this.threads.invalidate()
    this.generation++
    this.fetched.clear()
    for (const { controller } of this.pending.values()) controller.abort()
    this.pending.clear()
  }
  clear() { this.invalidate(); this.messages = {}; this.more = {}; this.views.clear(); this.threads.clear(); this.lastRead.clear() }
  // A response can span rooms. Only drop rows whose room lost access
  // since that request started, even if a retry has already succeeded.
  private revision = 0
  private deniedAt = new Map<string, number>()
  beginRead() {
    const revision = this.revision
    return (channel: string) => (this.deniedAt.get(channel) ?? 0) <= revision
  }
  forget(channel: string) {
    this.deniedAt.set(channel, ++this.revision)
    this.pending.get(channel)?.controller.abort()
    this.pending.delete(channel)
    this.threads.forgetChannel(channel)
    this.views.delete('threads')
    this.views.delete('activity')
    delete this.messages[channel]
    delete this.more[channel]
    this.fetched.delete(channel)
    this.lastRead.delete(channel)
  }
  load(channel: string, fetchPage: (isCurrent: () => boolean, signal: AbortSignal) => Promise<boolean>, force = false, freshSince?: number): Promise<void> {
    this.touched.set(channel, ++this.sequence)
    const active = this.pending.get(channel)
    // A wake can replace a refresh, but the first page has no fallback if the replacement stalls.
    if (active && (freshSince === undefined || active.started >= freshSince || !this.messages[channel])) return active.task
    const at = this.fetched.get(channel)
    if (!force && freshSince === undefined && at !== undefined && Date.now() - at < FRESH_MS) { perfSample('open.fresh', 1); return Promise.resolve() }
    active?.controller.abort()
    const generation = this.generation
    // Opening, not a refresh: why it is read, measured with how long it takes.
    const last = this.lastRead.get(channel)
    const why = force ? null
      : last && last.generation !== generation && Date.now() - last.at < FRESH_MS ? 'open.remount'
        : this.messages[channel]?.length ? 'open.revalidate' : 'open.cold'
    const started = Date.now()
    const controller = new AbortController()
    const current = () => !controller.signal.aborted
    const task = Promise.resolve().then(() => current() && fetchPage(current, controller.signal)).then((ok) => {
      if (ok && current()) {
        this.fetched.set(channel, Date.now())
        this.lastRead.set(channel, { at: Date.now(), generation })
        if (why) perfSample(why, Date.now() - started)
      }
    }).finally(() => { if (this.pending.get(channel)?.task === task) this.pending.delete(channel) })
    this.pending.set(channel, { task, started, controller })
    return task
  }
}
const scopes = new Map<string, ChannelMessageCache>()
export function channelMessageCache(api: { httpBase: string; orgId: string; sessionToken: string }): ChannelMessageCache {
  const key = JSON.stringify([api.httpBase, api.orgId, api.sessionToken])
  let cache = scopes.get(key)
  if (!cache) { cache = new ChannelMessageCache(); scopes.set(key, cache) }
  while (scopes.size > 4) { const oldest = scopes.keys().next().value!; scopes.get(oldest)?.clear(); scopes.delete(oldest) }
  return cache
}
export function clearMessageCaches() { for (const cache of scopes.values()) cache.clear(); scopes.clear() }

// A latest-page response replaces its covered range, but cannot undo socket
// events received while the request was in flight (including a deletion).
export function mergeLatestMessages(current: ChannelMessage[], page: ChannelMessage[], before: ChannelMessage[], reset: boolean, complete: boolean): ChannelMessage[] {
  const baseline = new Map(before.map((m) => [m.id, m]))
  const now = new Map(current.map((m) => [m.id, m]))
  const merged = new Map<string, ChannelMessage>()
  if (!reset && !complete && page.length) {
    const boundary = current.findIndex(m => m.id === page[0].id)
    current.forEach((m, i) => {
      if (m.createdAt < page[0].createdAt || (m.createdAt === page[0].createdAt && i < boundary)) merged.set(m.id, m)
    })
  }
  for (const m of page) merged.set(m.id, reconcileMessage(now.get(m.id), m))
  // A live change can carry older content than the page we just fetched.
  for (const m of current) if (isTemp(m) || baseline.get(m.id) !== m) merged.set(m.id, reconcileMessage(merged.get(m.id), m))
  for (const m of before) if (!now.has(m.id)) merged.delete(m.id)
  return [...merged.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}
