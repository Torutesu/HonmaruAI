import {documentFetchOptions, PREVIEW_UNAVAILABLE, readDocumentBytes} from './documentPreview'

export const PDF_PREVIEW_LIMIT = 25 * 1024 * 1024
export const PDF_RANGE_CHUNK = 64 * 1024
// On small files, the extra round trips can cost more than sending the whole file.
const MIN_RANGE_SIZE = 4 * 1024 * 1024

export function canRangePdf(href: string, size: number) {
 return typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function' &&
  typeof AbortSignal.timeout === 'function' && typeof AbortSignal.prototype.throwIfAborted === 'function' &&
  Number.isSafeInteger(size) && size >= MIN_RANGE_SIZE && size <= PDF_PREVIEW_LIMIT &&
  /^https:\/\/[^/]+\/f\/[\w-]+\/[\w-]+\/f_[a-f0-9]{24}\?/.test(href)
}

type PdfRangeSource = {
 length: number
 initial: Uint8Array
 readRange: (begin: number, end: number) => Promise<Uint8Array>
}

export async function pdfAttachmentSource(
 getUrl: () => string | undefined, size: number, lifetime: AbortSignal,
): Promise<{data: Uint8Array} | PdfRangeSource> {
 if (!Number.isSafeInteger(size) || size < PDF_RANGE_CHUNK || size > PDF_PREVIEW_LIMIT) throw new Error(PREVIEW_UNAVAILABLE)
 let etag: string | null = null
 const currentUrl = () => {
  lifetime.throwIfAborted()
  const href = getUrl()
  if (!href) throw new Error(PREVIEW_UNAVAILABLE)
  return href
 }
 async function request(begin: number, end: number, probe: boolean): Promise<Uint8Array | Response | null> {
  if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end <= begin || end > size) {
   throw new Error(PREVIEW_UNAVAILABLE)
  }
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30000)])
  const range = `${begin}-${end - 1}`
  const length = end - begin
  for (let attempt = 0;; attempt++) {
   try {
    const href = currentUrl()
    const response = await fetch(href, {...documentFetchOptions, signal, headers: {Range: `bytes=${range}`}})
    if (!getUrl() || lifetime.aborted) {
     await response.body?.cancel().catch(() => {})
     throw new Error(PREVIEW_UNAVAILABLE)
    }
    if (probe && response.status === 200) return response

    const nextEtag = response.headers.get('etag')
    const contentRange = response.headers.get('content-range')
    if (response.status !== 206 || contentRange !== `bytes ${range}/${size}` ||
        response.headers.get('content-length') !== String(length) ||
        !/^"[^"]+"$/.test(nextEtag || '') || (!probe && etag !== nextEtag)) {
     await response.body?.cancel().catch(() => {})
     // Older media Workers can serve 206 without exposing its range headers to browsers.
     if (probe && response.status === 206 && (!contentRange || !nextEtag)) return null
     if (attempt === 0 && [401, 403, 404].includes(response.status) && currentUrl() !== href) continue
     throw new Error(PREVIEW_UNAVAILABLE)
    }
    const data = await readDocumentBytes(response, length)
    if (data.byteLength !== length) throw new TypeError(PREVIEW_UNAVAILABLE)
    currentUrl()
    if (probe) etag = nextEtag
    return data
   } catch (error) {
    // Browsers reject interrupted fetches with TypeError. Retry the span once.
    if (attempt > 0 || signal.aborted || !(error instanceof TypeError)) throw error
   }
  }
 }

 const first = await request(0, PDF_RANGE_CHUNK, true)
 if (first instanceof Uint8Array) {
  return {
   length: size,
   initial: first,
   async readRange(begin, end) {
    const result = await request(begin, end, false)
    if (!(result instanceof Uint8Array)) throw new Error(PREVIEW_UNAVAILABLE)
    return result
   },
  }
 }

 const response = first ?? await fetch(currentUrl(), {
  ...documentFetchOptions, signal: AbortSignal.any([lifetime, AbortSignal.timeout(30000)]),
 })
 if (response.status !== 200 || !getUrl() || lifetime.aborted) {
  await response.body?.cancel().catch(() => {})
  throw new Error(PREVIEW_UNAVAILABLE)
 }
 const data = await readDocumentBytes(response, PDF_PREVIEW_LIMIT)
 currentUrl()
 return {data}
}
