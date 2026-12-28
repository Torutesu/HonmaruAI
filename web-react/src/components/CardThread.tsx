import React, { memo, useEffect, useRef, useState } from 'react'
import { useT } from '../utils/i18n'
import { displayName } from '../utils/names'
import { getLocale } from '../utils/locale'
import { splitMentions, mentionSegments, useMembers, type Mentionable } from '../utils/mentions'
import { useMentionMenu } from './MentionMenu'
import { Icon } from './Icon'
import { enterKey } from '../utils/keys'

interface Props {
  httpBase: string
  orgId: string
  sessionToken: string
  cardId: string
  /// Who is reading, so their own actions say "You" rather than their login.
  userId?: string
  /// Anything that means "something happened to this card since": the
  /// decision's time, the status, the comment count. A change refetches.
  version: string
  /// Open from the start (a laptop, where there is room) or behind a line
  /// the person taps (a phone, where the card is the screen).
  alwaysOpen: boolean
}

export interface CardEvent {
  id: string
  cardId: string
  type: string
  action?: string | null
  actorUserId?: string | null
  /// The name the actor goes by in this workspace, when the server knows it.
  actorName?: string | null
  note?: string | null
  createdAt: string
}

export interface Comment {
  id: string
  cardId?: string
  author: string
  authorName?: string | null
  body: string
  mentions: string[]
  createdAt: string
}

interface Reaction { emoji: string; count: number; mine: boolean; names: string[] }

// What happened, as a word. English keys, translated where read.
const EVENT_WORD: Record<string, string> = {
  created: 'Created', updated: 'Updated', deleted: 'Deleted', rolled_back: 'Undone',
  nudged: 'Nudged', asked: 'Asked your AI', drafted: 'Reply drafted', replied: 'Reply sent', filed: 'Filed',
  feedback: 'Flagged as wrong', localized: 'Translated', commented: 'Commented',
}
// A flag's note is the reason's wire name; the person wrote none of it.
const REASON_WORD: Record<string, string> = {
  'wrong-person': 'Wrong person', 'not-a-decision': 'Not a decision',
  'wrong-priority': 'Wrong priority', 'wrong-words': 'Badly written', other: 'Other',
}
/// Where a card came from, as the server writes it on the created event
/// ("from a direct conversation", "from #cafe") — said in the reader's words.
function noteWord(ev: CardEvent, t: (k: string, v?: Record<string, string | number>) => string): string {
  const note = ev.note || ''
  if (ev.type === 'feedback') return t(REASON_WORD[note] || note)
  if (ev.type === 'created') {
    if (note === 'from a direct conversation') return t('From a direct message')
    const channel = /^from #(.+)$/.exec(note)
    if (channel) return t('From #{channel}', { channel: channel[1] })
  }
  return `“${note}”`
}
const ACTION_WORD: Record<string, string> = {
  approve: 'Approved', decline: 'Declined', revise: 'Revision asked',
  choose: 'Chose', reply: 'Replied', acknowledge: 'Acknowledged',
  delegate: 'Delegated', later: 'Deferred',
}
export function eventWord(ev: { type: string; action?: string | null }): string {
  if (ev.type === 'decided') return ACTION_WORD[ev.action || ''] || 'Decided'
  return EVENT_WORD[ev.type] || ev.type
}

function when(iso: string, today: string, locale: string, timeZone: string): string {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const d = new Date(t)
  const sameDay = d.toDateString() === today
  // The app's own language for the clock, not the browser's: a Japanese
  // interface showed "6:07 AM" between 作成 and 却下.
  const time = d.toLocaleTimeString(locale, { timeZone, hour: 'numeric', minute: '2-digit' })
  return sameDay ? time : d.toLocaleDateString(locale, { timeZone, month: 'short', day: 'numeric' }) + ' ' + time
}

/// A comment's text with every @Name that reaches somebody drawn as one;
/// an @word that names nobody stays a word.
export const MentionText: React.FC<{ text: string; members?: Mentionable[] }> = ({ text, members }) => (
  <>
    {(members ? mentionSegments(text, members) : splitMentions(text).map((p) => ({ ...p, kind: p.mention ? 'person' as const : null }))).map((part, i) => part.mention && part.kind
      ? <span key={i} className={`mention m-${part.kind}`}>{part.text}</span>
      : <React.Fragment key={i}>{part.text}</React.Fragment>)}
  </>
)

type Row = { kind: 'event'; at: string; ev: CardEvent } | { kind: 'comment'; at: string; c: Comment }

// Draft and reaction updates can reuse the timeline. The local day and time
// zone are read on each parent render so the cached timestamps stay current.
const ThreadTimeline = memo(function ThreadTimeline({ events, comments, members, userId, today, locale, timeZone }: {
  events: CardEvent[] | null
  comments: Comment[] | null
  members: Mentionable[]
  userId?: string
  today: string
  locale: string
  timeZone: string
}) {
  const t = useT()
  const mentionable = [{ ref: '__ai', name: 'AI' }, ...members]
  const rows: Row[] = [
    ...(events || []).map((ev): Row => ({ kind: 'event', at: ev.createdAt, ev })),
    ...(comments || []).map((c): Row => ({ kind: 'comment', at: c.createdAt, c })),
  ].sort((a, b) => a.at.localeCompare(b.at))
  return (
    <ol className="thread-list">
      {rows.map((row) => row.kind === 'event' ? (
        <li key={row.ev.id} className={`thread-row t-${row.ev.type}`}>
          <span className="thread-when">{when(row.ev.createdAt, today, locale, timeZone)}</span>
          <span className="thread-body">
            <span className="thread-head">
              {t(eventWord(row.ev))}
              {row.ev.actorUserId && <span className="thread-who"> · {userId && row.ev.actorUserId === userId ? t('You') : (row.ev.actorName || displayName(row.ev.actorUserId))}</span>}
            </span>
            {row.ev.note && <span className="thread-note">{noteWord(row.ev, t)}</span>}
          </span>
        </li>
      ) : (
        <li key={row.c.id} className={`thread-row t-comment${row.c.mentions.includes(userId || '') ? ' mentions-you' : ''}`}>
          <span className="thread-when">{when(row.c.createdAt, today, locale, timeZone)}</span>
          <span className="thread-body">
            <span className="thread-head">{userId && row.c.author === userId ? t('You') : (row.c.authorName || displayName(row.c.author))}</span>
            <span className="thread-comment"><MentionText text={row.c.body} members={mentionable} /></span>
          </span>
        </li>
      ))}
    </ol>
  )
})

/// The thread under a card: everything that happened to it and everything
/// anyone said about it, oldest first, with a box to say the next thing —
/// "@" offers the team's names — and the reactions along the top. A card
/// that was asked about twice, commented on and replied to reads like the
/// conversation it was.
export const CardThread: React.FC<Props> = ({ httpBase, orgId, sessionToken, cardId, userId, version, alwaysOpen }) => {
  const t = useT()
  const [open, setOpen] = useState(alwaysOpen)
  const [events, setEvents] = useState<CardEvent[] | null>(null)
  const [comments, setComments] = useState<Comment[] | null>(null)
  const [reactions, setReactions] = useState<Reaction[]>([])
  const [available, setAvailable] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  // A comment half-written under this card is kept in this browser until
  // it is sent, as a message's draft is.
  const commentKey = `card-draft:${orgId}:${cardId}`
  const [draft, setDraft] = useState(() => { try { return localStorage.getItem(commentKey) || '' } catch { return '' } })
  // Another card in the same place: its own comment, not this one's.
  const draftOf = useRef(commentKey)
  useEffect(() => {
    if (draftOf.current === commentKey) return
    draftOf.current = commentKey
    try { setDraft(localStorage.getItem(commentKey) || '') } catch { setDraft('') }
  }, [commentKey])
  useEffect(() => {
    if (draftOf.current !== commentKey) return
    try { if (draft) localStorage.setItem(commentKey, draft); else localStorage.removeItem(commentKey) } catch { /* not kept */ }
  }, [draft, commentKey])
  const [sending, setSending] = useState(false)
  const [picking, setPicking] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  const members = useMembers(httpBase, orgId, sessionToken)
  const mention = useMentionMenu(box, draft, setDraft, members)
  const headers = { 'x-session-token': sessionToken }

  useEffect(() => { if (alwaysOpen) setOpen(true) }, [alwaysOpen])

  useEffect(() => {
    if (!open) return
    // Rapid Inbox selections can leave both reads from each previous card in flight.
    const controller = alwaysOpen ? new AbortController() : undefined
    const signal = controller?.signal
    let ignore = false
    const org = encodeURIComponent(orgId)
    const id = encodeURIComponent(cardId)
    Promise.all([
      fetch(`${httpBase}/cards/${id}/events?orgId=${org}`, { headers, signal }).then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).message || t('Could not load what happened.'))
        return r.json()
      }),
      fetch(`${httpBase}/cards/${id}/comments?orgId=${org}`, { headers, signal }).then((r) => (r.ok ? r.json() : { comments: [], reactions: [], available: [] })),
    ])
      .then(([ev, th]) => {
        if (ignore) return
        // A comment is logged as an event too; the words are shown once.
        setEvents((ev.events || []).filter((e: CardEvent) => e.type !== 'commented'))
        setComments(th.comments || [])
        setReactions(th.reactions || [])
        setAvailable(th.available || [])
        setError(null)
      })
      .catch((err) => { if (!ignore) setError(err instanceof Error ? err.message : String(err)) })
    return () => {
      ignore = true
      controller?.abort()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, alwaysOpen, httpBase, orgId, sessionToken, cardId, version, t])

  // Somebody else's comment or reaction, as it lands.
  useEffect(() => {
    const onComment = (e: Event) => {
      const { cardId: id, comment } = (e as CustomEvent).detail || {}
      if (id !== cardId || !comment) return
      setComments((prev) => (prev && !prev.some((c) => c.id === comment.id) ? [...prev, comment] : prev))
    }
    const onReaction = (e: Event) => {
      const { cardId: id, emoji, on, by } = (e as CustomEvent).detail || {}
      if (id !== cardId || !emoji || by === userId) return
      setReactions((prev) => {
        const found = prev.find((r) => r.emoji === emoji)
        const name = displayName(by)
        if (!found) return on ? [...prev, { emoji, count: 1, mine: false, names: [name] }] : prev
        const next = { ...found, count: Math.max(0, found.count + (on ? 1 : -1)), names: on ? [...found.names, name] : found.names.filter((n) => n !== name) }
        return next.count === 0 ? prev.filter((r) => r.emoji !== emoji) : prev.map((r) => (r.emoji === emoji ? next : r))
      })
    }
    window.addEventListener('honmaru:comment', onComment)
    window.addEventListener('honmaru:reaction', onReaction)
    return () => { window.removeEventListener('honmaru:comment', onComment); window.removeEventListener('honmaru:reaction', onReaction) }
  }, [cardId, userId])

  const send = async () => {
    const body = draft.trim()
    if (!body || sending) return
    setSending(true)
    try {
      const res = await fetch(`${httpBase}/cards/${encodeURIComponent(cardId)}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ orgId, body }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { setError(data.message || t('That did not send.')); return }
      setComments((prev) => (prev && !prev.some((c) => c.id === data.comment.id) ? [...prev, data.comment] : prev))
      // More written while it went stays.
      setDraft((now) => (now.trim() === body ? '' : now))
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setSending(false) }
  }

  const react = async (emoji: string) => {
    // Shown at once, settled by the reply.
    setReactions((prev) => {
      const found = prev.find((r) => r.emoji === emoji)
      if (!found) return [...prev, { emoji, count: 1, mine: true, names: [t('You')] }]
      const next = { ...found, mine: !found.mine, count: found.count + (found.mine ? -1 : 1) }
      return next.count === 0 ? prev.filter((r) => r.emoji !== emoji) : prev.map((r) => (r.emoji === emoji ? next : r))
    })
    try {
      const res = await fetch(`${httpBase}/cards/${encodeURIComponent(cardId)}/reactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ orgId, emoji }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok && Array.isArray(data.reactions)) setReactions(data.reactions)
    } catch { /* the next fetch settles it */ }
  }

  if (!open) {
    return (
      <button type="button" className="thread-toggle" onClick={() => setOpen(true)}>
        {t('Thread')} ›
      </button>
    )
  }

  const hasRows = Boolean(events?.length || comments?.length)
  const loading = events === null && comments === null && !error

  return (
    <section className="thread" aria-label={t('Thread')}>
      <div className="thread-title">{t('Thread')}</div>

      <div className="reactions" aria-label={t('Reactions')}>
        {reactions.map((r) => (
          <button
            key={r.emoji}
            type="button"
            className={`reaction${r.mine ? ' mine' : ''}`}
            onClick={() => react(r.emoji)}
            title={r.names.join(', ')}
            aria-pressed={r.mine}
          >
            <span aria-hidden="true">{r.emoji}</span> {r.count}
          </button>
        ))}
        {available.length > 0 && (
          <span className="reaction-add">
            <button type="button" className="reaction-add-btn" aria-label={t('Add a reaction')} aria-expanded={picking} onClick={() => setPicking((p) => !p)}><Icon name="smile" size={14} /></button>
            {picking && (
              <div className="reaction-choices" role="menu">
                {available.map((emoji) => (
                  <button key={emoji} type="button" role="menuitem" onClick={() => { setPicking(false); void react(emoji) }}>{emoji}</button>
                ))}
              </div>
            )}
          </span>
        )}
      </div>

      {error && <p className="thread-empty">{error}</p>}
      {loading && <p className="thread-empty">{t('Loading…')}</p>}
      {!loading && !hasRows && <p className="thread-empty">{t('Nothing has happened to this card yet.')}</p>}
      {hasRows && (
        <ThreadTimeline events={events} comments={comments} members={members} userId={userId}
          today={new Date().toDateString()} locale={getLocale()}
          timeZone={new Intl.DateTimeFormat().resolvedOptions().timeZone} />
      )}

      <div className="thread-reply">
        <textarea
          ref={box}
          className="thread-box"
          value={draft}
          rows={1}
          maxLength={2000}
          placeholder={t('Reply in thread — @ to name someone')}
          aria-label={t('Reply in thread')}
          disabled={sending}
          onChange={(e) => { setDraft(e.target.value); mention.track() }}
          onKeyUp={mention.track}
          onClick={mention.track}
          onKeyDown={(e) => {
            if (mention.onKeyDown(e)) return
            if (enterKey(e) && !e.shiftKey) { e.preventDefault(); void send() }
          }}
        />
        {mention.menu}
        <button type="button" className="thread-send" onClick={() => void send()} disabled={sending || !draft.trim()}>
          {sending ? t('Sending…') : t('Send')}
        </button>
      </div>
    </section>
  )
}
