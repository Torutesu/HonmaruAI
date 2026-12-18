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

type WheelStep = { deltaX: number; deltaY?: number; target?: 'input' | 'h1'; pause?: number }

const rightSwipe = [{ deltaX: -100 }, { deltaX: -100 }]

test.each<{
  name: string
  steps: WheelStep[]
  action?: 'approve' | 'decline'
  scrollable?: boolean
}>([
  { name: 'long swipe right', steps: rightSwipe, action: 'approve' },
  { name: 'long swipe left', steps: [{ deltaX: 100 }, { deltaX: 100 }], action: 'decline' },
  { name: 'short swipe', steps: [{ deltaX: -60 }, { deltaX: -60 }] },
  { name: 'diagonal swipe', steps: [{ deltaX: -100, deltaY: 40 }, { deltaX: -100, deltaY: 40 }] },
  { name: 'horizontal tail after vertical scrolling', steps: [{ deltaX: 0, deltaY: 40 }, ...rightSwipe] },
  { name: 'two swipes separated by a pause', steps: [{ deltaX: -100 }, { deltaX: -100, pause: 200 }] },
  { name: 'scrolling in the question box', steps: [{ deltaX: -100, target: 'input' }, { deltaX: -100, target: 'input' }] },
  { name: 'swipe starting over text', steps: [{ deltaX: -20, target: 'h1' }, ...rightSwipe] },
  { name: 'swipe over a scrollable card', steps: rightSwipe, scrollable: true },
])('$name sends only a deliberate decision', ({ steps, action, scrollable }) => {
  vi.useFakeTimers()
  const onDecide = vi.fn()
  const surface = { scrollWidth: scrollable ? 400 : 300, clientWidth: 300, scrollHeight: 200, clientHeight: 200 }
  let tree: ReturnType<typeof create> | undefined
  try {
    act(() => {
      tree = create(<Feed
        cards={[card]} userId="me" businesses={[]} layout="desk"
        ready active={false} focusCardId={null} answers={{}}
        onDecide={onDecide} onAsk={vi.fn()} onFlag={vi.fn()} onUndo={vi.fn()}
      />, { createNodeMock: (node) => node.type === 'article' ? surface : null })
    })
    for (const { deltaX, deltaY = 0, target, pause = 16 } of steps) {
      const source = tree!.root.findByType(target ?? 'article')
      act(() => {
        vi.advanceTimersByTime(pause)
        const event = { target: target ? {} : surface, deltaX, deltaY, deltaMode: 0 }
        for (let node: ReactTestInstance | null = source; node; node = node.parent) {
          if (typeof node.type === 'string') node.props.onWheel?.(event)
        }
      })
    }
    act(() => { vi.runAllTimers() })
    expect(onDecide.mock.calls).toEqual(action ? [[card.id, action, undefined]] : [])
  } finally {
    act(() => tree?.unmount())
    vi.useRealTimers()
  }
})
