import React, { useEffect, useMemo, useState } from 'react'
import { harnessApi, type App } from '../utils/harness'
import { APP_PIN_REFRESH_MS, subscribeAppPinRefresh } from '../utils/appPins'
import { hashForApp } from '../utils/route'
import { HarnessAppIcon } from './HarnessAppIcon'

type PinDisplay = Pick<App, 'id' | 'name' | 'icon'>

export function HarnessPinnedApps({ httpBase, orgId, sessionToken }: { httpBase: string; orgId: string; sessionToken: string }) {
  const api = useMemo(() => harnessApi(httpBase, orgId, sessionToken), [httpBase, orgId, sessionToken])
  const [display, setDisplay] = useState<{ api: typeof api; apps: PinDisplay[] } | null>(null)

  useEffect(() => {
    let active: { controller: AbortController; startedAt: number } | undefined
    setDisplay(null)
    const unsubscribe = subscribeAppPinRefresh(async pinsChanged => {
      const now = performance.now()
      if (active) {
        const stalled = now - active.startedAt >= APP_PIN_REFRESH_MS
        if (!pinsChanged && !stalled) return
        // A stalled refresh cannot confirm that the displayed pins are still readable.
        if (stalled) setDisplay(null)
        active.controller.abort()
      }
      const request = new AbortController()
      active = { controller: request, startedAt: now }
      try {
        const { pins, apps } = await api.appPins('rail', request.signal)
        if (request.signal.aborted) return
        let candidates = apps ?? []
        // Older Workers ignore the view and return only IDs.
        if (apps === undefined && pins.length) {
          setDisplay(null)
          candidates = (await api.apps(undefined, request.signal)).apps
        }
        if (request.signal.aborted) return
        const byId = new Map(candidates.map(app => [app.id, app]))
        const visible = pins.flatMap(id => {
          const app = byId.get(id)
          return app ? [{ id: app.id, name: app.name, icon: app.icon }] : []
        })
        setDisplay({ api, apps: visible })
      } catch {
        if (!request.signal.aborted) setDisplay(null)
      } finally {
        if (active?.controller === request) active = undefined
      }
    })
    return () => {
      unsubscribe()
      active?.controller.abort()
    }
  }, [api])

  const visible = display?.api === api ? display.apps : []
  if (!visible.length) return null
  return (
    <div className="hx-pinned-apps" role="group" aria-label="固定したアプリ">
      {visible.map(app => (
        <button key={app.id} className="hx-pinned-app" title={app.name} aria-label={`${app.name}を開く`}
          onClick={() => { location.hash = hashForApp(app.id, orgId) }}>
          <HarnessAppIcon icon={app.icon} size={17} />
        </button>
      ))}
    </div>
  )
}
