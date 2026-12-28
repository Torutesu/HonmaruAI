type SafariVideo = HTMLVideoElement & {
  webkitDisplayingFullscreen?: boolean
  webkitEnterFullscreen?: () => void
  webkitExitFullscreen?: () => void
}

// Only message attachment videos register here; Jam/call video stays independent.
const attachments = new Map<HTMLVideoElement, () => void>()
const fullscreen = (video: SafariVideo) => video.ownerDocument.fullscreenElement === video || !!video.webkitDisplayingFullscreen

// An explicit jump gives the destination a head start before scrolling through other clips.
export function prepareAttachmentVideo(message: HTMLElement): void {
  for (const video of message.querySelectorAll('video')) {
    const prepare = attachments.get(video)
    if (prepare) {
      prepare()
      return
    }
  }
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
  attachments.set(video, prepare)
  const pauseIfHidden = () => { if (visible === false && !fullscreen(video) && !video.paused) video.pause() }
  const play = () => {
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
    if (visible) prepare()
    else if (wasVisible && video.paused && video.readyState === 0 && video.hasAttribute('src')
      && !fullscreen(video) && !video.parentElement?.matches(':focus-within') && cancelPendingLoad?.()) {
      // A clip crossed during a fast scroll can try again on return.
      load = startLoading
    }
    pauseIfHidden()
  }, { threshold: [0, 0.0001] })
  observer?.observe(video)
  return () => {
    observer?.disconnect()
    video.removeEventListener('play', play)
    video.removeEventListener('webkitendfullscreen', pauseIfHidden)
    video.ownerDocument.removeEventListener('fullscreenchange', pauseIfHidden)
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
