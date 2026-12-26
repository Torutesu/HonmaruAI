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
