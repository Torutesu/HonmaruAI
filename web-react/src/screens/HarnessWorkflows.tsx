import {WorkflowProgramEditor} from '../components/WorkflowProgramEditor'
import {WorkflowHistory} from '../components/WorkflowHistory'
import {describeWorkflowCondition} from '../utils/workflowCondition'
import {getLocale} from '../utils/locale'
import {runDuration} from '../utils/runDuration'
import {groupRunsByStartDay,runDayLabel,runTimestampLabel} from '../utils/runHistory'
import {hashForCard,hashForThread} from '../utils/route'
import {stepLabel,triggerLabel,type WorkflowAppOption} from '../utils/workflowLabels'
import {filterKeysForColumn,filterValueText,hasRemovedFilter,newFilterKey,unresolvedFilterKeys,type FilterMap} from '../utils/workflowFilters'
import {WorkflowRunUsage} from '../components/WorkflowRunUsage'
import {WorkflowRunSummaryCard} from '../components/WorkflowRunSummary'
import {WorkflowSource} from '../components/WorkflowSource'
import {WorkflowNotices} from '../components/WorkflowNotices'
import {ScheduleTriggerFields} from '../components/ScheduleTriggerFields'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useT } from '../utils/i18n'
import { Icon } from '../components/Icon'
import {StepEditor} from '../components/WorkflowStepEditor'
import type { Workflow, Run, WorkflowRunPage, WorkflowRunSummary, Step, StepType, Trigger, TriggerType, Table, App, ConditionScalar, HeldWorkflowEvents, HarnessApi } from '../utils/harness'
import { HarnessApiError } from '../utils/harness'
import { Shell, useApi, useAct, type HarnessProps } from './HarnessShared'

// Workflows (docs/kylon-gap-plan.md): a trigger and the steps after it,
// built from a form rather than a graph, with every run and every step's
// outcome kept where anyone can read it.

const WEBHOOK_SENDER_EXAMPLE = `const { createHmac, randomUUID } = require('node:crypto')

const endpoint = new URL(process.env.HONMARU_WEBHOOK_URL)
const secret = process.env.HONMARU_WEBHOOK_SECRET
endpoint.searchParams.delete('secret')

const eventId = randomUUID() // Reuse this ID and the same body when retrying
const body = JSON.stringify({ orderId: 'order-123' })
const timestamp = String(Math.floor(Date.now() / 1000))
const signature = createHmac('sha256', secret)
  .update(\`${'${timestamp}.${eventId}.${body}'}\`)
  .digest('hex')

const response = await fetch(endpoint, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-hook-secret': secret,
    'x-webhook-timestamp': timestamp,
    'x-webhook-event-id': eventId,
    'x-webhook-signature': \`v1=\${signature}\`,
  },
  body,
})
console.log(response.status, await response.json())`

function HeldEventPreview({ receivedAt, load }: { receivedAt: string; load: () => Promise<{ event: { input: unknown } }> }) {
  const t = useT()
  const [payload, setPayload] = useState<{ input: unknown } | null>(null)
  const pending = useRef(false)
  const { busy, error, act } = useAct()
  const readPayload = () => {
    if (payload || pending.current) return
    pending.current = true
    void act('payload', async () => {
      try { setPayload((await load()).event) } finally { pending.current = false }
    })
  }
  return <details className="hx-run-detail" onToggle={event => { if (event.currentTarget.open) readPayload() }}>
    <summary>{new Date(receivedAt).toLocaleString()} · {t('Received payload')}</summary>
    {busy && <p role="status">{t('Loading…')}</p>}
    {error && <div><p role="alert">{error}</p><button type="button" disabled={!!busy} onClick={readPayload}>{t('Retry')}</button></div>}
    {payload && <pre className="hx-held-payload">{JSON.stringify(payload.input, null, 2)}</pre>}
  </details>
}

function HeldEventSelectionList({ api, workflowId, events, pageOffset, selection, onToggle }: {
  api: HarnessApi
  workflowId: string
  events: Array<{ id: string; receivedAt: string }>
  pageOffset: number
  selection: string[]
  onToggle: (eventId: string) => void
}) {
  const t = useT()
  return <ul className="hx-held-event-list" aria-label={t('Held events')}>
    {events.map((event, index) => {
      const number = pageOffset + index + 1
      return <li key={event.id}>
        <label><input type="checkbox" aria-label={t('Select held event {number}', { number })} checked={selection.includes(event.id)} onChange={() => onToggle(event.id)} />
          {t('Held event {number}', { number })} · {new Date(event.receivedAt).toLocaleString()}</label>
        <HeldEventPreview receivedAt={event.receivedAt} load={() => api.heldWorkflowEvent(workflowId, event.id)} />
      </li>
    })}
  </ul>
}

interface AgentFace { id: string; handle: string; name: string; emoji?: string | null }
interface AppTriggerChoice extends WorkflowAppOption { app: App }

const blankStep = (type: StepType): Step => ({ type, ...(type === 'followup' ? { minutes: 1440 } : {}) })

function SavedFilters({where,table,onRemove,disabled}:{where:FilterMap;table?:Table;onRemove:(key:string)=>void;disabled:boolean}) {
  const t=useT()
  const [confirmKey,setConfirmKey]=useState<string|null>(null)
  if (!Object.keys(where).length) return null
  return <div className="row-sub">
    <strong>{t('Execution condition')}</strong>
    <dl>{Object.entries(where).map(([key,value])=>{
      const name=table?.columns.find(c=>c.id===key||c.name.toLowerCase()===key.toLowerCase())?.name||key
      return <React.Fragment key={key}>
        <dt>{name}{name!==key&&<small> ({key})</small>}</dt>
        <dd><span>{filterValueText(value)}</span>{confirmKey===key?<div>
          <p role="alert">{t('Removing this condition may cause the workflow to run for more records.')}</p>
          <button type="button" disabled={disabled} onClick={()=>setConfirmKey(null)}>{t('Cancel')}</button>
          <button type="button" disabled={disabled} onClick={()=>{onRemove(key);setConfirmKey(null)}}>{t('Remove condition')}</button>
        </div>:<button type="button" disabled={disabled} aria-label={`${t('Remove condition')}: ${key}`} onClick={()=>setConfirmKey(key)}>{t('Remove condition')}</button>}</dd>
      </React.Fragment>
    })}</dl>
    {Object.values(where).some(value=>Array.isArray(value)&&!value.length)&&<p role="alert">{t('An empty candidate list matches no records.')}</p>}
    {table&&unresolvedFilterKeys(where,table.columns).length>0&&<p role="alert">{t('Some saved condition fields are unavailable. Repair them before saving.')}</p>}
  </div>
}


function Builder({ api, tables, agents, triggerApps, onSave, onCancel, busy, initial }: { api:HarnessApi; initial?: Workflow; tables: Table[]; agents: AgentFace[]; triggerApps:AppTriggerChoice[]; onSave: (w: { name: string; trigger: Trigger; steps: Step[] }) => void; onCancel: () => void; busy: boolean }) {
  const t = useT()
  const [name, setName] = useState(initial?.name || '')
  const [trigger, setTrigger] = useState<Trigger>(initial ? structuredClone(initial.trigger) : { type: 'manual' })
  const [clearedFilters,setClearedFilters]=useState<'row'|'app_record_change'|null>(null)
  const [format,setFormat]=useState(initial?.steps[0]?.type==='code'?'code':'form')
  const [formSteps,setSteps]=useState<Step[]>(initial?.steps[0]?.type!=='code'&&initial?structuredClone(initial.steps):[blankStep('post')])
  const [program,setProgram]=useState<Step>(initial?.steps[0]?.type==='code'?structuredClone(initial.steps[0]):{type:'code',code:'console.log("Hello from your workflow");'})
  const steps=format==='code'?[program]:formSteps
  const programHasSource=Boolean(program.sourceAppId||program.sourceEntityId||program.sourceTableId||program.sourceTables!==undefined)
  const programSources=(program.sourceTables??(program.sourceEntityId&&program.sourceTableId?[{appId:program.sourceAppId,entityId:program.sourceEntityId,tableId:program.sourceTableId}]:[])).map(source=>({...source,appId:source.appId||program.sourceAppId||''}))
  const programSourceValid=!programHasSource||Boolean(programSources.length>0&&programSources.length<=20&&new Set(programSources.map(source=>`${source.appId}\0${source.entityId}`)).size===programSources.length&&programSources.every(source=>triggerApps.some(choice=>choice.app.id===source.appId&&choice.entities.some(entity=>entity.key===source.entityId&&entity.table.id===source.tableId))))
  const programValid=format!=='code'||Boolean(program.gatewayId&&program.code?.trim()&&new TextEncoder().encode(program.code).length<=48000&&programSourceValid)
  const appTriggerValid=trigger.type!=='app_record_change'||Boolean(trigger.appId&&trigger.entityId&&trigger.events?.length)
  const scheduleValid = trigger.type !== 'schedule' || (()=>{
    if (trigger.kind === 'every') return Number.isSafeInteger(trigger.everyMs) && trigger.everyMs! >= 600000 && trigger.everyMs! <= 8640000000000000-Date.now()
    if (trigger.kind === 'at') return Boolean(trigger.at && Number.isFinite(Date.parse(trigger.at)) && Date.parse(trigger.at) > Date.now())
    if (trigger.kind === 'cron') {
      try { new Intl.DateTimeFormat('en',{timeZone:trigger.timezone}); } catch { return false }
      return Boolean(trigger.expr?.trim()) && trigger.expr!.trim().split(/\s+/).length === 5
    }
    try { new Intl.DateTimeFormat('en',{timeZone:trigger.timezone}); } catch { return false }
    return Boolean(trigger.timezone?.trim()) && Number.isInteger(trigger.hour) && trigger.hour!>=0 && trigger.hour!<=23 && Number.isInteger(trigger.minute) && trigger.minute!>=0 && trigger.minute!<=59
  })()
  // This editor updates a live workflow directly. Compare with the loaded
  // definition so a removed predicate stays visible until it is restored.
  const originalTrigger = initial?.trigger
  const originalWhere = originalTrigger?.type==='row' ? originalTrigger.where : originalTrigger?.type==='app_record_change' ? originalTrigger.when?.where : undefined
  const currentWhere = trigger.type==='row' ? trigger.where : trigger.type==='app_record_change' ? trigger.when?.where : undefined
  const removedWatchedColumn = Boolean(originalTrigger?.type==='row' && trigger.type==='row' && originalTrigger.column && !trigger.column)
  const table = tables.find((x) => x.id === trigger.tableId)
  const whereCol = table?.columns.find((c) => c.type === 'select')
  // Older/API-created workflows can hold scalar, multi-value and multi-field
  // predicates. Keep their original keys and values unless the user edits one.
  const rowWhere = trigger.where as FilterMap | undefined
  const rowKeys = whereCol && table ? filterKeysForColumn(rowWhere,table.columns,whereCol) : []
  const rowKey = rowKeys[0] || (whereCol && table ? newFilterKey(table.columns,whereCol) : undefined)
  const rowValue = rowKeys.length===1 ? rowWhere?.[rowKeys[0]] : undefined
  const rowValues = rowValue===undefined ? [] : Array.isArray(rowValue) ? rowValue : [rowValue]
  const rowEditable = Boolean(rowKey) && (rowKeys.length===0 || rowKeys.length===1 && rowValues.length===1 && typeof rowValues[0]==='string' && Boolean(whereCol?.options?.includes(rowValues[0])))
  const saveRowCondition = (value:string) => {
    if (!rowKey || !rowEditable) return
    const where = {...rowWhere}
    if (value) Object.defineProperty(where,rowKey,{value:[value],enumerable:true,configurable:true,writable:true}); else delete where[rowKey]
    if(value)setClearedFilters(null)
    else if(rowKeys.length && !Object.keys(where).length)setClearedFilters('row')
    // The public Trigger type predates scalar filters; unchanged predicates
    // still go back to the server in their original representation.
    setTrigger({...trigger,where:Object.keys(where).length ? where as Trigger['where'] : undefined})
  }
  const triggerApp = triggerApps.find(option => option.app.id === trigger.appId)
  const triggerEntity = triggerApp?.entities.find(entity => entity.key === trigger.entityId)
  const sameSource = originalTrigger?.type==='row' && trigger.type==='row' ? originalTrigger.tableId===trigger.tableId : originalTrigger?.type==='app_record_change' && trigger.type==='app_record_change' ? originalTrigger.appId===trigger.appId && originalTrigger.entityId===trigger.entityId : false
  const conditionColumns = sameSource ? (trigger.type==='row' ? table?.columns : triggerEntity?.table.columns) : undefined
  const removedSavedFilter = Boolean(originalWhere && originalTrigger?.type===trigger.type && hasRemovedFilter(originalWhere as FilterMap,currentWhere as FilterMap | undefined,conditionColumns))
  const setAppWhere = (key:string,value:ConditionScalar|ConditionScalar[]|undefined) => {
    const where={...trigger.when?.where}
    const hadKey=Object.hasOwn(where,key)
    if(value===undefined || (Array.isArray(value)&&!value.length)) delete where[key]; else Object.defineProperty(where,key,{value,enumerable:true,configurable:true,writable:true})
    if(value!==undefined && (!Array.isArray(value)||value.length))setClearedFilters(null)
    else if(hadKey&&!Object.keys(where).length)setClearedFilters('app_record_change')
    setTrigger({...trigger,when:Object.keys(where).length?{where}:undefined})
  }
  const removeRowFilter = (key:string) => {
    if (!rowWhere || !Object.hasOwn(rowWhere,key)) return
    const where={...rowWhere}; delete where[key]
    if (!Object.keys(where).length) setClearedFilters('row')
    setTrigger({...trigger,where:Object.keys(where).length ? where as Trigger['where'] : undefined})
  }
  const removeAppFilter = (key:string) => {
    if (!trigger.when?.where || !Object.hasOwn(trigger.when.where,key)) return
    if (Object.keys(trigger.when.where).length===1) setClearedFilters('app_record_change')
    setAppWhere(key,undefined)
  }
  const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return 'UTC' } })()
  return (
    <div className="hx-builder">
      <input className="hx-cell-input hx-title-input" placeholder={t('Workflow name')} value={name} onChange={(e) => setName(e.target.value)} aria-label={t('Workflow name')} />
      <div className="rows-title">{t('Trigger')}</div>
      <div className="hx-step">
        <select value={trigger.type} onChange={(e) => {
          const type = e.target.value as TriggerType
          setClearedFilters(null)
          setTrigger(type === 'schedule' ? { type, cadence: 'weekdays', hour: 9, minute: 0, timezone: tz } : type === 'row' ? { type, on: 'changed', tableId: tables[0]?.id } : type === 'app_record_change' ? {type,appId:triggerApps[0]?.app.id,entityId:triggerApps[0]?.entities[0]?.key,events:['insert','update']} : { type })
        }} aria-label={t('Trigger')}>
          <option value="manual">{t('By hand')}</option>
          <option value="schedule">{t('On a schedule')}</option>
          <option value="webhook">{t('A webhook')}</option>
          <option value="row">{t('A table row event')}</option>
          <option value="app_record_change">{t('An app record changes')}</option>
        </select>
        {trigger.type === 'schedule' && (
          <><ScheduleTriggerFields trigger={trigger} onChange={setTrigger} legacyDefault="weekdays" />
            {!scheduleValid && <span className="form-error" role="alert">{t('Enter a valid schedule and time zone.')}</span>}
          </>
        )}
        {trigger.type === 'row' && (
          <span className="hx-inline">
            <select value={trigger.tableId || ''} onChange={(e) => {setClearedFilters(null);setTrigger({ ...trigger, tableId: e.target.value, where: undefined })}} aria-label={t('Table')}>
              {tables.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
            <select value={trigger.on} onChange={(e) => setTrigger({ ...trigger, on: e.target.value as Trigger['on'], ...(e.target.value==='deleted'?{where:undefined,column:undefined}:{}) })} aria-label={t('When')}>
              <option value="added">{t('is added')}</option>
              <option value="changed">{t('is changed')}</option>
              <option value="deleted">{t('is deleted')}</option>
              <option value="any">{t('is added or changed')}</option>
            </select>
            {whereCol && trigger.on!=='deleted' && (
              <select disabled={!rowEditable} value={rowEditable ? String(rowValues[0] ?? '') : ''} onChange={(e) => saveRowCondition(e.target.value)} aria-label={whereCol.name}>
                <option value="">{t('any {column}', { column: whereCol.name })}</option>
                {(whereCol.options || []).map((o) => <option key={o} value={o}>{whereCol.name} = {o}</option>)}
              </select>
            )}
            {trigger.on==='deleted'&&<span className="row-sub">{t('Delete events do not include record fields.')}</span>}
            {whereCol&&!rowEditable&&<span className="row-sub">{t('This condition cannot be edited here.')}</span>}
          </span>
        )}
        {(removedSavedFilter||removedWatchedColumn)&&<p role="alert">{t('A saved condition or watched column was removed. More records may trigger this workflow when saved.')}</p>}
        {trigger.type==='row'&&rowWhere&&<SavedFilters where={rowWhere} table={table} onRemove={removeRowFilter} disabled={busy}/>}
        {trigger.type==='row'&&clearedFilters==='row'&&!rowWhere&&<p role="alert">{t('All field conditions were removed. More records may trigger this workflow.')}</p>}
        {trigger.type==='row'&&rowWhere&&table&&Object.keys(rowWhere).some(key=>!rowKeys.includes(key))&&<p className="row-sub">{t('Some conditions cannot be edited here and will be preserved.')}</p>}
        {trigger.type === 'row' && tables.length === 0 && <div className="row-sub">{t('Build an app first: its table is what a row trigger watches.')}</div>}
        {trigger.type === 'app_record_change' && <div className="hx-inline">
          <select aria-label={t('App')} value={trigger.appId||''} onChange={e=>{setClearedFilters(null);const option=triggerApps.find(x=>x.app.id===e.target.value);setTrigger({type:'app_record_change',appId:e.target.value,entityId:option?.entities[0]?.key,events:trigger.events?.length?trigger.events:['insert','update']})}}>
            <option value="">{t('Choose an app')}</option>{triggerApps.map(option=><option key={option.app.id} value={option.app.id}>{option.app.name}</option>)}
          </select>
          <select aria-label={t('Entity')} value={trigger.entityId||''} onChange={e=>{setClearedFilters(null);setTrigger({...trigger,entityId:e.target.value,when:undefined})}}>
            <option value="">{t('Choose an entity')}</option>{triggerApp?.entities.map(entity=><option key={entity.key} value={entity.key}>{entity.table.name}</option>)}
          </select>
          {(['insert','update','delete'] as const).map(event=><label className="hx-inline" key={event}><input type="checkbox" checked={trigger.events?.includes(event)||false} onChange={e=>{const events=new Set(trigger.events||[]);e.target.checked?events.add(event):events.delete(event);setTrigger({...trigger,events:[...events] as Trigger['events']})}}/>{t(event==='insert'?'is added':event==='update'?'is updated':'is deleted')}</label>)}
          {trigger.when?.where&&<SavedFilters where={trigger.when.where} table={triggerEntity?.table} onRemove={removeAppFilter} disabled={busy}/>}
          {clearedFilters==='app_record_change'&&!trigger.when?.where&&<p role="alert">{t('All field conditions were removed. More records may trigger this workflow.')}</p>}
          {triggerEntity?.table.columns.map(column=>{
            const keys=filterKeysForColumn(trigger.when?.where,triggerEntity.table.columns,column), key=keys[0]||newFilterKey(triggerEntity.table.columns,column)
            const old=keys.length===1?trigger.when?.where[keys[0]]:undefined
            const values=old===undefined?[]:Array.isArray(old)?old:[old]
            const editable=Boolean(key)&&keys.length<=1&&(old===undefined||(column.type==='select'?values.length>0&&values.every(value=>typeof value==='string'&&column.options?.includes(value)):column.type==='checkbox'?typeof old==='boolean':column.type==='number'?typeof old==='number':typeof old==='string'))
            return <fieldset key={column.id}>
              <legend>{column.name}</legend>
              {column.type==='select'?<>
                {(column.options||[]).map(value=><label className="hx-inline" key={value}>
                  <input type="checkbox" disabled={!editable} checked={values.some(candidate=>candidate===value)}
                    onChange={e=>{if(key&&editable)setAppWhere(key,e.target.checked?[...values,value]:values.filter(v=>v!==value))}}/>{value}
                </label>)}
                <small>{t('Choose no values to match every value.')}</small>
              </>:column.type==='checkbox'?<label className="hx-inline">{t('Equals')}
                <select disabled={!editable} value={old===true?'true':old===false?'false':''} onChange={e=>{if(key&&editable)setAppWhere(key,e.target.value===''?undefined:e.target.value==='true')}}>
                  <option value="">{t('Any value')}</option><option value="true">{t('Checked')}</option><option value="false">{t('Unchecked')}</option>
                </select>
              </label>:<label className="hx-inline">{t('Equals')}
                <input disabled={!editable} type={column.type==='number'?'number':column.type==='date'?'date':'text'} value={editable?String(old??''):''}
                  onChange={e=>{if(key&&editable)setAppWhere(key,e.target.value===''?undefined:column.type==='number'?Number(e.target.value):e.target.value)}}/>
              </label>}
              {!editable&&<small>{t('This condition cannot be edited here.')}</small>}
            </fieldset>
          })}
          {trigger.events?.includes('delete')&&trigger.when?.where&&<span className="row-sub">{t('Delete events have no field data and do not match this condition.')}</span>}
          {!triggerApps.length&&<div className="row-sub">{t('No accessible apps are available for a record trigger.')}</div>}
        </div>}
      </div>
      <label className="hx-inline">{t('Workflow format')} <select aria-label={t('Workflow format')} value={format} onChange={event=>setFormat(event.target.value)}>
        <option value="form">{t('Form steps')}</option><option value="code">{t('TypeScript program')}</option>
      </select></label>
      {format==='code'?<WorkflowProgramEditor api={api} step={program} onChange={setProgram} sourceApps={triggerApps}/>:<>
      <div className="rows-title">{t('Steps')}</div>
      {steps.map((s, i) => (
        <StepEditor
          key={i}
          step={s}
          tables={tables}
          agents={agents}
          api={api}
          previousStepType={i > 0 ? steps[i - 1]?.type : undefined}
          triggerTable={trigger.type === 'row' ? table : trigger.type === 'app_record_change' ? triggerEntity?.table : undefined}
          onChange={(next) => setSteps(steps.map((x, j) => (j === i ? next : x)))}
          onRemove={() => setSteps(steps.filter((_, j) => j !== i))}
        />
      ))}
      <button className="pill-btn quiet" onClick={() => setSteps([...steps, blankStep('post')])}><Icon name="plus" size={14} /> {t('Add a step')}</button>
      <p className="hx-hint">{t('Steps can use what started them: {{row.Column}}, {{input.text}}, {{steps.1.output}}.')}</p>
      </>}
      <div className="playbook-add-foot">
        <button className="btn-text" onClick={onCancel}>{t('Cancel')}</button>
        <button className="pill-btn" disabled={busy || !name.trim() || steps.length === 0 || !scheduleValid || !programValid || !appTriggerValid} onClick={() => onSave({ name, trigger, steps })}>{t('Save workflow')}</button>
      </div>
    </div>
  )
}

type WorkflowProps = HarnessProps & {requestedWorkflowId?: string | null; onNavigateWorkflow?: (id?: string) => void}

export const HarnessWorkflows: React.FC<WorkflowProps> = (props) => (
  <ScopedHarnessWorkflows key={JSON.stringify([props.httpBase, props.orgId, props.sessionToken, props.requestedWorkflowId])} {...props} />
)

const ScopedHarnessWorkflows: React.FC<WorkflowProps> = (props) => {
  const t = useT()
  const api = useApi(props)
  const [workflows, setWorkflows] = useState<Workflow[] | null>(null)
  const [directoryError, setDirectoryError] = useState<string | null>(null)
  const [directoryLoading, setDirectoryLoading] = useState(true)
  const directoryRequest = useRef(0)
  const [tables, setTables] = useState<Table[]>([])
  const [triggerApps,setTriggerApps]=useState<AppTriggerChoice[]>([])
  const [agents, setAgents] = useState<AgentFace[]>([])
  const [editing, setEditing] = useState<Workflow | null>(null)
  const [building, setBuilding] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [guidedMessages,setGuidedMessages]=useState<Array<{role:'you'|'assistant';text:string}>>([])
  const [proposal,setProposal]=useState<Workflow|null>(null)
  const [refinement,setRefinement]=useState('')
  const [guidedError,setGuidedError]=useState('')
  const [manual, setManual] = useState(false)
  const [open, setOpen] = useState<{ workflow: Workflow; runs: Run[]; summary: WorkflowRunSummary; canEdit: boolean; held?: HeldWorkflowEvents; sourceThreadId?: string | null } | null>(null)
  const [runStatus,setRunStatus]=useState('')
  const [runPage,setRunPage]=useState<WorkflowRunPage|null>(null)
  const [budgetDraft,setBudgetDraft]=useState({daily:'0',weekly:'0',monthly:'0',ai24h:'0',ai7d:'0',ai30d:'0',aiAction:'warn' as 'warn'|'pause'})
  const [hook, setHook] = useState<string | null>(null)
  // The server keeps only a digest of the webhook secret, so it can be shown
  // only in the response that created it.
  const [hookSecret, setHookSecret] = useState<string | null>(null)
  const [hookAction, setHookAction] = useState<'rotate' | 'revoke' | null>(null)
  const [replaySelection, setReplaySelection] = useState<string[] | null>(null)
  const [discardSelection, setDiscardSelection] = useState<string[] | null>(null)
  const [heldPageOffset, setHeldPageOffset] = useState(0)
  const [recoveringRun, setRecoveringRun] = useState<string | null>(null)
  const [cancellingRun, setCancellingRun] = useState<string | null>(null)
  const [externalWriteCheck,setExternalWriteCheck]=useState<{runId:string;operationId:string;outcome:'sent'|'not_sent'}|null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [confirmRestore, setConfirmRestore] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const [syncError,setSyncError]=useState('')
  const detailRequest = useRef(0)
  const { busy: actionBusy, error, act } = useAct()
  const busy = actionBusy ?? (directoryLoading ? 'load' : null)
  useEffect(()=>{
    const safety=open?.workflow.safety
    if(!safety)return
    setBudgetDraft({daily:String(safety.daily_run_limit??0),weekly:String(safety.weekly_run_limit??0),monthly:String(safety.monthly_run_limit??0),ai24h:String(safety.budget?.ai?.['24h']?.limitUsd??0),ai7d:String(safety.budget?.ai?.['7d']?.limitUsd??0),ai30d:String(safety.budget?.ai?.['30d']?.limitUsd??0),aiAction:safety.budget?.ai?.action??'warn'})
  },[open?.workflow.id,open?.workflow.safety?.budget_revision])
  const activeWorkflowId=!editing&&open?.runs.some(run=>run.status==='running')?open.workflow.id:null
  useEffect(()=>{
    if(!activeWorkflowId||busy)return
    let stopped=false,timer:ReturnType<typeof setTimeout>
    const request=detailRequest.current
    const refresh=async()=>{
      try{
        const [result,page]=await Promise.all([
          api.workflow(activeWorkflowId, heldPageOffset),
          api.workflowRunsPage?.(activeWorkflowId,{limit:50,...(runStatus?{status:runStatus}:{})}) ?? Promise.resolve(null),
        ])
        if(stopped||detailRequest.current!==request)return
        setSyncError('')
        if(page)setRunPage(page)
        setOpen(current=>{
          if(current?.workflow.id!==activeWorkflowId)return current
          const recent=page?.runs??result.runs
          const recentIds=new Set(recent.map(run=>run.id))
          return {...result,runs:[...recent,...current.runs.filter(run=>!recentIds.has(run.id))],sourceThreadId:current.sourceThreadId}
        })
        if(result.runs.some(run=>run.status==='running'))timer=setTimeout(refresh,5000)
      }catch(error){
        if(stopped||detailRequest.current!==request)return
        setSyncError(error instanceof Error?error.message:String(error))
        setOpen(null)
        setWorkflows(current=>current?.filter(workflow=>workflow.id!==activeWorkflowId)??null)
      }
    }
    timer=setTimeout(refresh,5000)
    return()=>{stopped=true;clearTimeout(timer)}
  },[api,activeWorkflowId,busy,heldPageOffset,runStatus])


  const load = useCallback(async () => {
    const request = ++directoryRequest.current
    setDirectoryLoading(true)
    setWorkflows(null)
    try {
      const [w, tb, appList] = await Promise.all([api.workflows(), api.tables(), api.apps?.().catch(() => ({ apps: [] })) ?? Promise.resolve({ apps: [] })])
      if (request !== directoryRequest.current) return
      setDirectoryError(null)
      setWorkflows(w.workflows)
      setTables(tb.tables)
      const appChoices: Array<AppTriggerChoice | null> = []
      for (let index = 0; index < appList.apps.length; index += 6) {
        const batch = await Promise.all(appList.apps.slice(index, index + 6).map(async app => {
          try {
            if (!api.appDatabase) return null
            const database = await api.appDatabase(app.id)
            return { app, entities: database.entities }
          } catch { return null }
        }))
        if (request !== directoryRequest.current) return
        appChoices.push(...batch)
      }
      setTriggerApps(appChoices.filter((choice): choice is AppTriggerChoice => Boolean(choice)))
      const res = await fetch(`${props.httpBase}/channels/agents?orgId=${encodeURIComponent(props.orgId)}`, { headers: { 'x-session-token': props.sessionToken } }).catch(() => null)
      const data = res?.ok ? await res.json().catch(() => ({})) : {}
      if (request === directoryRequest.current) setAgents((data.agents || []) as AgentFace[])
    } catch (error) {
      if (request !== directoryRequest.current) return
      setWorkflows(null)
      setDirectoryError(error instanceof Error ? error.message : String(error))
    } finally {
      if (request === directoryRequest.current) setDirectoryLoading(false)
    }
  }, [api, props.httpBase, props.orgId, props.sessionToken])
  useEffect(() => {
    void load()
    return () => { directoryRequest.current++ }
  }, [load])

  const openOne = (id: string) => {
    if(props.onNavigateWorkflow && props.requestedWorkflowId!==id){props.onNavigateWorkflow(id);return Promise.resolve()}
    const request = ++detailRequest.current
    return act(`open:${id}`, async () => {
      setRunStatus(''); setRunPage(null)
      setSyncError(''); setHookAction(null); setReplaySelection(null); setDiscardSelection(null); setHeldPageOffset(0); setConfirmDelete(false); setConfirmArchive(false); setConfirmRestore(false)
      try {
        const [result,source,page] = await Promise.all([
          api.workflow(id, 0),
          api.workflowSource(id, undefined, false).catch(() => null),
          api.workflowRunsPage?.(id,{limit:50}) ?? Promise.resolve(null),
        ])
        if (detailRequest.current === request) { setOpen({...result,runs:page?.runs??result.runs,sourceThreadId:source?.source?.threadId||null}); setRunPage(page); setHeldPageOffset(result.held?.pageOffset ?? 0) }
      } catch (error) {
        if (detailRequest.current === request) throw error
      }
    })
  }
  const startGuidedPreview = async () => {
    const request=prompt.trim()
    if(!request)return
    const made=await api.previewWorkflow(request)
    setProposal(made.workflow)
    setGuidedMessages([
      {role:'you',text:request},
      {role:'assistant',text:t('I drafted a paused proposal. Review the trigger and every step below. Nothing has been saved or run yet.')},
    ])
    setGuidedError('')
  }
  const refineGuidedPreview = async () => {
    const change=refinement.trim()
    if(!change||!proposal)return
    const steps=proposal.steps.map((step,index)=>[
      `${index+1}. ${stepLabel(t,step.type)}`,
      step.text||step.prompt||step.title||step.summary||'',
      step.channel? `channel ${step.channel}`:'',
      step.agentId? `agent ${step.agentId}`:'',
      step.tableId? `table ${step.tableId}`:'',
    ].filter(Boolean).join(' — ')).join('\n')
    const request=`Original request: ${prompt.trim()}\nCurrent proposal: ${proposal.name}; ${triggerLabel(t,proposal.trigger,tables,triggerApps)}\n${steps}\nRequested change: ${change}`
    if(request.length>4000){
      setGuidedError(t('This refinement is too long to keep the original request and current plan. Start over with a shorter request or change.'));
      return
    }
    const made=await api.previewWorkflow(request)
    setProposal(made.workflow)
    setGuidedMessages(current=>[...current,{role:'you',text:change},{role:'assistant',text:t('I updated the proposal. Review the trigger and every step below. Nothing has been saved or run yet.')}])
    setRefinement('')
    setGuidedError('')
  }
  const resetGuidedSetup = () => {
    setGuidedMessages([]);setProposal(null);setRefinement('');setGuidedError('')
  }
  const saveGuidedProposal = async () => {
    if(!proposal)return
    const made=await api.createWorkflow({name:proposal.name,trigger:proposal.trigger,steps:proposal.steps,enabled:false})
    setHook(made.hookUrl||null)
    setHookSecret(made.workflow.hookSecret||null)
    setBuilding(false);setManual(false);setPrompt('');resetGuidedSetup()
    await load()
    await openOne(made.workflow.id)
  }

  const refreshOpen = async (id: string, offset = heldPageOffset) => {
    const request = detailRequest.current
    const [result,page] = await Promise.all([
      api.workflow(id, offset),
      api.workflowRunsPage?.(id,{limit:50,...(runStatus?{status:runStatus}:{})}) ?? Promise.resolve(null),
    ])
    if (detailRequest.current === request && result.workflow.id === id) {
      setOpen(current => current?.workflow.id === id ? {...result,runs:page?.runs??result.runs,sourceThreadId:current.sourceThreadId} : current)
      setRunPage(page)
      setHeldPageOffset(result.held?.pageOffset ?? 0)
      const live = result.held?.discardEventIds
      if (live) {
        setReplaySelection(current => current ? current.filter(eventId => live.includes(eventId)) : null)
        setDiscardSelection(current => current ? current.filter(eventId => live.includes(eventId)) : null)
      }
    }
  }
  useEffect(() => { if(props.requestedWorkflowId)void openOne(props.requestedWorkflowId);return()=>{detailRequest.current++} }, [])

  if (open && editing) return <Shell className="hx-resource-screen" title={t('Edit workflow')} onClose={() => { if(!busy)setEditing(null) }} nested>
    {error && <div className="form-error" role="alert">{error}</div>}
    <Builder api={api} key={editing.id} initial={editing} tables={tables} agents={agents} triggerApps={triggerApps} busy={!!busy}
      onCancel={() => { if(!busy)setEditing(null) }} onSave={draft => act('save',async()=>{
        await api.updateWorkflow(editing.id,{...draft,expectedUpdatedAt:editing.updatedAt})
        await refreshOpen(editing.id)
        setEditing(null)
      })}/>
  </Shell>

  if (open) {
    const w = open.workflow
    const budget=w.safety?.budget
    const roomArchivedPause=w.safety?.pause_reason==='room_archived'
    const budgetPause=w.safety?.pause_reason?.startsWith('budget_')===true
    const aiBudgetPause=w.safety?.pause_reason?.startsWith('budget_ai_')===true
    const aiPausedPeriod=aiBudgetPause?({budget_ai_24h:'24h',budget_ai_7d:'7d',budget_ai_30d:'30d'} as const)[w.safety?.pause_reason as 'budget_ai_24h'|'budget_ai_7d'|'budget_ai_30d']:undefined
    const pausedPeriod=budgetPause&&!aiBudgetPause?(w.safety?.pause_reason?.slice('budget_'.length) as 'daily'|'weekly'|'monthly'):null
    const pausedBudget=aiPausedPeriod?budget?.ai?.[aiPausedPeriod]:pausedPeriod?budget?.[pausedPeriod]:null
    const budgetDraftValid=['daily','weekly','monthly'].every(key=>{const value=budgetDraft[key as 'daily'|'weekly'|'monthly'];return value!==''&&Number.isSafeInteger(Number(value))&&Number(value)>=0&&Number(value)<=1_000_000})&&['ai24h','ai7d','ai30d'].every(key=>{const value=Number(budgetDraft[key as 'ai24h'|'ai7d'|'ai30d']);return budgetDraft[key as 'ai24h'|'ai7d'|'ai30d']!==''&&Number.isFinite(value)&&value>=0&&value<=1_000_000&&Math.abs(value*1_000_000-Math.round(value*1_000_000))<0.001})
    const visibleRuns=open.runs
    const runDays=groupRunsByStartDay(visibleRuns)
    const summary=open.summary
    return (
      <Shell className="hx-resource-screen" title={w.name} onClose={() => { detailRequest.current++; if(props.onNavigateWorkflow){props.onNavigateWorkflow();return}setOpen(null); load() }} nested actions={
        <button className="pill-btn quiet" disabled={!!busy} onClick={() => act('refresh', async () => {
          setHookAction(null); setReplaySelection(null); setDiscardSelection(null); setConfirmDelete(false)
          await refreshOpen(w.id)
        })}><Icon name="refresh" size={14} /> {t('Refresh')}</button>
      }>
        {w.archivedAt && <section className="form-note hx-workflow-archived" role="status" aria-label={t('Archived workflow')}>
          <strong>{t('This automation is archived.')}</strong>
          <p>{t('Its definition and run history are retained. New runs are blocked until it is restored.')}</p>
          <p>{t('Archived {when}',{when:new Date(w.archivedAt).toLocaleString()})}</p>
        </section>}
        {!w.archivedAt && !w.enabled && !w.safety?.paused_at && <p className="form-note">{t('Automatic triggers are paused. You can still run this workflow manually.')}</p>}
        {w.safety?.paused_at && <section className="form-note" role="status">
          <strong>{roomArchivedPause?t('Paused with archived Room'):aiBudgetPause?t('Paused by estimated AI usage budget'):budgetPause?t('Paused after reaching the {period} run limit',{period:pausedPeriod?t(`${pausedPeriod[0].toUpperCase()+pausedPeriod.slice(1)} run budget`):t('Daily run budget')}):t('Paused after three consecutive failures')}</strong>
          {roomArchivedPause?<p>{t('Restore the Room to resume this Automation.')}</p>:aiBudgetPause&&w.safety?.pause_reason==='budget_ai_unpriced'?<p>{t('AI usage could not be priced. This workflow can resume after the unpriced usage leaves its rolling window or the limit is changed.')}</p>:aiBudgetPause?<p>{t('This workflow can run again on its next trigger after {when}, or when its AI usage budget is raised.',{when:pausedBudget?.resetAt?new Date(pausedBudget.resetAt).toLocaleString():''})}</p>:budgetPause?<p>{t('This workflow can run again on the next trigger after {when}, or as soon as its run limit is raised.',{when:pausedBudget?.resetAt?new Date(pausedBudget.resetAt).toLocaleString():''})}</p>:<p>{t('Review the failed runs below before resuming. Held events will not replay automatically.')}</p>}
          {open.canEdit && !budgetPause && !roomArchivedPause && <button className="pill-btn" disabled={!!busy} onClick={()=>act('resume',async()=>{
            await api.resumeWorkflow(w.id,w.safety!.generation)
            await refreshOpen(w.id)
          })}>{t('Resume after review')}</button>}
        </section>}
        <section className="form-note hx-workflow-budget" aria-label={t('Run budget')}>
          <strong>{t('Run budget')}</strong>
          <p>{t('Limits apply to every run, including manual runs. Enter 0 for unlimited. Windows use UTC.')}</p>
          <div className="hx-inline">
            {(['daily','weekly','monthly'] as const).map(period=>{
              const status=budget?.[period]
              const label=t(`${period[0].toUpperCase()+period.slice(1)} run budget`)
              return (<label key={period}>{t(label)}
                <input className="hx-cell-input" type="number" min="0" max="1000000" step="1" aria-label={t('{period} run limit',{period:label})} value={budgetDraft[period]} disabled={!open.canEdit||!!busy} onChange={event=>setBudgetDraft(current=>({...current,[period]:event.target.value}))}/>
                <span className="row-sub">{status?.limit?t('{used} of {limit} runs',{used:status.used,limit:status.limit}):t('No limit ({used} used)',{used:status?.used??0})}{status?.exhausted&&<span> · {t('resets {when}',{when:new Date(status.resetAt).toLocaleString()})}</span>}</span>
              </label>)
            })}
          </div>
          <div className="rows-title">{t('Estimated AI usage budget')}</div>
          <p>{t('Rolling windows use estimated USD list prices from recorded model tokens. They are not provider invoices or Kylon credits; tool fees and unreported usage may be missing.')}</p>
          <label className="hx-inline">{t('When an AI estimate reaches its limit')}
            <select aria-label={t('When an AI estimate reaches its limit')} value={budgetDraft.aiAction} disabled={!open.canEdit||!!busy} onChange={event=>setBudgetDraft(current=>({...current,aiAction:event.target.value as 'warn'|'pause'}))}>
              <option value="warn">{t('Warn only')}</option><option value="pause">{t('Pause after the current run')}</option>
            </select>
          </label>
          <div className="hx-inline">
            {(['24h','7d','30d'] as const).map(period=>{
              const key=period==='24h'?'ai24h':period==='7d'?'ai7d':'ai30d'
              const status=budget?.ai?.[period]
              const label=t(`${period} rolling AI budget`)
              const usedMicros=status?.usedMicros??Math.round((status?.usedUsd??0)*1_000_000)
              const reservedMicros=status?.reservedMicros??0
              const projectedMicros=status?.projectedMicros??usedMicros+reservedMicros
              const money=(micros:number)=>(micros/1_000_000).toFixed(6)
              return <label key={period}>{label}
                <input className="hx-cell-input" type="number" min="0" max="1000000" step="0.000001" aria-label={label} value={budgetDraft[key]} disabled={!open.canEdit||!!busy} onChange={event=>setBudgetDraft(current=>({...current,[key]:event.target.value}))}/>
                <span className="row-sub">{status?.limitUsd?t('{used} used · {reserved} reserved · {projected} projected of {limit}',{used:money(usedMicros),reserved:money(reservedMicros),projected:money(projectedMicros),limit:status.limitUsd.toFixed(6)}):t('No AI usage limit ({used} used · {reserved} reserved)',{used:money(usedMicros),reserved:money(reservedMicros)})}{status?.unpricedCalls?` · ${t('{count} unpriced calls',{count:status.unpricedCalls})}`:''}{status?.unpricedReservations?` · ${t('{count} unpriced reservations',{count:status.unpricedReservations})}`:''}{status?.exhausted&&status.resetAt?<span> · {t('rolling reset {when}',{when:new Date(status.resetAt).toLocaleString()})}</span>:null}</span>
              </label>
            })}
          </div>
          {open.canEdit&&<button className="pill-btn" disabled={!!busy||!budgetDraftValid} onClick={()=>act('budget',async()=>{
            await api.updateWorkflowBudget(w.id,{revision:w.safety?.budget_revision??0,dailyLimit:Number(budgetDraft.daily),weeklyLimit:Number(budgetDraft.weekly),monthlyLimit:Number(budgetDraft.monthly),dailyAiLimitUsd:Number(budgetDraft.ai24h),weeklyAiLimitUsd:Number(budgetDraft.ai7d),monthlyAiLimitUsd:Number(budgetDraft.ai30d),aiBudgetAction:budgetDraft.aiAction})
            await refreshOpen(w.id)
          })}>{t('Save budget settings')}</button>}
        </section>
        <div className="hx-flow-diagram"><div className="hx-flow-node"><small>{t('Trigger')}</small><strong>{triggerLabel(t, w.trigger, tables, triggerApps)}</strong></div>{w.steps.map((step, index) => <React.Fragment key={index}><span className="hx-flow-connector">↓</span><div className="hx-flow-node"><small>{index + 1}. {stepLabel(t, step.type)}</small><strong>{step.text || step.prompt || step.title || tables.find(table => table.id === step.tableId)?.name}</strong>{step.channel && <span>{step.channel.startsWith('ag:') || step.channel.startsWith('dm:') ? t('Private chat') : step.channel.replace(/^b:/, '#')}</span>}{step.agentId && <span>{t('Agent')}: {agents.find(agent => agent.id === step.agentId)?.name || step.agentId}</span>}{step.to && <span>@{step.to}</span>}{step.summary && <p>{step.summary}</p>}{step.minutes && <span>{step.minutes} min</span>}{step.type==='code'&&<details><summary>{t('Program source')}</summary><pre className="hx-program-source">{step.code}</pre></details>}{step.values && <pre>{JSON.stringify(step.values, null, 2)}</pre>}{step.when && <div className="hx-flow-condition"><small>{t('Execution condition')}</small><p>{describeWorkflowCondition(step.when,tables.find(table=>table.id===w.trigger.tableId)?.columns)}</p></div>}</div></React.Fragment>)}</div>
        <div className="rows">
          <div className="row static">
            <span className="row-main">{triggerLabel(t, w.trigger, tables, triggerApps)}
              <span className="row-sub">{w.steps.map((s) => stepLabel(t, s.type)).join(' → ')}</span>
              {w.nextRunAt && !w.safety?.paused_at && <span className="row-sub">{t('Next run {when}', { when: new Date(w.nextRunAt).toLocaleString() })}</span>}
              {w.hookUrl && <code className="hx-code">{w.hookUrl}</code>}
            </span>
          </div>
        </div>
        <WorkflowHistory key={`${w.id}:${w.updatedAt}`} api={api} workflowId={w.id} tables={tables} agents={agents} apps={triggerApps}
          canRestore={open.canEdit} currentUpdatedAt={w.updatedAt} safetyPaused={Boolean(w.safety?.paused_at)}
          onRestore={async(revision,confirmAutoPaused)=>{
            let failure:unknown
            await act('restore',async()=>{
              try{
                await api.restoreWorkflowRevision(w.id,{revision,expectedUpdatedAt:w.updatedAt!,...(confirmAutoPaused?{confirmAutoPaused:true}:{})})
                await refreshOpen(w.id)
              }catch(error){failure=error;throw error}
            })
            if(failure)throw failure
          }}/>
        <WorkflowSource key={w.id} api={api} workflowId={w.id} orgId={props.orgId}/>
        {(error||syncError) && <div className="form-error" role="alert">{error||syncError}</div>}
        {open.canEdit && (
          <div className="hx-actions">
            {!w.archivedAt && <>
              <button className="pill-btn quiet" disabled={!!busy || !w.updatedAt} onClick={() => setEditing(structuredClone(w))}><Icon name="edit" size={14} /> {t('Edit workflow')}</button>
              <button className="pill-btn" disabled={!!busy || !!w.safety?.paused_at} onClick={() => act('run', async () => { await api.runWorkflow(w.id, ''); await refreshOpen(w.id) })}><Icon name="zap" size={14} /> {t('Run now')}</button>
              <button className="pill-btn quiet" disabled={!!busy} onClick={() => act('toggle', async () => { await api.updateWorkflow(w.id, { enabled: !w.enabled }); await refreshOpen(w.id) })}>{w.enabled ? t('Turn off') : t('Turn on')}</button>
              <button className="pill-btn quiet" disabled={!!busy||!w.updatedAt} onClick={()=>setConfirmArchive(true)}>{t('Archive')}</button>
            </>}
            {w.archivedAt && <button className="pill-btn" disabled={!!busy||!w.updatedAt} onClick={()=>setConfirmRestore(true)}>{t('Restore automation')}</button>}
            <button className="btn-text danger" disabled={!!busy} onClick={() => { setConfirmDelete(true); setHookAction(null); setReplaySelection(null); setDiscardSelection(null) }}>{t('Delete')}</button>
          </div>
        )}
        {open.canEdit && confirmArchive && <section className="form-note" aria-label={t('Archive workflow')}>
          <p>{t('Archiving stops automatic triggers and keeps this definition and its run history. It cannot start new runs until restored. Running or approval-waiting runs must be resolved first.')}</p>
          <div className="hx-actions">
            <button className="pill-btn" disabled={!!busy} onClick={()=>act('archive',async()=>{await api.archiveWorkflow(w.id,true,w.updatedAt!);setConfirmArchive(false);await load();await refreshOpen(w.id)})}>{t('Archive automation')}</button>
            <button className="btn-text" disabled={!!busy} onClick={()=>setConfirmArchive(false)}>{t('Keep active')}</button>
          </div>
        </section>}
        {open.canEdit && confirmRestore && <section className="form-note" aria-label={t('Restore workflow')}>
          <p>{w.archivedPreviousEnabled?t('Restoring this automation will re-enable its previous schedule or trigger. Review it before continuing.'):t('Restoring makes this automation available again. It will remain turned off.')}</p>
          <div className="hx-actions">
            <button className="pill-btn" disabled={!!busy} onClick={()=>act('restore-archive',async()=>{await api.archiveWorkflow(w.id,false,w.updatedAt!);setConfirmRestore(false);await load();await refreshOpen(w.id)})}>{t('Confirm restore')}</button>
            <button className="btn-text" disabled={!!busy} onClick={()=>setConfirmRestore(false)}>{t('Cancel')}</button>
          </div>
        </section>}
        {open.canEdit && confirmDelete && <section className="form-note" aria-label={t('Delete workflow')}>
          <p>{t('Delete “{name}” and its run history? This cannot be undone. Past changes are not undone.', { name: w.name })}</p>
          <div className="hx-actions">
            <button className="pill-btn danger" disabled={!!busy} onClick={() => act('delete', async () => {
              await api.deleteWorkflow(w.id)
              if(props.onNavigateWorkflow){props.onNavigateWorkflow();return}
              setOpen(current => current?.workflow.id === w.id ? null : current)
              setConfirmDelete(false)
              await load()
            })}>{t('Delete workflow')}</button>
            <button className="btn-text" disabled={!!busy} onClick={() => setConfirmDelete(false)}>{t('Cancel')}</button>
          </div>
        </section>}
        {open.canEdit && w.trigger.type === 'webhook' && <section aria-label={t('Webhook')}>
          <div className="rows-title">{t('Webhook')}</div>
          {w.hookUrl && !w.webhookSignatureRequired && <p className="form-note">{t('This existing webhook still accepts its secret without a signature, including in its old URL. Move the secret into the X-Hook-Secret header, then generate a new webhook URL to require signed requests.')}</p>}
          {w.hookUrl && w.webhookSignatureRequired && <details className="form-note">
            <summary>{t('Send signed webhook events')}</summary>
            <p>{t('Sign the exact JSON body with the webhook secret. Use a fresh timestamp and a stable event ID for retries; signed requests expire after 5 minutes and event IDs are remembered for 7 days.')}</p>
            <p>{t('Store the URL and secret in your sender’s environment as HONMARU_WEBHOOK_URL and HONMARU_WEBHOOK_SECRET.')}</p>
            <pre className="hx-program-source">{WEBHOOK_SENDER_EXAMPLE}</pre>
          </details>}
          {!w.hookUrl && <p className="form-note">{t('This webhook is revoked. Generate a new URL to accept events again.')}</p>}
          {w.hookSecret && <p className="form-note">{t('Send this secret in the X-Hook-Secret header. It is shown only now:')} <code className="hx-code">{w.hookSecret}</code></p>}
          {hookAction ? <div className="form-note">
            <p>{t(hookAction === 'rotate' ? 'The current webhook URL will stop working. Update your sender with the new URL and signed-request headers.' : 'The webhook URL will stop accepting events. Existing runs are not cancelled.')}</p>
            <div className="hx-actions">
              <button className="pill-btn danger" disabled={!!busy} onClick={() => act('hook', async () => {
                const result = await api.changeWorkflowHook(w.id, hookAction, w.hookSecret ?? null, w.updatedAt || '')
                setOpen(current => current?.workflow.id === w.id ? { ...current, workflow: result.workflow } : current)
                setHookAction(null)
              })}>{t(hookAction === 'rotate' ? 'Generate new webhook URL' : 'Revoke webhook')}</button>
              <button className="btn-text" disabled={!!busy} onClick={() => setHookAction(null)}>{t('Cancel')}</button>
            </div>
          </div> : <div className="hx-actions">
            <button className="pill-btn quiet" disabled={!!busy} onClick={() => setHookAction('rotate')}>{t('Generate new webhook URL')}</button>
            {w.hookUrl && <button className="btn-text danger" disabled={!!busy} onClick={() => setHookAction('revoke')}>{t('Revoke webhook')}</button>}
          </div>}
          {!!open.held?.count && <div className="form-note">
            <p>{t('Held events: {count}', { count: open.held.count })}</p>
            {open.held.oldestExpiry && <p>{t('Oldest event expires: {when}', { when: new Date(open.held.oldestExpiry).toLocaleString() })}</p>}
            {w.archivedAt ? <p>{t('Held events are preserved while archived. Restore this automation before replaying or discarding them.')}</p> : <>
            <p>{t('Resuming does not replay held events. Replay runs the saved workflow with real effects, oldest first.')}</p>
            {(replaySelection !== null || discardSelection !== null) && <>
              <p>{t('Selected {count} of {total}', { count: (replaySelection ?? discardSelection ?? []).length, total: open.held.count })}</p>
              <div className="hx-actions">
                <button className="btn-text" disabled={!!busy || !open.held.events.length} onClick={() => {
                  const visible = open.held!.events.map(event => event.id)
                  const setter = replaySelection !== null ? setReplaySelection : setDiscardSelection
                  setter(current => [...new Set([...(current ?? []), ...visible])])
                }}>{t('Select visible events')}</button>
                <button className="btn-text" disabled={!!busy || !open.held.discardEventIds?.length} onClick={() => {
                  const setter = replaySelection !== null ? setReplaySelection : setDiscardSelection
                  setter([...open.held!.discardEventIds!])
                }}>{t('Select all held events')}</button>
                <button className="btn-text" disabled={!!busy} onClick={() => replaySelection !== null ? setReplaySelection([]) : setDiscardSelection([])}>{t('Clear selection')}</button>
              </div>
              <HeldEventSelectionList api={api} workflowId={w.id} events={open.held.events} pageOffset={open.held.pageOffset ?? heldPageOffset}
                selection={replaySelection ?? discardSelection ?? []} onToggle={eventId => {
                  const setter = replaySelection !== null ? setReplaySelection : setDiscardSelection
                  setter(current => current?.includes(eventId) ? current.filter(id => id !== eventId) : [...(current ?? []), eventId])
                }} />
              <div className="hx-actions">
                <button className="pill-btn quiet" disabled={!!busy || open.held.previousOffset == null} onClick={() => act('held-page', () => refreshOpen(w.id, open.held!.previousOffset!))}>{t('Previous events')}</button>
                <span>{t('Showing events {start}–{end} of {total}', { start: open.held.events.length ? (open.held.pageOffset ?? heldPageOffset) + 1 : 0, end: (open.held.pageOffset ?? heldPageOffset) + open.held.events.length, total: open.held.count })}</span>
                <button className="pill-btn quiet" disabled={!!busy || open.held.nextOffset == null} onClick={() => act('held-page', () => refreshOpen(w.id, open.held!.nextOffset!))}>{t('Next events')}</button>
              </div>
            </>}
            {replaySelection !== null ? <div className="hx-actions">
              <button className="pill-btn" disabled={!!busy || replaySelection.length === 0 || !w.enabled || !!w.safety?.paused_at} onClick={() => act('replay', async () => {
                await api.replayWorkflowEvents(w.id, replaySelection)
                setReplaySelection(null)
                await refreshOpen(w.id)
              })}>{t('Replay {count} events', { count: replaySelection.length })}</button>
              <button className="btn-text" disabled={!!busy} onClick={() => setReplaySelection(null)}>{t('Cancel')}</button>
            </div> : discardSelection === null && <div className="hx-actions">
              <button className="pill-btn quiet" disabled={!!busy} onClick={() => { setDiscardSelection(null); setReplaySelection([]) }}>{t('Review held events')}</button>
              <button className="btn-text danger" disabled={!!busy || !open.held.discardEventIds?.length} onClick={() => { setReplaySelection(null); setDiscardSelection([]) }}>{t('Discard held events')}</button>
            </div>}
            {discardSelection !== null && <div>
              <p>{t('These held events will be permanently discarded without running. New arrivals and existing runs are kept.')}</p>
              <div className="hx-actions">
                <button className="pill-btn danger" disabled={!!busy || discardSelection.length === 0} onClick={() => act('discard', async () => {
                  await api.discardWorkflowEvents(w.id, discardSelection)
                  setDiscardSelection(null)
                  await refreshOpen(w.id)
                })}>{t('Discard {count} events', { count: discardSelection.length })}</button>
                <button className="btn-text" disabled={!!busy} onClick={() => setDiscardSelection(null)}>{t('Cancel')}</button>
              </div>
            </div>}
            </>}
          </div>}
        </section>}
        <WorkflowRunSummaryCard summary={summary}/>
        <div className="rows-title">{t('Runs')}</div>
        {open.runs.length === 0 && <div className="empty">{t('It has not run yet.')}</div>}
        {(open.runs.length>0||runPage)&&<div className="hx-run-history-tools"><label className="hx-run-filter"><span>{t('Filter runs')}</span><select aria-label={t('Filter runs')} value={runStatus} disabled={!!busy} onChange={event=>{
          const status=event.target.value
          setRunStatus(status)
          void act('run-history-filter',async()=>{
            try {
              const page=await api.workflowRunsPage(w.id,{limit:50,...(status?{status}:{})})
              setRunPage(page)
              setOpen(current=>current?.workflow.id===w.id?{...current,runs:page.runs}:current)
            } catch (error) {
              setRunStatus(runStatus)
              throw error
            }
          })
        }}>
          <option value="">{t('All runs')}</option>
          {['running','waiting','done','ok','failed','declined','cancelled','interrupted','no_agents','unknown'].map(status=><option key={status} value={status}>{t(status)}</option>)}
        </select></label></div>}
        {open.runs.length===0&&runPage&&<p className="hx-run-empty">{runStatus?t('No runs match this status.'):t('It has not run yet.')}</p>}
        {runDays.map(([key,group])=><section className="hx-run-day" key={key}><h4>{runDayLabel(group.date,getLocale(),t)}</h4><div className="rows hx-run-day-rows">
          {group.runs.map((r) => (
            <div key={r.id} className="row static hx-run" data-run={r.id}>
              <div className="row-main">
                <span className={`hx-status ${r.status}`}>{t(r.status)}</span> <time dateTime={Number.isFinite(new Date(r.startedAt).getTime())?r.startedAt:undefined}>{runTimestampLabel(r.startedAt,getLocale(),t('Date unavailable'))}</time> · {t(r.trigger)}{r.definitionRevision ? <span className="row-sub">{t('Version {version}',{version:r.definitionRevision})}</span> : r.definitionSnapshotAvailable===true ? <span className="row-sub">{t('Version not recorded')}</span> : r.definitionSnapshotAvailable===false ? <span className="row-sub">{t('Original definition snapshot unavailable')}</span> : null}
                {runDuration(r)!==null&&<> · <span title={t('Elapsed time, including approval waits')}>{runDuration(r)}</span></>}
                <WorkflowRunUsage usage={r.usage}/>
                {/* canEdit is the maker-or-admin check the cancel route applies; a run waiting on approval can be stopped too. */}
                {open.canEdit && (r.status === 'running' || r.status === 'waiting') && <section className="form-note hx-run-cancel">
                  {cancellingRun === r.id ? <>
                    <p>{r.status === 'waiting'
                      ? t('Cancel this run? It is waiting for approval. Its approval card will close and no later step will run.')
                      : t('Cancel this run now? Its current step may already have sent a message, changed data, or completed an external action. Later steps will stop, but work already in flight may still finish.')}</p>
                    <div className="hx-actions">
                      <button type="button" className="pill-btn danger" disabled={!!busy} onClick={() => act('cancel-run', async () => {
                        try { await api.cancelWorkflowRun(w.id, r.id, r.startedAt) }
                        catch (e) {
                          if (!(e instanceof HarnessApiError) || e.status !== 409) throw e
                          // The run finished, was decided or changed since this list loaded.
                          setCancellingRun(null)
                          await refreshOpen(w.id)
                          throw new Error(t('This run changed before it could be cancelled. Its current status is shown below.'))
                        }
                        setCancellingRun(null)
                        await refreshOpen(w.id)
                      })}>{t('Stop this run')}</button>
                      <button type="button" className="btn-text" disabled={!!busy} onClick={() => setCancellingRun(null)}>{t(r.status === 'waiting' ? 'Keep waiting' : 'Keep running')}</button>
                    </div>
                  </> : <button type="button" className="btn-text danger" disabled={!!busy} onClick={() => setCancellingRun(r.id)}>{t('Stop run…')}</button>}
                </section>}
                {r.log.map((l) => {
                  const output=l.status==='skipped'&&l.output==='Condition did not match.'?t('Condition did not match.'):l.output
                  const stepUsage=r.usage?.steps.find(item=>item.stepNumber===l.step)
                  const hasDetails=Boolean(l.output || l.error || l.durationMs!==undefined || l.operationId || l.inputPreview || l.authorization?.length || l.externalWrites?.length || stepUsage)
                  return (
                  hasDetails ? <details key={l.step} className="hx-run-detail">
                    <summary className="row-sub">{l.step}. {stepLabel(t, l.type)} — <span className={`hx-status ${l.status}`}>{t(l.status)}</span>
                      {`: ${(l.error || output || '').slice(0, 160)}${(l.error || output || '').length > 160 ? '…' : ''}`}
                    </summary>
                    {l.output && <div><strong>{t('Output')}</strong><pre>{output}</pre></div>}
                    {l.error && <div><strong>{t('Error')}</strong><pre>{l.error}</pre></div>}
                    {l.inputPreview && <div><strong>{t('Input template')}</strong>{l.inputPreview.omitted ? <p className="row-sub">{t('Preview omitted because the run trace size limit was reached.')}</p> : <><pre>{JSON.stringify(l.inputPreview.input,null,2)}</pre><p className="row-sub">{t('Runtime record, message, and connection values are not retained.')}</p></>}</div>}
                    {l.authorization?.length ? <div><strong>{t('Authorization checks')}</strong><ul>{l.authorization.map((event,index)=><li key={`${event.resourceType}-${event.resourceId}-${index}`}>{t('{outcome}: {resourceType} {resourceId}',{outcome:t(event.outcome),resourceType:event.resourceType,resourceId:event.resourceId})}{event.actorName?<> · {t('Actor')}: {event.actorName}</>:null} · {new Date(event.checkedAt).toLocaleString(getLocale())}</li>)}</ul></div> : null}
                    {stepUsage && <div><strong>{t('Step AI usage')}</strong><span>{t('Input tokens')}: {stepUsage.inputTokens.toLocaleString(getLocale())} · {t('Output tokens')}: {stepUsage.outputTokens.toLocaleString(getLocale())} · {t('Estimated model cost')}: ${(stepUsage.estimatedMicros/1_000_000).toFixed(6)}{stepUsage.unpricedCalls>0?` · ${t('{count} unpriced calls',{count:stepUsage.unpricedCalls.toLocaleString(getLocale())})}`:''}</span></div>}
                    {l.durationMs!==undefined&&Number.isFinite(l.durationMs)&&<div><strong>{t('Step duration')}</strong><span>{l.durationMs>=1000?`${(l.durationMs/1000).toLocaleString(getLocale(),{maximumFractionDigits:2})} s`:`${l.durationMs} ms`}</span></div>}
                    {l.operationId&&<div><strong>{t('Operation ID')}</strong><code>{l.operationId}</code></div>}
                    {l.externalWrites?.length ? <section className="hx-workflow-external-writes" aria-label={t('External App requests')}>
                      <strong>{t('External App requests')}</strong>
                      <ul>{l.externalWrites.map(write=>{
                        const reconciliation=l.externalWriteReconciliations?.find(item=>item.operationId===write.operationId)
                        const selected=externalWriteCheck?.runId===r.id&&externalWriteCheck.operationId===write.operationId?externalWriteCheck:null
                        return <li key={write.operationId}>
                          <div>{write.name} · {write.method} · <code>{write.operationId}</code> — {t(write.status==='sent'?'Sent':write.status==='not_sent'?'Not sent':'Unknown')}</div>
                          {reconciliation ? <p className="row-sub">{t('Provider check recorded: {outcome} · {when}. The request was not resent.',{outcome:t(reconciliation.outcome==='sent'?'Confirmed sent':'Confirmed not sent'),when:new Date(reconciliation.checkedAt).toLocaleString(getLocale())})}</p> : null}
                          {write.status==='unknown'&&!reconciliation ? <>
                            <p className="form-note">{t('This result is unknown. Check the provider directly before recording an outcome. Honmaru will not resend this request.')}</p>
                            {open.canEdit&&!selected&&<div className="hx-actions">
                              <button type="button" className="btn-text" disabled={!!busy} onClick={()=>setExternalWriteCheck({runId:r.id,operationId:write.operationId,outcome:'sent'})}>{t('Provider confirms sent…')}</button>
                              <button type="button" className="btn-text" disabled={!!busy} onClick={()=>setExternalWriteCheck({runId:r.id,operationId:write.operationId,outcome:'not_sent'})}>{t('Provider confirms not sent…')}</button>
                            </div>}
                            {selected&&<div className="form-note">
                              <p>{t('Record that the provider confirms {outcome}. This only annotates history; it will not resend the request.',{outcome:t(selected.outcome)})}</p>
                              <div className="hx-actions">
                                <button type="button" className="pill-btn danger" disabled={!!busy} onClick={()=>act('reconcile-external-write',async()=>{
                                  try { await api.reconcileWorkflowExternalWrite(w.id,r.id,r.startedAt,write.operationId,selected.outcome) }
                                  catch(error) {
                                    if(!(error instanceof HarnessApiError)||error.status!==409)throw error
                                    await refreshOpen(w.id)
                                    throw new Error(t('This request changed before the provider check could be recorded. Its current status is shown below.'))
                                  }
                                  setExternalWriteCheck(null)
                                  await refreshOpen(w.id)
                                })}>{t('Record provider check without resending')}</button>
                                <button type="button" className="btn-text" disabled={!!busy} onClick={()=>setExternalWriteCheck(null)}>{t('Cancel')}</button>
                              </div>
                            </div>}
                          </> : null}
                        </li>
                      })}</ul>
                    </section> : null}
                    <time dateTime={l.at}>{new Date(l.at).toLocaleString(getLocale())}</time>
                  </details> : <span key={l.step} className="row-sub hx-log">{l.step}. {stepLabel(t, l.type)} — <span className={`hx-status ${l.status}`}>{t(l.status)}</span></span>
                )})}
                {r.status === 'failed' && open.sourceThreadId && <a className="pill-btn quiet hx-run-ask" href={hashForThread(open.sourceThreadId,props.orgId)} title={t('Open the automation thread to ask how to recover without rerunning this workflow.')}>{t('Ask in chat')}</a>}
                {r.status === 'waiting' && r.cardId && <a className="pill-btn quiet hx-run-approval" href={hashForCard(r.cardId,props.orgId)}>{t('Open approval')}</a>}
                {open.canEdit && r.status === 'running' && Date.now() - Date.parse(r.startedAt) >= 30 * 60 * 1000 && <section className="form-note hx-run-recovery">
                  <p>{t('This run has been active for over 30 minutes and may have stopped responding.')}</p>
                  {recoveringRun === r.id ? <>
                    <p>{t('The current step may already have changed data or sent a message. Reconciliation will mark its outcome unknown and will never replay it.')}</p>
                    <div className="hx-actions">
                      <button type="button" className="pill-btn danger" disabled={!!busy} onClick={() => act('recover-run', async () => {
                        await api.recoverWorkflowRun(w.id, r.id, r.startedAt)
                        setRecoveringRun(null)
                        await refreshOpen(w.id)
                      })}>{t('Mark interrupted without replay')}</button>
                      <button type="button" className="btn-text" disabled={!!busy} onClick={() => setRecoveringRun(null)}>{t('Cancel')}</button>
                    </div>
                  </> : <button type="button" className="pill-btn quiet" disabled={!!busy} onClick={() => setRecoveringRun(r.id)}>{t('Review stalled run')}</button>}
                </section>}
              </div>
            </div>
          ))}
        </div></section>)}
        {runPage?.hasMore&&<button type="button" className="pill-btn quiet" disabled={!!busy} onClick={()=>act('run-history-more',async()=>{
          if(!runPage.nextCursor)return
          const page=await api.workflowRunsPage(w.id,{limit:50,cursor:runPage.nextCursor,...(runStatus?{status:runStatus}:{})})
          setRunPage(page)
          setOpen(current=>current?.workflow.id===w.id?{...current,runs:[...current.runs,...page.runs.filter(run=>!current.runs.some(existing=>existing.id===run.id))]}:current)
        })}>{t('Load older runs')}</button>}
      </Shell>
    )
  }

  return (
    <Shell className="hx-resource-screen" title={t('Workflows')} onClose={props.onClose} actions={!building && <button className="pill-btn" onClick={() => setBuilding(true)}><Icon name="plus" size={14} /> {t('Set up an automation')}</button>}>
      <WorkflowNotices api={api} onOpen={id=>void openOne(id)} />
      <p className="lede">{t('Describe the outcome once: when it should happen, and what follows. A person approves what matters.')}</p>
      <div className="hx-workflow-tabs" role="tablist" aria-label={t('Workflow status')}>
        <button type="button" role="tab" aria-selected={!showArchived} onClick={()=>setShowArchived(false)}>{t('Active automations')}</button>
        <button type="button" role="tab" aria-selected={showArchived} onClick={()=>setShowArchived(true)}>{t('Archived automations')}</button>
      </div>
      {(error||syncError) && <div className="form-error" role="alert">{error||syncError}</div>}
      {directoryError !== null && <div>
        <div className="form-error" role="alert">{directoryError}</div>
        <button type="button" className="pill-btn quiet" disabled={!!busy} onClick={load}>{t('Reload workflows')}</button>
      </div>}
      {hook && <div className="form-note">{t('Call this address to start it:')} <code className="hx-code">{hook}</code>{hookSecret && <> {t('Send this secret in the X-Hook-Secret header. It is shown only now:')} <code className="hx-code">{hookSecret}</code></>}</div>}
      {building && !manual && <section className="hx-generation hx-guided-setup" aria-label={t('Guided automation setup')}>
        {guidedMessages.length===0 ? <>
          <label htmlFor="workflow-prompt">{t('Describe an automation')}</label>
          <textarea id="workflow-prompt" className="context-input" rows={4} maxLength={4000} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder={t('e.g. Every weekday at 9, ask an agent to summarize tasks and post in #ops.')} />
          <p className="row-sub">{t('Start a conversation to draft the trigger and steps. You can refine the proposal before saving.')}</p>
          <div className="hx-actions">
            <button className="pill-btn" disabled={busy!==null||!prompt.trim()} onClick={()=>act('generate',startGuidedPreview)}>{t(busy==='generate'?'Building…':'Build preview')}</button>
            <button className="btn-text" onClick={()=>setManual(v=>!v)}>{t('Manual setup')}</button>
            <button className="btn-text" onClick={()=>{setBuilding(false);resetGuidedSetup()}}>{t('Cancel')}</button>
          </div>
        </> : <>
          <div className="hx-guided-thread" aria-live="polite">
            {guidedMessages.map((message,index)=><div key={index} className={`hx-guided-message ${message.role}`}>
              <strong>{t(message.role==='you'?'You':'Automation assistant')}</strong><p>{message.text}</p>
            </div>)}
          </div>
          {proposal&&<section className="hx-plan-preview" aria-label={t('Suggested workflow')}>
            <header><div><span>{t('Suggested workflow')}</span><h3>{proposal.name}</h3></div><span className="hx-paused-badge">{t('Paused')}</span></header>
            <div className="hx-plan-trigger"><small>{t('Trigger')}</small><strong>{triggerLabel(t,proposal.trigger,tables,triggerApps)}</strong></div>
            <ol>{proposal.steps.map((step,index)=><li key={index}><span>{stepLabel(t,step.type)}</span><strong>{step.text||step.prompt||step.title||step.summary||''}</strong>
              {step.channel&&<small>{step.channel.startsWith('ag:')||step.channel.startsWith('dm:')?t('Private chat'):step.channel.replace(/^b:/,'#')}</small>}
              {step.agentId&&<small>{t('Agent')}: {agents.find(agent=>agent.id===step.agentId)?.name||step.agentId}</small>}
            </li>)}</ol>
            <p className="row-sub">{t('Nothing has been saved or run yet.')}</p>
          </section>}
          <label htmlFor="workflow-refinement">{t('What should change?')}</label>
          <textarea id="workflow-refinement" className="context-input" rows={3} maxLength={800} value={refinement} onChange={e=>{setRefinement(e.target.value);setGuidedError('')}} placeholder={t('e.g. Send a summary only when a row is overdue.')} />
          {(guidedError||error) && <p className="form-error" role="alert">{guidedError||error}</p>}
          <div className="hx-actions">
            <button className="pill-btn quiet" disabled={busy!==null||!refinement.trim()} onClick={()=>act('generate',refineGuidedPreview)}>{t(busy==='generate'?'Building…':'Refine proposal')}</button>
            <button className="pill-btn" disabled={busy!==null||!proposal} onClick={()=>act('save',saveGuidedProposal)}>{t(busy==='save'?'Saving…':'Save paused automation')}</button>
            <button className="btn-text" disabled={busy!==null} onClick={()=>{resetGuidedSetup();setPrompt('')}}>{t('Start over')}</button>
            <button className="btn-text" disabled={busy!==null} onClick={()=>setManual(v=>!v)}>{t('Manual setup')}</button>
            <button className="btn-text" disabled={busy!==null} onClick={()=>{setBuilding(false);resetGuidedSetup()}}>{t('Cancel')}</button>
          </div>
        </>}
      </section>}
      {building && manual && (
        <Builder
          api={api}
          tables={tables}
          agents={agents}
          triggerApps={triggerApps}
          busy={busy === 'save'}
          onCancel={() => setBuilding(false)}
          onSave={(w) => act('save', async () => {
            const made = await api.createWorkflow(w)
            setHook(made.hookUrl || null)
            setHookSecret(made.workflow.hookSecret || null)
            setBuilding(false)
            await load()
          })}
        />
      )}
      {workflows === null && directoryLoading && <div className="empty">{t('Loading…')}</div>}
      {workflows && workflows.filter(w=>Boolean(w.archivedAt)===showArchived).length === 0 && !building && <div className="hx-resource-empty"><span className="hx-resource-symbol"><Icon name="zap" size={24} /></span><h2>{showArchived?t('No archived automations.'):t('No workflows yet.')}</h2><p>{showArchived?t('Archived automations keep their definitions and run history here.'):t('Automations do work on a schedule or when something happens in this room.')}</p>{!showArchived&&<button onClick={() => setBuilding(true)}>{t('Set up an automation')}</button>}</div>}
      <div className="rows">
        {workflows?.filter(w=>Boolean(w.archivedAt)===showArchived).map((w) => (
          <button key={w.id} className="row" onClick={() => openOne(w.id)} data-workflow={w.id}>
            <span className="row-icon"><Icon name="zap" size={18} /></span>
            <span className="row-main">{w.name}{w.archivedAt&&<span className="hx-off"> · {t('Archived')}</span>}{!w.archivedAt&&w.safety?.paused_at && <span className="hx-off"> · {w.safety.pause_reason==='room_archived'?t('Paused with archived Room'):w.safety.pause_reason?.startsWith('budget_ai_')?t('Paused by estimated AI usage budget'):w.safety.pause_reason?.startsWith('budget_')?t('Paused by run budget'):t('Paused after failures')}</span>}{!w.archivedAt&&!w.enabled && <span className="hx-off"> · {t('off')}</span>}
              <span className="row-sub">{triggerLabel(t, w.trigger, tables, triggerApps)} · {w.steps.length} {t('steps')}</span>
            </span>
            <span className="row-value">›</span>
          </button>
        ))}
      </div>
    </Shell>
  )
}
