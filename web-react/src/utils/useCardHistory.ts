import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DecisionCard } from '../types/card'

interface HistoryPage {
  cards: DecisionCard[]
  next: string | null
}

interface Archive {
  cardsById: Record<string, DecisionCard>
  next: string | null | undefined
  status: 'idle' | 'loading' | 'error'
}

const empty: Archive = { cardsById: {}, next: undefined, status: 'idle' }

export function useCardHistory(httpBase: string, orgId: string, sessionToken: string) {
  const scope = useMemo(() => ({ httpBase, orgId, sessionToken }), [httpBase, orgId, sessionToken])
  const [archive, setArchive] = useState({ ...empty, scope })
  const request = useRef<AbortController | null>(null)
  const deleted = useRef(new Set<string>())
  const current = archive.scope === scope ? archive : empty

  const reset = useCallback(() => {
    request.current?.abort()
    request.current = null
    deleted.current.clear()
    setArchive({ ...empty, scope })
  }, [scope])

  useEffect(() => {
    reset()
    return () => { request.current?.abort() }
  }, [reset])

  const remove = useCallback((id: string) => {
    deleted.current.add(id)
    setArchive((previous) => {
      if (!Object.hasOwn(previous.cardsById, id)) return previous
      const cardsById = { ...previous.cardsById }
      delete cardsById[id]
      return { ...previous, cardsById }
    })
  }, [])

  const load = useCallback(async (liveCards: Record<string, DecisionCard>) => {
    if (request.current || current.next === null) return
    const controller = new AbortController()
    request.current = controller
    setArchive({ ...current, scope, status: 'loading' })
    try {
      const query = new URLSearchParams({ orgId, limit: '100' })
      let before: string | null | undefined = current.next
      let page: HistoryPage
      // The first pages can overlap the live snapshot. Keep looking until a
      // reader can see another row, or there is no history left.
      do {
        if (before) query.set('before', before)
        const response = await fetch(`${httpBase}/cards?${query}`, {
          signal: controller.signal,
          headers: { 'x-session-token': sessionToken },
        })
        if (!response.ok) throw new Error('Card history unavailable')
        page = await response.json()
        if (controller.signal.aborted) return
        before = page.next
      } while (before && page.cards.every((card) => Object.hasOwn(liveCards, card.id) || deleted.current.has(card.id)))
      setArchive((previous) => ({
        ...previous,
        status: 'idle',
        next: page.next,
        cardsById: {
          ...previous.cardsById,
          ...Object.fromEntries(page.cards.filter((card) => !deleted.current.has(card.id)).map((card) => [card.id, card])),
        },
      }))
    } catch {
      if (!controller.signal.aborted) setArchive((previous) => ({ ...previous, status: 'error' }))
    } finally {
      if (request.current === controller) request.current = null
    }
  }, [current, scope, httpBase, orgId, sessionToken])

  return { ...current, load, reset, remove }
}
