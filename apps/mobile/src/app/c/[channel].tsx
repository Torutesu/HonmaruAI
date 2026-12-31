import { FlashList } from '@shopify/flash-list'
import { Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Alert, AppState, Image, Linking, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ApiError, splitMentions } from '@honmaru/core'
import { EarlierConversation } from '../../components/EarlierConversation'
import { ChatComposer } from '../../components/ChatComposer'
import { MessageActions } from '../../components/MessageActions'
import type { ChatMessage } from '../../lib/chat'
import { SharedItems } from '../../components/SharedItems'
import { fileUrl } from '../../lib/chatFiles'
import { useSession } from '../../lib/session'
import { conversationScope } from '../../lib/conversationScope'
import { coversOldest, firstReplyLimit, olderReplyLimit, threadCursor, threadRows, type ThreadPage } from '../../lib/threadHistory'

const loadMore = new Map([
  ['ja', 'さらに読み込む'], ['es', 'Cargar más'], ['fr', 'Charger plus'], ['de', 'Mehr laden'],
])
const loadAllReplies = new Map([
  ['ja', 'すべての返信を読み込む'], ['es', 'Cargar todas las respuestas'],
  ['fr', 'Charger toutes les réponses'], ['de', 'Alle Antworten laden'],
])
const t = (text: 'Load more' | 'Load all replies', locale?: string | null) =>
  (text === 'Load more' ? loadMore : loadAllReplies).get(locale?.split('-')[0] ?? '') ?? text

type ThreadSelection = { id: string; fromReply: boolean; replyCount?: number }
type HistoryRequest = { before: ChatMessage | string } | { all: true } | { sent: true; message?: ChatMessage }

export default function Channel() {
  const { channel, name, org, earlier } = useLocalSearchParams<{ channel: string; name?: string; org?: string; earlier?: string }>()
  const { orgId, me, chooseOrg } = useSession()
  const linkedOrg = typeof org === 'string' && org ? org : null
  const malformedOrg = org !== undefined && !linkedOrg
  const here = malformedOrg ? null : conversationScope(orgId, linkedOrg, me?.orgs)
  const foreign = malformedOrg || Boolean(linkedOrg && me && !(me.orgs || []).some((o) => o.id === linkedOrg))
  const [switchFailed, setSwitchFailed] = useState<string | null>(null)
  useFocusEffect(useCallback(() => {
    let live = true
    if (linkedOrg && !foreign && me && orgId !== linkedOrg) {
      void chooseOrg(linkedOrg).catch(() => { if (live) setSwitchFailed(linkedOrg) })
    }
    return () => { live = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedOrg, foreign, me, orgId]))
  if (!here || !me) return (
    <View style={styles.screen}>
      <Stack.Screen options={{ title: name ? `# ${name}` : channel }} />
      <Text style={styles.error} accessibilityRole="alert">
        {foreign ? 'This link is to a workspace you are not in.' : switchFailed === linkedOrg ? 'The workspace could not be opened. Reopen the link to try again.' : 'Opening workspace…'}
      </Text>
    </View>
  )
  // Unmount the entire conversation on a route/account/workspace change,
  // including its drafts, retries and late completion callbacks.
  const Conversation = earlier === '1' ? EarlierConversation : ChannelConversation
  return <Conversation key={JSON.stringify([me.userId, here, channel])} here={here} channel={channel} name={name} />
}

function ChannelConversation({ here, channel, name }: { here: string; channel: string; name?: string }) {
  const { api, me, token, isCurrentToken } = useSession()
  const [thread, setThread] = useState<ThreadSelection | null>(null)
  const threadId = thread?.id ?? null
  const selected = useRef<ThreadSelection | null>(null)
  const [shared, setShared] = useState(false)
  const [action, setAction] = useState<{ message: ChatMessage; profile: boolean }>()
  const [sentPreview, setSentPreview] = useState<ChatMessage>()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [more, setMore] = useState(false)
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState<{ message: string; before?: string; all?: boolean } | null>(null)
  const [loading, setLoading] = useState(true)
  const [keepHistoryPosition, setKeepHistoryPosition] = useState(false)
  const generation = useRef(0)
  const focused = useRef(false)
  const pendingRead = useRef<AbortController | null>(null)
  const scrolled = useRef<ThreadSelection | null>(null)
  const pending = useRef<'page' | 'complete' | null>(null)
  const history = useRef<{ cursor: string | null; expanded: boolean; oldest?: ChatMessage; newestAt?: string; count?: number; finishOnOlder?: boolean; recovering?: boolean }>({ cursor: null, expanded: false })
  const listRows = useMemo(() => threadId ? messages.slice(1) : messages, [threadId, messages])
  const bottom = useSafeAreaInsets().bottom
  const title = name ? (channel.startsWith('b:') ? '# ' : '') + name : channel
  // Invalidate when React commits a scope change, before passive focus cleanup.
  const cancelRead = useCallback(() => {
    generation.current++
    pendingRead.current?.abort()
    pendingRead.current = null
    pending.current = null
  }, [])
  useLayoutEffect(() => () => { focused.current = false; cancelRead() }, [cancelRead])

  const change = (id: string | null, fromReply = false, replyCount?: number) => {
    const next = id ? { id, fromReply, replyCount } : null
    if (next === selected.current) return
    cancelRead()
    selected.current = next
    history.current = { cursor: null, expanded: false }
    setSentPreview(undefined)
    setKeepHistoryPosition(false)
    setMessages([]); setLoading(true); setMore(false); setCursor(null); setError(null); setAction(undefined); setThread(next)
  }

  const load = useCallback(async function loadHistory(intent?: HistoryRequest): Promise<void> {
    const sent = Boolean(intent && 'sent' in intent)
    if (!focused.current || thread !== selected.current || !isCurrentToken(token) || (intent && !sent && pending.current)) return
    const posted = intent && 'sent' in intent ? intent.message : undefined
    if (thread && posted?.mine && posted.parentId === thread.id) setSentPreview(posted)
    const before = intent && 'before' in intent ? intent.before : undefined
    const all = Boolean(intent && 'all' in intent)
    const olderCursor = typeof before === 'string' ? before : undefined
    const previous = history.current
    if ((all && !previous.cursor) || (olderCursor && olderCursor !== previous.cursor)) return
    const complete = all || pending.current === 'complete'
    cancelRead()
    const controller = new AbortController()
    pendingRead.current = controller
    const request = generation.current
    const isCurrent = () => request === generation.current && isCurrentToken(token)
    pending.current = complete ? 'complete' : 'page'
    // Start before the reply arrives so scrolling during the request cannot
    // queue a near-bottom snap. Keep it through the FlashList data update.
    setKeepHistoryPosition(Boolean(thread && intent && !sent))
    setLoading(true); setError(null)
    const scope = { orgId: here, channel }
    try {
      let at: string | undefined
      if (thread) {
        const query = { ...scope, messageId: thread.id }
        const finish = Boolean(olderCursor && previous.finishOnOlder && !previous.recovering)
        const pageCursor = finish ? undefined : olderCursor
        // A thread just over 30 can still fit in one page. The count is only
        // a size hint. Only the authorized response can establish coverage.
        const size = thread.replyCount ?? 0
        const initial = size > firstReplyLimit && size <= olderReplyLimit ? olderReplyLimit : firstReplyLimit
        const count = (previous.count ?? 0) + (sent ? 2 : 0)
        const full = complete || finish || thread.fromReply || (!pageCursor && previous.expanded)
        const limit = pageCursor ? olderReplyLimit : full ? undefined : Math.min(olderReplyLimit, Math.max(initial, count))
        let page = await api.request<ThreadPage>('/channels/thread', { signal: controller.signal, query: { ...query, limit, before: pageCursor } })
        if (!isCurrent()) return
        // After sending, follow the newest window. A burst can displace its
        // oldest rows. They remain reachable through the new page cursor.
        const needFull = !sent && !olderCursor && !coversOldest(page, previous.oldest)
        if (needFull) {
          page = await api.request<ThreadPage>('/channels/thread', { signal: controller.signal, query })
          if (!isCurrent()) return
        }
        const nextCursor = threadCursor(page, pageCursor)
        const remaining = page.parent.replyCount - page.replies.length
        const newestAt = pageCursor && page.more !== undefined
          ? previous.newestAt
          : (page.replies.at(-1) ?? page.parent).createdAt
        history.current = {
          count: page.replies.length, newestAt,
          cursor: nextCursor,
          expanded: full || needFull || Boolean(olderCursor) || page.more === undefined,
          oldest: page.replies[0],
          // Finish in one request when this first window would need two more pages.
          finishOnOlder: !olderCursor && Boolean(nextCursor) && remaining > olderReplyLimit && remaining <= 2 * olderReplyLimit,
        }
        setMessages(current => threadRows(page, current, pageCursor))
        setCursor(nextCursor)
        setSentPreview(current => !nextCursor || page.replies.some(row => row.id === current?.id) ? undefined : current)
        if (!nextCursor) {
          at = newestAt
        } else if (!full) {
          // A send or a scroll can supersede the lookup. Carry that unfinished
          // work forward instead of treating its cancellation as "already read".
          const displaced = posted && !page.replies.some(row => row.id === posted.id)
          history.current.recovering = Boolean(previous.recovering || displaced)
          pending.current = null
          setLoading(false)
          // A reply can arrive between posting and refreshing. Only skip
          // the room lookup when our own reply still ends the window.
          const sentLast = posted?.mine && posted.id === page.replies.at(-1)?.id
          if (!history.current.recovering && !sentLast && !olderCursor) {
            history.current.recovering = true
            // The personal inbox omits nonparticipants. The room directory
            // covers everyone and needs only one summary near this reply.
            const time = Date.parse(newestAt ?? '')
            const boundary = Number.isFinite(time) && /^[\w-]{1,80}$/.test(thread.id)
              ? { before: new Date(time + 1).toISOString(), beforeId: thread.id } : {}
            const status = await api.request<{
              threads: { parent: { id: string }; unread: boolean }[]
            }>('/channels/room-threads', {
              signal: controller.signal, query: { ...scope, limit: 1, ...boundary },
            })
            if (!isCurrent()) return
            history.current.recovering = status.threads.find(row => row.parent.id === thread.id)?.unread !== false
          }
          if (history.current.recovering) {
            // For medium threads fetch only the missing rows. A single full
            // snapshot avoids a long sequence of requests for large threads.
            const pageOlder = olderCursor ? previous.finishOnOlder : remaining > 0 && remaining <= 2 * olderReplyLimit
            await loadHistory(pageOlder ? { before: nextCursor } : { all: true })
          }
        }
      } else {
        const row = typeof before === 'string' ? undefined : before
        const result = await api.request<{ messages: ChatMessage[]; more: boolean }>('/channels/messages', {
          signal: controller.signal,
          query: { ...scope, before: row?.createdAt, beforeId: row?.id },
        })
        if (!isCurrent()) return
        setMessages(current => row ? [...result.messages, ...current] : result.messages)
        setMore(result.more)
        at = result.messages.at(-1)?.createdAt
      }
      if (at && (thread || !intent || sent)) void api.request('/channels/read', { method: 'POST', body: { ...scope, thread: threadId, at } }).catch(() => {})
    } catch (e) {
      if (!isCurrent()) return
      const denied = e instanceof ApiError && [401, 403, 404, 409, 410].includes(e.status)
      if (denied) {
        history.current = { cursor: null, expanded: false }
        setSentPreview(undefined)
        setCursor(null); setMore(false); setMessages([]); setAction(undefined)
      }
      setError({
        message: e instanceof Error ? e.message : 'Cannot open conversation.',
        before: denied ? undefined : olderCursor,
        all: !denied && complete,
      })
    } finally {
      if (isCurrent()) {
        pendingRead.current = null
        pending.current = null
        setLoading(false)
      }
    }
  }, [api, here, channel, thread, threadId, isCurrentToken, token, cancelRead])

  useFocusEffect(useCallback(() => {
    focused.current = true
    void load()
    const sub = AppState.addEventListener('change', s => { if (s === 'active') void load() })
    return () => { focused.current = false; cancelRead(); sub.remove() }
  }, [load, cancelRead]))

  const renderMessage = (m: ChatMessage) => (
    <Pressable style={styles.row} onLongPress={m.deleted ? undefined : () => setAction({ message: m, profile: false })}>
      {!thread && m.parentId && <Text style={styles.link} onPress={() => change(m.parentId, true)}>↳ Replied to a thread</Text>}
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <Text style={styles.author} disabled={!m.authorRef || m.deleted} onPress={() => setAction({ message: m, profile: true })}>{m.authorName || 'Someone'}</Text>
        {!m.deleted && <Pressable accessibilityLabel="Message actions" hitSlop={8} onPress={() => setAction({ message: m, profile: false })}><Text style={styles.link}>•••</Text></Pressable>}
      </View>
      {m.deleted ? <Text style={styles.deleted}>This message was deleted.</Text> : <>
        {!!m.body && <Text style={styles.body}>{m.body.split(/(https:\/\/app\.honmaruai\.com\/#\/m\/[^\s]+)/g).map((chunk, i) =>
          i % 2 ? <Text key={i} style={styles.link} accessibilityRole="link" onPress={() => void Linking.openURL(chunk).catch(() => Alert.alert('Cannot open message.'))}>View message</Text>
            : <Text key={i}>{splitMentions(chunk).map((part, j) => <Text key={j} style={part.mention ? styles.link : null}>{part.text}</Text>)}</Text>)}</Text>}
        {m.files.map(file => <Pressable key={file.id} onLongPress={() => setAction({ message: m, profile: false })}
          onPress={() => void Linking.openURL(fileUrl(file.url)).catch(() => Alert.alert('Cannot open file.'))}>
          {file.type.startsWith('image/') ? <Image source={{ uri: fileUrl(file.url) }} resizeMode="contain" accessibilityLabel={file.name} style={{ width: 180, height: 140 }} />
            : <Text style={styles.link}>📎 {file.name}</Text>}
        </Pressable>)}
        {!!m.editedAt && <Text style={styles.deleted}>Edited</Text>}
      </>}
      {!!thread && m.alsoChannel && <Text style={styles.deleted}>Also sent to the conversation</Text>}
      {!thread && m.replyCount > 0 && <Pressable onPress={() => change(m.id, false, m.replyCount)} testID="thread-replies">
        <Text style={styles.link}>{m.replyCount === 1 ? '1 reply' : m.replyCount + ' replies'}</Text>
      </Pressable>}
    </Pressable>
  )

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={90}>
      <Stack.Screen options={{ title: thread ? 'Thread' : title, headerRight: () =>
        <Pressable accessibilityRole="button" accessibilityLabel="Photos, files and links" hitSlop={10} onPress={() => setShared(true)}>
          <Text style={styles.link}>Shared</Text>
        </Pressable> }} />
      {shared && <SharedItems org={here} channel={channel} close={() => setShared(false)} />}
      {thread && <View style={[styles.back, styles.threadBar]}>
        <Pressable onPress={() => change(null)} style={styles.threadBack} accessibilityRole="button" testID="thread-back">
          <Text style={styles.link} numberOfLines={1}>‹ {title}</Text>
        </Pressable>
        {cursor && <Pressable accessibilityRole="button" accessibilityState={{ busy: loading, disabled: loading }} disabled={loading}
          onPress={() => void load({ all: true })} testID="thread-load-all">
          <Text style={[styles.link, loading && styles.pending]} numberOfLines={1}>{t('Load all replies', me?.locale)}</Text>
        </Pressable>}
      </View>}
      <FlashList
        key={threadId || 'conversation'}
        data={listRows}
        keyExtractor={m => m.id}
        renderItem={({ item }) => renderMessage(item)}
        ListHeaderComponent={thread && messages[0] ? (
          <>
            {renderMessage(messages[0])}
            {cursor && <View style={styles.back}>
              <Pressable accessibilityRole="button" accessibilityState={{ busy: loading, disabled: loading }} disabled={loading}
                onPress={() => void load({ before: cursor })} testID="thread-load-older">
                <Text style={[styles.link, loading && styles.pending]}>{t('Load more', me?.locale)}</Text>
              </Pressable>
              {error?.before && <Text accessibilityRole="alert" style={styles.error}>{error.message}</Text>}
            </View>}
          </>
        ) : undefined}
        maintainVisibleContentPosition={{
          autoscrollToBottomThreshold: keepHistoryPosition ? 0 : 0.2,
          startRenderingFromBottom: true,
        }}
        onScrollBeginDrag={() => { scrolled.current = thread }}
        onStartReached={() => {
          if (loading) return
          if (thread) {
            // Initial layout can report the start before the list settles at the bottom.
            if (scrolled.current === thread && cursor && !error) void load({ before: cursor })
          } else if (more && messages.length) void load({ before: messages[0] })
        }}
        ListEmptyComponent={loading || error || (thread && messages.length) ? null : <Text style={styles.empty}>No messages yet.</Text>}
      />
      {thread && sentPreview && <View style={styles.row}>
        <Text style={styles.deleted}>Sent</Text>
        <Text style={styles.body} numberOfLines={3}>{sentPreview.body || sentPreview.files.map(file => file.name).join(', ')}</Text>
      </View>}
      {error && !error.before && <Text style={styles.error} onPress={() => void load(error.all ? { all: true } : undefined)}>{error.message} · Retry</Text>}
      {thread && (!messages.length || messages[0].deleted) ? <View style={{ height: bottom }} /> :
        <ChatComposer key={JSON.stringify(threadId)} org={here} channel={channel} thread={threadId} sent={message => void load({ sent: true, message })} />}
      {action && <MessageActions org={here} {...action} close={() => setAction(undefined)} refresh={() => void load()}
        reply={thread ? undefined : () => change(action.message.parentId || action.message.id, Boolean(action.message.parentId), action.message.replyCount)} />}
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  row: { paddingHorizontal: 16, paddingVertical: 8, gap: 4 },
  author: { flex: 1, fontWeight: '700', fontSize: 15 },
  body: { fontSize: 16, lineHeight: 22 },
  deleted: { fontStyle: 'italic', color: '#888' },
  empty: { textAlign: 'center', color: '#888', padding: 32 },
  error: { color: '#d1242f', paddingHorizontal: 16 },
  pending: { opacity: 0.5 },
  back: { paddingHorizontal: 16, paddingVertical: 8 },
  threadBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  threadBack: { flexShrink: 1 },
  link: { color: '#1f6feb', fontWeight: '600', fontSize: 15 },
})
