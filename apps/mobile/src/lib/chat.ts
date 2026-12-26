// /channels is the shared chat store. The experimental /v2 store has its own
// message ids and cannot attach files or edit messages in this history.
export interface LocalFile { name: string; type: string; uri: string }
export interface ChatFile { name: string; type: string; size: number; url: string; id: string }
export interface ChatMessage {
  id: string; channel: string; body: string; authorRef: string | null; authorName: string | null
  kind: string; mine: boolean; files: ChatFile[]; createdAt: string; editedAt?: string | null
  deleted: boolean; parentId: string | null; alsoChannel?: boolean; replyCount: number
}
export interface Member {
  ref: string; name: string; mine: boolean; title?: string; handle?: string; status?: string; avatarUrl?: string
}
export interface Directory {
  members: Member[]; groups: { view: string; refs: string[] }[]
  activity: { channel: string; lastAt: string; lastBy: string | null }[]; reads: Record<string,string>
}

export const draftBox = (user: string, channel: string, thread: string | null) => JSON.stringify([user, channel, thread])
export const canEdit = (m: ChatMessage) => m.mine && m.kind === 'message' && !m.deleted && !!m.body.trim()
export const editBody = (m: ChatMessage, text: string) => {
  if (!canEdit(m) || !text.trim()) throw Error('Cannot edit this message.')
  return { messageId: m.id, body: text.trim() }
}
export const sendDraft = (body: string, parentId: string | null, alsoChannel: boolean, files: string[], clientId: string) =>
  ({ body: body.trim(), ...(parentId ? { parentId, alsoChannel } : {}), files, clientId })

export function preview(m: ChatMessage, org: string, note: string, show: boolean) {
  const link = 'https://app.honmaruai.com/#/m/' + encodeURIComponent(m.id) + '/' + encodeURIComponent(org)
  const quote = show ? [m.authorName, m.body].filter(Boolean).join(' — ') : ''
  return [note.trim(), quote, link].filter(Boolean).join('\n')
}

export async function forward(m: ChatMessage, org: string, target: string, note: string, show: boolean,
  copy: (file: ChatFile, target: string) => Promise<string>, send: (body: string, ids: string[]) => Promise<void>) {
  if (m.deleted || !target || target === m.channel) throw Error('Cannot forward this message.')
  const ids: string[] = []
  if (show) for (const file of m.files) ids.push(await copy(file, target))
  await send(preview(m, org, note, show), ids)
}

export function destinations(rooms: { slug: string; name: string }[], directory: Directory) {
  const memberNames = new Map<string, string>()
  if (directory.groups.length) {
    for (const { ref, name } of directory.members) {
      // Keep the first directory match, even when its name is blank.
      if (!memberNames.has(ref)) memberNames.set(ref, name)
    }
  }
  return [
    ...rooms.map(r => ({ channel: 'b:' + r.slug, name: '# ' + r.name })),
    ...directory.members.filter(m => !m.mine).map(m => ({ channel: 'dm:' + m.ref, name: m.name })),
    ...directory.groups.map(g => ({ channel: g.view, name: g.refs.map(ref => memberNames.get(ref)).filter(Boolean).join(', ') || 'Group' })),
  ]
}

// /businesses omits the flag on public rooms. An absent room is never public.
export function publicRoom(channel: string, rooms: { slug: string; private?: boolean | number }[]) {
  return rooms.some(r => 'b:' + r.slug === channel && (r.private === undefined || r.private === false || r.private === 0))
}

export function unchanged(source: ChatMessage, latest: ChatMessage | undefined) {
  return !!latest && !latest.deleted && source.id === latest.id && source.channel === latest.channel
    && source.body === latest.body && source.files.length === latest.files.length
    && source.files.every((f, i) => f.id === latest.files[i].id)
}

interface SharedPage {
  items: { id: string; parentId: string | null; authorName: string | null; at: string; files: ChatFile[]; links: string[] }[]
  nextCursor: string | null
}

export async function getSharedPage(api: Pick<import('@honmaru/core').Api, 'request'>,
  orgId: string, channel: string, before?: string | null): Promise<SharedPage> {
  const page = await api.request<SharedPage>('/channels/details', { query: { orgId, channel, shared: 1, limit: 24, before } })
  if (!Array.isArray(page?.items)) throw Error('Shared items unavailable.')
  return page
}

export function sharedLink(value: string) {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    if (url.searchParams.has('s') && (url.searchParams.has('e') || url.searchParams.has('w'))) return null
    return url.href
  } catch { return null }
}
