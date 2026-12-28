import type { ChannelMessage, FileRef } from '../types/card'
import { fileSrc } from './mediaUrls'
import { hashForMessage } from './route'
import { refusedOutright } from './pendingSend'
import { sessionFence } from './sessionFence'

type Api = { httpBase: string; orgId: string; sessionToken: string }
type ForwardAttempt = { id: string; pending?: Promise<void> }

export type ForwardSession = ReturnType<typeof createForwardSession>
export type ForwardSender = ReturnType<typeof createForwardSender>

const MAX_FORWARD_ATTEMPTS = 32
export class ForwardLimitError extends Error {}

// Recheck access before copying. Signed addresses are only used for the
// download, never sent as message content or given our session header.
async function readFile(api: Api, file: FileRef, requireCurrent?: () => void) {
  requireCurrent?.()
  const response = await fetch(`${api.httpBase}/media/urls`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-session-token': api.sessionToken },
    body: JSON.stringify({ orgId: api.orgId, ids: [file.id] }),
  })
  const url = response.ok && (await response.json()).files?.[file.id]?.url
  if (!url) throw new Error('File unavailable')
  requireCurrent?.()
  const bytes = await fetch(fileSrc(api.httpBase, url), { credentials: 'omit' })
  if (!bytes.ok) throw new Error('Download failed')
  const blob = await bytes.blob()
  if (!blob.size || blob.size !== file.size) throw new Error('Incomplete download')
  return blob
}

export async function copyImage(api: Api, file: FileRef) {
  // Start the write during the click, even when the download takes time.
  const png = async () => {
    const blob = await readFile(api, file)
    if (blob.type === 'image/png') return blob
    const image = await createImageBitmap(blob)
    try {
      const canvas = document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Canvas unavailable')
      context.drawImage(image, 0, 0)
      return await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(), 'image/png'))
    } finally { image.close() }
  }
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png() })])
}

// This belongs to the tab shell, so a chat or account view can remount.
export function createForwardSession() {
  let active: { scope: string; fence: ReturnType<typeof sessionFence>; attempts: Map<string, ForwardAttempt> } | null = null
  const clear = () => {
    active?.fence.release()
    active = null
  }
  return {
    clear,
    attemptsFor(scope: string, api: Api) {
      if (!active || active.scope !== scope || !active.fence.current()) {
        clear()
        active = { scope, fence: sessionFence(api.httpBase, api.sessionToken), attempts: new Map() }
      }
      return active.attempts
    },
  }
}

export function createForwardSender({ userId, ...api }: Api & { userId: string }, session?: ForwardSession) {
  let localAttempts: Map<string, ForwardAttempt> | undefined
  const scope = JSON.stringify([api.httpBase, api.orgId, api.sessionToken, userId])

  return async (message: Pick<ChannelMessage, 'id' | 'body' | 'files'>,
    channel: string, note: string, attribution: string, showMessage = false) => {
    const link = `${location.origin}${location.pathname}${hashForMessage(message.id, api.orgId)}`
    const quoted = showMessage && message.body ? message.body.split('\n').map(line => `> ${line}`).join('\n') : ''
    const body = [note, quoted, showMessage && `— ${attribution}`, link].filter(Boolean).join('\n')
    if (/\/(?:files|f)\/[^\s?]+\?[^\s]*\bs=/i.test(body)) throw new Error('Signed media link')
    const fence = sessionFence(api.httpBase, api.sessionToken)
    const requireCurrent = () => {
      if (!fence.current() || localStorage.getItem('userId') !== userId || localStorage.getItem('orgId') !== api.orgId) {
        throw new Error('Session changed.')
      }
    }
    try {
      requireCurrent()
      const sourceFiles = showMessage ? message.files || [] : []
      const identity = JSON.stringify([channel, body, sourceFiles.map(file => file.id)])
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
      requireCurrent()
      const key = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
      const attempts = session?.attemptsFor(scope, api) ?? (localAttempts ??= new Map())
      const previous = attempts.get(key)
      if (previous?.pending) {
        await previous.pending
        requireCurrent()
        return
      }
      // Evicting an unresolved ID could turn its next retry into a second message.
      if (!previous && attempts.size >= MAX_FORWARD_ATTEMPTS) throw new ForwardLimitError('Too many unconfirmed forwards.')

      const id = previous?.id ?? `tmp-${crypto.randomUUID()}`
      const pending = (async () => {
        let mayHaveSent = false
        try {
          const files = await copyForwardFiles(api, channel, sourceFiles, requireCurrent)
          requireCurrent()
          mayHaveSent = true
          const sent = await fetch(`${api.httpBase}/channels/messages`, {
            method: 'POST', headers: { 'x-session-token': api.sessionToken, 'content-type': 'application/json' },
            body: JSON.stringify({ orgId: api.orgId, channel, body, clientId: id, ...(files.length ? { files } : {}) }),
          })
          if (!sent.ok) {
            // The policy-unavailable response comes before a message is written.
            const policyUnavailable = sent.status === 503 && (await sent.json().catch(() => null))?.code === 'dlp-unavailable'
            mayHaveSent = !refusedOutright(sent.status) && !policyUnavailable
            throw new Error('Forward failed')
          }
          attempts.delete(key)
        } catch (error) {
          // A definite failure today cannot settle an earlier ambiguous send.
          if (previous || mayHaveSent) attempts.set(key, { id })
          else attempts.delete(key)
          throw error
        }
      })()
      attempts.set(key, { id, pending })
      await pending
      requireCurrent()
    } finally {
      fence.release()
    }
  }
}

async function copyForwardFiles(api: Api, channel: string, sourceFiles: FileRef[], requireCurrent: () => void) {
  const headers = { 'x-session-token': api.sessionToken }
  const files: string[] = []
  // Claimed ids cannot be reused. Copy sequentially to bound peak memory.
  for (const file of sourceFiles) {
    const blob = await readFile(api, file, requireCurrent)
    const qs = new URLSearchParams({ orgId: api.orgId, channel, name: file.name })
    if (file.width && file.height) {
      qs.set('width', String(file.width))
      qs.set('height', String(file.height))
    }
    requireCurrent()
    const upload = await fetch(`${api.httpBase}/channels/files?${qs}`, {
      method: 'POST', headers: { ...headers, 'content-type': file.type }, body: blob,
    })
    const id = upload.ok && (await upload.json()).file?.id
    if (!id || id === file.id) throw new Error('Upload failed')
    files.push(id)
  }
  return files
}
