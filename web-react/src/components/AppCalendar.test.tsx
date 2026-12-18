import { expect, test } from 'vitest'
import { monthDays, shiftMonth } from './AppCalendar'

test('calendar month boundaries are stable across leap years and year changes', () => {
  expect(monthDays('2028-02').filter(Boolean)).toHaveLength(29)
  expect(monthDays('2027-02').filter(Boolean)).toHaveLength(28)
  expect(monthDays('2026-10')[4]).toBe('2026-10-01')
  expect(shiftMonth('2026-12', 1)).toBe('2027-01')
  expect(shiftMonth('2026-01', -1)).toBe('2025-12')
})

import React from 'react'
import { act, create } from 'react-test-renderer'
import { vi } from 'vitest'
import { AppCalendar } from './AppCalendar'
import {instantFromLocalDateTime,localDateTimeInZone} from '../utils/zonedDateTime'
vi.mock('../utils/i18n', () => ({ useT: () => (text: string) => text }))

test('calendar displays dated and undated records and sends date edits to the caller', () => {
  const onMove = vi.fn(), onOpen = vi.fn()
  const dated = { id: 'r1', values: { name: 'Invoice', due: '2028-02-29' }, updatedAt: '' }
  const undated = { id: 'r2', values: { name: 'Draft' }, updatedAt: '' }
  let tree: ReturnType<typeof create>
  act(() => { tree = create(<AppCalendar view={{ id: 'v', type: 'calendar', name: 'Calendar', dateColumn: 'due', days: [{ date: '2028-02-29', rows: [dated] }], undated: [undated] }} table={{ id: 't', name: 'Tasks', columns: [{ id: 'name', name: 'Name', type: 'text' }, { id: 'due', name: 'Due', type: 'date' }] }} onMove={onMove} onOpen={onOpen} />) })
  act(() => tree!.root.findByProps({ type: 'month' }).props.onChange({ target: { value: '2028-02' } }))
  expect(JSON.stringify(tree!.toJSON())).toContain('Invoice')
  expect(JSON.stringify(tree!.toJSON())).toContain('Draft')
  act(() => tree!.root.findAllByProps({ type: 'date' })[0].props.onBlur({ currentTarget: { value: '2028-03-01', validity: { valid: true } } }))
  expect(onMove).toHaveBeenCalledExactlyOnceWith(dated, '2028-03-01')
  act(()=>tree!.root.findByProps({'aria-label':'Invoiceの詳細を開く'}).props.onClick())
  expect(onOpen).toHaveBeenCalledWith(dated)
  act(()=>tree!.root.findByProps({'aria-label':'Draftの詳細を開く'}).props.onClick())
  expect(onOpen).toHaveBeenLastCalledWith(undated)
  act(() => tree!.unmount())
})

test('calendar formats titles without an open action and keeps preferring text columns', () => {
  const row = {id:'r',values:{customer:'id-1',name:'Invoice'},updatedAt:''}
  const format = vi.fn((_column, value) => String(value).toUpperCase())
  let tree: ReturnType<typeof create>
  act(()=>{tree=create(<AppCalendar view={{id:'v',type:'calendar',name:'Calendar',dateColumn:'due',undated:[row]}} table={{id:'t',name:'Tasks',columns:[{id:'customer',name:'Customer',type:'relation',targetEntity:'customers'},{id:'name',name:'Name',type:'text'},{id:'due',name:'Due',type:'date'}]}} onMove={vi.fn()} displayCellText={format}/>)})
  expect(tree!.root.findByProps({className:'hx-card-title'}).children).toEqual(['INVOICE'])
  expect(format).toHaveBeenCalledWith(expect.objectContaining({id:'name'}),'Invoice')
  act(()=>tree!.unmount())
})

test('calendar waits for date entry to finish and discards cancelled or incomplete edits', () => {
  const onMove = vi.fn()
  const row = { id: 'r', values: { due: '2028-02-18' }, updatedAt: '' }
  let tree: ReturnType<typeof create>
  act(() => { tree = create(<AppCalendar view={{ id: 'v', type: 'calendar', name: 'Calendar', dateColumn: 'due', days: [{ date: '2028-02-18', rows: [row] }] }} table={{ id: 't', name: 'Tasks', columns: [{ id: 'due', name: 'Due', type: 'date' }] }} onMove={onMove} />) })
  act(() => tree!.root.findByProps({ type: 'month' }).props.onChange({ target: { value: '2028-02' } }))
  const editor = tree!.root.findByProps({ type: 'date' })
  const input = {
    value: row.values.due,
    validity: { valid: true },
    blur: () => editor.props.onBlur({ currentTarget: input }),
  }
  const change = (value: string) => act(() => {
    input.value = value
    editor.props.onChange?.({ target: input, currentTarget: input })
  })
  const press = (key: string) => act(() => editor.props.onKeyDown({
    key, currentTarget: input, preventDefault: vi.fn(), stopPropagation: vi.fn(),
  }))

  change('2028-02-02')
  change('2028-02-25')
  expect(onMove).not.toHaveBeenCalled()
  press('Escape')
  expect(input.value).toBe('2028-02-18')
  act(input.blur)
  expect(onMove).not.toHaveBeenCalled()

  change('')
  act(input.blur)
  expect(onMove).not.toHaveBeenCalled()

  change('0002-02-18')
  change('2030-02-18')
  expect(onMove).not.toHaveBeenCalled()
  press('Enter')
  act(input.blur)
  expect(onMove).toHaveBeenCalledExactlyOnceWith(row, '2030-02-18')
  act(() => tree!.unmount())
})

test('datetime values round-trip in the selected timezone and calendar edits preserve the instant contract', () => {
  expect(localDateTimeInZone('2028-03-01T00:30:00.000Z','America/Los_Angeles')).toBe('2028-02-29T16:30:00')
  expect(instantFromLocalDateTime('2026-11-01T01:30:00','America/Los_Angeles')).toBe('2026-11-01T08:30:00.000Z')
  expect(instantFromLocalDateTime('2026-03-08T02:30:00','America/Los_Angeles')).toBe('2026-03-08T10:30:00.000Z')
  const onMove=vi.fn(),row={id:'r',values:{starts:'2028-03-01T00:30:00.000Z',name:'Launch'},updatedAt:''}
  let tree:ReturnType<typeof create>
  act(()=>{tree=create(<AppCalendar view={{id:'v',type:'calendar',name:'Calendar',dateColumn:'starts',timeZone:'America/Los_Angeles',days:[{date:'2028-02-29',rows:[row]}]}} table={{id:'t',name:'Events',columns:[{id:'name',name:'Name',type:'text'},{id:'starts',name:'Starts',type:'datetime'}]}} onMove={onMove}/>)})
  act(()=>tree!.root.findByProps({type:'month'}).props.onChange({target:{value:'2028-02'}}))
  const editor=tree!.root.findByProps({type:'datetime-local'})
  expect(editor.props.defaultValue).toBe('2028-02-29T16:30:00')
  act(()=>editor.props.onBlur({currentTarget:{value:'2028-02-29T16:30',validity:{valid:true}}}))
  expect(onMove).not.toHaveBeenCalled()
  act(()=>editor.props.onBlur({currentTarget:{value:'2028-02-29T17:00',validity:{valid:true}}}))
  expect(onMove).toHaveBeenCalledExactlyOnceWith(row,'2028-03-01T01:00:00.000Z')
  expect(JSON.stringify(tree!.toJSON())).toContain('America/Los_Angeles')
  act(()=>tree!.unmount())
})
