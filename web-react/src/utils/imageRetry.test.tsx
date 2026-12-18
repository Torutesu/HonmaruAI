import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Avatar } from '../components/Avatar'
import { WorkspaceMark } from '../components/WorkspaceSwitcher'
import { renderRich } from '../components/MessageParts'
import { Lightbox } from '../components/Attachments'
import { loadCustomEmoji } from './customEmoji'
import type { FileRef } from '../types/card'

vi.mock('../utils/i18n', () => ({ useT: () => (s: string) => s }))
vi.mock('react-dom', async (actual) => ({ ...(await actual<typeof import('react-dom')>()), createPortal: (node: React.ReactNode) => node }))

// Pictures that would not load (#824): what is drawn instead, and when the
// picture is tried again.

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
const imgs = (tree: ReactTestRenderer) => tree.root.findAllByType('img')
const fail = (tree: ReactTestRenderer) => act(() => imgs(tree)[0].props.onError())

describe('a face', () => {
  it('tries a new address after the last one failed', () => {
    let tree!: ReactTestRenderer
    act(() => { tree = create(<Avatar name="Alice" url="https://images.test/old.png" />) })
    fail(tree)
    expect(imgs(tree)).toHaveLength(0)
    expect(tree.root.findByType('span').props.className).toBe('avatar-initial')
    act(() => tree.update(<Avatar name="Alice" url="https://images.test/restored.png" />))
    expect(imgs(tree).map((i) => i.props.src)).toEqual(['https://images.test/restored.png'])
    act(() => tree.unmount())
  })

  // A stand-in for the browser's out-of-sight load: `loads` says whether
  // the picture comes this time.
  let loads = false
  class FakeImage { onload?: () => void; onerror?: () => void; referrerPolicy = ''; set src(_: string) { queueMicrotask(() => (loads ? this.onload : this.onerror)?.()) } }
  const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })

  it('tries the same address again later, twice, and when back online, never in a loop', async () => {
    vi.useFakeTimers()
    loads = false
    vi.stubGlobal('Image', FakeImage)
    const listeners = new Map<string, () => void>()
    vi.stubGlobal('window', { addEventListener: (type: string, fn: () => void) => listeners.set(type, fn), removeEventListener: (type: string) => listeners.delete(type) })
    let tree!: ReactTestRenderer
    act(() => { tree = create(<Avatar name="Alice" url="https://images.test/a.png" />) })
    fail(tree)
    act(() => { vi.advanceTimersByTime(15_000) })
    await settle()
    expect(imgs(tree)).toHaveLength(0)
    act(() => { vi.advanceTimersByTime(60_000) })
    await settle()
    expect(imgs(tree)).toHaveLength(0)
    act(() => { vi.advanceTimersByTime(10 * 60_000) })
    await settle()
    expect(imgs(tree)).toHaveLength(0)
    loads = true
    act(() => listeners.get('online')!())
    await settle()
    expect(imgs(tree)).toHaveLength(1)
    act(() => tree.unmount())
  })

  it('keeps the letter while it asks again, and swaps the photo in only once it has come', async () => {
    vi.useFakeTimers()
    loads = false
    vi.stubGlobal('Image', FakeImage)
    let tree!: ReactTestRenderer
    act(() => { tree = create(<Avatar name="Alice" url="https://images.test/b.png" />) })
    fail(tree)
    act(() => { vi.advanceTimersByTime(15_000) })
    expect(imgs(tree)).toHaveLength(0)
    await settle()
    expect(imgs(tree)).toHaveLength(0)
    loads = true
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(imgs(tree)).toHaveLength(0)
    await settle()
    expect(imgs(tree).map((i) => i.props.src)).toEqual(['https://images.test/b.png'])
    act(() => tree.unmount())
  })

  it('brings back every face with the photo when one face finds it again', async () => {
    vi.useFakeTimers()
    loads = false
    vi.stubGlobal('Image', FakeImage)
    let first!: ReactTestRenderer
    act(() => { first = create(<Avatar name="Cy" url="https://images.test/c.png" />) })
    fail(first)
    for (const wait of [15_000, 60_000]) { act(() => { vi.advanceTimersByTime(wait) }); await settle() }
    expect(imgs(first)).toHaveLength(0)
    loads = true
    act(() => { vi.advanceTimersByTime(60_000) })
    let second!: ReactTestRenderer
    act(() => { second = create(<Avatar name="Cy" url="https://images.test/c.png" />) })
    act(() => { vi.advanceTimersByTime(0) })
    await settle()
    expect(imgs(second)).toHaveLength(1)
    expect(imgs(first)).toHaveLength(1)
    act(() => { first.unmount(); second.unmount() })
  })

  it('asks again for a newly drawn face only once the last ask is a minute old', async () => {
    vi.useFakeTimers()
    loads = false
    const asked: string[] = []
    vi.stubGlobal('Image', class extends FakeImage { set src(url: string) { asked.push(url); super.src = url } })
    let first!: ReactTestRenderer
    act(() => { first = create(<Avatar name="Di" url="https://images.test/d.png" />) })
    fail(first)
    for (const wait of [15_000, 60_000]) { act(() => { vi.advanceTimersByTime(wait) }); await settle() }
    expect(asked).toHaveLength(2)
    let soon!: ReactTestRenderer
    act(() => { soon = create(<Avatar name="Di" url="https://images.test/d.png" />) })
    await settle()
    expect(asked).toHaveLength(2)
    act(() => { vi.advanceTimersByTime(60_000) })
    let later!: ReactTestRenderer
    act(() => { later = create(<Avatar name="Di" url="https://images.test/d.png" />) })
    act(() => { vi.advanceTimersByTime(0) })
    await settle()
    expect(asked).toHaveLength(3)
    expect(imgs(later)).toHaveLength(0)
    act(() => { first.unmount(); soon.unmount(); later.unmount() })
  })

  it('draws every other face with a photo that would not load as the letter at once', () => {
    let first!: ReactTestRenderer
    act(() => { first = create(<Avatar name="Bob" url="https://images.test/gone.png" />) })
    fail(first)
    let second!: ReactTestRenderer
    act(() => { second = create(<Avatar name="Bob" url="https://images.test/gone.png" />) })
    expect(imgs(second)).toHaveLength(0)
    expect(second.root.findByType('span').props.className).toBe('avatar-initial')
    act(() => { first.unmount(); second.unmount() })
  })
})

describe('a workspace logo', () => {
  it('shows the letter when it will not load, and a new logo when one is set', () => {
    let tree!: ReactTestRenderer
    const at = (icon: string) => <WorkspaceMark workspace={{ id: 'a', name: 'Alpha', role: 'member', icon }} label="Alpha" />
    act(() => { tree = create(at('https://images.test/missing.png')) })
    fail(tree)
    expect(imgs(tree)).toHaveLength(0)
    expect(tree.root.findByType('span').children).toEqual(['A'])
    act(() => tree.update(at('https://images.test/new.png')))
    expect(imgs(tree).map((i) => i.props.src)).toEqual(['https://images.test/new.png'])
    act(() => tree.unmount())
  })
})

describe('an emoji in a message', () => {
  it('recovers as a reaction does: still missing once the list is read again, it is drawn as its name', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ emoji: [{ name: 'party', url: 'https://images.test/missing.svg', by: null, createdAt: '' }] }))))
    await loadCustomEmoji('https://images.test', 'token', 'audit-824')
    const Body = () => <>{renderRich(':party: time', () => 'm')}</>
    let tree!: ReactTestRenderer
    act(() => { tree = create(<Body />) })
    expect(imgs(tree)).toHaveLength(1)
    await act(async () => { await imgs(tree)[0].props.onError() })
    act(() => tree.update(<Body />))
    expect(imgs(tree)).toHaveLength(0)
    expect(JSON.stringify(tree.toJSON())).toContain(':party:')
    act(() => tree.unmount())
  })
})

describe('a picture opened full size', () => {
  const photo: FileRef = { id: 'f_000000000000000000000001', name: 'photo.png', type: 'image/png', size: 10, url: '/files/f1' }
  it('asks for a new address when it will not open, says so meanwhile, and can be tried again', () => {
    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    const stale = vi.fn()
    let tree!: ReactTestRenderer
    act(() => { tree = create(<Lightbox files={[photo]} at={0} src={() => 'https://api.test/files/f1'} onStale={stale} onMove={vi.fn()} onClose={vi.fn()} />) })
    fail(tree)
    expect(stale).toHaveBeenCalledWith(photo)
    expect(imgs(tree)).toHaveLength(0)
    expect(tree.root.findByProps({ role: 'status' })).toBeTruthy()
    act(() => tree.root.findByProps({ className: 'btn' }).props.onClick())
    expect(stale).toHaveBeenCalledTimes(2)
    expect(imgs(tree)).toHaveLength(1)
    act(() => tree.unmount())
  })

  it('shows the renewed address as soon as it comes', () => {
    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    let address = 'https://api.test/files/f1?e=1'
    const view = () => <Lightbox files={[photo]} at={0} src={() => address} onStale={vi.fn()} onMove={vi.fn()} onClose={vi.fn()} />
    let tree!: ReactTestRenderer
    act(() => { tree = create(view()) })
    fail(tree)
    expect(imgs(tree)).toHaveLength(0)
    address = 'https://api.test/files/f1?e=2'
    act(() => tree.update(view()))
    expect(imgs(tree).map((i) => i.props.src)).toEqual([address])
    act(() => tree.unmount())
  })
})
