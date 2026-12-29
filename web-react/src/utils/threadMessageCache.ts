import type { ChannelMessage } from '../types/card'
import { perfSample } from './perfSamples'
import { isTemp, arrive } from './pendingSend'
import { reconcileMessage } from './messageState'
import { refreshQuotes } from './replies'

export type ThreadSnapshot = { parent: ChannelMessage; replies: ChannelMessage[]; more?: boolean; nextCursor?: string | null }
type ReadPage = (before?: string) => Promise<{ status: number; data: ThreadSnapshot | null; onCommit?: () => void }>
export type ShowLatestReplies = (replies: ChannelMessage[], current: () => boolean) => void
export type ThreadResult = ThreadSnapshot | 'denied' | 'obsolete' | null
const FRESH_MS = 60_000
const keyOf = (channel: string, parentId: string) => JSON.stringify([channel, parentId])

function changed(snapshot: ThreadSnapshot, message: ChannelMessage): ThreadSnapshot | undefined {
  if (!message.parentId) {
    const parent = reconcileMessage(snapshot.parent, message)
    return parent.deleted && !parent.replyCount ? undefined : { ...snapshot, parent: { ...parent, canRenameThread: parent.deleted ? false : snapshot.parent.canRenameThread } }
  }
  const previous = snapshot.replies.find(row => row.id === message.id)
  const current = reconcileMessage(previous, message)
  return { ...snapshot, replies: refreshQuotes(current.deleted ? snapshot.replies.filter(row => row.id !== current.id) : arrive(snapshot.replies, current), current) }
}

// Owned by the account/workspace message cache. Prefetch, visits and reconnects
// share both the snapshot and the request; only visits mark a thread read.
export class ThreadMessageCache {
  private entries = new Map<string, { snapshot: ThreadSnapshot; at: number }>()
  private pending = new Map<string, { promise: Promise<ThreadResult>; changes: Map<string, ChannelMessage>; showLatest?: ShowLatestReplies }>()
  private revoked = new Set<string>()
  forgetChannel(channel: string) {
    this.revoked.add(channel)
    for (const map of [this.entries, this.pending]) {
      for (const key of map.keys()) if (JSON.parse(key)[0] === channel) map.delete(key)
    }
  }
  authorize(channel: string) { this.revoked.delete(channel) }
  private generation = 0
  private lifetime = 0
  get(channel: string, parentId: string): ThreadSnapshot | undefined { return this.entries.get(keyOf(channel, parentId))?.snapshot }
  fresh(channel: string, parentId: string): boolean {
    const entry = this.entries.get(keyOf(channel, parentId))
    return Boolean(entry && Date.now() - entry.at < FRESH_MS)
  }
  remember(channel: string, parent: ChannelMessage, replies: ChannelMessage[], read = false) {
    const key = keyOf(channel, parent.id)
    // A late React effect cannot recreate an evicted pane. Only a successful
    // thread read can seed a new snapshot before the room itself reloads.
    if (!read && this.revoked.has(channel) && !this.entries.has(key)) return
    const at = read ? Date.now() : (this.entries.get(key)?.at ?? -Infinity)
    const previous = this.entries.get(key)?.snapshot
    this.entries.delete(key)
    this.entries.set(key, { snapshot: { ...previous, parent, replies: replies.filter(row => !isTemp(row)) }, at })
    while (this.entries.size > 100) this.entries.delete(this.entries.keys().next().value!)
  }
  change(message: ChannelMessage) {
    const key = keyOf(message.channel, message.parentId || message.id)
    // Includes deletions during a first prefetch, before any snapshot exists.
    const changes = this.pending.get(key)?.changes
    if (changes) changes.set(message.id, reconcileMessage(changes.get(message.id), message))
    const entry = this.entries.get(key)
    if (!entry) return
    const snapshot = changed(entry.snapshot, message)
    if (snapshot) entry.snapshot = snapshot
    else this.entries.delete(key)
  }
  invalidate() {
    this.generation++
    for (const entry of this.entries.values()) entry.at = -Infinity
  }
  clear() {
    this.lifetime++
    this.invalidate()
    this.revoked.clear()
    this.entries.clear()
    this.pending.clear()
  }
  load(channel: string, parentId: string, fetchThread: ReadPage, force = false, showLatest?: ShowLatestReplies): Promise<ThreadResult> {
    return this.read(channel, parentId, fetchThread, force, false, showLatest)
  }
  loadOlder(channel: string, parentId: string, fetchThread: ReadPage): Promise<ThreadResult> {
    return this.read(channel, parentId, fetchThread, true, true)
  }
  private read(channel: string, parentId: string, fetchThread: ReadPage, force: boolean, older: boolean, showLatest?: ShowLatestReplies): Promise<ThreadResult> {
    const key = keyOf(channel, parentId)
    const active = this.pending.get(key)
    if (active) {
      if (showLatest) active.showLatest = showLatest
      return active.promise
    }
    const kept = this.get(channel, parentId)
    if (older && !kept?.nextCursor) return Promise.resolve(kept || null)
    if (!force && this.fresh(channel, parentId)) return Promise.resolve(kept!)
    const lifetime = this.lifetime
    const failed = () => { const entry = this.entries.get(key); if (entry) entry.at = -Infinity; return null }
    const request = { promise: null as unknown as Promise<ThreadResult>, changes: new Map<string, ChannelMessage>(), showLatest }
    request.promise = Promise.resolve().then(async (): Promise<ThreadResult> => {
      while (lifetime === this.lifetime && this.pending.get(key) === request) {
        const generation = this.generation
        const current = () => this.pending.get(key) === request && lifetime === this.lifetime && generation === this.generation
        request.changes.clear()
        // Reconnect reads through the oldest displayed row, filling any offline
        // gap and removing deleted rows only inside the range actually reread.
        const baseline = this.get(channel, parentId)
        const oldest = !older && baseline?.more !== undefined ? baseline.replies[0] : undefined
        const tail = oldest && baseline?.replies.at(-1)
        let cursor = older ? baseline?.nextCursor || undefined : undefined
        let lastPage: ThreadSnapshot | undefined
        const pages: ChannelMessage[][] = []
        const onCommit: Array<() => void> = []
        const visited = new Set<string>()
        do {
          let response
          try { response = await fetchThread(cursor) } catch {
            if (!current()) break
            return failed()
          }
          if (lifetime !== this.lifetime) return 'obsolete'
          if (!current()) break
          if ([401, 403, 404, 410].includes(response.status) || (response.data?.parent?.deleted && !response.data.parent.replyCount)) { this.entries.delete(key); return 'denied' }
          const data = response.data
          if (response.status < 200 || response.status >= 300 || !data?.parent || data.parent.id !== parentId || data.parent.channel !== channel) return failed()
          if (data.replies != null && !Array.isArray(data.replies)) return failed()
          if (data.more && (typeof data.nextCursor !== 'string' || !data.nextCursor || visited.has(data.nextCursor))) return failed()
          const replies = data.replies || []
          if (replies.some(row => !row || typeof row.id !== 'string' || typeof row.createdAt !== 'string' || row.parentId !== parentId || row.channel !== channel)) return failed()
          lastPage = data
          pages.push(replies)
          if (response.onCommit) onCommit.push(response.onCommit)
          if (older || !oldest || !data.more || replies.some(row => row.id === oldest.id) || (replies.length && replies[0].createdAt < oldest.createdAt)) break
          // Offer the contiguous new tail to the open pane once we reach its
          // previous last reply. Keep the cache and its paging cursor atomic.
          if (tail && request.showLatest && !data.parent.deleted && !request.changes.get(parentId)?.deleted) {
            const boundary = replies.findIndex(row => row.id === tail.id)
            if (boundary !== -1) {
              const latest = pages.slice().reverse().flat().slice(boundary + 1).filter(row => !row.deleted && !request.changes.has(row.id))
              if (latest.length) request.showLatest(latest, () => current() && this.pending.get(key) === request)
            }
          }
          cursor = data.nextCursor!
          visited.add(cursor)
        } while (cursor)
        if (!current()) { older = false; continue }
        if (!lastPage) return failed()
        // A refresh through what was on screen (a reconnect): how many pages it took (#845).
        if (oldest) perfSample('thread.pages', pages.length)
        let snapshot: ThreadSnapshot | undefined = { ...lastPage, replies: pages.reverse().flat() }
        if (older && baseline) {
          const known = new Set(baseline.replies.map(row => row.id))
          snapshot.replies = [...snapshot.replies.filter(row => !known.has(row.id)), ...baseline.replies]
        }
        // Stable IDs merge live edits, arrivals and tombstones received during
        // any of the page reads, including before the first snapshot exists.
        for (const message of request.changes.values()) {
          snapshot = changed(snapshot, message)
          if (!snapshot) { this.entries.delete(key); return 'denied' }
        }
        this.remember(channel, snapshot.parent, snapshot.replies, !older)
        this.entries.get(key)!.snapshot = snapshot
        for (const commit of onCommit) commit()
        return snapshot
      }
      return 'obsolete'
    }).finally(() => { if (this.pending.get(key) === request) this.pending.delete(key) })
    this.pending.set(key, request)
    return request.promise
  }
}

// Locate omits deleted messages. A saved channel is only a hint for a
// fresh, authenticated thread read, never permission to display its cache.
export async function closedThreadView(id: string, channel: string | null,
  read: (channel: string, id: string, force: boolean) => Promise<ThreadResult>) {
  if (!channel) return null
  const result = await read(channel, id, true)
  if (!result || typeof result === 'string') return null
  const { parent } = result
  return parent.id === id && parent.channel === channel && parent.deleted && parent.replyCount ? channel : null
}
