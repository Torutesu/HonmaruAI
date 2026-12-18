import { useCallback, useEffect, useState } from 'react'

// A picture that would not load, and what to draw meanwhile (#824).
//
// A failure belongs to the address that failed: a new address — a photo
// replaced, a logo set again — is tried at once, however the last one went.
// The same address is tried again a little later, twice at most, and once
// more whenever the connection comes back, so a picture that failed on a
// bad connection, or was missing for a while and put back, shows again
// without a reload. Never a loop: a picture that keeps failing stays the
// fallback until its address changes or the device goes back online.
//
// A retry asks for the picture out of sight and swaps it in only once it
// has come: drawing the empty picture while asking blinked the face blank
// and back. And a failure is remembered for the address, not the face: a
// thread's every reply showing a missing photo, or a pane drawn again,
// starts on the letter instead of asking (and blinking) once more each.

export const IMAGE_RETRY_DELAYS = [15_000, 60_000]

interface State { url: string | null; failed: boolean; tries: number }

// ponytail: kept for the page's life; a reload asks every address afresh.
const failedTries = new Map<string, number>()
const asking = new Map<string, Promise<boolean>>()

/// Whether the picture at `url` loads, asked once however many faces wait.
function probe(url: string): Promise<boolean> {
  if (typeof Image === 'undefined') return Promise.resolve(true)
  let answer = asking.get(url)
  if (!answer) {
    answer = new Promise<boolean>((resolve) => {
      const img = new Image()
      img.referrerPolicy = 'no-referrer'
      img.onload = () => resolve(true)
      img.onerror = () => resolve(false)
      img.src = url
    }).finally(() => asking.delete(url))
    asking.set(url, answer)
  }
  return answer
}

const fresh = (url: string | null): State =>
  ({ url, failed: url !== null && failedTries.has(url), tries: (url && failedTries.get(url)) || 0 })

export function useImageRetry(url: string | null | undefined, delays: number[] = IMAGE_RETRY_DELAYS) {
  const key = url || null
  const [state, setState] = useState<State>(() => fresh(key))
  // A different address starts afresh, in this same render.
  const current = state.url === key ? state : fresh(key)
  if (current !== state) setState(current)

  useEffect(() => {
    if (!current.failed || !key) return
    let live = true
    const retry = () => {
      void probe(key).then((ok) => {
        if (ok) failedTries.delete(key)
        else failedTries.set(key, current.tries + 1)
        if (live) setState((s) => (s.url === key && s.failed ? { ...s, failed: !ok, tries: s.tries + 1 } : s))
      })
    }
    const page = typeof window === 'undefined' ? null : window
    page?.addEventListener?.('online', retry)
    const delay = delays[current.tries]
    const timer = delay === undefined ? undefined : setTimeout(retry, delay)
    return () => { live = false; page?.removeEventListener?.('online', retry); if (timer !== undefined) clearTimeout(timer) }
  }, [key, current.failed, current.tries, delays])

  const onError = useCallback(() => {
    setState((s) => {
      if (s.url !== key) return s
      if (key && !failedTries.has(key)) failedTries.set(key, s.tries)
      return { ...s, failed: true }
    })
  }, [key])
  /// `attempt` is the img's React key: a picture that came back is a new
  /// element, drawn from what the retry just loaded.
  return { failed: current.failed, attempt: current.tries, onError }
}
