import type { ChannelMessage, FileRef } from '../types/card'
import { fileSrc } from './mediaUrls'
import { hashForMessage } from './route'

type Api = { httpBase: string; orgId: string; sessionToken: string }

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
    const sourceFiles = showMessage ? message.files || [] : []
    const key = JSON.stringify([channel, body, sourceFiles.map(file => file.id)])
    const previous = attempts.get(key)
    if (previous?.pending) return previous.pending

    // Closing the dialog does not tell us whether a send reached the server.
    const id = previous?.id ?? `tmp-${crypto.randomUUID()}`
    const pending = sendForward(api, channel, body, sourceFiles, id)
    attempts.set(key, { id, pending })
    try {
      await pending
      attempts.delete(key)
    } catch (error) {
      attempts.set(key, { id })
      throw error
    }
  }
}

async function sendForward(api: Api, channel: string, body: string, sourceFiles: FileRef[], clientId: string) {
  if (/\/(?:files|f)\/[^\s?]+\?[^\s]*\bs=/i.test(body)) throw new Error('Signed media link')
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
  const sent = await fetch(`${api.httpBase}/channels/messages`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ orgId: api.orgId, channel, body, clientId, ...(files.length ? { files } : {}) }),
  })
  if (!sent.ok) throw new Error('Forward failed')
}
