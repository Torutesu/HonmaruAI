import { useEffect, useRef } from 'react'
import type { ChannelMessage } from '../types/card'

export type InboxMessage = ChannelMessage & { inboxScoped?: boolean }
type InboxThreadChange = { orgId: string; channel: string; parentId: string }
type InboxApi = { httpBase: string; orgId: string; sessionToken: string }
interface Updates<T> {
  api: InboxApi
  fullReads: Set<Promise<unknown>>
  myRef: () => string | undefined
  knowsReply: (message: InboxMessage) => boolean
  prepareUpdate: (parentId: string) => (result: T) => void
  loadActivity: () => unknown
  loadThreads: () => unknown
}

export function trackInboxRead<T>(reads: Set<Promise<unknown>>, load: Promise<T>): Promise<T> {
  reads.add(load)
  return load.finally(() => reads.delete(load))
}

export function mergeInboxRows<T>(
  previous: T[] | null, updates: T[], belongsToThread: (item: T) => boolean, at: (item: T) => string, limit: number,
): T[] {
  return [...(previous || []).filter(item => !belongsToThread(item)), ...updates]
    .sort((a, b) => at(b).localeCompare(at(a))).slice(0, limit)
}

export function useReplyInboxUpdates<T>(updates: Updates<T>) {
  const current = useRef(updates)
  current.current = updates
  const { api: { httpBase, orgId, sessionToken } } = updates
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let reloadThreads = false
    const controller = new AbortController()
    const queued = new Map<string, ReturnType<typeof setTimeout>>()
    const versions = new Map<string, object>()
    const schedule = ({ channel, parentId }: InboxThreadChange) => {
      const previous = queued.get(parentId)
      if (previous) return
      const version = {}
      versions.set(parentId, version)
      queued.set(parentId, setTimeout(async () => {
        queued.delete(parentId)
        const fullReads = [...current.current.fullReads]
        const update = current.current.prepareUpdate(parentId)
        try {
          const query = new URLSearchParams({ orgId, channel, parentId })
          const response = await fetch(`${httpBase}/channels/inbox-thread?${query}`, {
            headers: { 'x-session-token': sessionToken }, signal: controller.signal,
          })
          if (!response.ok) return
          const result: T = await response.json()
          // An older full read may still be filling in the other threads.
          await Promise.allSettled(fullReads)
          if (!controller.signal.aborted && versions.get(parentId) === version) update(result)
        } catch { /* the next open or reconnect refreshes the inbox */ }
        finally { if (versions.get(parentId) === version) versions.delete(parentId) }
      }, 400))
    }
    const inboxChanged = (e: Event) => {
      const change = (e as CustomEvent<InboxThreadChange>).detail
      if (change?.orgId === orgId && change.channel && change.parentId) schedule(change)
    }
    const on = (e: Event) => {
      const m = (e as CustomEvent<InboxMessage>).detail
      if (!m) return
      if (m.inboxScoped) {
        // A removed mention may lose its server update before the first
        // snapshot arrives, so invalidate that snapshot even if it isn't shown.
        if (m.parentId && (m.deleted || m.editedAt)
          && (versions.has(m.parentId) || current.current.knowsReply(m))) {
          schedule({ orgId, channel: m.channel, parentId: m.parentId })
        }
        return
      }
      const toMe = Boolean(m.replyTo?.authorRef && m.replyTo.authorRef === current.current.myRef())
      if (m.deleted) { void current.current.loadThreads(); return }
      if (m.mine || (!m.parentId && !toMe && !/[@＠]/.test(m.body || ''))) return
      reloadThreads ||= Boolean(m.parentId)
      clearTimeout(timer)
      timer = setTimeout(() => {
        void current.current.loadActivity()
        if (reloadThreads) void current.current.loadThreads()
        reloadThreads = false
      }, 800)
    }
    window.addEventListener('honmaru:channel-message', on)
    window.addEventListener('honmaru:channel-inbox-changed', inboxChanged)
    return () => {
      controller.abort()
      window.removeEventListener('honmaru:channel-message', on)
      window.removeEventListener('honmaru:channel-inbox-changed', inboxChanged)
      clearTimeout(timer)
      for (const timeout of queued.values()) clearTimeout(timeout)
    }
  }, [httpBase, orgId, sessionToken])
}
