type SafariVideo = HTMLVideoElement & {
  webkitDisplayingFullscreen?: boolean
  webkitEnterFullscreen?: () => void
  webkitExitFullscreen?: () => void
}

// Only message attachment videos register here; Jam/call video stays independent.
const attachments = new Map<HTMLVideoElement, (log?: HTMLElement | null) => void>()
let pendingJump: { video: HTMLVideoElement; cancel: () => void; dispose: () => void } | undefined
const fullscreen = (video: SafariVideo) => video.ownerDocument.fullscreenElement === video || !!video.webkitDisplayingFullscreen

// Smooth scrolling emits many scroll events. If it stops before the target
// intersects, release the speculative load even without a wheel or touch event.
function trackJump(video: HTMLVideoElement, cancel: () => void, log?: HTMLElement | null) {
  let timer: ReturnType<typeof setTimeout>
  const onScroll = () => {
    clearTimeout(timer)
    timer = setTimeout(() => cancelAttachmentVideoJump(log ?? undefined), 180)
  }
  const onKey = (event: KeyboardEvent) => {
    if (['Tab', 'PageDown', 'PageUp', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) {
      cancelAttachmentVideoJump(log ?? undefined)
    }
  }
  const dispose = () => {
    clearTimeout(timer)
    log?.removeEventListener('scroll', onScroll)
    log?.removeEventListener('keydown', onKey, true)
    pendingJump = undefined
  }
  pendingJump = { video, cancel, dispose }
  if (log) {
    log.addEventListener('scroll', onScroll, { passive: true })
    log.addEventListener('keydown', onKey, true)
    onScroll()
  }
}

// A jump to present or manual scroll supersedes only this log's destination.
export function cancelAttachmentVideoJump(log?: HTMLElement): void {
  if (!pendingJump || (log && !log.contains(pendingJump.video))) return
  const { cancel } = pendingJump
  pendingJump.dispose()
  cancel()
}

// An explicit jump gives the destination a head start before scrolling through other clips.
export function prepareAttachmentVideo(message: HTMLElement, log?: HTMLElement | null): void {
  const target = Array.from(message.querySelectorAll('video')).find(video => attachments.has(video))
  if (pendingJump?.video !== target) cancelAttachmentVideoJump()
  if (target) attachments.get(target)?.(log)
}

export function watchAttachmentVideo(
  video: HTMLVideoElement,
  startLoading?: () => void,
  cancelPendingLoad?: () => boolean,
): () => void {
  let visible: boolean | undefined
  let load = startLoading
  const prepare = () => {
    load?.()
    load = undefined
  }
  const clearJump = () => {
    if (pendingJump?.video === video) pendingJump.dispose()
  }
  const cancel = () => {
    if (video.paused && video.readyState === 0 && !fullscreen(video)
      && !video.parentElement?.matches(':focus-within') && cancelPendingLoad?.()) {
      load = startLoading
    }
  }
  attachments.set(video, log => {
    // A second jump can arrive before React commits src or the observer fires.
    if (visible !== true && load && cancelPendingLoad) trackJump(video, cancel, log)
    prepare()
  })
  const pauseIfHidden = () => { if (visible === false && !fullscreen(video) && !video.paused) video.pause() }
  const play = () => {
    clearJump()
    for (const other of attachments.keys()) if (other !== video && !other.paused) other.pause()
    pauseIfHidden()
  }
  video.addEventListener('play', play)
  video.addEventListener('webkitendfullscreen', pauseIfHidden)
  video.ownerDocument.addEventListener('fullscreenchange', pauseIfHidden)
  // The viewport root also clips against each ancestor scroll container.
  // A second threshold catches the first sliver after zero-area edge contact.
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
    const entry = entries[entries.length - 1]
    const wasVisible = visible === true
    visible = entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0
    if (visible) {
      clearJump()
      prepare()
    } else if (wasVisible && video.hasAttribute('src')) cancel()
    pauseIfHidden()
  }, { threshold: [0, 0.0001] })
  observer?.observe(video)
  return () => {
    observer?.disconnect()
    video.removeEventListener('play', play)
    video.removeEventListener('webkitendfullscreen', pauseIfHidden)
    video.ownerDocument.removeEventListener('fullscreenchange', pauseIfHidden)
    clearJump()
    attachments.delete(video)
    if (!video.paused) video.pause()
    // Detaching a video does not necessarily stop its network requests.
    if (video.isConnected === false && video.hasAttribute('src')) {
      video.removeAttribute('src')
      video.load()
    }
  }
}

export async function toggleVideoFullscreen(video: SafariVideo): Promise<void> {
  if (video.ownerDocument.fullscreenElement === video) await video.ownerDocument.exitFullscreen()
  else if (video.webkitDisplayingFullscreen) video.webkitExitFullscreen?.()
  else if (video.requestFullscreen) await video.requestFullscreen()
  else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen()
  else throw new Error('Fullscreen is unavailable')
}
