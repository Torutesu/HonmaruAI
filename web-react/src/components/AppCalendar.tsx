import React, { useRef, useState } from 'react'
import { Icon } from './Icon'
import { useT } from '../utils/i18n'
import { cellText, type Column, type Row, type View, type Table } from '../utils/harness'
import { enterKey } from '../utils/keys'
import { instantFromLocalDateTime, localDateTimeInZone, timeInZone, yearMonthInZone } from '../utils/zonedDateTime'

// Calendar dates are all-day values, never parsed in the browser's timezone.
export function monthDays(month: string): Array<string | null> {
  const [year, number] = month.split('-').map(Number)
  const first = new Date(Date.UTC(year, number - 1, 1))
  const count = new Date(Date.UTC(year, number, 0)).getUTCDate()
  return [...Array(first.getUTCDay()).fill(null), ...Array.from({ length: count }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`)]
}
export function shiftMonth(month: string, delta: number) {
  const [year, number] = month.split('-').map(Number)
  return new Date(Date.UTC(year, number - 1 + delta, 1)).toISOString().slice(0, 7)
}
export function AppCalendar({ view, table, onMove, onOpen, displayCellText = cellText }: { view: View; table: Table; onOpen?: (row: Row) => void; onMove: (row: Row, date: string) => void | Promise<Row | undefined>; displayCellText?: (column: Column, value: unknown) => string }) {
  const t = useT()
  const dateColumn = table.columns.find(c => c.id === view.dateColumn)
  const timeZone = view.timeZone || 'UTC'
  const activeDate = useRef<{ rowId: string; input: HTMLInputElement } | null>(null)
  const [month, setMonth] = useState(() => {
    return dateColumn?.type === 'datetime' ? yearMonthInZone(new Date(), timeZone) : (() => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}` })()
  })
  const title = table.columns.find(c => c.type === 'text') || table.columns[0]
  const event = (row: Row) => {
    const label = (title ? displayCellText(title, row.values[title.id]) : '') || t('No value')
    const datetime = dateColumn?.type === 'datetime'
    const saved = String(row.values[view.dateColumn!] || '')
    const value = datetime ? localDateTimeInZone(saved, timeZone) : saved
    return <div className="hx-card" key={row.id}>
      <div className="hx-card-title">{onOpen ? <button className="hx-record-title"
        onMouseDown={e => {
          // A quick save could move this button before the click reaches it.
          if (activeDate.current?.rowId === row.id) e.preventDefault()
        }}
        onClick={() => { activeDate.current?.input.blur();onOpen(row) }}
        aria-label={`${label}の詳細を開く`}>{label}<Icon name="maximize" size={13}/></button> : label}</div>
      {dateColumn?.type==='datetime'&&typeof row.values[view.dateColumn!] === 'string'&&<time className="hx-calendar-event-time" dateTime={String(row.values[view.dateColumn!])}>{timeInZone(String(row.values[view.dateColumn!]),timeZone)} · {timeZone}</time>}
      <input key={`${view.dateColumn}:${value}`} type={datetime ? 'datetime-local' : 'date'} step={datetime ? 1 : undefined}
        className="hx-cell-input" aria-label={t(datetime ? 'Date and time' : 'Date')} defaultValue={value}
        onFocus={e => { activeDate.current = { rowId: row.id, input: e.currentTarget } }}
        onBlur={e => {
          const input = e.currentTarget
          if (activeDate.current?.input === input) activeDate.current = null
          const draft = input.value
          const valid = input.validity.valid
          input.value = value
          // The browser can omit zero seconds from the input value.
          if (!valid || draft === value || (datetime && `${draft}:00` === value)) return
          const next = datetime ? instantFromLocalDateTime(draft, timeZone) : /^\d{4}-\d{2}-\d{2}$/.test(draft) ? draft : null
          if (next) {
            const original = input.value
            const move = onMove(row, next)
            if (move) void move.then(saved => {
              if (!saved && input.value === original) input.value = draft
            })
          }
        }}
        onKeyDown={e => {
          if (enterKey(e)) {
            e.preventDefault()
            e.currentTarget.blur()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            e.currentTarget.value = value
          }
        }} />
    </div>
  }
  return <section aria-label={view.name}>
    <div className="hx-tabs">
      <button aria-label={t('Previous month')} onClick={() => setMonth(shiftMonth(month, -1))}>‹</button>
      <input type="month" aria-label={t('Month')} value={month} onChange={e => { if (/^\d{4}-\d{2}$/.test(e.target.value)) setMonth(e.target.value) }} />
      <button aria-label={t('Next month')} onClick={() => setMonth(shiftMonth(month, 1))}>›</button>
    </div>
    <div className="hx-calendar-scroll"><div className="hx-calendar">
      {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => <strong key={day}>{t(day)}</strong>)}
      {monthDays(month).map((day, index) => <div className="hx-calendar-day" key={day || `blank-${index}`}>
        {day && <><time dateTime={day}>{Number(day.slice(-2))}</time>{(view.days?.find(d => d.date === day)?.rows || []).map(event)}</>}
      </div>)}
    </div></div>
    {!!view.undated?.length && <div><h3>{t('No date')}</h3>{view.undated.map(event)}</div>}
  </section>
}
