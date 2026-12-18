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
interface Failure { tries: number; at: number }
const failures = new Map<string, Failure>()
const asking = new Map<string, Promise<boolean>>()
/// Every face showing an address, told when it comes back: one face's
/// retry succeeding brings back every other face with that photo.
const waiting = new Map<string, Set<() => void>>()
/// A face drawn anew after the retries ran out asks once more, out of
/// sight, if the last ask is at least this old: a photo put back shows
/// again in a newly opened thread, without each remount asking.
export const IMAGE_RECHECK_AFTER = 60_000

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

const fresh = (url: string | null): State => {
  const failure = url ? failures.get(url) : undefined
  return { url, failed: Boolean(failure), tries: failure?.tries || 0 }
}

export function useImageRetry(url: string | null | undefined, delays: number[] = IMAGE_RETRY_DELAYS) {
  const key = url || null
  const [state, setState] = useState<State>(() => fresh(key))
  // A different address starts afresh, in this same render.
  const current = state.url === key ? state : fresh(key)
  if (current !== state) setState(current)

  useEffect(() => {
    if (!current.failed || !key) return
    const back = () => setState((s) => (s.url === key && s.failed ? { ...s, failed: false, tries: s.tries + 1 } : s))
    const faces = waiting.get(key) ?? new Set()
    waiting.set(key, faces.add(back))
    const retry = () => {
      void probe(key).then((ok) => {
        if (ok) {
          failures.delete(key)
          for (const face of [...(waiting.get(key) ?? [])]) face()
          return
        }
        failures.set(key, { tries: current.tries + 1, at: Date.now() })
        setState((s) => (s.url === key && s.failed && s.tries === current.tries ? { ...s, tries: s.tries + 1 } : s))
      })
    }
    const page = typeof window === 'undefined' ? null : window
    page?.addEventListener?.('online', retry)
    const last = failures.get(key)?.at ?? 0
    const delay = delays[current.tries] ?? (Date.now() - last >= IMAGE_RECHECK_AFTER ? 0 : undefined)
    const timer = delay === undefined ? undefined : setTimeout(retry, delay)
    return () => {
      faces.delete(back)
      if (!faces.size) waiting.delete(key)
      page?.removeEventListener?.('online', retry)
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [key, current.failed, current.tries, delays])

  const onError = useCallback(() => {
    setState((s) => {
      if (s.url !== key) return s
      if (key && !failures.has(key)) failures.set(key, { tries: s.tries, at: Date.now() })
      return { ...s, failed: true }
    })
  }, [key])
  /// `attempt` is the img's React key: a picture that came back is a new
  /// element, drawn from what the retry just loaded.
  return { failed: current.failed, attempt: current.tries, onError }
}
