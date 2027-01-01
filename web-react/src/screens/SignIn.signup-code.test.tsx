import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, test, vi } from 'vitest'

vi.mock('../utils/i18n', () => {
  const t = (s: string, v?: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_, k) => v?.[k] ?? `{${k}}`)
  return { t, useT: () => t }
})

import { SignIn } from './SignIn'

afterEach(() => vi.unstubAllGlobals())
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function server(otpStatus = 200) {
  return vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body || '{}'))
    if (url.endsWith('/auth/discover')) return { ok: true, status: 200, json: async () => ({}) }
    if (url.endsWith('/auth/otp/request')) return { ok: otpStatus === 200, status: otpStatus, json: async () => (otpStatus === 200 ? { ok: true } : { message: 'no mail' }) }
    if (url.endsWith('/auth/signup')) {
      const proved = otpStatus === 503 || body.code === '123456'
      return proved
        ? { ok: true, status: 200, json: async () => ({ token: 'tok', login: 'u:ana@corp.example', orgId: 'personal:1' }) }
        : { ok: false, status: 400, json: async () => ({ message: 'Enter the six-digit code we sent to your email.', codeRequired: true }) }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  })
}

async function fill(tree: ReactTestRenderer, id: string, value: string) {
  await act(async () => { tree.root.findByProps({ id }).props.onChange({ target: { value } }); await settle() })
}
async function submit(tree: ReactTestRenderer) {
  await act(async () => { tree.root.findByType('form').props.onSubmit({ preventDefault() {} }); await settle() })
}
async function passwordSignup(fetcher: ReturnType<typeof server>) {
  vi.stubGlobal('fetch', fetcher)
  const onSignedIn = vi.fn()
  let tree!: ReactTestRenderer
  await act(async () => {
    tree = create(<SignIn httpBase="https://api.test" mode="signup" onCodeSent={() => {}} onSignedIn={onSignedIn} onBack={() => {}} onSwitchMode={() => {}} />)
  })
  const toggle = tree.root.findAllByType('button').find((b) => b.children.join('') === 'Use a password instead')!
  await act(async () => { toggle.props.onClick() })
  await fill(tree, 'name', 'Ana')
  await fill(tree, 'email', 'ana@corp.example')
  await fill(tree, 'password', 'a-long-password')
  return { tree, onSignedIn }
}
const paths = (fetcher: ReturnType<typeof server>) => fetcher.mock.calls.map(([url]) => url.replace('https://api.test', '')).filter((p) => p !== '/auth/discover')

test('a password sign-up mails a code first, and the account is made with it', async () => {
  const fetcher = server()
  const { tree, onSignedIn } = await passwordSignup(fetcher)
  await submit(tree)
  expect(paths(fetcher)).toEqual(['/auth/otp/request'])
  expect(JSON.stringify(tree.toJSON())).toContain('We sent a code to ana@corp.example')
  await fill(tree, 'signup-code', '123456')
  await submit(tree)
  expect(paths(fetcher)).toEqual(['/auth/otp/request', '/auth/signup'])
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1].body))).toMatchObject({ email: 'ana@corp.example', password: 'a-long-password', name: 'Ana', code: '123456' })
  expect(onSignedIn).toHaveBeenCalledWith('tok', 'u:ana@corp.example', 'personal:1')
})

test('where the deployment has no mail, the password alone makes the account', async () => {
  const fetcher = server(503)
  const { tree, onSignedIn } = await passwordSignup(fetcher)
  await submit(tree)
  expect(paths(fetcher)).toEqual(['/auth/otp/request', '/auth/signup'])
  expect(onSignedIn).toHaveBeenCalledOnce()
})
