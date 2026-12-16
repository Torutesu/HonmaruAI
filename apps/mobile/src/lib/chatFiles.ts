import * as Clipboard from 'expo-clipboard'
import * as Documents from 'expo-document-picker'
import * as Images from 'expo-image-picker'
import { randomUUID } from 'expo-crypto'
import { File, Paths } from 'expo-file-system'
import { fetch } from 'expo/fetch'
import type { Api } from '@honmaru/core'
import type { ChatFile, LocalFile } from './chat'
import { API_BASE } from './session'

export function fileUrl(path: string) {
  const url = new URL(path, API_BASE)
  if (url.protocol !== 'https:' && url.origin !== new URL(API_BASE).origin) throw Error('Invalid file address.')
  return url.href
}

export async function pick(kind: 'Files' | 'Photos' | 'Camera' | 'Paste Image'): Promise<LocalFile[]> {
  if (kind === 'Paste Image') {
    const image = await Clipboard.getImageAsync({ format: 'png' })
    if (!image) throw Error('No image on the clipboard.')
    const file = new File(Paths.cache, randomUUID() + '.png')
    file.write(image.data.split(',').pop()!, { encoding: 'base64' })
    return [{ name: 'Pasted image.png', type: 'image/png', uri: file.uri }]
  }
  if (kind === 'Files') {
    const result = await Documents.getDocumentAsync({ multiple: true, copyToCacheDirectory: true })
    return (result.assets || []).map(a => ({ name: a.name, type: a.mimeType || 'application/octet-stream', uri: a.uri }))
  }
  if (kind === 'Camera' && !(await Images.requestCameraPermissionsAsync()).granted) throw Error('Allow camera access in Settings.')
  const result = kind === 'Camera' ? await Images.launchCameraAsync() : await Images.launchImageLibraryAsync({ allowsMultipleSelection: true, selectionLimit: 10 })
  return (result.assets || []).map(a => ({ name: a.fileName || 'Photo.jpg', type: a.mimeType || 'image/jpeg', uri: a.uri }))
}

export async function upload(token: string, orgId: string, channel: string, file: LocalFile) {
  const data = new File(file.uri)
  if (!data.exists || !data.size) throw Error('File unavailable. Please select it again.')
  if (data.size > 25 * 1024 * 1024) throw Error('File exceeds 25 MB.')
  const query = new URLSearchParams({ orgId, channel, name: file.name })
  const res = await fetch(API_BASE + '/channels/files?' + query, {
    method: 'POST', headers: { 'x-session-token': token, 'content-type': file.type }, body: data,
  })
  if (!res.ok) throw Error('Could not upload ' + file.name)
  const { file: uploaded } = await res.json()
  if (!uploaded?.id) throw Error('Upload incomplete.')
  return uploaded.id as string
}

// Only the API receives a session token. The signed media host receives none.
export async function freshFileUrl(api: Api, orgId: string, id: string) {
  const { files } = await api.request<{ files: Record<string, { url: string }> }>('/media/urls', {
    method: 'POST', body: { orgId, ids: [id] },
  })
  if (!files[id]) throw Error('File no longer available.')
  return fileUrl(files[id].url)
}

export async function readFile(api: Api, orgId: string, file: ChatFile, consume: (data: File) => Promise<void>) {
  const url = await freshFileUrl(api, orgId, file.id)
  const data = new File(Paths.cache, randomUUID())
  try {
    await File.downloadFileAsync(url, data)
    if (!data.size || data.size !== file.size) throw Error('Incomplete download.')
    await consume(data)
  } finally {
    if (data.exists) data.delete()
  }
}
