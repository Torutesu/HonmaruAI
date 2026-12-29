import React from 'react'
import { createRoot } from 'react-dom/client'
import { ClassicList } from '@bench-source/components/ClassicList'
import '@bench-source/index.css'
import '@bench-source/theme.css'

const count = Number(new URLSearchParams(location.search).get('members'))
const members = Array.from({ length: count }, (_, i) => ({
  ref: String(i), loginHash: 'synthetic-' + i, name: 'Person ' + i, mine: false,
}))
const messages = Array.from({ length: 30 }, (_, i) => ({
  id: 'message-' + i, channel: 'b:general', kind: 'message', body: 'Synthetic room message ' + i,
  authorName: 'Person ' + i, authorRef: String(i),
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
}))
const api = { httpBase: 'https://synthetic.invalid', orgId: 'synthetic', sessionToken: 'synthetic' }
window.fetch = async (input) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url, api.httpBase)
  if (url.pathname === '/channels') {
    return Response.json({ members: [{ ref: 'me', loginHash: 'synthetic-me', name: 'Me', mine: true }, ...members] })
  }
  if (url.pathname === '/channels/messages') {
    return Response.json({ messages: url.searchParams.get('channel') === 'b:general' ? messages : [], more: false })
  }
  return new Response(null, { status: 404 })
}
sessionStorage.setItem('list.open', 'channel:general')
for (const [key, value] of Object.entries({ host: 'synthetic.invalid', userId: 'me', ...api })) {
  localStorage.setItem(key, value)
}

const noOp = () => {}
const changeChannel = async () => null
createRoot(document.getElementById('root')!).render(<ClassicList
  harness jamStates={{}} userId="me" orgName="Synthetic workspace" pending={[]} sent={[]} decided={[]}
  businesses={[{ slug: 'general', name: 'General' }]} presence={{}} api={api}
  onOpen={noOp} onNudge={noOp} onDecide={noOp} onSearch={noOp} onCompose={noOp} onTellAI={noOp}
  onImmersive={noOp} renderCard={() => null} onWorkspace={noOp}
  onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
/>)
