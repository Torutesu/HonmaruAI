import React from 'react'
import { act, create, type ReactTestInstance } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import type { DecisionCard } from '../types/card'
import { Feed } from './Feed'

const card: DecisionCard = {
  id: 'card-1',
  recipientUserID: 'me',
  senderUserID: 'them',
  type: 'approval',
  title: 'Approve the launch',
  summary: '',
  context: '',
  status: 'pending',
  priority: 'medium',
  createdAt: '2026-12-18T00:00:00Z',
}

test.each([
  { target: 'input', deltaX: -120 },
  { target: 'article', deltaX: 120 },
])('sideways scrolling over the $target leaves the decision pending', ({ target, deltaX }) => {
  vi.useFakeTimers()
  const onDecide = vi.fn()
  let tree: ReturnType<typeof create> | undefined
  try {
    act(() => {
      tree = create(<Feed
        cards={[card]} userId="me" businesses={[]} layout="desk"
        ready active={false} focusCardId={null} answers={{}}
        onDecide={onDecide} onAsk={vi.fn()} onFlag={vi.fn()} onUndo={vi.fn()}
      />)
    })
    const source = tree!.root.findByType(target as React.ElementType)
    act(() => {
      // The wheel event bubbles from the place the person is scrolling.
      for (let node: ReactTestInstance | null = source; node; node = node.parent) {
        if (typeof node.type === 'string') node.props.onWheel?.({ deltaX, deltaY: 0 })
      }
    })
    act(() => { vi.runAllTimers() })
    expect(onDecide).not.toHaveBeenCalled()
  } finally {
    act(() => tree?.unmount())
    vi.useRealTimers()
  }
})
