import type { ChannelMessage } from '../types/card'
import { perfSample } from './perfSamples'
import { isTemp, arrive } from './pendingSend'
import { reconcileMessage } from './messageState'
import { refreshQuotes } from './replies'

export type ThreadSnapshot = { parent: ChannelMessage; replies: ChannelMessage[]; more?: boolean; nextCursor?: string | null }
type ReadPage = (before?: string) => Promise<{ status: number; data: ThreadSnapshot | null; onCommit?: () => void; onRoomDenied?: () => void }>
export type ShowLatestReplies = (replies: ChannelMessage[], current: () => boolean) => void
export type ThreadResult = ThreadSnapshot | 'denied' | 'obsolete' | null
type PendingRead = { showLatest?: ShowLatestReplies; promise: Promise<ThreadResult>; changes: Map<string, ChannelMessage>; order: number; older: boolean; linked: boolean; superseded: boolean }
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
  private revoked = new Set<string>()
  authorize(channel: string) { this.revoked.delete(channel) }
  private entries = new Map<string, { snapshot: ThreadSnapshot; at: number }>()
  private pending = new Map<string, Set<PendingRead>>()
  private generation = 0
  private readOrder = 0
  get(channel: string, parentId: string): ThreadSnapshot | undefined { return this.entries.get(keyOf(channel, parentId))?.snapshot }
  fresh(channel: string, parentId: string): boolean {
    const entry = this.entries.get(keyOf(channel, parentId))
    return Boolean(entry && Date.now() - entry.at < FRESH_MS)
  }
  // A live update for an unverified reference may only modify a row
  // returned by a read already in progress. Never insert it into a page.
  private held = new WeakMap<ChannelMessage, ((verified: ChannelMessage) => void) | undefined>()
  holdForPage(message: ChannelMessage, onVerified?: (verified: ChannelMessage) => void) {
    const key = keyOf(message.channel, message.parentId || message.id)
    const saved = this.entries.get(key)
    if (saved) {
      const replies = refreshQuotes(saved.snapshot.replies, message)
      if (replies !== saved.snapshot.replies) saved.snapshot = { ...saved.snapshot, replies }
    }
    for (const read of this.pending.get(key) || []) {
      if (read.superseded) continue
      const update = reconcileMessage(read.changes.get(message.id), message)
      this.held.set(update, onVerified)
      read.changes.set(message.id, update)
    }
  }
  // A live reply may quote a source edited earlier in the same read.
  // Keep the open pane from writing its old excerpt back over the page.
  refreshPendingQuote(message: ChannelMessage): ChannelMessage {
    if (!message.parentId || !message.replyTo || this.isRevoked(message.channel)) return message
    for (const read of this.pending.get(keyOf(message.channel, message.parentId)) || []) {
      if (!read.older || read.superseded) continue
      const source = read.changes.get(message.replyTo.id)
      if (source && this.held.has(source)) return refreshQuotes([message], source)[0]
    }
    return message
  }
  isRevoked(channel: string) { return this.revoked.has(channel) }
  // A link needs a fresh permission-checked page. A prior hover or reconnect
  // may have started before the link and may read much more than its first page.
  loadForLink(channel: string, parentId: string, fetchThread: ReadPage, signal: AbortSignal): Promise<ThreadResult> {
    return this.read(channel, parentId, fetchThread, true, false, signal)
  }
  remember(channel: string, parent: ChannelMessage, replies: ChannelMessage[], read = false) {
    const key = keyOf(channel, parent.id)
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
    for (const read of this.pending.get(key) || []) {
      if (!read.superseded) read.changes.set(message.id, reconcileMessage(read.changes.get(message.id), message))
    }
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
    this.invalidate()
    this.revoked.clear()
    this.entries.clear()
    this.pending.clear()
  }
  forgetChannel(channel: string) {
    this.revoked.add(channel)
    for (const reads of [this.entries, this.pending]) {
      for (const key of reads.keys()) if (JSON.parse(key)[0] === channel) reads.delete(key)
    }
  }
  load(channel: string, parentId: string, fetchThread: ReadPage, force = false, showLatest?: ShowLatestReplies): Promise<ThreadResult> {
    return this.read(channel, parentId, fetchThread, force, false, undefined, showLatest)
  }
  loadOlder(channel: string, parentId: string, fetchThread: ReadPage): Promise<ThreadResult> {
    return this.read(channel, parentId, fetchThread, true, true)
  }
  private read(channel: string, parentId: string, fetchThread: ReadPage, force: boolean, older: boolean, signal?: AbortSignal, showLatest?: ShowLatestReplies): Promise<ThreadResult> {
    const key = keyOf(channel, parentId)
    const pending = this.pending.get(key)
    // Superseded reads can still report denial, but visits and paging must
    // never wait for them. Only share work that can still publish a page.
    if (!signal && pending) {
      for (const active of pending) if (!active.linked && !active.superseded) {
        if (showLatest) active.showLatest = showLatest
        return active.promise
      }
    }
    const kept = this.get(channel, parentId)
    if (older && !kept?.nextCursor) return Promise.resolve(kept || null)
    if (!force && this.fresh(channel, parentId)) return Promise.resolve(kept!)
    const reads = pending || new Set<PendingRead>()
    if (signal) for (const read of reads) if (read.linked) reads.delete(read)
    const request: PendingRead = { showLatest, promise: null as unknown as Promise<ThreadResult>, changes: new Map(), order: 0, older, linked: Boolean(signal), superseded: false }
    const current = () => this.pending.get(key) === reads && reads.has(request) && !signal?.aborted
    const failed = () => { const entry = this.entries.get(key); if (entry) entry.at = -Infinity; return null }
    const deny = () => {
      this.entries.delete(key)
      // A concurrent read may still return content authorized before this denial.
      this.pending.delete(key)
      return 'denied' as const
    }
    request.promise = Promise.resolve().then(async (): Promise<ThreadResult> => {
      while (current()) {
        const generation = this.generation
        request.order = ++this.readOrder
        request.older = older
        request.changes.clear()
        const acceptPages: Array<() => void> = []
        const replacement = (): ThreadResult => (generation === this.generation && this.get(channel, parentId)) || 'obsolete'
        // Reconnect reads through the oldest displayed row, filling any offline
        // gap and removing deleted rows only inside the range actually reread.
        const baseline = this.get(channel, parentId)
        const oldest = !signal && !older && baseline?.more !== undefined ? baseline.replies[0] : undefined
        const tail = oldest && baseline?.replies.at(-1)
        let cursor = older ? baseline?.nextCursor || undefined : undefined
        let lastPage: ThreadSnapshot | undefined
        const pages: ChannelMessage[][] = []
        const visited = new Set<string>()
        do {
          let response
          try { response = await fetchThread(cursor) } catch {
            if (!current()) return 'obsolete'
            if (request.superseded) return replacement()
            if (generation !== this.generation) break
            return failed()
          }
          if (!current()) return 'obsolete'
          // A second reconnect supersedes page contents, not a room denial.
          // Navigation or a cleared account has already failed current().
          if (response.onRoomDenied || response.status === 401 || response.status === 403) {
            response.onRoomDenied?.()
            return deny()
          }
          if (generation !== this.generation && !signal) break
          if ([404, 410].includes(response.status) || (response.data?.parent?.deleted && !response.data.parent.replyCount)) return deny()
          if (request.superseded) return replacement()
          if (generation !== this.generation) break
          const data = response.data
          if (response.status < 200 || response.status >= 300 || !data?.parent || data.parent.id !== parentId || data.parent.channel !== channel) return failed()
          if (data.replies != null && !Array.isArray(data.replies)) return failed()
          if (data.more && (typeof data.nextCursor !== 'string' || !data.nextCursor || visited.has(data.nextCursor))) return failed()
          const replies = data.replies || []
          if (replies.some(row => !row || typeof row.id !== 'string' || typeof row.createdAt !== 'string' || row.parentId !== parentId || row.channel !== channel)) return failed()
          lastPage = data
          pages.push(replies)
          if (response.onCommit) acceptPages.push(response.onCommit)
          if (older || !oldest || !data.more || replies.some(row => row.id === oldest.id) || (replies.length && replies[0].createdAt < oldest.createdAt)) break
          // Offer the contiguous new tail to the open pane once we reach its
          // previous last reply. Keep the cache and its paging cursor atomic.
          if (tail && request.showLatest && !data.parent.deleted && !request.changes.get(parentId)?.deleted) {
            const boundary = replies.findIndex(row => row.id === tail.id)
            if (boundary !== -1) {
              const latest = pages.slice().reverse().flat().slice(boundary + 1).filter(row => !row.deleted && !request.changes.has(row.id))
              if (latest.length) request.showLatest(latest, () => current() && !request.superseded && generation === this.generation)
            }
          }
          cursor = data.nextCursor!
          visited.add(cursor)
        } while (cursor)
        if (generation !== this.generation) {
          // A reconnect invalidates the page, not the destination. Navigation
          // and room revocation still stop the retry through current().
          older = false
          continue
        }
        if (!lastPage) return failed()
        // A refresh through what was on screen (a reconnect): how many pages it took (#845).
        if (oldest) perfSample('thread.pages', pages.length)
        let snapshot: ThreadSnapshot | undefined = { ...lastPage, replies: pages.reverse().flat() }
        const quoteOnly: ChannelMessage[] = []
        for (const [id, update] of request.changes) {
          if (!this.held.has(update)) continue
          const row = update.parentId ? snapshot.replies.find(reply => reply.id === id) : snapshot.parent
          if (!row) {
            quoteOnly.push(update)
            request.changes.delete(id)
            continue
          }
          // Release only after all pages commit. Cancelled, superseded and
          // refused reads never publish their events to room history.
          const verified = this.held.get(update)
          if (!verified) continue
          // A confirmed cascade removes the entire thread, so there will
          // be no snapshot to commit. Keep its deletion in room history.
          if (!update.parentId && update.deleted && !update.replyCount) {
            verified(update)
            return deny()
          }
          acceptPages.push(() => verified(reconcileMessage(row, update)))
        }
        if (older && baseline) {
          const known = new Set(baseline.replies.map(row => row.id))
          snapshot.replies = [...snapshot.replies.filter(row => !known.has(row.id)), ...baseline.replies]
        }
        // Stable IDs merge live edits, arrivals and tombstones received during
        // any of the page reads, including before the first snapshot exists.
        for (const message of request.changes.values()) {
          snapshot = changed(snapshot, message)
          if (!snapshot) return deny()
        }
        // Newer latest-page reads replace stale snapshots. Older-page reads
        // are tied to the cursor they started with, even if they started later.
        if (!older) {
          for (const other of reads) {
            if (other !== request && other.order && (other.older || other.order < request.order)) {
              other.superseded = true
              other.changes.clear()
            }
          }
        }
        this.remember(channel, snapshot.parent, snapshot.replies, !older)
        // Live replies can replace page rows with stale quotes during replay.
        // Refresh only their excerpts when the source itself was never loaded.
        for (const update of quoteOnly) snapshot.replies = refreshQuotes(snapshot.replies, update)
        this.entries.get(key)!.snapshot = snapshot
        for (const accept of acceptPages) accept()
        return snapshot
      }
      return 'obsolete'
    }).finally(() => {
      reads.delete(request)
      if (!reads.size && this.pending.get(key) === reads) this.pending.delete(key)
    })
    reads.add(request)
    this.pending.set(key, reads)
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
