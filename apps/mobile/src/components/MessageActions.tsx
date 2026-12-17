import { useEffect, useRef, useState } from 'react'
import { Alert, Image, Modal, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import { router } from 'expo-router'
import * as Clipboard from 'expo-clipboard'
import { randomUUID } from 'expo-crypto'
import type { Business } from '@honmaru/protocol'
import { unchanged, publicRoom, canEdit, destinations, editBody, forward, preview, type ChatMessage, type Directory } from '../lib/chat'
import { fileUrl, readFile, upload } from '../lib/chatFiles'
import { useSession } from '../lib/session'

function Action({ label, onPress, disabled }: { label: string; onPress: () => void; disabled: boolean }) {
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}>
    <Text style={[s.button, disabled && { opacity: 0.5 }]}>{label}</Text>
  </Pressable>
}

export function MessageActions({ org, message: m, profile, close, refresh, reply }: {
  org: string; message: ChatMessage; profile: boolean; close: () => void; refresh: () => void; reply?: () => void
}) {
  const { api, token } = useSession()
  const [mode, setMode] = useState(profile ? 'profile' : 'actions')
  const [text, setText] = useState(m.body)
  const [note, setNote] = useState('')
  const [target, setTarget] = useState('')
  const [consent, setConsent] = useState(false)
  const [directory, setDirectory] = useState<Directory>()
  const [rooms, setRooms] = useState<Business[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const live = useRef(true)
  const retry = useRef({ payload: '', id: '' })
  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])
  useEffect(() => {
    if (mode !== 'profile' && mode !== 'forward') return
    let current = true
    void Promise.all([api.request<Directory>('/channels', { query: { orgId: org } }), mode === 'forward' ? api.businesses(org) : null])
      .then(([people, result]) => { if (current) { setDirectory(people); setRooms(result?.businesses || []) } })
      .catch(() => { if (current) setError('Could not load workspace.') })
    return () => { current = false }
  }, [api, mode, org])

  const member = directory?.members.find(p => p.ref === m.authorRef)
  const options = directory ? destinations(rooms, directory).filter(d => d.channel !== m.channel) : []
  const show = consent || publicRoom(m.channel, rooms)
  const scope = { orgId: org, channel: m.channel }

  async function run(action: () => Promise<unknown>, changed = false) {
    if (busy || !live.current) return
    setBusy(true); setError('')
    try {
      await action()
      if (live.current) { if (changed) refresh(); close() }
    } catch (err) {
      if (live.current) setError(err instanceof Error ? err.message : 'Please try again.')
    } finally { if (live.current) setBusy(false) }
  }

  async function sendForward() {
    const check = async () => {
      const { messages } = await api.request<{ messages: ChatMessage[] }>('/channels/messages', {
        query: { ...scope, sourceIds: JSON.stringify([m.id]) },
      })
      const latest = messages.find(row => row.id === m.id)
      if (!unchanged(m, latest) ||
        (!consent && show && !publicRoom(m.channel, (await api.businesses(org)).businesses))) throw Error('Message changed. Open it again.')
      if (!live.current) throw Error('Conversation closed.')
    }
    await check()
    await forward(m, org, target, note, show, async (file, channel) => {
      let id = ''
      await readFile(api, org, file, async data => {
        if (!live.current) throw Error('Conversation closed.')
        id = await upload(token!, org, channel, { ...file, uri: data.uri })
      })
      return id
    }, async (body, files) => {
      if (files.length) await check()
      const payload = JSON.stringify([target, body, show])
      if (retry.current.payload !== payload) retry.current = { payload, id: 'tmp-' + randomUUID() }
      await api.request('/channels/messages', { method: 'POST', body: { orgId: org, channel: target, body, files, clientId: retry.current.id } })
    })
  }

  return <Modal transparent animationType="slide" onRequestClose={() => { if (!busy) close() }}>
    <View style={s.shade}>
      <ScrollView style={s.sheet} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20, paddingBottom: 44 }}>
        <Text style={s.title}>{m.authorName || 'Someone'}</Text>
        {mode === 'profile' && (member ? <>
          {member.avatarUrl && <Image source={{ uri: fileUrl(member.avatarUrl) }} style={{ width: 64, height: 64, borderRadius: 32 }} />}
          <Text>{[member.handle, member.title, member.status].filter(Boolean).join(' · ')}</Text>
          {!member.mine && <Action label="Message" disabled={busy} onPress={() => {
            close()
            router.push({ pathname: '/c/[channel]', params: { org, channel: 'dm:' + member.ref, name: member.name } })
          }} />}
        </> : <Text>{directory ? 'Member unavailable.' : 'Loading…'}</Text>)}
        {mode === 'actions' && <>
          {!!m.body && <Text numberOfLines={3}>{m.body}</Text>}
          {reply && <Action label="Reply in thread" disabled={busy} onPress={reply} />}
          {!!m.body.trim() && <Action disabled={busy} label="Copy text" onPress={() => void run(() => Clipboard.setStringAsync(m.body))} />}
          {m.files.filter(f => f.type.startsWith('image/')).map(f => <View key={f.id}>
            <Action disabled={busy} label={m.files.length === 1 ? 'Copy Image' : 'Copy Image · ' + f.name} onPress={
              () => void run(() => readFile(api, org, f, async data => {
                const value = await data.base64()
                if (live.current) await Clipboard.setImageAsync(value)
              }))} />
          </View>)}
          {canEdit(m) && <Action disabled={busy} label="Edit" onPress={() => setMode('edit')} />}
          <Action disabled={busy} label="Forward" onPress={() => setMode('forward')} />
          {m.mine && m.kind === 'message' && <Action label="Delete" disabled={busy} onPress={() => Alert.alert('Delete this message?', 'Replies will stay.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Delete', style: 'destructive', onPress: () => void run(() =>
              api.request('/channels/messages/single', { method: 'DELETE', body: { ...scope, messageId: m.id } }), true) },
          ])} />}
        </>}
        {mode === 'edit' && <>
          <TextInput autoFocus multiline editable={!busy} style={s.input} value={text} onChangeText={setText} />
          <Action label="Save" onPress={() => void run(() => api.request('/channels/messages', {
            method: 'PUT', body: { ...scope, ...editBody(m, text) },
          }), true)} disabled={busy || !text.trim() || text.trim() === m.body} />
        </>}
        {mode === 'forward' && <>
          <TextInput multiline editable={!busy} style={s.input} value={note} onChangeText={setNote} placeholder="Add a note (optional)" />
          {!publicRoom(m.channel, rooms) && <View style={s.row}>
            <Switch disabled={busy || !directory} value={consent} onValueChange={setConsent} accessibilityLabel="Show message and files" />
            <Text style={{ flex: 1 }}>Show private message and files to everyone in the destination</Text>
          </View>}
          <Text selectable>{preview(m, org, note, show)}</Text>
          {show && m.files.map(f => <Text key={f.id}>📎 {f.name}</Text>)}
          {target ? <>
            <Action disabled={busy} label={'To ' + options.find(o => o.channel === target)?.name + ' · Change'} onPress={() => { setTarget(''); setConsent(false) }} />
            <Action disabled={busy} label="Forward" onPress={() => void run(sendForward)} />
          </> : options.map(o => <View key={o.channel}><Action disabled={busy} label={o.name} onPress={() => setTarget(o.channel)} /></View>)}
        </>}
        {!!error && <Text accessibilityRole="alert" style={{ color: '#d1242f' }}>{error}</Text>}
        <Action label="Cancel" disabled={busy} onPress={close} />
      </ScrollView>
    </View>
  </Modal>
}
const s = StyleSheet.create({
  shade: { flex: 1, backgroundColor: '#0006', justifyContent: 'flex-end' },
  sheet: { backgroundColor: 'white', maxHeight: '85%', borderTopLeftRadius: 18, borderTopRightRadius: 18 },
  title: { fontSize: 18, fontWeight: '700', marginBottom: 12 },
  button: { paddingVertical: 13, fontSize: 16, color: '#1f6feb', fontWeight: '600' },
  input: { marginVertical: 12, padding: 12, borderWidth: 1, borderColor: '#ccc', borderRadius: 12, maxHeight: 140 },
  row: { flexDirection: 'row', gap: 8, alignItems: 'center', marginBottom: 12 },
})
