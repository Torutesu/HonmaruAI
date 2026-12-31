import type { Directory } from '../lib/chat'

import { Link, useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { Alert, Linking, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native'
import type { Business } from '@honmaru/protocol'
import { useSession } from '../lib/session'
import { WorkspaceMenu } from '../components/WorkspaceMenu'

export default function Channels() {
  const { me, orgId, token, pushPending, logoutFailed, retryConfirmation, signOut } = useSession()
  if (!token) return null
  if (!me) return (
    <View style={styles.footer}>
      <Text>Connecting to your workspace…</Text>
      <Pressable accessibilityRole="button" onPress={retryConfirmation}><Text style={styles.link}>Try again</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => { void signOut().catch(() => {}) }}>
        <Text style={styles.link}>Sign out</Text>
      </Pressable>
      {logoutFailed && <Text accessibilityRole="alert" style={styles.error}>You are still signed in. Please retry sign-out.</Text>}
    </View>
  )
  return <>
    {logoutFailed && <Text accessibilityRole="alert" style={styles.error}>You are still signed in. Please retry sign-out.</Text>}
    {pushPending && <Pressable accessibilityRole="button" onPress={() => void Linking.openSettings().catch(() => {})}>
      <Text accessibilityRole="alert" style={styles.error}>Notification settings could not be synced. Turn off Honmaru notifications in Settings before sharing this phone.</Text>
    </Pressable>}
    <ConfirmedChannels key={JSON.stringify([me.userId, orgId])} />
  </>
}

function ConfirmedChannels() {
  const { api, orgId, signOut } = useSession()
  const requestId = useRef(0)
  const [channels, setChannels] = useState<Business[]>([])
  const [unread, setUnread] = useState<Record<string, boolean>>({})
  const [previous, setPrevious] = useState<Record<string, number>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  const deleteAccount = () => Alert.alert('Delete account?', 'This permanently deletes your account. This cannot be undone.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Delete account', style: 'destructive', onPress: () => {
      setDeleting(true)
      void api.request('/account', { method: 'DELETE' }).then(signOut).catch((err) => {
        setError(err instanceof Error ? err.message : 'Account deletion failed. Please try again.')
      }).finally(() => setDeleting(false))
    } },
  ])

  const load = useCallback(async () => {
    if (!orgId) return
    const request = ++requestId.current
    setChannels([]); setUnread({}); setPrevious({})
    setLoading(true); setError(null)
    try {
      const { businesses } = await api.businesses(orgId)
      if (request !== requestId.current) return
      setChannels(businesses)
      // Only an opted-in workspace can have history in the earlier store.
      void api.unread(orgId, businesses.map(b => 'b:' + b.slug)).then(counts => {
        if (request !== requestId.current) return
        // A room without messages may still have a draft on this phone.
        const previousCounts = Object.fromEntries(businesses.map(b => ['b:' + b.slug, 0]))
        for (const c of counts.channels) previousCounts[c.channel] = c.unread
        setPrevious(previousCounts)
      }).catch(() => {})
      const directory = await api.request<Directory>('/channels', { query: { orgId } })
      if (request !== requestId.current) return
      setUnread(Object.fromEntries(directory.activity.map(c => [c.channel, c.lastBy !== 'me' && c.lastAt > (directory.reads[c.channel] || '')])))
    } catch (err) {
      if (request !== requestId.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (request === requestId.current) setLoading(false)
    }
  }, [api, orgId])

  useFocusEffect(useCallback(() => { void load(); return () => { requestId.current += 1 } }, [load]))

  return (
    <FlatList
      data={channels}
      keyExtractor={(b) => b.slug}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
      ListHeaderComponent={<><WorkspaceMenu />{error ? <Text style={styles.error}>{error}</Text> : null}</>}
      ListFooterComponent={
        <View style={styles.footer}>
          <Pressable onPress={() => { void Linking.openURL('https://app.honmaruai.com/privacy.html').catch(() => setError('Could not open the privacy policy.')) }}><Text style={styles.link}>Privacy policy</Text></Pressable>
          <Pressable disabled={deleting} onPress={deleteAccount}><Text style={styles.error}>{deleting ? 'Deleting account…' : 'Delete account'}</Text></Pressable>
        </View>
      }

      renderItem={({ item }) => {
        const key = `b:${item.slug}`
        const n = unread[key] || 0
        return (
          <View>
            <Link href={{ pathname: '/c/[channel]', params: { channel: key, name: item.name, org: orgId || undefined } }} asChild>
              <Pressable style={styles.row}>
                <Text style={[styles.name, n ? styles.unread : null]}>{item.private ? '🔒 ' : '# '}{item.name}</Text>
                {n ? <View style={styles.badge}><Text style={styles.badgeText}>•</Text></View> : null}
              </Pressable>
            </Link>
            {previous[key] !== undefined && <Link href={{ pathname: '/c/[channel]', params: { channel: key, name: item.name, org: orgId || undefined, earlier: '1' } }} asChild>
              <Pressable style={styles.previous}>
                <Text style={styles.link}>Earlier workspace chat{previous[key] ? ' · ' + previous[key] + ' unread' : ''}</Text>
              </Pressable>
            </Link>}
          </View>
        )
      }}
    />
  )
}

const styles = StyleSheet.create({
  previous: { alignSelf: 'flex-start', paddingHorizontal: 16, paddingBottom: 12 },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 14 },
  name: { flex: 1, fontSize: 17 },
  unread: { fontWeight: '700' },
  badge: { backgroundColor: '#d1242f', borderRadius: 10, minWidth: 20, paddingHorizontal: 6, paddingVertical: 2, alignItems: 'center' },
  badgeText: { color: '#fff', fontSize: 12, fontWeight: '700' },
  footer: { padding: 24, gap: 20 },
  link: { color: '#1f6feb', textAlign: 'center' },
  error: { color: '#d1242f', padding: 16 },
})
