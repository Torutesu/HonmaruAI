import React, { useEffect, useRef, useState } from 'react'
import { useT } from '../utils/i18n'
import { boundSsoStart, discardSsoStart } from '../utils/ssoBinding'
import { authStorageSnapshot } from '../utils/sessionFence'

export interface InvitePeek { team: string | null; inviter: string | null; role: string }

interface Props {
  httpBase: string
  mode: 'signup' | 'login'
  /// The code a link carried here, and what the Worker says it opens.
  initialInviteCode?: string
  invite?: InvitePeek | null
  hasExternalInvite?: boolean
  /// A code was sent; go and collect it.
  onCodeSent: (email: string, name: string, inviteCode: string) => void
  /// Signed in outright with a password.
  onSignedIn: (token: string, userId: string, orgId: string) => void
  onBack: () => void
  onSwitchMode: (mode: 'signup' | 'login') => void
}

/// Email first, code by default, password as the fallback.
///
/// A code is the credential that works on a device you have just picked up,
/// and it proves the address every notification this product sends depends on.
/// A password still works — some deployments have no mail configured at all —
/// so this screen carries both, with the code path in front.
export const SignIn: React.FC<Props> = ({ httpBase, mode, initialInviteCode, invite, hasExternalInvite = false, onCodeSent, onSignedIn, onBack, onSwitchMode }) => {
  const t = useT()
  const active=useRef(true)
  useEffect(()=>{active.current=true;return()=>{active.current=false}},[])
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [inviteCode, setInviteCode] = useState(initialInviteCode || '')
  const [password, setPassword] = useState('')
  const [usePassword, setUsePassword] = useState(false)
  // A password sign-up proves the address first: the code mailed to it
  // comes back with the password, so nobody can open an account under an
  // address that is not theirs.
  const [codeSentTo, setCodeSentTo] = useState<string | null>(null)
  const [signupCode, setSignupCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  // The company's single sign-on, when this address's domain has one.
  const [sso, setSso] = useState<{ orgId: string; connectionId?: string; providerName: string; name: string; enforced: boolean } | null>(null)

  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${httpBase}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { res, data: await res.json().catch(() => ({})) }
  }

  const sendCode = async () => {
    setBusy(true); setError(null); setNote(null)
    try {
      const { res, data } = await post('/auth/otp/request', { email: email.trim() })
      if (res.status === 503) {
        // This deployment has no mail. Say so once and show the password form,
        // rather than leaving someone waiting for an email nobody can send.
        setUsePassword(true)
        setNote(t('This workspace cannot send email yet — use a password for now.'))
        return
      }
      if (!res.ok) { setError(data.message || t('We could not send a code.')); return }
      onCodeSent(email.trim(), name.trim(), inviteCode.trim())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const withPassword = async () => {
    setBusy(true); setError(null)
    try {
      const path = mode === 'signup' ? '/auth/signup' : '/auth/login'
      const body: Record<string, unknown> = { email: email.trim(), password }
      if (mode === 'signup') {
        body.name = name.trim()
        if (codeSentTo !== email.trim()) {
          const sent = await post('/auth/otp/request', { email: email.trim() })
          if (sent.res.ok) {
            setCodeSentTo(email.trim()); setSignupCode('')
            setNote(t('We sent a code to {email}. Enter it to finish.', { email: email.trim() }))
            return
          }
          // No mail on this deployment: the password alone makes the account.
          if (sent.res.status !== 503) { setError(sent.data.message || t('We could not send a code.')); return }
        } else {
          body.code = signupCode.trim()
        }
      }
      // An invite means the same thing on both ways in. Sending it only on
      // sign-up meant a person who already had an account had nowhere to put
      // the code they were handed.
      if (inviteCode.trim()) body.inviteCode = inviteCode.trim()
      const { res, data } = await post(path, body)
      if (!res.ok) { setError(data.message || t('Something went wrong.')); return }
      // Signed in, but the code did not work: say so, rather than dropping
      // them into their own workspace wondering where the team went.
      if (data.inviteError) { setError(data.inviteError); return }
      onSignedIn(data.token, data.login || data.userId, data.orgId || '')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const emailLooksReal = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())
  const askingCode = usePassword && mode === 'signup' && codeSentTo === email.trim()
  const canSubmit = emailLooksReal && (!usePassword || password.length >= 8) && (!askingCode || /^\d{6}$/.test(signupCode.trim())) && !busy && !sso?.enforced

  // Whether the address's company signs in through its identity provider.
  useEffect(() => {
    setSso(null)
    if (!emailLooksReal) return
    let ignore = false
    const id = setTimeout(() => {
      post('/auth/discover', { email: email.trim() })
        .then(({ res, data }) => { if (!ignore && res.ok) setSso(data.sso || null) })
        .catch(() => { /* nothing to offer */ })
    }, 400)
    return () => { ignore = true; clearTimeout(id) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [email, emailLooksReal])
  const continueWithSso = () => {
    if (!sso) return
    const q = new URLSearchParams({ orgId: sso.orgId, client: 'web', email: email.trim(), ...(sso.connectionId ? { connection: sso.connectionId } : {}) })
    const scope=authStorageSnapshot()
    const current=()=>active.current && scope.current()
    void boundSsoStart(httpBase, `/sso/start?${q.toString()}`,localStorage,current)
      .then((href) => { if(current())window.location.href=href;else discardSsoStart(href) })
      .catch(() => { /* the account changed or storage is unavailable */ })
      .finally(()=>scope.release())
  }

  return (
    <div className="screen">
      <div className="screen-head">
        <button className="back" onClick={onBack} aria-label={t('Back')}>‹</button>
        <span className="head-title">{mode === 'signup' ? t('Create account') : t('Sign in')}</span>
      </div>
      <div className="screen-body">
        <h1 className="display" style={{ fontSize: 28 }}>
          {mode === 'signup' ? t('Your AI needs an address.') : t('Welcome back.')}
        </h1>
        {hasExternalInvite && <p className="lede">{t('Sign in with the invited email address to accept this Thread invitation.')}</p>}
        <p className="lede">
          {usePassword
            ? t('Email and password.')
            : t('signin.code.lede')}
        </p>
        {invite && (
          <div className="invite-banner" role="status">
            {invite.inviter
              ? t('{name} invited you to {team}.', { name: invite.inviter, team: invite.team || t('their team') })
              : t('You are invited to {team}.', { team: invite.team || t('a team') })}
            {' '}
            {mode === 'signup' ? t('Create your account and you are in.') : t('Sign in and you are in.')}
          </div>
        )}

        <form onSubmit={(e) => { e.preventDefault(); if (canSubmit) (usePassword ? withPassword() : sendCode()) }}>
          {mode === 'signup' && (
            <div className="field">
              <label htmlFor="name">{t('Your name')}</label>
              <input id="name" value={name} onChange={(e) => setName(e.target.value)}
                placeholder={t('What your team calls you')} autoComplete="name" />
            </div>
          )}

          <div className="field">
            <label htmlFor="email">{t('Email')}</label>
            <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)}
              placeholder={t('you@company.com')} autoComplete="email" autoFocus inputMode="email" />
          </div>

          {usePassword && (
            <div className="field">
              <label htmlFor="password">{t('Password')}</label>
              <input id="password" type="password" value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t('At least 8 characters')}
                autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
            </div>
          )}

          {askingCode && (
            <div className="field">
              <label htmlFor="signup-code">{t('Code')}</label>
              <input id="signup-code" value={signupCode} onChange={(e) => setSignupCode(e.target.value)}
                inputMode="numeric" autoComplete="one-time-code" maxLength={6} />
              {/* Spent, expired or lost: the next submit mails a fresh one. */}
              <button type="button" className="btn btn-quiet" onClick={() => { setCodeSentTo(null); setSignupCode(''); setError(null); setNote(null) }}>
                {t('Send another code')}
              </button>
            </div>
          )}

          <div className="field">
            <label htmlFor="invite">{t('Invite code')} <span style={{ color: 'var(--ash)' }}>{t('(optional)')}</span></label>
            <input id="invite" value={inviteCode} onChange={(e) => setInviteCode(e.target.value)}
              placeholder={t('Paste one to join a team')} />
            <div className="hint">
              {mode === 'signup'
                ? t('No code? You get a workspace of your own, and can invite people into it.')
                : t('Joining a team? Paste the code you were sent and this signs you into it.')}
            </div>
          </div>

          {note && <div className="form-note">{note}</div>}
          {error && <div className="form-error">{error}</div>}

          {sso && (
            <>
              <button type="button" className="btn btn-primary" data-sso-continue onClick={continueWithSso}>
                {t('Continue with {provider}', { provider: sso.providerName })}
              </button>
              <div className="hint">{sso.enforced
                ? t('{team} signs in only with {provider}.', { team: sso.name, provider: sso.providerName })
                : t('{team} uses {provider} for sign-in.', { team: sso.name, provider: sso.providerName })}</div>
            </>
          )}
          {!sso?.enforced && <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
            {busy ? t('One moment…') : usePassword ? (mode === 'signup' ? t('Create account') : t('Sign in')) : t('Email me a code')}
          </button>}
        </form>

        <button className="btn btn-quiet" onClick={() => { setError(null); setUsePassword(!usePassword) }}>
          {usePassword ? t('Email me a code instead') : t('Use a password instead')}
        </button>
        <button className="btn btn-quiet" onClick={() => { setError(null); onSwitchMode(mode === 'signup' ? 'login' : 'signup') }}>
          {mode === 'signup' ? t('I already have an account') : t('Create an account')}
        </button>
        <div style={{ height: 24 }} />
      </div>
    </div>
  )
}
