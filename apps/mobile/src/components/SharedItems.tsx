import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Alert, AppState, FlatList, Image, Linking, Modal, Pressable, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { getSharedPage, sharedLink } from '../lib/chat'
import { fileUrl, freshFileUrl } from '../lib/chatFiles'
import { useSession } from '../lib/session'

type Page = Awaited<ReturnType<typeof getSharedPage>>

export function SharedItems({ org, channel, close }: { org: string; channel: string; close: () => void }) {
  const { api } = useSession()
  const [items, setItems] = useState<Page['items']>([])
  const [next, setNext] = useState<string | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const generation = useRef(0)

  const load = useCallback(async (before?: string) => {
    const request = ++generation.current
    setState('loading')
    if (!before) { setItems([]); setNext(null) }
    try {
      const page = await getSharedPage(api, org, channel, before)
      if (generation.current !== request) return
      setItems(previous => before ? [...previous, ...page.items] : page.items)
      setNext(page.nextCursor)
      setState('ready')
    } catch {
      if (generation.current !== request) return
      setItems([]); setNext(null); setState('error')
    }
  }, [api, org, channel])

  useEffect(() => {
    const sub = AppState.addEventListener('change', status => { if (status === 'active') void load() })
    return () => { generation.current = -1; sub.remove() }
  }, [load])

  async function openFile(id: string) {
    const request = generation.current
    try {
      const url = await freshFileUrl(api, org, id)
      if (generation.current === request) await Linking.openURL(url)
    } catch {
      if (generation.current === request) Alert.alert('Cannot open this file.')
    }
  }

  return <Modal animationType="slide" onShow={() => void load()} onRequestClose={close}>
    <SafeAreaView style={{ flex: 1 }}>
      <View style={s.header}>
        <Text accessibilityRole="header" style={s.title}>Photos, files and links</Text>
        <Pressable accessibilityRole="button" hitSlop={10} onPress={close}><Text style={s.link}>Done</Text></Pressable>
      </View>
      <FlatList data={items} keyExtractor={item => item.id}
        renderItem={({ item }) => <View style={s.row}>
          <Text style={s.meta}>{[item.authorName, new Date(item.at).toLocaleDateString()].filter(Boolean).join(' · ')}</Text>
          {item.files.map(file => <Pressable key={file.id} accessibilityRole="button" accessibilityLabel={file.name} onPress={() => void openFile(file.id)}>
            {file.type.startsWith('image/') && <Image source={{ uri: fileUrl(file.url) }} style={s.photo} resizeMode="contain" />}
            <Text numberOfLines={2} style={s.link}>{file.name}</Text>
          </Pressable>)}
          {item.links.map(link => {
            const href = sharedLink(link)
            return href && <Text key={link} numberOfLines={3} accessibilityRole="link" style={s.link}
              onPress={() => void Linking.openURL(href).catch(() => Alert.alert('Cannot open this link.'))}>{link}</Text>
          })}
        </View>}
        ListEmptyComponent={state === 'ready' && !next ? <Text style={s.center}>No shared items yet.</Text> : null}
        ListFooterComponent={state === 'loading' ? <ActivityIndicator style={s.center} /> :
          state === 'error' || next ? <Pressable accessibilityRole="button" onPress={() => void load(next || undefined)}>
            <Text style={[s.link, s.center]}>{state === 'error' ? 'Cannot load shared items. Retry' : 'Show older items'}</Text>
          </Pressable> : null} />
    </SafeAreaView>
  </Modal>
}

const s = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', padding: 16 },
  title: { flex: 1, fontSize: 19, fontWeight: '700' },
  row: { padding: 16, gap: 8, borderTopColor: '#ccc', borderTopWidth: StyleSheet.hairlineWidth },
  photo: { height: 188, width: '100%', borderRadius: 8, backgroundColor: '#f6f7f8' },
  link: { color: '#1f6feb', fontSize: 16, paddingVertical: 4, fontWeight: '600' },
  center: { textAlign: 'center', padding: 28 },
  meta: { fontSize: 14, color: '#606770' },
})
