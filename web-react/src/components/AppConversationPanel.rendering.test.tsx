import React from 'react'
import {act, create, type ReactTestRenderer} from 'react-test-renderer'
import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {loadCustomEmoji, type CustomEmoji} from '../utils/customEmoji'
import type {AppConversation, HarnessApi} from '../utils/harness'
import {changeLocale} from '../utils/i18n'
import {AppConversationPanel} from './AppConversationPanel'
import * as MessageParts from './MessageParts'

const createdAt = '2026-12-26T19:41:00Z'
const message = (id: number, body: string) => ({id, body, authorId: 'member', authorName: 'Alex', createdAt})
const conversation = (messages: AppConversation['messages'], source: AppConversation['source'] = null): AppConversation => ({
  threadId: 'conversation', messages, source, hasMore: false,
})
const response = (data: AppConversation) => Promise.resolve(structuredClone(data))
const activity = () => {
  window.dispatchEvent(new CustomEvent('honmaru:app-activity-changed', {detail: {appId: 'app'}}))
}
const snapshot = () => JSON.stringify(tree?.toJSON())
let tree: ReactTestRenderer | undefined

function panel(api: Pick<HarnessApi, 'orgId' | 'conversation'>) {
  return <AppConversationPanel api={api as HarnessApi} appId="app" title="App"/>
}

function refresh() {
  tree!.root.findByProps({'aria-label': 'Refresh conversation'}).props.onClick()
}

beforeEach(() => {
  vi.stubGlobal('document', {visibilityState: 'visible', documentElement: {lang: 'en'}})
  vi.stubGlobal('window', new EventTarget())
})

afterEach(() => {
  if (tree) act(() => tree?.unmount())
  tree = undefined
  changeLocale(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('draft, polling and a delayed reply skip formatting unchanged app and source history', async () => {
  vi.useFakeTimers()
  const renderRich = vi.spyOn(MessageParts, 'renderRich')
  const previous = [message(1, '**Existing app message**'), message(2, 'Previous reply')]
  const source = {channel: 'b:source', threadId: 'source', messages: [{id: 's1', body: '> Existing source', createdAt}]}
  const api = {orgId: 'test', conversation: vi.fn().mockImplementation(() => response(conversation(previous, source)))}
  await act(async () => { tree = create(panel(api)) })
  expect(tree!.root.findByType('b').children).toEqual(['Existing app message'])
  expect(tree!.root.findByType('blockquote').children).toEqual(['Existing source'])
  renderRich.mockClear()

  act(() => tree!.root.findByType('textarea').props.onChange({target: {value: 'New draft'}}))
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(api.conversation).toHaveBeenCalledTimes(2)
  expect(renderRich).not.toHaveBeenCalled()

  let release!: (data: AppConversation) => void
  api.conversation.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  act(activity)
  expect(tree!.root.findByType('textarea').props.value).toBe('New draft')
  expect(tree!.root.findAllByType('article')).toHaveLength(3)
  await act(async () => release(conversation([previous[0], message(2, 'Edited reply'), message(3, 'New reply')], source)))
  expect(renderRich.mock.calls.map(([body]) => body)).toEqual(['Edited reply', 'New reply'])
  expect(snapshot()).toContain('New reply')
  expect(snapshot()).not.toContain('Previous reply')
})

test('a poll recovers a missed reply and refreshes authors and source deletions', async () => {
  vi.useFakeTimers()
  const source = {channel: 'b:source', threadId: 'source', messages: [
    {id: 's1', body: 'Retained source', createdAt, authorName: 'Old source author'},
    {id: 's2', body: 'Deleted source', createdAt},
  ]}
  const api = {orgId: 'test', conversation: vi.fn()
    .mockResolvedValueOnce(conversation([{...message(1, 'App message'), authorName: 'Old app author'}], source))
    .mockResolvedValueOnce(conversation([{...message(1, 'App message'), authorName: 'Renamed app author'}], {
      ...source, messages: [{...source.messages[0], authorName: 'Renamed source author'}],
    }))
    .mockRejectedValueOnce(new Error('Dropped response'))
    .mockResolvedValue(conversation([message(2, 'Recovered reply')]))}
  await act(async () => { tree = create(panel(api)) })
  expect(snapshot()).toContain('Deleted source')
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(snapshot()).toContain('Renamed app author')
  expect(snapshot()).toContain('Renamed source author')
  expect(snapshot()).not.toContain('Deleted source')
  expect(snapshot()).not.toContain('Old app author')
  expect(snapshot()).not.toContain('Old source author')

  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(tree!.root.findAllByType('article')).toHaveLength(0)
  expect(snapshot()).toContain('Dropped response')
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(snapshot()).toContain('Recovered reply')
})

test('mounted rows follow emoji replacement, image failure and locale changes', async () => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  let emoji: CustomEmoji[] = []
  vi.stubGlobal('fetch', async () => ({ok: true, json: async () => ({emoji})}))
  const load = () => loadCustomEmoji('https://emoji.invalid', 'synthetic-token', 'emoji-test')
  const replace = (path: string) => { emoji = [{name: 'demo', url: `https://emoji.invalid/${path}`, by: null, createdAt}] }
  const api = {orgId: 'emoji-test', conversation: vi.fn().mockResolvedValue(conversation([message(1, ':demo:')], {
    channel: 'b:source', threadId: 'source', messages: [{id: 's1', body: 'Source :demo:', createdAt}],
  }))}
  const images = () => tree!.root.findAllByType('img')
  changeLocale('en')
  await load()
  await act(async () => { tree = create(panel(api)) })
  expect(images()).toHaveLength(0)
  replace('first.png')
  await act(async () => { await load() })
  expect(images().map(image => image.props.src)).toEqual(Array(2).fill('https://emoji.invalid/first.png'))
  replace('replacement.png')
  await act(async () => { await load() })
  expect(images().map(image => image.props.src)).toEqual(Array(2).fill('https://emoji.invalid/replacement.png'))
  await act(async () => { images()[0].props.onError() })
  expect(images()).toHaveLength(0)
  expect(snapshot()).toContain(':demo:')

  await act(async () => { changeLocale('ja') })
  expect(tree!.root.findAllByType('time').map(time => time.children[0])).toEqual(Array(2).fill(new Date(createdAt).toLocaleString('ja')))
  expect(api.conversation).toHaveBeenCalledTimes(1)
})

test('changing workspace or account ignores delayed reads with reused message IDs', async () => {
  const oldSource = {channel: 'b:old', threadId: 'source', messages: [{id: 's1', body: 'Previous source', createdAt}]}
  let release!: (value: AppConversation) => void
  const old = {orgId: 'old', conversation: vi.fn()
    .mockResolvedValueOnce(conversation([message(1, 'Previous workspace')], oldSource))
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve }))}
  await act(async () => { tree = create(panel(old)) })
  act(refresh)

  const workspace = {orgId: 'new', conversation: vi.fn().mockResolvedValue(conversation([message(1, 'Current workspace')]))}
  await act(async () => { tree!.update(panel(workspace)) })
  await act(async () => release(conversation([message(1, 'Late reply')], oldSource)))
  expect(snapshot()).toContain('Current workspace')
  expect(snapshot()).not.toMatch(/Previous workspace|Previous source|Late reply/)

  const deniedAccount = {orgId: 'new', conversation: vi.fn().mockRejectedValue(new Error('Access revoked'))}
  await act(async () => { tree!.update(panel(deniedAccount)) })
  expect(tree!.root.findAllByType('article')).toHaveLength(0)
  expect(snapshot()).toContain('Access revoked')
})


test('a page that was in flight before access was denied cannot restore history', async () => {
  let finishEarlier!: (value: AppConversation) => void
  const source = {channel: 'b:source', threadId: 'source', messages: [{id: 's1', body: 'Source to clear', createdAt}]}
  const api = {orgId: 'test', conversation: vi.fn()
    .mockResolvedValueOnce({...conversation([message(2, 'Latest to clear')], source), hasMore: true})
    .mockImplementationOnce(() => new Promise(resolve => { finishEarlier = resolve }))
    .mockRejectedValueOnce(new Error('Access revoked'))}
  await act(async () => { tree = create(panel(api)) })
  act(() => tree!.root.findAllByType('button').find(button => button.children.includes('Earlier messages'))!.props.onClick())
  await act(async () => refresh())
  await act(async () => finishEarlier(conversation([message(1, 'Earlier restricted history')])))
  expect(tree!.root.findAllByType('article')).toHaveLength(0)
  expect(snapshot()).toContain('Access revoked')
})

test('the next poll moves retained source, earlier and new messages to the same local zone', async () => {
  vi.useFakeTimers()
  const DateTimeFormat = Intl.DateTimeFormat
  let timeZone = 'America/New_York'
  vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locale, options) {
    return new DateTimeFormat(locale, {timeZone, ...options})
  })
  const local = Date.prototype.toLocaleString
  vi.spyOn(Date.prototype, 'toLocaleString').mockImplementation(function (this: Date, locale, options) {
    return local.call(this, locale, {timeZone, ...options})
  })
  const source = {channel: 'b:source', threadId: 'source', messages: [{id: 's1', body: 'Source', createdAt}]}
  const api = {orgId: 'test', conversation: vi.fn()
    .mockResolvedValueOnce({...conversation([message(2, 'Recent')], source), hasMore: true})
    .mockResolvedValueOnce(conversation([message(1, 'Older')]))
    .mockResolvedValue(conversation([message(2, 'Recent'), message(3, 'New')], source))}
  await act(async () => { tree = create(panel(api)) })
  await act(async () => tree!.root.findByProps({className:'pill-btn quiet'}).props.onClick())
  const times = () => tree!.root.findAllByType('time').map(time => time.children[0])
  const expected = () => local.call(new Date(createdAt), 'en', {timeZone})
  expect(times()).toEqual(Array(3).fill(expected()))
  timeZone = 'Asia/Kolkata'
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(times()).toEqual(Array(4).fill(expected()))
  timeZone = 'UTC'
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(times()).toEqual(Array(4).fill(expected()))
})

test('300 unchanged messages cost no rich formatting on a poll and only two calls on edit plus reply', async () => {
  vi.useFakeTimers()
  const rich = vi.spyOn(MessageParts, 'renderRich')
  const rows = Array.from({length:300}, (_, i) => message(i+1, 'Existing'))
  const api = {orgId:'test', conversation:vi.fn().mockImplementation(() => response(conversation(rows)))}
  await act(async () => { tree = create(panel(api)) })
  rich.mockClear()
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(rich).not.toHaveBeenCalled()
  rows.splice(299, 1, message(300, 'Edited'), message(301, 'Reply'))
  await act(async () => activity())
  expect(rich).toHaveBeenCalledTimes(2)
})
