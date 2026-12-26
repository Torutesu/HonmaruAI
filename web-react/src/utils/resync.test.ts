import { afterEach, describe, it, expect, vi } from 'vitest'
import { listenForRoomResync, wakeWatch } from './resync'

describe('Room history refresh', () => {
  const accepted = (joinWaitMs: number) => new CustomEvent('honmaru:resync', { detail: { joinWaitMs } })

  afterEach(() => vi.useRealTimers())

  it('counts the join towards the debounce and combines a pending wake refresh', () => {
    vi.useFakeTimers()
    const target = new EventTarget()
    const read = vi.fn()
    const stop = listenForRoomResync(target, read)
    target.dispatchEvent(new Event('honmaru:resync'))
    vi.advanceTimersByTime(120)
    target.dispatchEvent(accepted(120))
    vi.advanceTimersByTime(179)
    expect(read).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(read).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(300)
    expect(read).toHaveBeenCalledTimes(1)
    stop()
  })

  it('reads immediately after a slow join and replaces any queued fallback', () => {
    vi.useFakeTimers()
    const target = new EventTarget()
    const read = vi.fn()
    const stop = listenForRoomResync(target, read)
    target.dispatchEvent(new Event('honmaru:resync'))
    vi.advanceTimersByTime(100)
    target.dispatchEvent(accepted(2100))
    vi.advanceTimersByTime(1)
    expect(read).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(300)
    expect(read).toHaveBeenCalledTimes(1)
    stop()
  })

  it.each([undefined, 120])('drops a queued Room read when its socket closes (join wait %s)', (joinWaitMs) => {
    vi.useFakeTimers()
    const target = new EventTarget()
    const read = vi.fn()
    const stop = listenForRoomResync(target, read)
    const socketIsCurrent = vi.fn(() => true)
    target.dispatchEvent(new CustomEvent('honmaru:resync', { detail: { joinWaitMs, socketIsCurrent } }))
    vi.advanceTimersByTime(100)
    socketIsCurrent.mockReturnValue(false)
    vi.advanceTimersByTime(300)
    expect(read).not.toHaveBeenCalled()
    stop()
  })

  it('keeps a pending wake refresh when the reconnect it joined closes', () => {
    vi.useFakeTimers()
    const target = new EventTarget()
    const read = vi.fn()
    const stop = listenForRoomResync(target, read)
    target.dispatchEvent(new Event('honmaru:resync'))
    target.dispatchEvent(new CustomEvent('honmaru:resync', { detail: { socketIsCurrent: () => false } }))
    vi.advanceTimersByTime(300)
    expect(read).toHaveBeenCalledTimes(1)
    stop()
  })

  it('keeps ordinary refreshes debounced and cancels pending work on cleanup', () => {
    vi.useFakeTimers()
    const target = new EventTarget()
    const read = vi.fn()
    const stop = listenForRoomResync(target, read)
    target.dispatchEvent(new Event('honmaru:members-changed'))
    vi.advanceTimersByTime(299)
    expect(read).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(read).toHaveBeenCalledTimes(1)
    target.dispatchEvent(accepted(120))
    stop()
    vi.advanceTimersByTime(300)
    expect(read).toHaveBeenCalledTimes(1)
  })
})

describe('back after a while away', () => {
  it('is a tab visible again after more than a minute hidden', () => {
    const woke = wakeWatch()
    expect(woke(false, 0)).toBe(false)
    expect(woke(true, 61_000)).toBe(true)
  })

  it('is not a glance at another tab', () => {
    const woke = wakeWatch()
    woke(false, 0)
    expect(woke(true, 20_000)).toBe(false)
  })

  it('times the absence from when it first went hidden', () => {
    const woke = wakeWatch()
    woke(false, 0)
    woke(false, 50_000)
    expect(woke(true, 70_000)).toBe(true)
  })

  it('is nothing when it was never hidden', () => {
    const woke = wakeWatch(1_000)
    expect(woke(true, 5_000)).toBe(false)
    woke(false, 6_000)
    expect(woke(true, 8_000)).toBe(true)
    expect(woke(true, 20_000)).toBe(false)
  })
})
