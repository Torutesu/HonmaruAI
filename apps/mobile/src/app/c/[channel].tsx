import { FlashList } from '@shopify/flash-list'
import { Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { Alert, AppState, Image, Linking, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { splitMentions } from '@honmaru/core'
import { EarlierConversation } from '../../components/EarlierConversation'
import { ChatComposer } from '../../components/ChatComposer'
import { MessageActions } from '../../components/MessageActions'
import type { ChatMessage } from '../../lib/chat'
import { SharedItems } from '../../components/SharedItems'
import { fileUrl } from '../../lib/chatFiles'
import { useSession } from '../../lib/session'
import { conversationScope } from '../../lib/conversationScope'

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
  const { api } = useSession()
  const [thread, setThread] = useState<string | null>(null)
  const [shared, setShared] = useState(false)
  const [action, setAction] = useState<{ message: ChatMessage; profile: boolean }>()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [more, setMore] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const generation = useRef(0)
  const focused = useRef(false)
  const selectedThread = useRef<string | null>(null)
  const pendingRead = useRef<AbortController | null>(null)
  const bottom = useSafeAreaInsets().bottom
  const title = name ? (channel.startsWith('b:') ? '# ' : '') + name : channel

  // Keep the generation check for transports that still finish after abort.
  const cancelRead = useCallback(() => {
    generation.current++
    pendingRead.current?.abort()
    pendingRead.current = null
  }, [])

  const change = (id: string | null) => {
    selectedThread.current = id
    cancelRead()
    setMessages([]); setLoading(true); setMore(false); setAction(undefined); setThread(id)
  }

  const load = useCallback(async (before?: ChatMessage) => {
    if (!focused.current || thread !== selectedThread.current) return
    cancelRead()
    const request = generation.current
    const controller = new AbortController()
    pendingRead.current = controller
    setLoading(true); setError('')
    const scope = { orgId: here, channel }
    try {
      let page: ChatMessage[], older = false
      if (thread) {
        const result = await api.request<{ parent: ChatMessage; replies: ChatMessage[] }>('/channels/thread', {
          signal: controller.signal,
          query: { ...scope, messageId: thread },
        })
        page = [result.parent, ...result.replies]
      } else {
        const result = await api.request<{ messages: ChatMessage[]; more: boolean }>('/channels/messages', {
          signal: controller.signal,
          query: { ...scope, before: before?.createdAt, beforeId: before?.id },
        })
        page = result.messages
        older = result.more
      }
      if (request !== generation.current) return
      setMessages(current => before ? [...page, ...current] : page)
      setMore(older)
      const at = page[page.length - 1]?.createdAt
      if (!before && at) void api.request('/channels/read', { method: 'POST', body: { ...scope, thread, at } }).catch(() => {})
    } catch (e) {
      if (request === generation.current) setError(e instanceof Error ? e.message : 'Cannot open conversation.')
    } finally {
      if (request === generation.current) {
        pendingRead.current = null
        setLoading(false)
      }
    }
  }, [api, here, channel, thread, cancelRead])

  useFocusEffect(useCallback(() => {
    focused.current = true
    void load()
    const sub = AppState.addEventListener('change', s => { if (s === 'active') void load() })
    return () => {
      focused.current = false
      cancelRead()
      sub.remove()
    }
  }, [load, cancelRead]))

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
        key={thread || 'conversation'}
        data={messages}
        keyExtractor={m => m.id}
        renderItem={({ item: m }) => (
          <Pressable style={styles.row} onLongPress={m.deleted ? undefined : () => setAction({ message: m, profile: false })}>
            {!thread && m.parentId && <Text style={styles.link} onPress={() => change(m.parentId)}>↳ Replied to a thread</Text>}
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
        )}
        maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 0.2, startRenderingFromBottom: true }}
        onStartReached={() => { if (more && !loading && messages.length) void load(messages[0]) }}
        ListEmptyComponent={loading || error ? null : <Text style={styles.empty}>No messages yet.</Text>}
      />
      {!!error && <Text style={styles.error} onPress={() => void load()}>{error} · Retry</Text>}
      {thread && (!messages.length || messages[0].deleted) ? <View style={{ height: bottom }} /> :
        <ChatComposer key={JSON.stringify(thread)} org={here} channel={channel} thread={thread} sent={() => void load()} />}
      {action && <MessageActions org={here} {...action} close={() => setAction(undefined)} refresh={() => void load()}
        reply={thread ? undefined : () => change(action.message.parentId || action.message.id)} />}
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
  back: { paddingHorizontal: 16, paddingVertical: 8 },
  link: { color: '#1f6feb', fontWeight: '600', fontSize: 15 },
})
