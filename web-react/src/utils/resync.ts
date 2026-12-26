/// Waking and reconnecting can ask for the same refresh. A confirmed join
/// has already spent some or all of the debounce waiting for the relay.
export function listenForRoomResync(target: EventTarget, refresh: () => void): () => void {
  const debounceMs = 300
  let timer: ReturnType<typeof setTimeout> | undefined
  let pendingIndependentRefresh = false
  const on = (event: Event) => {
    clearTimeout(timer)
    const detail = event.type === 'honmaru:resync' && event instanceof CustomEvent ? event.detail : undefined
    const waited = detail?.joinWaitMs
    const socketIsCurrent = typeof detail?.socketIsCurrent === 'function' ? detail.socketIsCurrent : undefined
    pendingIndependentRefresh ||= !socketIsCurrent
    const delay = Number.isFinite(waited) && waited >= 0 ? Math.max(0, debounceMs - waited) : debounceMs
    timer = setTimeout(() => {
      // A wake or membership change still needs its refresh if a retry drops.
      const shouldRefresh = pendingIndependentRefresh || socketIsCurrent?.()
      pendingIndependentRefresh = false
      if (shouldRefresh) refresh()
    }, delay)
  }
  target.addEventListener('honmaru:resync', on)
  target.addEventListener('honmaru:members-changed', on)
  return () => {
    target.removeEventListener('honmaru:resync', on)
    target.removeEventListener('honmaru:members-changed', on)
    clearTimeout(timer)
  }
}

/// Visible again after long enough hidden for the socket to have slept
/// through things: a closed lid, a locked phone, a tab left behind. A glance
/// at another tab is not. Timed from when it first went hidden.
export function wakeWatch(longMs = 60_000): (visible: boolean, now: number) => boolean {
  let hiddenAt: number | null = null
  return (visible, now) => {
    if (!visible) {
      if (hiddenAt === null) hiddenAt = now
      return false
    }
    const woke = hiddenAt !== null && now - hiddenAt > longMs
    hiddenAt = null
    return woke
  }
}
