import React, { lazy, Suspense, useState, useEffect, useCallback, useRef } from 'react'
import { ReauthDialog } from './components/ReauthDialog'
import { DlpDialog } from './components/DlpDialog'
import { ExternalGuestApp } from './components/ExternalGuestApp'
import { Welcome } from './screens/Welcome'
import { SignIn } from './screens/SignIn'
import { Otp } from './screens/Otp'
import { Onboarding } from './screens/Onboarding'
import { PickRepository } from './screens/PickRepository'
import { githubWebConfig, beginGitHubSignIn, readCallback, finishGitHubSignIn } from './utils/githubAuth'
import type { GitHubWebConfig } from './utils/githubAuth'
import { clearCardCache, accountOwner, claimAccountData, adoptAccountData, releaseAccountData } from './utils/cardCache'
import { resetEmojiAccount } from './utils/emojiSearch'
import { parseRoute } from './utils/route'
import { onboardingKey, needsOnboarding, completeOnboarding } from './utils/onboardingProgress'
import { t, adoptAccountLocale } from './utils/i18n'
import type { InvitePeek } from './screens/SignIn'
import { disableWebPush, sessionIsCurrent } from './utils/push'
import { boundSsoStart, discardSsoStart, takeSsoVerifierForCurrentSession } from './utils/ssoBinding'
import { authStorageSnapshot, saveWorkspaceSwitch, sessionFence } from './utils/sessionFence'
import { forgetOwnOutbox } from './utils/pendingSend'
import { bindSidebarSession, hasPendingSidebarQueues, clearSidebarSessionQueues, clearSidebarWorkspaceQueues, clearSidebarIfTokenChanged } from './utils/sidebarSync'
import { getLocale } from './utils/locale'
import './theme.css'
import './App.css'
import {SharedThread} from './screens/SharedThread'
import { pendingMcpRequest, clearMcpRequest } from './utils/mcpConsentRequest'
import { McpConsent } from './components/McpConsent'
import { JoinInviteDialog } from './components/JoinInviteDialog'
import { ExternalInviteDialog } from './components/ExternalInviteDialog'
import {PublicSkillShare} from './screens/PublicSkillShare'
import {ExternalGuestThread} from './screens/ExternalGuestThread'
import {ExternalSharedFile} from './screens/ExternalSharedFile'
import {externalThreadAccessFromInvite,externalThreadHash} from './utils/externalThreadInvite'
import {rememberExternalThreadAuthReturn,takeExternalThreadAuthReturn} from './utils/externalThreadAuthReturn'
import {PublicAppShare} from './screens/PublicAppShare'
import {connectionFailed,connectionRecovered} from './utils/connectionFailures'
import { recoverMissingAppChunk } from './utils/chunkRecovery'

// A cached shell can outlive its Dashboard files. Handle import failures
// here so AccountApp stays mounted and can revalidate on reconnect.
const Dashboard = lazy<typeof import('./components/Dashboard').Dashboard>(() => import('./components/Dashboard').then(
  ({ Dashboard }) => {
    if (import.meta.env.PROD && navigator.serviceWorker) {
      void navigator.serviceWorker.ready.then(registration => {
        registration.active?.postMessage({ type: 'workspace-loaded' })
      }).catch(() => { /* Offline storage is optional. */ })
    }
    return { default: Dashboard }
  },
  (error: unknown) => ({ default: () => <DashboardUnavailable error={error} /> }),
))

function DashboardUnavailable({ error }: { error: unknown }) {
  useEffect(() => {
    try {
      recoverMissingAppChunk(error, {
        origin: window.location.origin, online: navigator.onLine,
        storage: window.sessionStorage, reload: () => window.location.reload(),
      })
    } catch { /* Manual reload still works when storage is blocked. */ }
  }, [error])
  return (
    <div className="screen">
      <div className="screen-body boot-body">
        <p role="status">{t('Check your connection and reload the workspace.')}</p>
        <button className="btn btn-primary" onClick={() => window.location.reload()}>{t('Reload')}</button>
      </div>
    </div>
  )
}

function DashboardLoading() {
  const [showReload, setShowReload] = useState(false)
  useEffect(() => {
    // Match the startup panel's grace period without interrupting a slow load.
    const timer = setTimeout(() => setShowReload(true), 12_000)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div className="screen">
      <div className="screen-body boot-body">
        <p role="status">{t('Loading…')}</p>
        {showReload && <button className="btn btn-primary" onClick={() => window.location.reload()}>{t('Reload')}</button>}
      </div>
    </div>
  )
}

// The web client talks to the backend over HTTP for auth and WebSocket for the
// feed. We store one base host and derive both.
const DEFAULT_HOST = import.meta.env.VITE_API_HOST || 'localhost:8787'

// Derive the scheme from the page's own, so one build works in dev over http
// and in production over https. Hardcoding http:// meant a deployed client
// could not reach an https backend at all, and would have put the sign-in
// email and password on the wire in cleartext if pointed at one.
const secure = typeof location !== 'undefined' && location.protocol === 'https:'

function httpBase(host: string) {
  return `${secure ? 'https' : 'http'}://${host}`
}
function wsBase(host: string) {
  return `${secure ? 'wss' : 'ws'}://${host}`
}

// Where someone is in getting into the product. `app` is the only stage with a
// session behind it; everything before it is the way in.
type Stage = 'welcome' | 'auth' | 'otp' | 'onboarding' | 'repo' | 'app'
type AccountScope = { server: string; token: string; user: string | null; org: string }

function App() {
  const [hash,setHash]=useState(()=>location.hash)
  const [sidebarSessionWarning,setSidebarSessionWarning]=useState(false)
  useEffect(()=>{const change=()=>setHash(location.hash);window.addEventListener('hashchange',change);window.addEventListener('honmaru:session-ready',change);return()=>{window.removeEventListener('hashchange',change);window.removeEventListener('honmaru:session-ready',change)}},[])
  // Public pages can temporarily unmount AccountApp. Keep the session
  // boundary active there too so another tab's logout drops retained queues.
  useEffect(()=>{
    const onStorage=(event:StorageEvent)=>{
      if(event.key!=='sessionToken'&&event.key!==null)return
      let token='';try{token=localStorage.getItem('sessionToken')||''}catch{/* no session */}
      if(clearSidebarIfTokenChanged(token))setSidebarSessionWarning(true)
    }
    window.addEventListener('storage',onStorage)
    return()=>window.removeEventListener('storage',onStorage)
  },[])
  useEffect(()=>{
    const beforeUnload=(event:BeforeUnloadEvent)=>{
      if(!hasPendingSidebarQueues())return
      event.preventDefault();event.returnValue=''
    }
    window.addEventListener('beforeunload',beforeUnload)
    return()=>window.removeEventListener('beforeunload',beforeUnload)
  },[])
  const warning=sidebarSessionWarning&&<div className="toasts"><div className="toast error" role="alert" onClick={()=>setSidebarSessionWarning(false)}>{getLocale()==='ja'?'セッションが変わったため未完了のサイドバー変更を破棄しました。進行中の保存は既に反映された可能性があります。':'The session changed and pending sidebar edits were discarded. A request already in progress may have saved.'}</div></div>
  if(hash.startsWith('#/external-file/')){const pieces=hash.slice('#/external-file/'.length).split('/');try{if(pieces.length===2)return <>{warning}<ExternalSharedFile key={hash} httpBase={httpBase(DEFAULT_HOST)} orgId={decodeURIComponent(pieces[0])} fileId={decodeURIComponent(pieces[1])}/></>}catch{return <>{warning}<p role="alert">Invalid file link.</p></>}}
  if(hash.startsWith('#/shared/'))return <>{warning}<SharedThread key={hash} httpBase={httpBase(DEFAULT_HOST)} token={hash.slice('#/shared/'.length)}/></>
  const skillShare=hash.match(/^#\/skill-share\/(skl_[a-f0-9]{64})$/)
  if(skillShare)return <>{warning}<PublicSkillShare key={hash} httpBase={httpBase(DEFAULT_HOST)} token={skillShare[1]}/></>
  const guestThread=hash.match(/^#\/external-thread\/([^/]+)\/([^/]+)$/)
  let guestSession=''
  try { guestSession=localStorage.getItem('sessionToken')||'' } catch { /* private mode */ }
  if(guestThread&&guestSession)return <>{warning}<ExternalGuestThread key={hash} httpBase={httpBase(localStorage.getItem('host')||DEFAULT_HOST)} orgId={decodeURIComponent(guestThread[1])} rootId={decodeURIComponent(guestThread[2])} sessionToken={guestSession}/></>
  const guestApp=hash.match(/^#\/external-app\/([^/]+)\/([^/]+)$/)
  if(guestApp&&guestSession)return <>{warning}<ExternalGuestApp key={hash} httpBase={httpBase(localStorage.getItem('host')||DEFAULT_HOST)} orgId={decodeURIComponent(guestApp[1])} appId={decodeURIComponent(guestApp[2])} sessionToken={guestSession}/></>
  const appShare=hash.startsWith('#/app-share/') ? hash.slice('#/app-share/'.length).match(/^(app_[a-f0-9]{64})$/) : null
  if(appShare)return <>{warning}<PublicAppShare key={hash} httpBase={httpBase(DEFAULT_HOST)} token={appShare[1]}/></>
  return <>{warning}<AccountApp/></>
}

function AccountApp() {
  const [mcpRequest, setMcpRequest] = useState(() => pendingMcpRequest(location.hash))
  useEffect(() => {
    const change = () => setMcpRequest(pendingMcpRequest(location.hash))
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [])
  const [stage, setStage] = useState<Stage>('welcome')
  const [restoring, setRestoring] = useState(true)
  // Why the session could not be checked: the server did not answer at all,
  // or it answered with an error of its own (an outage on its side).
  const [restoreError, setRestoreError] = useState<false | 'unreachable' | 'server'>(false)
  const [restoreAttempt, setRestoreAttempt] = useState(0)
  const [mode, setMode] = useState<'signup' | 'login'>('signup')
  const [userId, setUserId] = useState<string | null>(null)
  // No placeholder. `web-team` used to sit here as the default, and a returning
  // person on a second browser — nothing in localStorage, and a sign-in reply
  // that carried no org — landed in it: an org nobody is a member of, so the
  // relay refused the socket and the feed simply never arrived.
  const [orgId, setOrgId] = useState<string>('')
  const [sessionToken, setSessionToken] = useState<string>('')
  const [host, setHost] = useState<string>(DEFAULT_HOST)
  const scopeRef = useRef<AccountScope>({ server: httpBase(host), token: sessionToken, user: userId, org: orgId })
  scopeRef.current = { server: httpBase(host), token: sessionToken, user: userId, org: orgId }
  const sameSession = (scope: AccountScope) => {
    const current = scopeRef.current
    if (current.server !== scope.server || current.token !== scope.token || current.user !== scope.user) return false
    try {
      const token = localStorage.getItem('sessionToken'), user = localStorage.getItem('userId'), storedHost = localStorage.getItem('host')
      return Boolean(scope.token && scope.user) && token === scope.token && user === scope.user &&
        httpBase(storedHost || DEFAULT_HOST) === scope.server
    } catch { return false }
  }
  // A confirmation belongs to the account and workspace that opened it.
  // Remount the dialogs when that scope changes so their cleanup refuses and
  // releases any unfinished request, even without a same-tab storage event.
  const dialogScope=useRef({host,sessionToken,userId,orgId,version:0})
  if(dialogScope.current.host!==host || dialogScope.current.sessionToken!==sessionToken || dialogScope.current.userId!==userId || dialogScope.current.orgId!==orgId)
    dialogScope.current={host,sessionToken,userId,orgId,version:dialogScope.current.version+1}
  // Carried from the email screen to the code screen and nowhere else.
  const [pending, setPending] = useState({ email: '', name: '', inviteCode: '', externalInviteToken: '' })
  // GitHub sign-in on the web, where the deployment offers it; and the
  // session that came back before it has a workspace to open.
  const [github, setGithub] = useState<GitHubWebConfig | null>(null)
  const [githubError, setGithubError] = useState<string | null>(null)
  const [pendingGithub, setPendingGithub] = useState<{ token: string; login: string } | null>(null)
  // An invitation the URL carried: what it opens, and a word once it did.
  const [invite, setInvite] = useState<InvitePeek | null>(null)
  const [pendingExternalInviteToken, setPendingExternalInviteToken] = useState<string | null>(() => {
    const match = location.hash.match(/^#\/external-invite\/([a-f0-9]{64})$/i)
    if (match?.[1]) return match[1].toLowerCase()
    try { return sessionStorage.getItem('externalThreadInviteToken') } catch { return null }
  })
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null)
  // A team invite link opened while signed in, waiting for them to say
  // whether to join (#960). Kept with the session it was opened in, so a
  // different account signing in here is never asked on its behalf.
  const [joinPrompt, setJoinPrompt] = useState<{ code: string; token: string } | null>(null)
  useEffect(() => {
    let ignore = false
    githubWebConfig(httpBase(host)).then((cfg) => { if (!ignore) setGithub(cfg) })
    return () => { ignore = true }
  }, [host])

  // A stage that needs a session, reached without one — storage cleared
  // under a running tab, say — goes back to the start. Setting state during
  // render was how this used to be done, which React warns about and which
  // re-renders the tree twice for every frame it happens on.
  useEffect(() => {
    if ((stage === 'onboarding' || stage === 'app') && !userId) setStage('welcome')
  }, [stage, userId])

  // The way back from GitHub: ?code&state on the page. Traded for a session
  // before anything else is decided about where to land.
  const finishAuthRef = useRef<(token: string, uid: string, org: string, firstTime: boolean, current?: () => boolean) => Promise<void>>()
  useEffect(() => {
    const cb = readCallback()
    if (!cb) return
    // Already signed in: the code in the URL is not this person's sign-in
    // (theirs finished) and must not replace their session with another
    // account's. Drop it from the URL and carry on as they were.
    if (localStorage.getItem('sessionToken') && localStorage.getItem('userId')) {
      try {
        const url = new URL(location.href)
        url.searchParams.delete('code'); url.searchParams.delete('state')
        history.replaceState(null, '', url.pathname + url.search + url.hash)
      } catch { /* cosmetic */ }
      return
    }
    const base = httpBase(localStorage.getItem('host') || DEFAULT_HOST)
    finishGitHubSignIn(base, cb)
      .then(({ sessionToken: token, login, orgs }) => {
        if (orgs.length) { void finishAuthRef.current?.(token, login, orgs[0], false); return }
        warnDiscardedSidebar(bindSidebarSession(base, token, login))
        setSessionToken(token)
        setUserId(login)
        setPendingGithub({ token, login })
        setStage('repo')
      })
      .catch((err) => { setGithubError(err instanceof Error ? err.message : String(err)); setStage('welcome') })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const snapshot = authStorageSnapshot()
    const savedToken = localStorage.getItem('sessionToken')
    const savedUser = localStorage.getItem('userId')
    const savedOrg = localStorage.getItem('orgId')
    const savedHost = localStorage.getItem('host') || DEFAULT_HOST
    setHost(savedHost)
    setRestoreError(false)
    if (!savedToken || !savedUser) {
      snapshot.release()
      warnDiscardedSidebar(clearSidebarSessionQueues())
      if (stage === 'app' || stage === 'onboarding') {
        setUserId(null); setSessionToken(''); setOrgId(''); setStage('welcome')
      }
      setRestoring(false)
      return () => controller.abort()
    }
    setRestoring(true)
    let answered = false
    // Nothing in fifteen seconds is an outage of its own kind (recorded,
    // not acted on: the request keeps waiting).
    const asked = Date.now()
    const slow = setTimeout(() => { if (!answered) void connectionFailed('http', httpBase(savedHost), 'timeout', asked) }, 15_000)
    const revalidate = () => setRestoreAttempt((value) => value + 1)
    const requestIsCurrent = () => {
      if (controller.signal.aborted) return false
      // Storage changes can precede their event in this tab.
      if (snapshot.current()) return true
      controller.abort()
      revalidate()
      return false
    }
    fetch(`${httpBase(savedHost)}/me`, { headers: { 'x-session-token': savedToken }, signal: controller.signal })
      .then(async (response) => {
        if (!requestIsCurrent()) return
        answered = true
        clearTimeout(slow)
        if (response.status < 500) connectionRecovered('http')
        if (response.status === 401 || response.status === 409) {
          warnDiscardedSidebar(clearSidebarSessionQueues())
          // The session is over: this browser stops taking its pushes too.
          // The Worker refuses the dead token, but the endpoint, unsubscribed
          // here, fails its next push and is pruned.
          disableWebPush(httpBase(savedHost), savedToken).catch(() => {})
          for (const key of ['sessionToken', 'userId', 'orgId']) localStorage.removeItem(key)
          // Everything the account kept here goes, as on signing out: the
          // next person to sign in on this browser is not shown its drafts
          // or handed its AI key.
          releaseAccountData()
          resetEmojiAccount()
          setUserId(null); setSessionToken(''); setOrgId(''); setStage('welcome'); setRestoring(false)
          return
        }
        if (!response.ok) throw new Error('Session unavailable')
        const me = await response.json()
        if (!requestIsCurrent()) return
        if (typeof me.login !== 'string' || !Array.isArray(me.orgs)) throw new Error('Invalid session response')
        const workspace = me.orgs.some((org: { id: string }) => org.id === savedOrg) ? savedOrg! : me.orgs[0]?.id || ''
        warnDiscardedSidebar(bindSidebarSession(httpBase(savedHost), savedToken, me.login))
        setSessionToken(savedToken); setUserId(me.login); setOrgId(workspace)
        adoptAccountData(accountOwner(httpBase(savedHost), me.login))
        localStorage.setItem('userId', me.login); localStorage.setItem('orgId', workspace)
        setStage(needsOnboarding(localStorage, httpBase(savedHost), me.login) ? 'onboarding' : 'app')
        setRestoring(false)
      })
      .catch(() => {
        if (!requestIsCurrent()) return
        if (navigator.onLine === false) {
          // Preserve this browser's existing offline workspace. Server calls
          // remain authenticated; reconnect revalidates before fetching data.
          warnDiscardedSidebar(bindSidebarSession(httpBase(savedHost), savedToken, savedUser))
          setSessionToken(savedToken); setUserId(savedUser); setOrgId(savedOrg || '')
          setStage(needsOnboarding(localStorage, httpBase(savedHost), savedUser) ? 'onboarding' : 'app')
          setRestoring(false)
        } else {
          clearTimeout(slow)
          // Kept until this browser reaches the server again, then sent
          // as how long it could not, and why (connectionFailures.ts).
          void connectionFailed('http', httpBase(savedHost), answered ? 'server' : undefined)
          // The server answered, so the network is fine, and saying it could
          // not be reached sends people to check the wrong thing.
          setRestoreError(answered ? 'server' : 'unreachable')
        }
      })
      .finally(() => snapshot.release())
    window.addEventListener('online', revalidate)
    return () => { controller.abort(); snapshot.release(); clearTimeout(slow); window.removeEventListener('online', revalidate) }
  }, [restoreAttempt])

  // A guest invitation opened while signed in, waiting for Accept or Cancel.
  // Kept with the session it was opened in, like joinPrompt.
  const [externalPrompt, setExternalPrompt] = useState<{ inviteToken: string; session: string } | null>(null)
  const [externalBusy, setExternalBusy] = useState(false)
  const forgetExternalInvite = () => {
    setPendingExternalInviteToken(null)
    setPending((current) => ({ ...current, externalInviteToken: '' }))
    try { sessionStorage.removeItem('externalThreadInviteToken') } catch { /* private mode */ }
  }
  const closeExternalPrompt = () => { setExternalPrompt(null); setExternalBusy(false); externalInviteRef.current = null }
  const acceptExternalInvite = ({ inviteToken, session: token }: { inviteToken: string; session: string }) => {
    const base = httpBase(localStorage.getItem('host') || DEFAULT_HOST)
    const clear = () => { try { history.replaceState(null, '', location.pathname + location.search + '#/feed') } catch { /* cosmetic */ } }
    setExternalBusy(true)
    fetch(`${base}/external/invites/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': token },
      body: JSON.stringify({ token: inviteToken }),
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({}))
        if (response.ok && data.resourceType === 'file' && data.orgId && data.fileId) {
          forgetExternalInvite()
          location.hash = `#/external-file/${encodeURIComponent(data.orgId)}/${encodeURIComponent(data.fileId)}`
          return
        }
        if (response.ok && data.resourceType === 'app' && data.orgId && data.appId) {
          forgetExternalInvite()
          location.hash = `#/external-app/${encodeURIComponent(data.orgId)}/${encodeURIComponent(data.appId)}`
          return
        }
        clear()
        forgetExternalInvite()
        setNotice(response.ok
          ? { text: data.alreadyMember ? t('You already belong to this workspace.') : t('The Thread invitation was accepted.') }
          : { text: t('This invitation is not valid, or has expired.'), error: true })
      })
      .catch(() => setNotice({ text: t('Could not verify this invitation yet. Open its link again after signing in.'), error: true }))
      .finally(closeExternalPrompt)
  }
  const cancelExternalInvite = () => { forgetExternalInvite(); closeExternalPrompt() }

  // The link a teammate was sent: #/join/<code>. Signed in, it asks whether
  // to join the team it names (JoinInviteDialog); signed out, it lands on
  // sign-up with the code filled in and the team named. Read on arrival and
  // on every change of the hash, so a link pasted into a tab that is already
  // open works too.
  const joinedRef = useRef<string | null>(null)
  const externalInviteRef = useRef<string | null>(null)
  useEffect(() => {
    if (restoring) return
    const onHash = () => {
      try { rememberExternalThreadAuthReturn(sessionStorage, location.hash) } catch { /* private browsing */ }
      const external = location.hash.match(/^#\/external-invite\/([a-f0-9]{64})$/i)
      if (external) {
        const inviteToken = external[1].toLowerCase()
        if (externalInviteRef.current === inviteToken) return
        externalInviteRef.current = inviteToken
        setPendingExternalInviteToken(inviteToken)
        try { sessionStorage.setItem('externalThreadInviteToken', inviteToken) } catch { /* private mode */ }
        setPending((current) => ({ ...current, externalInviteToken: inviteToken }))
        const token = localStorage.getItem('sessionToken')
        const clear = () => { try { history.replaceState(null, '', location.pathname + location.search + '#/feed') } catch { /* cosmetic */ } }
        if (token && localStorage.getItem('userId')) {
          // Not redeemed here: a link any page can open is not the person
          // agreeing to be someone's guest, so ExternalInviteDialog asks.
          clear()
          setExternalPrompt({ inviteToken, session: token })
          return
        }
        clear()
        setPending((current) => ({ ...current, externalInviteToken: inviteToken }))
        setMode('login')
        setStage('auth')
        return
      }
      const { join } = parseRoute(location.hash)
      if (!join || joinedRef.current === join) return
      joinedRef.current = join
      const base = httpBase(localStorage.getItem('host') || DEFAULT_HOST)
      const token = localStorage.getItem('sessionToken')
      const clear = () => { try { history.replaceState(null, '', location.pathname + location.search + '#/feed') } catch { /* cosmetic */ } }
      if (token && localStorage.getItem('userId')) {
        // Not redeemed here: a link any page or program can open is not
        // the person agreeing to join, so the dialog asks them first.
        clear()
        setJoinPrompt({ code: join, token })
        return
      }
      // Not signed in: the code rides into sign-up, and the Worker says
      // whose team it is so the page can.
      clear()
      setPending((p) => ({ ...p, inviteCode: join }))
      setMode('signup')
      setStage('auth')
      fetch(`${base}/invites/peek?code=${encodeURIComponent(join)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((peek) => { if (peek) setInvite(peek) })
        .catch(() => { /* the banner is a courtesy */ })
    }
    onHash()
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restoring])
  // Back from the company's identity provider: #/sso/done?code=… is a
  // one-time code, traded here for the session (the token itself never
  // rides in a URL); #/sso/done?error=… says why it did not work. Only a
  // sign-in this browser started is finished (utils/ssoBinding): a code
  // that arrives without one is someone else's, and whoever is signed in
  // here stays signed in.
  useEffect(() => {
    const hash = location.hash
    if (!hash.startsWith('#/sso/done')) return
    const q = new URLSearchParams(hash.split('?')[1] || '')
    try { history.replaceState(null, '', location.pathname + location.search + '#/feed') } catch { /* cosmetic */ }
    const code = q.get('code')
    const scope=authStorageSnapshot()
    let active=true
    const current=()=>active && scope.current()
    void takeSsoVerifierForCurrentSession(localStorage,Date.now(),current)
      .then(async verifier=>{
        if(!current())return
        if(!verifier){
          const text=t('That sign-in was not started in this browser. Start it again here.')
          if(localStorage.getItem('sessionToken'))setNotice({text,error:true});else setGithubError(text)
          return
        }
        if(q.get('error')){setGithubError(q.get('error'));setStage('welcome');return}
        if(!code)return
        const base=httpBase(localStorage.getItem('host') || DEFAULT_HOST)
        const r=await fetch(`${base}/sso/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, client: 'web', verifier }) })
        const data = await r.json().catch(() => ({}))
        if(!current())return
        if (!r.ok || !data.token) { setGithubError(data.message || t('That sign-in did not finish. Try again.')); return }
        await finishAuthRef.current?.(data.token, data.login || data.userId, data.orgId || '', false,current)
        let externalThreadReturn:string|null=null
        try { externalThreadReturn=takeExternalThreadAuthReturn(sessionStorage) } catch { /* private browsing */ }
        if(externalThreadReturn){
          history.replaceState(null,'',location.pathname+location.search+externalThreadReturn)
          window.dispatchEvent(new Event('honmaru:session-ready'))
        }
      })
      .catch(() => {if(current())setGithubError(t('Could not reach the relay.'))})
      .finally(()=>scope.release())
    return ()=>{active=false;scope.release()}
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // A workspace that requires its single sign-on, or an SSO sign-in past its
  // hours: straight to the provider, and back into the same workspace.
  useEffect(() => {
    let active=true
    const on = (e: Event) => {
      const { start, base: sourceBase } = (e as CustomEvent<{ start?: string; base?: string }>).detail || {}
      if (!start) return
      let base: string, token: string
      try { base=httpBase(localStorage.getItem('host') || DEFAULT_HOST);token=localStorage.getItem('sessionToken') || '' } catch { return }
      try { if(sourceBase && new URL(sourceBase).origin!==new URL(base).origin)return } catch { return }
      const fence=sessionFence(base,token)
      if(!fence.current()){fence.release();return}
      const current=()=>active && fence.current()
      void boundSsoStart(base, `${start}&client=web`,localStorage,current)
        .then((href) => { if(current())window.location.href=href;else discardSsoStart(href) })
        .catch(() => { /* account changed or storage is unavailable */ })
        .finally(()=>fence.release())
    }
    window.addEventListener('honmaru:sso-required', on)
    return () => { active=false;window.removeEventListener('honmaru:sso-required', on) }
  }, [])
  // Off the company's network: said once, plainly, instead of every screen
  // failing on its own.
  useEffect(() => {
    let said = 0
    const on = () => {
      if (Date.now() - said < 30_000) return
      said = Date.now()
      setNotice({ text: t('This workspace can only be used from your company\'s network. Connect to it (or its VPN) and try again.'), error: true })
    }
    window.addEventListener('honmaru:ip-not-allowed', on)
    return () => window.removeEventListener('honmaru:ip-not-allowed', on)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (!notice) return
    const id = setTimeout(() => setNotice(null), notice.error ? 8000 : 4000)
    return () => clearTimeout(id)
  }, [notice])

  /// Which workspace to open. The sign-in reply names one; when it does not —
  /// an older backend, or an account in no org at all — ask, rather than
  /// guessing at a name.
  const resolveOrg = async (token: string, org: string) => {
    if (org) return org
    try {
      const res = await fetch(`${httpBase(host)}/me`, { headers: { 'x-session-token': token } })
      if (res.ok) {
        const me = await res.json()
        if (me.orgs?.length) return me.orgs[0].id as string
      }
    } catch { /* fall through to whatever is stored */ }
    return orgId
  }

  const finishAuth = async (token: string, uid: string, org: string, firstTime: boolean, current: () => boolean = () => true) => {
    finishAuthRef.current = finishAuth
    const workspace = await resolveOrg(token, org)
    if(!current())return
    warnDiscardedSidebar(bindSidebarSession(httpBase(host), token, uid))
    setSessionToken(token)
    setUserId(uid)
    setOrgId(workspace)
    claimAccountData(accountOwner(httpBase(host), uid))
    localStorage.setItem('sessionToken', token)
    localStorage.setItem('userId', uid)
    localStorage.setItem('orgId', workspace)
    localStorage.setItem('host', host)
    // Onboarding is for a new account, and once. Someone signing in on a
    // second browser has already answered these questions.
    setStage(needsOnboarding(localStorage, httpBase(host), uid, firstTime) ? 'onboarding' : 'app')
  }

  finishAuthRef.current = finishAuth

  const finishAuthWithExternalInvite = async (
    token: string, uid: string, org: string, firstTime: boolean,
    inviteNotice?: { message: string; error?: boolean; externalThread?: { orgId: string; rootId: string; permission: 'view'|'edit' }; externalFile?: { orgId: string; fileId: string }; externalApp?:{orgId:string;appId:string} }, alreadyRedeemed = false,
  ) => {
    let noticeAfter: { text: string; error?: boolean } | null = inviteNotice ? { text: inviteNotice.message, error: inviteNotice.error } : null
    let redeemedThread: ReturnType<typeof externalThreadAccessFromInvite> = null
    let redeemedApp: { orgId: string; appId: string } | null = inviteNotice?.externalApp || null
    let redeemedFile: { orgId: string; fileId: string } | null = null
    const inviteToken = pendingExternalInviteToken || pending.externalInviteToken
    if (inviteToken && !alreadyRedeemed) {
      try {
        const response = await fetch(`${httpBase(host)}/external/invites/redeem`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-token': token },
          body: JSON.stringify({ token: inviteToken }),
        })
        const data = await response.json().catch(() => ({}))
        if (response.ok && data.resourceType === 'file' && data.orgId && data.fileId) redeemedFile = { orgId: data.orgId, fileId: data.fileId }
        else if (response.ok && data.resourceType === 'app' && data.orgId && data.appId) redeemedApp = { orgId: data.orgId, appId: data.appId }
        else if (response.ok) redeemedThread = externalThreadAccessFromInvite(data)
        noticeAfter = response.ok
          ? { text: redeemedFile ? t('The File invitation was accepted.') : redeemedApp ? t('The App invitation was accepted.') : data.alreadyMember ? t('You already belong to this workspace.') : t('The Thread invitation was accepted.') }
          : { text: t('This invitation is not valid, or has expired.'), error: true }
      } catch {
        noticeAfter = { text: t('Could not verify this invitation yet. Open its link again after signing in.'), error: true }
      }
    }
    if (inviteToken) {
      setPendingExternalInviteToken(null)
      setPending((current) => ({ ...current, externalInviteToken: '' }))
      try { sessionStorage.removeItem('externalThreadInviteToken') } catch { /* private mode */ }
      try { history.replaceState(null, '', location.pathname + location.search + '#/feed') } catch { /* cosmetic */ }
    }
    await finishAuth(token, uid, org, firstTime)
    if (noticeAfter) setNotice(noticeAfter)
    if (redeemedApp) {
      history.replaceState(null, '', location.pathname + location.search + `#/external-app/${encodeURIComponent(redeemedApp.orgId)}/${encodeURIComponent(redeemedApp.appId)}`)
      window.dispatchEvent(new Event('honmaru:session-ready'))
    }
    const externalFile = inviteNotice?.externalFile || redeemedFile
    if (externalFile) {
      history.replaceState(null, '', location.pathname + location.search + `#/external-file/${encodeURIComponent(externalFile.orgId)}/${encodeURIComponent(externalFile.fileId)}`)
      window.dispatchEvent(new Event('honmaru:session-ready'))
    }
    const externalThread = inviteNotice?.externalThread || redeemedThread
    if (externalThread) {
      history.replaceState(null, '', location.pathname + location.search + externalThreadHash(externalThread))
      window.dispatchEvent(new Event('honmaru:session-ready'))
    } else {
      let externalThreadReturn:string|null=null
      try { externalThreadReturn=takeExternalThreadAuthReturn(sessionStorage) } catch { /* private browsing */ }
      if(externalThreadReturn){
        history.replaceState(null,'',location.pathname+location.search+externalThreadReturn)
        window.dispatchEvent(new Event('honmaru:session-ready'))
      }
    }
  }

  /// Moving between the workspaces someone belongs to — their own, and any
  /// team they were invited into. Stored, because it is where they work.
  const switchOrg = (next: string) => {
    setOrgId(next)
    try { saveWorkspaceSwitch(next) } catch { /* private mode */ }
    window.dispatchEvent(new Event('honmaru:workspace-changed'))
  }

  /// They are out of the workspace that was on screen — they left it, or
  /// somebody removed them, or the session behind it stopped being valid.
  /// There is nothing there to show them now, so ask where they still belong
  /// — the same question a sign-in asks — and go there.
  const leftOrg = async (origin: AccountScope) => {
    if (!sameSession(origin)) return
    // Only the workspace whose access was revoked must lose pending writes.
    // Work queued for a different workspace remains available there.
    warnDiscardedSidebar(clearSidebarWorkspaceQueues(JSON.stringify([origin.server, origin.token, origin.user, origin.org])))
    if (scopeRef.current.org !== origin.org) return
    // Whatever happens next, the cards of the workspace they are out of
    // are not theirs to keep on this machine.
    clearCardCache()
    try {
      const res = await fetch(`${origin.server}/me`, { headers: { 'x-session-token': origin.token } })
      if (res.ok) {
        const me = await res.json()
        if (!sameSession(origin) || scopeRef.current.org !== origin.org) return
        const next = me.orgs?.find((o: { id: string }) => o.id !== origin.org)?.id
        if (next) { switchOrg(next); return }
      }
    } catch { /* nothing to fall back to but the way out */ }
    if (sameSession(origin) && scopeRef.current.org === origin.org) logout(true)
  }

  // The Dashboard holds this in the effect that owns the socket, so it has to
  // keep the same identity across renders — a new function every render is a
  // new dependency every render, which would tear the connection down and
  // build it again on each one. The ref keeps the callback stable while the
  // body it calls stays current.
  const leftOrgRef = useRef(leftOrg)
  leftOrgRef.current = leftOrg
  const onLeft = useCallback(() => {
    void leftOrgRef.current({ server: httpBase(host), token: sessionToken, user: userId, org: orgId })
  }, [host, sessionToken, userId, orgId])

  // One language for the account, whichever device chose it last: read
  // when the app opens and whenever it comes back to the front.
  useEffect(() => {
    if (stage !== 'app' || !sessionToken) return
    const controller = new AbortController()
    const check = () => {
      fetch(`${httpBase(host)}/me`, { headers: { 'x-session-token': sessionToken }, signal: controller.signal })
        .then((res) => (res.ok ? res.json() : null))
        .then((me) => { if (me) adoptAccountLocale(me.locale) })
        .catch(() => { /* offline: the language this browser last had */ })
    }
    // On open, whatever the tab's state — a tab opened behind another is
    // "hidden" and would otherwise never ask.
    check()
    const onVisible = () => { if (document.visibilityState === 'visible') check() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { controller.abort(); document.removeEventListener('visibilitychange', onVisible) }
  }, [stage, sessionToken, host])

  const finishOnboarding = () => {
    if (userId) completeOnboarding(localStorage, httpBase(host), userId)
    setStage('app')
  }

  // Signed out by a workspace's login rules: said on the way out.
  const [signedOutWhy, setSignedOutWhy] = useState<string | null>(null)
  const sidebarDiscardWarning = () => getLocale() === 'ja'
    ? '未完了のサイドバー変更を破棄しました。進行中だった保存は既に反映された可能性があるため、保存状態を後で確認してください。'
    : 'Pending sidebar changes were discarded. A request already in progress may have saved; check the saved state later.'
  const warnDiscardedSidebar = (discarded: boolean) => {
    if (!discarded) return
    const text = sidebarDiscardWarning()
    setSignedOutWhy(previous => previous ? `${previous} ${text}` : text)
    setNotice({text, error:true})
  }
  const logout = (forced: boolean) => {
    // An account deletion or workspace departure started by an older
    // Dashboard must not sign out a newer account after its response arrives.
    if (!sameSession({ server: httpBase(host), token: sessionToken, user: userId, org: orgId })) return
    if (!forced && hasPendingSidebarQueues()) {
      const prompt = getLocale() === 'ja'
        ? '未完了のサイドバー変更があります。サインアウトすると保留を破棄します。進行中の保存は反映される可能性があります。続けますか？'
        : 'There are pending sidebar changes. Signing out discards them; a save already in progress may still apply. Continue?'
      if (!window.confirm(prompt)) return
    }
    warnDiscardedSidebar(clearSidebarSessionQueues())
    const base = httpBase(host)
    const token = sessionToken
    // Who this browser belongs to now, by session rather than by name. A tab
    // left open from before someone else signed in (in another tab) — or the
    // same person again, with a newer session — ends only its own session:
    // the newer one's saved sign-in, push subscription and things stay.
    const current = sessionIsCurrent(token)
    // The session ends on the server either way, so the token left in this
    // browser's history opens nothing. When it is this browser's own, the
    // browser first stops receiving its decisions — the Worker needs the
    // token to forget the subscription.
    const revoke = () => {
      if (token) fetch(`${base}/auth/logout`, { method: 'POST', headers: { 'x-session-token': token } }).catch(() => {})
    }
    if (current) disableWebPush(base, token).catch(() => {}).finally(revoke)
    else revoke()
    setUserId(null)
    setSessionToken('')
    setStage('welcome')
    if (current) {
      localStorage.removeItem('sessionToken')
      localStorage.removeItem('userId')
      // The workspace's cards, drafts, notes and unsent messages (outbox:*)
      // stay readable on this machine otherwise.
      releaseAccountData()
      // Recently used emoji, kept and in memory, are this person's too.
      resetEmojiAccount()
    } else if (userId && localStorage.getItem('userId') !== userId) {
      forgetOwnOutbox(localStorage, userId)
    }
  }
  const handleLogout = () => logout(false)

  // Another tab signed in or out. This tab's session, held in memory, is
  // then no longer the browser's, and an old account's view must not go on
  // acting as if it were: a new sign-in is opened here as well (checked
  // with the Worker, as on opening), and a sign-out ends this tab's view of
  // the account too — the tab that signed out has already cleared what the
  // account kept.
  const sessionRef = useRef({ token: sessionToken, stage, restoring })
  sessionRef.current = { token: sessionToken, stage, restoring }
  useEffect(() => {
    const on = (e: StorageEvent) => {
      if (e.key !== 'sessionToken' && e.key !== null) return
      let saved = ''
      try { saved = localStorage.getItem('sessionToken') || '' } catch { return }
      const mine = sessionRef.current
      if (saved === mine.token && !mine.restoring) return
      warnDiscardedSidebar(clearSidebarSessionQueues())
      if (saved) { setRestoring(true); setRestoreAttempt((value) => value + 1); return }
      if (mine.restoring) setRestoreAttempt((value) => value + 1)
      if (mine.stage === 'app' || mine.stage === 'onboarding') {
        setUserId(null); setSessionToken(''); setStage('welcome')
      }
    }
    window.addEventListener('storage', on)
    return () => window.removeEventListener('storage', on)
  }, [])

  // The server ended this sign-in. Use the regular sign-out cleanup.
  useEffect(() => {
    const on = (event: Event) => {
      const detail = (event as CustomEvent<{ base?: string; orgId?: string }>).detail
      if (detail?.base) {
        try { if (new URL(detail.base).origin !== new URL(httpBase(host)).origin) return } catch { return }
      }
      if (!sameSession({ server: httpBase(host), token: sessionToken, user: userId, org: orgId })) return
      const rejected = event.type === 'honmaru:session-rejected'
      if (rejected && detail?.orgId !== orgId) return
      setSignedOutWhy(t(rejected ? 'Sign in again' : "This workspace's login rules ask you to sign in again."))
      logout(true)
    }
    window.addEventListener('honmaru:session-policy', on)
    window.addEventListener('honmaru:session-rejected', on)
    return () => {
      window.removeEventListener('honmaru:session-policy', on)
      window.removeEventListener('honmaru:session-rejected', on)
    }
  })

  if (restoring) return <div className="screen"><div className="screen-body boot-body">
    <p role={restoreError ? 'alert' : 'status'}>{t(restoreError === 'server'
      ? 'Honmaru AI is having trouble on its side. Try again in a little while.'
      : restoreError ? 'Could not reach the relay.' : 'Loading…')}</p>
    {restoreError && <button className="btn btn-primary" onClick={() => setRestoreAttempt((value) => value + 1)}>{t('Try again')}</button>}
  </div></div>

  if (mcpRequest && sessionToken && userId && (stage === 'app' || stage === 'onboarding')) return <McpConsent
    key={`${sessionToken}:${mcpRequest}`} httpBase={httpBase(host)} sessionToken={sessionToken} requestId={mcpRequest}
    onExit={() => { clearMcpRequest(); setMcpRequest(''); location.hash = '#/list' }} />

  if (stage === 'welcome') {
    return (
      <>
        {githubError && <div className="toasts"><div className="toast error" role="alert" onClick={() => setGithubError(null)}>{githubError}</div></div>}
        {signedOutWhy && <div className="toasts"><div className="toast" role="status" data-signed-out-why onClick={() => setSignedOutWhy(null)}>{signedOutWhy}</div></div>}
        <Welcome
          onStart={() => { setMode('signup'); setStage('auth') }}
          onSignIn={() => { setMode('login'); setStage('auth') }}
          onGitHub={github ? () => { beginGitHubSignIn(httpBase(host), github).catch((err) => setGithubError(err instanceof Error ? err.message : String(err))) } : undefined}
        />
      </>
    )
  }

  if (stage === 'repo' && pendingGithub) {
    return (
      <PickRepository
        httpBase={httpBase(host)}
        sessionToken={pendingGithub.token}
        login={pendingGithub.login}
        onPick={(fullName) => { setPendingGithub(null); void finishAuth(pendingGithub.token, pendingGithub.login, fullName, false) }}
        onLogout={() => { setPendingGithub(null); handleLogout() }}
      />
    )
  }

  if (stage === 'auth') {
    return (
      <SignIn
        httpBase={httpBase(host)}
        mode={mode}
        initialInviteCode={pending.inviteCode}
        invite={invite}
        hasExternalInvite={Boolean(pendingExternalInviteToken || pending.externalInviteToken)}
        onBack={() => setStage('welcome')}
        onSwitchMode={setMode}
        onCodeSent={(email, name, inviteCode) => { setPending((current) => ({ ...current, email, name, inviteCode })); setStage('otp') }}
        onSignedIn={(token, uid, org) => { void finishAuthWithExternalInvite(token, uid, org, mode === 'signup') }}
      />
    )
  }

  if (stage === 'otp') {
    return (
      <Otp
        httpBase={httpBase(host)}
        email={pending.email}
        name={pending.name}
        inviteCode={pending.inviteCode}
        externalInviteToken={pending.externalInviteToken || pendingExternalInviteToken || undefined}
        onBack={() => setStage('auth')}
        onVerified={(token, uid, org, created, inviteNotice) => { void finishAuthWithExternalInvite(token, uid, org, created, inviteNotice, true) }}
      />
    )
  }

  if (stage === 'onboarding' && userId) {
    return (
      <Onboarding
        key={`${httpBase(host)}:${userId}`}
        progressKey={onboardingKey(httpBase(host), userId)}
        httpBase={httpBase(host)}
        orgId={orgId}
        sessionToken={sessionToken}
        onDone={finishOnboarding}
      />
    )
  }

  if (!userId) {
    // A stage that needs a session and has none: back to the start rather than
    // a blank screen. The effect above does the setting; rendering nothing for
    // one frame is the whole cost.
    return null
  }

  return (
    <div className="app">
      <ReauthDialog key={dialogScope.current.version} />
      <DlpDialog key={dialogScope.current.version} />
      {externalPrompt && externalPrompt.session === sessionToken && <ExternalInviteDialog
        key={`${dialogScope.current.version}:${externalPrompt.inviteToken}`}
        busy={externalBusy} onAccept={() => acceptExternalInvite(externalPrompt)} onCancel={cancelExternalInvite}
      />}
      {joinPrompt && joinPrompt.token === sessionToken && <JoinInviteDialog
        key={`${dialogScope.current.version}:${joinPrompt.code}`}
        httpBase={httpBase(host)} sessionToken={sessionToken} code={joinPrompt.code}
        // The same link opened again asks again.
        onClose={() => { setJoinPrompt(null); joinedRef.current = null; window.dispatchEvent(new Event('honmaru:workspace')) }}
        onOpen={(next) => { setJoinPrompt(null); joinedRef.current = null; switchOrg(next) }}
      />}
      {notice && (
        <div className="toasts app-toasts">
          <div className={`toast${notice.error ? ' error' : ''}`} role={notice.error ? 'alert' : 'status'} onClick={() => setNotice(null)}>{notice.text}</div>
        </div>
      )}
      {/* Keyed by workspace: switching teams is a new Dashboard, not the old
          one with a different orgId. State, the synced flag and the card
          cache all restart, so nothing of one workspace is ever held — or
          written to the cache — under the name of another. */}
      <Suspense fallback={<DashboardLoading />}>
        <Dashboard
          // A new person in the same workspace (an SSO sign-in that came back
          // as someone else) starts a new Dashboard: nothing of the last one's —
          // its unsent messages above all — may carry over.
          key={`${orgId}:${userId}`}
          userId={userId}
          orgId={orgId}
          relayUrl={wsBase(host)}
          sessionToken={sessionToken}
          onLogout={handleLogout}
          onAccountDeleted={() => logout(true)}
          onSwitchOrg={switchOrg}
          onLeft={onLeft}
        />
      </Suspense>
    </div>
  )
}

export default App
