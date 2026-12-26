import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Api, ApiError } from '@honmaru/core'
import { useFocusEffect } from 'expo-router'
import { Image, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import { randomUUID } from 'expo-crypto'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { draftBox, sendDraft, type LocalFile } from '../lib/chat'
import { pick, upload } from '../lib/chatFiles'
import { loadDraft, saveDraft } from '../lib/drafts'
import { API_BASE, useSession } from '../lib/session'

interface Draft { text: string; files: LocalFile[]; both: boolean; id: string }
const empty = (): Draft => ({ text: '', files: [], both: false, id: 'tmp-' + randomUUID() })

// Unclaimed uploads are swept after a day. Keep a much shorter retry window.
const RETRY_MS = 60 * 60 * 1000

interface Scope {
  token: string | null
  userId: string | undefined
  workspace: string | null
  org: string
  box: string
}
interface FocusedDraft {
  scope: Scope
  draft?: Draft
  busy: boolean
  retry?: { ids: string[]; expiresAt: number; timer: ReturnType<typeof setTimeout> }
}

function clearRetry(active: FocusedDraft) {
  if (active.retry) clearTimeout(active.retry.timer)
  active.retry = undefined
}

function uploadsGone(error: unknown) {
  // The shared API client exposes the status and message for files_gone.
  return error instanceof ApiError && error.status === 409
    && error.message === 'A file in this message is no longer there. Attach it again.'
}

async function sendWithUploads(
  active: FocusedDraft, draft: Draft, isCurrent: () => boolean,
  { token, channel, thread }: { token: string; channel: string; thread: string | null },
) {
  const { org } = active.scope
  // A prefix belongs to this exact draft object and its ordered local files.
  // Consume it before posting: a failed response may hide a committed send.
  const retry = active.retry
  clearRetry(active)
  let ids = retry && retry.expiresAt > Date.now() ? retry.ids : []
  let expiresAt = retry?.expiresAt ?? 0
  // Use the same credential for uploads and the message that claims them.
  const api = new Api({ base: API_BASE, token: () => token })
  for (let reused = ids.length > 0; ; reused = false) {
    if (!reused) {
      ids = []
      expiresAt = Date.now() + RETRY_MS
    }
    try {
      for (const file of draft.files.slice(ids.length)) {
        ids.push(await upload(token, org, channel, file))
        if (!isCurrent()) return false
      }
    } catch (e) {
      const remaining = expiresAt - Date.now()
      if (isCurrent() && ids.length && remaining > 0) {
        const timer = setTimeout(() => { active.retry = undefined }, remaining)
        active.retry = { ids, expiresAt, timer }
      }
      throw e
    }
    if (reused && Date.now() >= expiresAt) continue
    try {
      await api.request('/channels/messages', { method: 'POST', body: {
        orgId: org, channel, ...sendDraft(draft.text, thread, draft.both, ids, draft.id),
      } })
      return true
    } catch (e) {
      if (!reused || !isCurrent() || !uploadsGone(e)) throw e
      // The Worker rejected the stale attachments. Re-upload once with
      // the same client ID so a retry cannot create a second message.
    }
  }
}

export function ChatComposer({ org, channel, thread, sent }: {
  org: string; channel: string; thread: string | null; sent: () => void
}) {
  const { token, me, orgId: workspace } = useSession()
  const userId = me?.userId
  const box = draftBox(userId ?? '', channel, thread)
  const scope = useMemo(() => ({ token, userId, workspace, org, box }), [token, userId, workspace, org, box])
  const [draft, setDraft] = useState<Draft>()
  const [menu, setMenu] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const focus = useRef<FocusedDraft | null>(null)
  const bottom = useSafeAreaInsets().bottom

  // Invalidate in-flight work at commit, before the navigation effect reloads.
  useLayoutEffect(() => () => {
    if (focus.current?.scope !== scope) return
    clearRetry(focus.current)
    focus.current = null
  }, [scope])

  useFocusEffect(useCallback(() => {
    if (!scope.token || !scope.userId) return
    const active: FocusedDraft = { scope, busy: false }
    focus.current = active
    setDraft(undefined)
    setBusy(false)
    setError('')
    setMenu(false)
    void loadDraft(scope.org, scope.box).then(value => {
      if (focus.current !== active) return
      active.draft = value ? JSON.parse(value) : empty()
      setDraft(active.draft)
    }).catch(() => { if (focus.current === active) setError('Cannot open draft.') })
    return () => {
      clearRetry(active)
      if (focus.current === active) focus.current = null
    }
  }, [scope]))

  function update(next: Draft) {
    const active = focus.current
    if (active?.scope !== scope || active.draft !== draft) return
    writeDraft(active, next)
  }

  function writeDraft(active: FocusedDraft, next: Draft) {
    clearRetry(active)
    const value = { ...next, id: 'tmp-' + randomUUID() }
    active.draft = value
    setDraft(value)
    void saveDraft(active.scope.org, active.scope.box, value.text || value.files.length ? JSON.stringify(value) : '')
  }

  async function run(kind?: Parameters<typeof pick>[0]) {
    const active = focus.current
    if (!draft || !token || active?.scope !== scope || active.draft !== draft || active.busy) return
    const isCurrent = () => focus.current === active && active.draft === draft
    active.busy = true
    setBusy(true); setError(''); setMenu(false)
    try {
      if (kind) {
        const files = await pick(kind)
        if (!isCurrent() || !files.length) return
        if (files.length + draft.files.length > 10) throw Error('Attach up to 10 files.')
        update({ ...draft, files: [...draft.files, ...files] })
        return
      }

      if (!await sendWithUploads(active, draft, isCurrent, { token, channel, thread })) return

      // The message is sent. Tidying the draft must not report it as failed.
      try {
        const saved = await loadDraft(org, box)
        if (saved && JSON.parse(saved).id === draft.id) {
          const latest = focus.current
          if (latest?.scope === scope && latest.draft?.id === draft.id && (latest === active || !latest.busy)) {
            writeDraft(latest, empty())
          } else if (latest?.scope.org !== org || latest.scope.box !== box) {
            await saveDraft(org, box, '')
          }
        }
      } catch {
        if (isCurrent()) update(empty())
      }
      if (focus.current?.scope === scope) sent()
    } catch (e) {
      if (isCurrent()) setError(e instanceof Error ? e.message : 'Try again.')
    } finally {
      active.busy = false
      if (focus.current === active) setBusy(false)
    }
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
