import React, { useRef } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { createMentionResolver } from '../utils/mentions'
import { useMentionHighlight } from './MentionMenu'

afterEach(() => { vi.unstubAllGlobals() })

it('realigns a mention highlight on resize without rendering the composer again', () => {
  const members = [{ ref: 'ref-1', name: 'Taylor', handle: 'taylor' }]
  const composer = { offsetTop: 8, offsetLeft: 0, offsetWidth: 320, clientWidth: 320,
    offsetHeight: 32, scrollTop: 0, className: 'slk-input has-mentions', offsetParent: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn() }
  const layer = { scrollTop: 0 }
  let resize: (() => void) | undefined
  const disconnect = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe() {}
    disconnect = disconnect
  })
  vi.stubGlobal('getComputedStyle', () => ({ borderLeftWidth: '0', borderRightWidth: '0', paddingRight: '4' }))
  let renders = 0
  function Composer() {
    renders += 1
    const box = useRef<HTMLTextAreaElement>(null)
    const highlight = useMentionHighlight(box, 'Ask @taylor', createMentionResolver(members))
    return <><textarea ref={box} className={composer.className} />{highlight.layer}</>
  }

  let tree!: ReactTestRenderer
  act(() => { tree = create(<Composer />, { createNodeMock: element => element.type === 'textarea' ? composer : layer }) })
  try {
    expect(tree.root.findByType('mark').children).toEqual(['@taylor'])
    const before = renders
    composer.offsetTop = 24
    composer.clientWidth = 312
    composer.scrollTop = 12
    act(() => resize?.())
    expect(tree.root.findByType('div').props.style).toMatchObject({ top: 24, paddingRight: 12 })
    expect(layer.scrollTop).toBe(12)
    expect(renders).toBe(before)
  } finally {
    act(() => tree.unmount())
  }
  expect(disconnect).toHaveBeenCalledTimes(1)
  expect(composer.removeEventListener).toHaveBeenCalledWith('scroll', composer.addEventListener.mock.calls[0][1])
})
