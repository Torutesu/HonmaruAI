import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, test, vi } from 'vitest'
import { FollowingLog } from './FollowingLog'
import { JumpToPresent } from './JumpToPresent'
import type { Said } from '../utils/chatScroll'

afterEach(() => { vi.unstubAllGlobals() })

test('a log that grows to fit everything drops "Jump to present" without a scroll', () => {
  // A window made taller shows the whole thread while scrollTop stays 0, so
  // the browser fires no scroll event; only the resize says so.
  let resized = () => {}
  vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { resized = cb } observe() {} disconnect() {} })
  const el = { scrollHeight: 1000, clientHeight: 300, scrollTop: 0, addEventListener() {}, removeEventListener() {}, scrollTo() {} }
  const said = (n: number): Said[] => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, createdAt: `2026-12-17T10:0${i}:00.000Z`, mine: false }))
  const log = (n: number) => <FollowingLog openKey="root" said={said(n)}>{null}</FollowingLog>
  let tree!: ReactTestRenderer
  act(() => { tree = create(log(1), { createNodeMock: () => el }) })

  el.scrollTop = 0
  act(() => tree.root.findByType('div').props.onScroll({ currentTarget: el }))
  act(() => tree.update(log(2)))
  expect(tree.root.findByType(JumpToPresent).props.count).toBe(1)

  el.clientHeight = 1000
  act(() => resized())
  expect(tree.root.findAllByType(JumpToPresent)).toHaveLength(0)
  act(() => tree.unmount())
})
