import { useCallback, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import { Image, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import { randomUUID } from 'expo-crypto'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { draftBox, sendDraft, type ChatMessage, type LocalFile } from '../lib/chat'
import { pick, upload } from '../lib/chatFiles'
import { loadDraft, saveDraft } from '../lib/drafts'
import { useSession } from '../lib/session'

interface Draft { text: string; files: LocalFile[]; both: boolean; id: string }
const empty = (): Draft => ({ text: '', files: [], both: false, id: 'tmp-' + randomUUID() })

export function ChatComposer({ org, channel, thread, sent }: {
  org: string; channel: string; thread: string | null; sent: (message?: ChatMessage) => void
}) {
  const { token, me, api } = useSession()
  const box = draftBox(me!.userId, channel, thread)
  const [draft, setDraft] = useState<Draft>()
  const [menu, setMenu] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const live = useRef(false)
  const bottom = useSafeAreaInsets().bottom
  useFocusEffect(useCallback(() => {
    live.current = true
    let current = true
    setBusy(false)
    void loadDraft(org, box).then(value => {
      if (current) setDraft(value ? JSON.parse(value) : empty())
    }).catch(() => { if (current) setError('Cannot open draft.') })
    return () => { current = false; live.current = false }
  }, [org, box]))

  function update(next: Draft) {
    const value = { ...next, id: 'tmp-' + randomUUID() }
    setDraft(value)
    void saveDraft(org, box, value.text || value.files.length ? JSON.stringify(value) : '')
  }

  async function run(kind?: Parameters<typeof pick>[0]) {
    if (!draft || busy || !token || !live.current) return
    setBusy(true); setError(''); setMenu(false)
    try {
      if (kind) {
        const files = await pick(kind)
        if (!live.current || !files.length) return
        if (files.length + draft.files.length > 10) throw Error('Attach up to 10 files.')
        update({ ...draft, files: [...draft.files, ...files] })
        return
      }
      const ids = []
      for (const file of draft.files) {
        if (!live.current) return
        ids.push(await upload(token, org, channel, file))
      }
      if (!live.current) return
      const result = await api.request<{ message?: ChatMessage }>('/channels/messages', { method: 'POST', body: {
        orgId: org, channel, ...sendDraft(draft.text, thread, draft.both, ids, draft.id),
      } })
      // The message is sent. Tidying the draft must not report it as failed.
      try {
        const saved = await loadDraft(org, box)
        if (saved && JSON.parse(saved).id === draft.id) {
          if (live.current) update(empty())
          else await saveDraft(org, box, '')
        }
      } catch {
        if (live.current) update(empty())
      }
      if (live.current) sent(result?.message)
    } catch (e) {
      if (live.current) setError(e instanceof Error ? e.message : 'Try again.')
    } finally { if (live.current) setBusy(false) }
  }

  return <View style={{ paddingBottom: Math.max(8, bottom), paddingHorizontal: 12 }}>
    {!!error && <Text accessibilityRole="alert" style={{ color: '#d1242f' }}>{error}</Text>}
    {draft && <>
      {thread && <View style={s.line}>
        <Switch testID="also-channel" disabled={busy} value={draft.both} onValueChange={both => update({ ...draft, both })} />
        <Text>Also send to the conversation</Text>
      </View>}
      {draft.files.length > 0 && <ScrollView horizontal style={{ flexGrow: 0 }}>
        {draft.files.map((file, i) => <Pressable key={i} disabled={busy} accessibilityLabel={'Remove ' + file.name}
          onPress={() => update({ ...draft, files: draft.files.filter((_, n) => n !== i) })} style={s.line}>
          {file.type.startsWith('image/') && <Image source={{ uri: file.uri }} style={{ width: 44, height: 44 }} />}
          <Text style={s.action} numberOfLines={1}>{file.name} ×</Text>
        </Pressable>)}
      </ScrollView>}
      {menu && <View style={[s.line, { flexWrap: 'wrap' }]}>
        {(['Photos','Files','Camera','Paste Image'] as const).map(k =>
          <Pressable key={k} onPress={() => void run(k)}><Text style={s.action}>{k}</Text></Pressable>)}
      </View>}
      <View style={s.line}>
        <Pressable disabled={busy} accessibilityLabel="Attach" onPress={() => setMenu(!menu)}><Text style={[s.action, { fontSize: 24 }]}>＋</Text></Pressable>
        <TextInput style={s.input} editable={!busy} value={draft.text} onChangeText={text => update({ ...draft, text })} placeholder={thread ? 'Reply…' : 'Message'} multiline />
        <Pressable disabled={busy || (!draft.text.trim() && !draft.files.length)} onPress={() => void run()}><Text style={s.action}>{busy ? '…' : 'Send'}</Text></Pressable>
      </View>
    </>}
  </View>
}
const s = StyleSheet.create({
  line: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  input: { flex: 1, minHeight: 40, maxHeight: 140, borderWidth: StyleSheet.hairlineWidth, borderColor: '#999', borderRadius: 20, paddingHorizontal: 14, paddingVertical: 10, fontSize: 16 },
  action: { padding: 8, color: '#1f6feb', fontWeight: '600', maxWidth: 180 },
})
