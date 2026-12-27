import { FlashList } from '@shopify/flash-list'
import { Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useMemo, useRef, useState } from 'react'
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
const t = (text: 'Load more', locale?: string | null) => loadMore.get(locale?.split('-')[0] ?? '') ?? text

type ThreadSelection = { id: string; fromReply: boolean }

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
  const { api, me } = useSession()
  const [thread, setThread] = useState<ThreadSelection | null>(null)
  const threadId = thread?.id ?? null
  const selected = useRef<ThreadSelection | null>(null)
  const [shared, setShared] = useState(false)
  const [action, setAction] = useState<{ message: ChatMessage; profile: boolean }>()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [more, setMore] = useState(false)
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState<{ message: string; before?: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const generation = useRef(0)
  const focused = useRef(false)
  const scrolled = useRef<ThreadSelection | null>(null)
  const pending = useRef(false)
  const history = useRef<{ cursor: string | null; expanded: boolean; oldest?: ChatMessage }>({ cursor: null, expanded: false })
  const listRows = useMemo(() => threadId ? messages.slice(1) : messages, [threadId, messages])
  const bottom = useSafeAreaInsets().bottom
  const title = name ? (channel.startsWith('b:') ? '# ' : '') + name : channel
  const change = (id: string | null, fromReply = false) => {
    const next = id ? { id, fromReply } : null
    if (next === selected.current) return
    generation.current++
    selected.current = next
    pending.current = false
    history.current = { cursor: null, expanded: false }
    setMessages([]); setLoading(true); setMore(false); setCursor(null); setError(null); setAction(undefined); setThread(next)
  }

  const load = useCallback(async (before?: ChatMessage | string) => {
    if (!focused.current || thread !== selected.current || (before && pending.current)) return
    const olderCursor = typeof before === 'string' ? before : undefined
    const previous = history.current
    if (olderCursor && olderCursor !== previous.cursor) return
    const request = ++generation.current
    pending.current = true
    setLoading(true); setError(null)
    const scope = { orgId: here, channel }
    try {
      let at: string | undefined
      if (thread) {
        const query = { ...scope, messageId: thread.id }
        const limit = olderCursor ? olderReplyLimit : thread.fromReply || previous.expanded ? undefined : firstReplyLimit
        let page = await api.request<ThreadPage>('/channels/thread', { query: { ...query, limit, before: olderCursor } })
        if (request !== generation.current) return
        if (!olderCursor && !coversOldest(page, previous.oldest)) {
          page = await api.request<ThreadPage>('/channels/thread', { query })
          if (request !== generation.current) return
        }
        const nextCursor = threadCursor(page, olderCursor)
        history.current = {
          cursor: nextCursor,
          expanded: previous.expanded || Boolean(olderCursor) || (limit !== undefined && page.more === undefined),
          oldest: page.replies[0],
        }
        setMessages(current => threadRows(page, current, olderCursor))
        setCursor(nextCursor)
        at = (page.replies.at(-1) ?? page.parent).createdAt
      } else {
        const row = typeof before === 'string' ? undefined : before
        const result = await api.request<{ messages: ChatMessage[]; more: boolean }>('/channels/messages', {
          query: { ...scope, before: row?.createdAt, beforeId: row?.id },
        })
        if (request !== generation.current) return
        setMessages(current => row ? [...result.messages, ...current] : result.messages)
        setMore(result.more)
        at = result.messages.at(-1)?.createdAt
      }
      if (!before && at) void api.request('/channels/read', { method: 'POST', body: { ...scope, thread: threadId, at } }).catch(() => {})
    } catch (e) {
      if (request !== generation.current) return
      const denied = threadId && e instanceof ApiError && [401, 403, 404, 409, 410].includes(e.status)
      if (denied) {
        history.current = { cursor: null, expanded: false }
        setCursor(null); setMessages([]); setAction(undefined)
      }
      setError({ message: e instanceof Error ? e.message : 'Cannot open conversation.', before: denied ? undefined : olderCursor })
    } finally {
      if (request === generation.current) {
        pending.current = false
        setLoading(false)
      }
    }
  }, [api, here, channel, thread, threadId])

  useFocusEffect(useCallback(() => {
    focused.current = true
    void load()
    const sub = AppState.addEventListener('change', s => { if (s === 'active') void load() })
    return () => { focused.current = false; generation.current++; pending.current = false; sub.remove() }
  }, [load]))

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
      {!thread && m.replyCount > 0 && <Pressable onPress={() => change(m.id)} testID="thread-replies">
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
      {thread && <Pressable onPress={() => change(null)} style={styles.back} accessibilityRole="button" testID="thread-back">
        <Text style={styles.link}>‹ {title}</Text>
      </Pressable>}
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
                onPress={() => void load(cursor)} testID="thread-load-older">
                <Text style={[styles.link, loading && styles.pending]}>{t('Load more', me?.locale)}</Text>
              </Pressable>
              {error?.before && <Text accessibilityRole="alert" style={styles.error}>{error.message}</Text>}
            </View>}
          </>
        ) : undefined}
        maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 0.2, startRenderingFromBottom: true }}
        onScrollBeginDrag={() => { scrolled.current = thread }}
        onStartReached={() => {
          if (loading) return
          if (thread) {
            // Initial layout can report the start before the list settles at the bottom.
            if (scrolled.current === thread && cursor && !error?.before) void load(cursor)
          } else if (more && messages.length) void load(messages[0])
        }}
        ListEmptyComponent={loading || error || (thread && messages.length) ? null : <Text style={styles.empty}>No messages yet.</Text>}
      />
      {error && !error.before && <Text style={styles.error} onPress={() => void load()}>{error.message} · Retry</Text>}
      {thread && (!messages.length || messages[0].deleted) ? <View style={{ height: bottom }} /> :
        <ChatComposer key={JSON.stringify(threadId)} org={here} channel={channel} thread={threadId} sent={() => void load()} />}
      {action && <MessageActions org={here} {...action} close={() => setAction(undefined)} refresh={() => void load()}
        reply={thread ? undefined : () => change(action.message.parentId || action.message.id, Boolean(action.message.parentId))} />}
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
  link: { color: '#1f6feb', fontWeight: '600', fontSize: 15 },
})
