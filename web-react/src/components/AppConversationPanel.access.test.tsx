import React from 'react'
import {act, create, type ReactTestRenderer} from 'react-test-renderer'
import {afterEach, expect, test, vi} from 'vitest'
import {harnessApi, type HarnessApi} from '../utils/harness'
import {AppConversationPanel} from './AppConversationPanel'

let tree: ReactTestRenderer
afterEach(() => {
  act(() => tree?.unmount())
  vi.unstubAllGlobals()
})

const page = (id: number) => Response.json({
  messages: [{id, authorName: 'Member', body: 'Restricted', createdAt: '2026-01-01T00:00:00Z'}],
  annotations: [{id: 'pin'}], hasMore: true,
})
const failure = (status: number) => Response.json({message: String(status)}, {status})
const refresh = () => tree.root.findByProps({'aria-label': 'Refresh conversation'}).props.onClick()
const earlier = () => tree.root.findByProps({className: 'pill-btn quiet'}).props.onClick()

async function mount() {
  vi.stubGlobal('document', {visibilityState: 'visible'})
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(page(3))
  vi.stubGlobal('fetch', request)
  const {conversation} = harnessApi('https://fixture.invalid', 'test', 'test')
  const pins = vi.fn()
  await act(async () => {
    tree = create(<AppConversationPanel api={{conversation} as HarnessApi} appId="test" title="Test" onAnnotationsChange={pins}/>)
  })
  expect(pins).toHaveBeenLastCalledWith([{id: 'pin'}])
  return {request, pins}
}

test.each(['before', 'after'])('a delayed denial clears rows and pins %s a newer 503', async order => {
  const {request, pins} = await mount()
  let deny!: (value: Response) => void
  let unavailable!: (value: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { deny = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { unavailable = resolve }))
  act(refresh)
  act(refresh)
  if (order === 'after') await act(async () => unavailable(failure(503)))
  await act(async () => deny(failure(403)))
  if (order === 'before') await act(async () => unavailable(failure(503)))
  expect(tree.root.findAllByType('article')).toHaveLength(0)
  expect(pins).toHaveBeenLastCalledWith([])
  expect(tree.root.findByProps({role: 'alert'}).children[0]).toBe('403')
})

test.each(['pagination', 'refresh'])('a 500 during %s keeps loaded pages, pins and retry cursor', async kind => {
  const {request, pins} = await mount()
  request.mockResolvedValueOnce(page(2)).mockResolvedValueOnce(failure(500)).mockResolvedValueOnce(page(1))
  await act(async () => earlier())
  await act(async () => kind === 'pagination' ? earlier() : refresh())
  expect(tree.root.findAllByType('article')).toHaveLength(2)
  expect(pins).toHaveBeenLastCalledWith([{id: 'pin'}])
  await act(async () => earlier())
  expect(String(request.mock.calls.at(-1)?.[0])).toContain('before=2')
  expect(tree.root.findAllByType('article')).toHaveLength(3)
})
