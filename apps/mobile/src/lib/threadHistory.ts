import type { ChatMessage } from './chat'

export const firstReplyLimit = 30
export const olderReplyLimit = 50

export interface ThreadPage {
  parent: ChatMessage
  replies: ChatMessage[]
  more?: boolean
  nextCursor?: string | null
  lastReadAt?: string | null
}

// The current Worker can omit the thread position. Only trust canonical
// server timestamps from this page, never a room receipt or a local guess.
export function coversUnread(page: ThreadPage): boolean {
  const read = page.lastReadAt
  const first = page.replies[0]?.createdAt
  const valid = (at: unknown): at is string =>
    typeof at === 'string' && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at
  return valid(read) && valid(first) && read >= first
}

export function threadCursor(page: ThreadPage, before?: string): string | null {
  if (!page.more) return null
  const cursor = page.nextCursor
  if (typeof cursor !== 'string' || !cursor || cursor === before || !page.replies.length) throw Error('Cannot open conversation.')
  return cursor
}

// Refresh must keep the range already shown. If the new page no longer
// reaches that range, read the complete snapshot to account for deletions
// and arrivals without guessing at the ordering of timestamp ties.
export function coversOldest(page: ThreadPage, oldest: ChatMessage | undefined): boolean {
  return !page.more || !oldest || page.replies.some(reply => reply.id === oldest.id)
}

export function threadRows(page: ThreadPage, current: ChatMessage[], before?: string): ChatMessage[] {
  // A Worker that ignores paging can return the complete thread at any time.
  if (!before || page.more === undefined) return [page.parent, ...page.replies]
  const known = new Set(current.slice(1).map(reply => reply.id))
  return [page.parent, ...page.replies.filter(reply => !known.has(reply.id)), ...current.slice(1)]
}
