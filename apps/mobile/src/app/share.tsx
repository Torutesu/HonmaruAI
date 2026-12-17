import { useEffect, useRef, useState } from 'react'
import { FlatList, Platform, Pressable, Text } from 'react-native'
import { router } from 'expo-router'
import { randomUUID } from 'expo-crypto'
import { File, Paths } from 'expo-file-system'
import { clearSharedPayloads, getSharedPayloads } from 'expo-sharing'
import { destinations, draftBox, type Directory, type LocalFile } from '../lib/chat'
import { loadDraft, saveDraft } from '../lib/drafts'
import { useSession } from '../lib/session'

export default function Share() {
  const { me, orgId } = useSession()
  if (!me || !orgId) return null
  return <ChooseDestination key={JSON.stringify([orgId, me.userId])} user={me.userId} orgId={orgId} />
}

function ChooseDestination({ user, orgId }: { user: string; orgId: string }) {
  const { api } = useSession()
  const [options, setOptions] = useState<ReturnType<typeof destinations>>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  useEffect(() => {
    const current = ++generation.current
    void Promise.all([api.businesses(orgId), api.request<Directory>('/channels', { query: { orgId } })])
      .then(([rooms, directory]) => {
        if (generation.current === current) setOptions(destinations(rooms.businesses, directory))
      }).catch(() => { if (generation.current === current) setError('Could not load workspace.') })
    return () => { generation.current = current + 1 }
  }, [api, orgId])

  async function choose(channel: string, name: string) {
    if (busy) return
    const current = generation.current
    setBusy(true)
    try {
      const box = draftBox(user, channel, null)
      const saved = await loadDraft(orgId, box)
      if (current !== generation.current) return
      const draft = saved ? JSON.parse(saved) : { text: '', files: [], both: false }
      const payloads = getSharedPayloads()
      if (!payloads.length) throw Error('Nothing to share.')
      const files: LocalFile[] = [...draft.files]
      const text = [draft.text]
      for (const item of payloads) {
        if (item.shareType === 'text' || item.shareType === 'url') { text.push(item.value); continue }
        if (files.length >= 10) throw Error('Attach up to 10 files.')
        // Read only local shares. Use our own cache name, never a sender-supplied path.
        if (!item.value.startsWith(Platform.OS === 'android' ? 'content://' : 'file://')) throw Error('Unsupported share.')
        const source = new File(item.value)
        const copy = new File(Paths.cache, randomUUID())
        source.copy(copy)
        files.push({ uri: copy.uri, name: source.name || 'Attachment', type: item.mimeType || 'application/octet-stream' })
      }
      await saveDraft(orgId, box, JSON.stringify({ ...draft, id: 'tmp-' + randomUUID(), text: text.filter(Boolean).join('\n'), files }))
      if (current !== generation.current) return
      clearSharedPayloads()
      router.replace({ pathname: '/c/[channel]', params: { channel, org: orgId, name: name.replace(/^# /, '') } })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Cannot open shared file.')
    } finally { setBusy(false) }
  }
  return <FlatList data={options} keyExtractor={o => o.channel}
    ListHeaderComponent={<Text style={{ padding: 16 }}>{error || 'Choose a conversation to review before sending.'}</Text>}
    renderItem={({ item }) => <Pressable disabled={busy} onPress={() => void choose(item.channel, item.name)}>
      <Text style={{ padding: 16, fontSize: 17 }}>{item.name}</Text>
    </Pressable>}
    ListFooterComponent={<Pressable disabled={busy} onPress={() => { clearSharedPayloads(); router.replace('/') }}>
      <Text style={{ padding: 16, color: '#1f6feb' }}>Cancel</Text>
    </Pressable>}
  />
}
