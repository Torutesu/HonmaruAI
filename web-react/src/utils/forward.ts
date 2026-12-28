import type { ChannelMessage, FileRef } from '../types/card'
import { fileSrc } from './mediaUrls'
import { hashForMessage } from './route'
import { refusedOutright } from './pendingSend'

type Api = { httpBase: string; orgId: string; sessionToken: string }

const MAX_FORWARD_ATTEMPTS = 32
export class ForwardLimitError extends Error {}

// Recheck access before copying. Signed addresses are only used for the
// download, never sent as message content or given our session header.
async function readFile(api: Api, file: FileRef) {
  const response = await fetch(`${api.httpBase}/media/urls`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-session-token': api.sessionToken },
    body: JSON.stringify({ orgId: api.orgId, ids: [file.id] }),
  })
  const url = response.ok && (await response.json()).files?.[file.id]?.url
  if (!url) throw new Error('File unavailable')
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

export function createForwardSender(api: Api) {
  const attempts = new Map<string, { id: string; pending?: Promise<void> }>()

  return async (message: Pick<ChannelMessage, 'id' | 'body' | 'files'>,
    channel: string, note: string, attribution: string, showMessage = false) => {
    const link = `${location.origin}${location.pathname}${hashForMessage(message.id, api.orgId)}`
    const quoted = showMessage && message.body ? message.body.split('\n').map(line => `> ${line}`).join('\n') : ''
    const body = [note, quoted, showMessage && `— ${attribution}`, link].filter(Boolean).join('\n')
    if (/\/(?:files|f)\/[^\s?]+\?[^\s]*\bs=/i.test(body)) throw new Error('Signed media link')
    const sourceFiles = showMessage ? message.files || [] : []
    const identity = JSON.stringify([channel, body, sourceFiles.map(file => file.id)])
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
    const key = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
    const previous = attempts.get(key)
    if (previous?.pending) return previous.pending
    // Evicting an unresolved ID could turn its next retry into a second message.
    if (!previous && attempts.size >= MAX_FORWARD_ATTEMPTS) throw new ForwardLimitError('Too many unconfirmed forwards.')

    const id = previous?.id ?? `tmp-${crypto.randomUUID()}`
    const pending = (async () => {
      let mayHaveSent = false
      try {
        const files = await copyForwardFiles(api, channel, sourceFiles)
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
    return pending
  }
}

async function copyForwardFiles(api: Api, channel: string, sourceFiles: FileRef[]) {
  const headers = { 'x-session-token': api.sessionToken }
  const files: string[] = []
  // Claimed ids cannot be reused. Copy sequentially to bound peak memory.
  for (const file of sourceFiles) {
    const blob = await readFile(api, file)
    const qs = new URLSearchParams({ orgId: api.orgId, channel, name: file.name })
    if (file.width && file.height) {
      qs.set('width', String(file.width))
      qs.set('height', String(file.height))
    }
    const upload = await fetch(`${api.httpBase}/channels/files?${qs}`, {
      method: 'POST', headers: { ...headers, 'content-type': file.type }, body: blob,
    })
    const id = upload.ok && (await upload.json()).file?.id
    if (!id || id === file.id) throw new Error('Upload failed')
    files.push(id)
  }
  return files
}
