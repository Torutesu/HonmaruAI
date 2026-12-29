import { afterEach, describe, expect, it, vi } from 'vitest'
import { cancelAttachmentVideoJump, prepareAttachmentVideo, watchAttachmentVideo, toggleVideoFullscreen } from './attachmentVideo'

class Video extends EventTarget {
  ownerDocument = Object.assign(new EventTarget(), { fullscreenElement: null as Video | null, exitFullscreen: vi.fn(async () => {}) })
  isConnected = true
  hasAttribute = vi.fn((name: string) => name === 'src')
  removeAttribute = vi.fn()
  load = vi.fn()
  paused = false
  currentTime = 12
  pause = vi.fn(() => { this.paused = true })
  requestFullscreen = vi.fn(async () => {})
  webkitDisplayingFullscreen = false
  webkitEnterFullscreen = vi.fn()
  webkitExitFullscreen = vi.fn()
}
const asVideo = (video: Video) => video as unknown as HTMLVideoElement
const observers: { callback: IntersectionObserverCallback; disconnect: ReturnType<typeof vi.fn> }[] = []
function visibility(index: number, visible: boolean, touching = false) {
  observers[index].callback([{ isIntersecting: visible || touching, intersectionRect: { width: visible ? 100 : 0, height: visible ? 100 : 0 } } as IntersectionObserverEntry], {} as IntersectionObserver)
}
afterEach(() => { vi.unstubAllGlobals(); observers.length = 0 })

describe('attachment video playback', () => {
  function setup() {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { observers.push({ callback, disconnect: this.disconnect }) }
      observe = vi.fn()
      disconnect = vi.fn()
    })
  }
  it('starts only the first attachment in a jump destination before it becomes visible', () => {
    setup()
    const nearby = vi.fn(), first = vi.fn(), second = vi.fn()
    const initial = new Video(), destination = new Video(), other = new Video()
    const stop = [watchAttachmentVideo(asVideo(initial), nearby), watchAttachmentVideo(asVideo(destination), first),
      watchAttachmentVideo(asVideo(other), second)]
    const message = { querySelectorAll: () => [asVideo(destination), asVideo(other)] } as unknown as HTMLElement
    try {
      visibility(1, false)
      prepareAttachmentVideo(message)
      expect(first).toHaveBeenCalledOnce()
      expect(nearby).not.toHaveBeenCalled()
      expect(second).not.toHaveBeenCalled()
      visibility(1, true)
      prepareAttachmentVideo(message)
      expect(first).toHaveBeenCalledOnce()
      expect(second).not.toHaveBeenCalled()
    } finally {
      stop.forEach(unwatch => unwatch())
    }
  })
  it.each(['pending', 'batched', 'playing', 'focused', 'metadata', 'fullscreen'])('supersedes a never-visible jump safely (%s)', mode => {
    setup()
    const video = Object.assign(new Video(), {
      paused: mode !== 'playing', readyState: mode === 'metadata' ? 1 : 0,
      parentElement: { matches: () => mode === 'focused' },
      webkitDisplayingFullscreen: mode === 'fullscreen',
    })
    if (mode === 'batched') video.hasAttribute.mockReturnValue(false)
    const start = vi.fn(), cancel = vi.fn(() => true)
    const stop = watchAttachmentVideo(asVideo(video), start, cancel)
    const jump = (...targets: Video[]) => prepareAttachmentVideo({ querySelectorAll: () => targets } as unknown as HTMLElement)
    try {
      if (!['batched', 'playing'].includes(mode)) visibility(0, false)
      jump(video)
      jump(video)
      expect(cancel).not.toHaveBeenCalled()
      jump()
      const abandoned = mode === 'pending' || mode === 'batched'
      expect(cancel).toHaveBeenCalledTimes(abandoned ? 1 : 0)
      visibility(0, true)
      expect(start).toHaveBeenCalledTimes(abandoned ? 2 : 1)
      jump()
      expect(cancel).toHaveBeenCalledTimes(abandoned ? 1 : 0)
    } finally { stop() }
  })
  it('abandons an unseen quote when its own log jumps to present, then reloads on return', () => {
    setup()
    const video = Object.assign(new Video(), { paused: true, readyState: 0 })
    const start = vi.fn(), cancel = vi.fn(() => true)
    const stop = watchAttachmentVideo(asVideo(video), start, cancel)
    const log = { contains: (node: unknown) => node === video } as unknown as HTMLElement
    try {
      visibility(0, false)
      prepareAttachmentVideo({ querySelectorAll: () => [video] } as unknown as HTMLElement)
      cancelAttachmentVideoJump({ contains: () => false } as unknown as HTMLElement)
      expect(cancel).not.toHaveBeenCalled()
      cancelAttachmentVideoJump(log)
      cancelAttachmentVideoJump(log)
      expect(cancel).toHaveBeenCalledOnce()
      visibility(0, true)
      expect(start).toHaveBeenCalledTimes(2)
    } finally { stop() }
  })
  it.each(['End', 'PageDown', 'Tab', 'stopped', 'arrived', 'manual', 'unmounted'])(
    'releases speculative loading only for interrupted jumps (%s)', mode => {
      setup()
      vi.useFakeTimers()
      const video = Object.assign(new Video(), { paused: true, readyState: 0 })
      const log = Object.assign(new EventTarget(), { contains: (node: unknown) => node === video })
      const start = vi.fn(), cancel = vi.fn(() => true)
      const stop = watchAttachmentVideo(asVideo(video), start, cancel)
      try {
        visibility(0, false)
        prepareAttachmentVideo({ querySelectorAll: () => [video] } as unknown as HTMLElement, log as unknown as HTMLElement)
        for (let i = 0; i < 8; i++) {
          log.dispatchEvent(new Event('scroll'))
          vi.advanceTimersByTime(50)
        }
        expect(cancel).not.toHaveBeenCalled()
        if (mode === 'arrived') visibility(0, true)
        else if (mode === 'manual') {
          video.paused = false
          video.dispatchEvent(new Event('play'))
        } else if (mode === 'unmounted') stop()
        else if (mode !== 'stopped') {
          log.dispatchEvent(Object.assign(new Event('keydown'), { key: mode }))
          expect(cancel).toHaveBeenCalledOnce()
        }
        vi.advanceTimersByTime(500)
        expect(cancel).toHaveBeenCalledTimes(['arrived', 'manual', 'unmounted'].includes(mode) ? 0 : 1)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        if (mode !== 'unmounted') stop()
        vi.useRealTimers()
      }
    })
  it('pauses only other registered attachments across panes, preserving their position', () => {
    setup()
    const main = new Video(), thread = new Video(), jam = new Video()
    const cleanup = [watchAttachmentVideo(asVideo(main)), watchAttachmentVideo(asVideo(thread))]
    thread.dispatchEvent(new Event('play'))
    expect(main.pause).toHaveBeenCalledOnce()
    expect(main.currentTime).toBe(12)
    expect(thread.pause).not.toHaveBeenCalled()
    expect(jam.pause).not.toHaveBeenCalled()
    cleanup.forEach(stop => stop())
  })
  it('pauses when fully clipped, including a zero-area intersection, and never restarts on return', () => {
    setup()
    const video = new Video(), stop = watchAttachmentVideo(asVideo(video))
    visibility(0, true)
    expect(video.pause).not.toHaveBeenCalled()
    visibility(0, false, true)
    expect(video.pause).toHaveBeenCalledOnce()
    visibility(0, true)
    expect(video.pause).toHaveBeenCalledOnce()
    expect(video.currentTime).toBe(12)
    stop()
    expect(observers[0].disconnect).toHaveBeenCalledOnce()
  })
  it.each(['standard', 'safari'])('keeps %s fullscreen playing while clipped and pauses after exit', mode => {
    setup()
    const video = new Video(), stop = watchAttachmentVideo(asVideo(video))
    if (mode === 'standard') video.ownerDocument.fullscreenElement = video
    else video.webkitDisplayingFullscreen = true
    visibility(0, false)
    expect(video.pause).not.toHaveBeenCalled()
    video.ownerDocument.fullscreenElement = null
    video.webkitDisplayingFullscreen = false
    if (mode === 'standard') video.ownerDocument.dispatchEvent(new Event('fullscreenchange'))
    else video.dispatchEvent(new Event('webkitendfullscreen'))
    expect(video.pause).toHaveBeenCalledOnce()
    stop()
  })
  it('coordinates playback even without IntersectionObserver and unregisters replaced players', () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const old = new Video(), current = new Video()
    const stopOld = watchAttachmentVideo(asVideo(old))
    stopOld()
    old.pause.mockClear()
    const stopCurrent = watchAttachmentVideo(asVideo(current))
    current.dispatchEvent(new Event('play'))
    expect(old.pause).not.toHaveBeenCalled()
    stopCurrent()
  })
  it('aborts a detached player on cleanup while preserving a connected player', () => {
    const detached = new Video(), connected = new Video()
    const stopDetached = watchAttachmentVideo(asVideo(detached))
    const stopConnected = watchAttachmentVideo(asVideo(connected))
    detached.isConnected = false
    stopDetached()
    stopConnected()
    expect(detached.removeAttribute).toHaveBeenCalledWith('src')
    expect(detached.load).toHaveBeenCalledOnce()
    expect(connected.removeAttribute).not.toHaveBeenCalled()
    expect(connected.load).not.toHaveBeenCalled()
  })
})

describe('attachment fullscreen', () => {
  it('uses the standard video API, and exits fullscreen', async () => {
    const video = new Video()
    await toggleVideoFullscreen(asVideo(video))
    expect(video.requestFullscreen).toHaveBeenCalledOnce()
    video.ownerDocument.fullscreenElement = video
    await toggleVideoFullscreen(asVideo(video))
    expect(video.ownerDocument.exitFullscreen).toHaveBeenCalledOnce()
  })
  it('uses native Safari video fullscreen when the standard API is unavailable', async () => {
    const video = new Video()
    Object.assign(video, { requestFullscreen: undefined })
    await toggleVideoFullscreen(asVideo(video))
    expect(video.webkitEnterFullscreen).toHaveBeenCalledOnce()
    video.webkitDisplayingFullscreen = true
    await toggleVideoFullscreen(asVideo(video))
    expect(video.webkitExitFullscreen).toHaveBeenCalledOnce()
  })
  it('propagates rejected requests so the control can explain failure', async () => {
    const video = new Video()
    video.requestFullscreen.mockRejectedValue(new Error('denied'))
    await expect(toggleVideoFullscreen(asVideo(video))).rejects.toThrow('denied')
  })
})
