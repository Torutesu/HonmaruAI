import React from 'react'
import {act, create, type ReactTestRenderer} from 'react-test-renderer'
import {afterEach, expect, test, vi} from 'vitest'
import {HarnessApiError, type AppAnnotation, type AppConversation, type HarnessApi, type View} from '../utils/harness'
import {AppView} from './Harness'

vi.mock('../utils/appPins', () => ({useAppPins: () => ({pins: [], toggle: vi.fn()})}))

const {renderCell} = vi.hoisted(() => ({renderCell: vi.fn()}))
vi.mock('../components/AppDataCell', async importOriginal => {
  const original = await importOriginal<typeof import('../components/AppDataCell')>()
  return {
    ...original,
    AppDataCell: (props: React.ComponentProps<typeof original.AppDataCell>) => {
      renderCell()
      return <original.AppDataCell {...props}/>
    },
  }
})

const pin: AppAnnotation = {
  id: 'pin', section: 'data', target: 'Example cell', x: 10, y: 20,
  tableId: '', rowId: '', messageSource: 'app', messageId: 'message',
  authorId: 'member', authorName: 'Member', body: 'Example note',
  createdAt: '2026-01-01T00:00:00Z',
}
const response = (annotations?: AppAnnotation[]): AppConversation =>
  ({threadId: 'thread', messages: [], hasMore: false, annotations})
const activityEvent = 'honmaru:app-activity-changed'
const noop = () => {}
let tree: ReactTestRenderer | undefined

afterEach(() => {
  act(() => tree?.unmount())
  tree = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  renderCell.mockClear()
})

function fixture(appId = 'tasks') {
  const view: View = {id: 'main', type: 'table', name: 'All', rows: [
    {id: 'row', values: {title: 'Example'}, updatedAt: pin.createdAt},
  ]}
  const api = {
    app: vi.fn().mockResolvedValue({
      app: {id: appId, name: 'Tasks', description: '', icon: 'grid', tableId: 'table',
        version: 1, createdBy: 'owner', channels: [], definition: {views: [view]}},
      table: {id: 'table', name: 'Tasks', columns: [{id: 'title', name: 'Title', type: 'text'}]},
      rows: view.rows, views: [view], canCustomize: true,
    }),
    personalViews: vi.fn().mockResolvedValue({revision: 0, activeView: 'main', views: [], computed: [], layouts: {}}),
    conversation: vi.fn<HarnessApi['conversation']>().mockResolvedValue(response([])),
    conversationNotifications: vi.fn().mockResolvedValue({items: []}),
  }
  const app = <AppView httpBase="https://api.invalid" orgId="team:example" sessionToken="fixture"
    api={api as unknown as HarnessApi} appId={appId} initialSection="data" onClose={noop} onBack={noop}/>
  return {app, conversation: api.conversation}
}

async function mount() {
  vi.useFakeTimers()
  const win = new EventTarget()
  const doc = {body: {}, activeElement: null, visibilityState: 'visible', addEventListener: noop, removeEventListener: noop}
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('location', {hash: '#/apps'})
  const {app, conversation} = fixture()
  await act(async () => { tree = create(app) })
  const dispatch = (appId = 'tasks') => {
    win.dispatchEvent(new CustomEvent(activityEvent, {detail: {appId}}))
  }
  const refresh = (appId?: string) => act(async () => { dispatch(appId) })
  const markers = () => tree!.root.findAllByProps({className: 'hx-annotation-pin'})
  return {doc, conversation, refresh, dispatch, markers}
}

test('unchanged empty activity and poll results skip grid rendering', async () => {
  const {doc, conversation, refresh, markers} = await mount()
  expect(renderCell).toHaveBeenCalled()
  expect(conversation).toHaveBeenCalledExactlyOnceWith('tasks')
  renderCell.mockClear()

  await refresh('other-app')
  expect(conversation).toHaveBeenCalledTimes(1)
  await refresh()
  conversation.mockResolvedValueOnce(response())
  await act(async () => { await vi.advanceTimersByTimeAsync(14999) })
  expect(conversation).toHaveBeenCalledTimes(2)
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(conversation).toHaveBeenCalledTimes(3)

  doc.visibilityState = 'hidden'
  await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
  expect(conversation).toHaveBeenCalledTimes(3)
  conversation.mockRejectedValueOnce(new Error('offline'))
  await refresh()
  expect(conversation).toHaveBeenCalledTimes(4)
  expect(markers()).toHaveLength(0)
  expect(renderCell).not.toHaveBeenCalled()
})

test('a delayed empty reply clears a marker that appeared while it was pending', async () => {
  const {conversation, refresh, dispatch, markers} = await mount()
  let finish!: (value: AppConversation) => void
  conversation.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await refresh()
  conversation.mockResolvedValueOnce(response([pin]))
  await refresh()
  expect(markers()).toHaveLength(1)

  await act(async () => { finish(response([])) })
  expect(markers()).toHaveLength(0)

  conversation.mockResolvedValueOnce(response([pin]))
  await refresh()
  expect(markers()).toHaveLength(1)
  // A denied conversation clears an existing marker even when both reads settle together.
  conversation.mockResolvedValueOnce(response([pin]))
  conversation.mockRejectedValueOnce(new HarnessApiError('Access lost', 404))
  await act(async () => { dispatch(); dispatch() })
  expect(markers()).toHaveLength(0)
})

test.each(['same app', 'different app'])('ignores a delayed reply after an API change with %s', async scope => {
  const {conversation, refresh, markers} = await mount()
  let finish!: (value: AppConversation) => void
  conversation.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await refresh()
  const nextAppId = scope === 'same app' ? 'tasks' : 'next-app'
  const next = fixture(nextAppId)
  await act(async () => { tree!.update(next.app) })
  expect(next.conversation).toHaveBeenCalledExactlyOnceWith(nextAppId)
  await act(async () => { finish(response([pin])) })
  expect(markers()).toHaveLength(0)
})
