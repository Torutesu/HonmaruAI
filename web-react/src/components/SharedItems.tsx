import React, { useEffect, useState } from 'react'
import type { FileRef } from '../types/card'
import { useT } from '../utils/i18n'
import { safeHref } from '../utils/markdown'
import { MessageFiles } from './Attachments'

interface SharedItem {
  id: string
  parentId: string | null
  authorName: string | null
  at: string
  files: FileRef[]
  links: string[]
}

export function SharedItems({ base, orgId, view, headers, locale, onJump }: {
  base: string; orgId: string; view: string; headers: Record<string, string>; locale: string
  onJump: (id: string, parentId: string | null) => void
}) {
  const t = useT()
  const [items, setItems] = useState<SharedItem[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [request, setRequest] = useState<{ before?: string }>({})
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  useEffect(() => {
    const controller = new AbortController()
    const query = new URLSearchParams({ orgId, channel: view, shared: '1', limit: '24' })
    if (request.before) query.set('before', request.before)
    setStatus('loading')
    void fetch(`${base}/channels/details?${query}`, { headers, signal: controller.signal })
      .then(res => res.ok ? res.json() : null)
      .then(page => {
        if (controller.signal.aborted) return
        if (!Array.isArray(page?.items)) throw new Error()
        setItems(prev => request.before ? [...prev, ...page.items] : page.items)
        setNext(page.nextCursor)
        setStatus('ready')
      }).catch(() => {
        if (controller.signal.aborted) return
        setItems([])
        setNext(null)
        setStatus('error')
      })
    return () => controller.abort()
  }, [base, orgId, view, headers, request])

  useEffect(() => {
    const restart = () => {
      setItems([])
      setNext(null)
      setRequest({})
    }
    const changed = (event: Event) => {
      const message = (event as CustomEvent).detail
      if (message?.channel !== view || !(message.deleted || message.editedAt)) return
      if (status === 'loading' || items.some(item => item.id === message.id || item.parentId === message.id)) restart()
    }
    window.addEventListener('honmaru:channel-message', changed)
    window.addEventListener('honmaru:members-changed', restart)
    return () => {
      window.removeEventListener('honmaru:channel-message', changed)
      window.removeEventListener('honmaru:members-changed', restart)
    }
  }, [items, view, status])

  return (
    <section aria-label={t('Photos, files and links')}>
      <ul className="slk-details-list">
        {items.map(item => (
          <li className="slk-attachment" key={item.id}>
            <div className="slk-member-main">
              <span className="slk-member-title">
                {item.authorName || t('Your AI')} · {new Date(item.at).toLocaleDateString(locale)}
                {' · '}<button type="button" className="slk-link-button" onClick={() => onJump(item.id, item.parentId)}>{t('Go to the message')}</button>
              </span>
              <MessageFiles files={item.files} base={base} />
              {item.links.map(link => {
                const href = safeHref(link)
                return href && <a key={link} className="slk-member-name" href={href} target="_blank" rel="noopener noreferrer" title={link}>{link}</a>
              })}
            </div>
          </li>
        ))}
      </ul>
      {status === 'loading' && <p className="slk-empty" role="status">{t('Loading…')}</p>}
      {status === 'error' && <p className="cl-problem" role="alert">{t('Could not load shared items.')} <button type="button" className="slk-link-button" onClick={() => setRequest({})}>{t('Try again')}</button></p>}
      {/* The server reads a bounded stretch of history per request, so a long
          stretch with nothing shared returns no items and a cursor. Say so,
          rather than offering a lone "Load more" under an empty list. */}
      {status === 'ready' && next && !items.length && <p className="slk-empty">{t('Nothing shared in recent messages')}</p>}
      {status === 'ready' && (next
        ? <button type="button" className="cl-nudge" onClick={() => setRequest({ before: next })}>{items.length ? t('Load more') : t('Look further back')}</button>
        : !items.length && <p className="slk-empty">{t('Nothing shared yet')}</p>)}
    </section>
  )
}
