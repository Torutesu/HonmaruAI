import { useCallback, useEffect, useRef, useState } from 'react'
const EVENT = 'honmaru:app-pins'
export const APP_PIN_REFRESH_MS = 30000

export function subscribeAppPinRefresh(refresh: (pinsChanged: boolean) => void) {
  const whenVisible = () => {
    if (document.visibilityState !== 'hidden') refresh(false)
  }
  const onPinsChanged = () => {
    if (document.visibilityState !== 'hidden') refresh(true)
  }
  whenVisible()
  const timer = window.setInterval(whenVisible, APP_PIN_REFRESH_MS)
  window.addEventListener(EVENT, onPinsChanged)
  window.addEventListener('focus', whenVisible)
  document.addEventListener('visibilitychange', whenVisible)
  return () => {
    window.clearInterval(timer)
    window.removeEventListener(EVENT, onPinsChanged)
    window.removeEventListener('focus', whenVisible)
    document.removeEventListener('visibilitychange', whenVisible)
  }
}

export function readAppPins(orgId: string): string[] {
  try { const value = JSON.parse(localStorage.getItem(`hx.appPins:${orgId}`) || '[]'); return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && /^[\w-]{1,80}$/.test(id)).slice(0, 8) : [] } catch { return [] }
}
// Server state is scoped to the authenticated user and workspace, never a shared local cache.
export function useAppPins(orgId: string, api: Pick<import('./harness').HarnessApi, 'appPins' | 'setAppPin'>) {
  const emptyPins=useRef<string[]>([])
  const [pins, setPins] = useState<string[]>([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [loadedApi,setLoadedApi] = useState<typeof api | null>(null)
  const [loadedOrg,setLoadedOrg] = useState<string | null>(null)
  const generation = useRef(0)
  useEffect(() => {
    let live=true, sequence=0
    setPins([]); setPending(false); setLoaded(false); setLoadedApi(null); setLoadedOrg(null); setError(''); generation.current++
    const refresh=async () => {
      const request=++sequence
      try { const result=await api.appPins(); if(live && request===sequence) { setPins(result.pins);setLoadedApi(api);setLoadedOrg(orgId);setLoaded(true);setError('') } }
      catch { if(live && request===sequence) setError('固定状態を同期できません。接続を確認してください。') }
    }
    const unsubscribe = subscribeAppPinRefresh(refresh)
    return () => {live=false;generation.current++;unsubscribe()}
  },[orgId,api])
  const toggle=useCallback(async(id:string)=>{
    if(!loaded || loadedApi!==api || loadedOrg!==orgId || pending) throw new Error('固定状態を同期中です。しばらく待って再試行してください。')
    const active=generation.current
    setPending(true)
    try { const result=await api.setAppPin(id,!pins.includes(id)); if(active===generation.current) { setPins(result.pins);setLoadedApi(api);setError('');window.dispatchEvent(new Event(EVENT)) } }
    catch(e) { if(active===generation.current) setError('固定状態を保存できませんでした。');throw e }
    finally { if(active===generation.current) setPending(false) }
  },[api,pins,loaded,loadedApi,loadedOrg,orgId,pending])
  const current=loaded&&loadedApi===api&&loadedOrg===orgId
  return {pins:current?pins:emptyPins.current,toggle,pending:current&&pending,error,loaded:current}
}
