import React from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, expect, test, vi } from 'vitest'
import { AppView } from './Harness'
import { systemDateFormatter } from '../utils/systemColumns'
import type { HarnessApi, Row } from '../utils/harness'

vi.mock('../utils/appPins', () => ({ useAppPins: () => ({ pins: [], toggle: vi.fn() }) }))

const beforeDst = '2026-03-08T06:59:59Z'
const afterDst = '2026-03-08T07:00:00Z'
const rows: Row[] = [
  { id: 'valid', values: { title: 'Valid' }, createdAt: beforeDst, updatedAt: afterDst },
  { id: 'missing', values: { title: 'Missing' }, createdAt: 'invalid-date', updatedAt: '' },
]
const timestampColumns = ['$row.createdAt', '$row.updatedAt']
const timestampFormatterCalls = (calls: unknown[][]) => calls.filter(([locale]) => locale === 'ja-JP')
let tree: ReturnType<typeof create> | undefined

afterEach(() => {
  if (tree) act(() => tree?.unmount())
  tree = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(showDates: boolean) {
  vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' })
  const view = { id: 'all', type: 'table', name: 'All', rows }
  const app = { id: 'tasks', name: 'Tasks', tableId: 'tasks', version: 1, channels: [], definition: { views: [view] } }
  const table = { id: 'tasks', name: 'Tasks', columns: [{ id: 'title', name: 'Title', type: 'text' }] }
  const api = {
    app: vi.fn().mockResolvedValue({ app, table, rows, views: [view], canCustomize: false }),
    personalViews: vi.fn().mockResolvedValue({
      revision: 0, views: [], computed: [],
      layouts: { all: { order: ['title', ...timestampColumns], hidden: showDates ? [] : timestampColumns, widths: {} } },
    }),
    conversation: vi.fn().mockResolvedValue({ messages: [], annotations: [] }),
    conversationNotifications: vi.fn().mockResolvedValue({ items: [] }),
  } satisfies Partial<HarnessApi>
  await act(async () => {
    tree = create(<AppView api={api as unknown as HarnessApi} appId="tasks" initialSection="data"
      httpBase="https://example.invalid" orgId="team:one" sessionToken="test" onBack={() => {}} onClose={() => {}} />)
  })
  const root = tree!.root
  return {
    openSearch: () => act(() => root.findByProps({ className: 'hx-floating-search pill-btn quiet' }).props.onClick()),
    search: (value: string) => act(() => root.findByProps({ type: 'search' }).props.onChange({ target: { value } })),
    visibleRows: () => root.findAllByType('tr').map(row => row.props['data-row']).filter(Boolean),
    systemCells: () => root.findAllByProps({ className: 'hx-system-cell' }).map(cell => cell.children.join('')),
  }
}

test('visible grid timestamps share one formatter per render and pick up a changed time zone', async () => {
  const DateTimeFormat = Intl.DateTimeFormat
  let timeZone = 'America/New_York'
  const formatter = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locale, options) {
    return new DateTimeFormat(locale, { ...options, timeZone })
  })
  const grid = await mount(true)
  expect(grid.systemCells()).toEqual(['2026/03/08 01:59:59', '2026/03/08 03:00:00', '—', '—'])

  formatter.mockClear()
  timeZone = 'Asia/Kolkata'
  grid.openSearch()
  expect(timestampFormatterCalls(formatter.mock.calls)).toHaveLength(1)
  expect(grid.systemCells()).toEqual(['2026/03/08 12:29:59', '2026/03/08 12:30:00', '—', '—'])

  formatter.mockClear()
  grid.search('2026/03/08 12:30:00')
  expect(timestampFormatterCalls(formatter.mock.calls)).toHaveLength(1)
  expect(grid.visibleRows()).toEqual(['valid'])
  expect(grid.systemCells()).toEqual(['2026/03/08 12:29:59', '2026/03/08 12:30:00'])
  grid.search('')
  expect(grid.visibleRows()).toEqual(['valid', 'missing'])
})

test('hidden timestamps stay searchable without formatting cells on Search open', async () => {
  const localTimestamp = systemDateFormatter().format(new Date(beforeDst))
  const formatter = vi.spyOn(Intl, 'DateTimeFormat')
  const grid = await mount(false)
  expect(grid.systemCells()).toEqual([])

  formatter.mockClear()
  grid.openSearch()
  expect(timestampFormatterCalls(formatter.mock.calls)).toHaveLength(0)

  for (const query of [localTimestamp, afterDst]) {
    grid.search(query)
    expect(grid.visibleRows()).toEqual(['valid'])
    expect(grid.systemCells()).toEqual([])
  }
  grid.search('—')
  expect(grid.visibleRows()).toEqual([])
  grid.search('')
  expect(grid.visibleRows()).toEqual(['valid', 'missing'])
})
