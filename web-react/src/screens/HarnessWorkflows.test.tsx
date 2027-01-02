import React from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { HarnessWorkflows } from './HarnessWorkflows'

const state = vi.hoisted(() => ({ api: null as any }))
vi.mock('./HarnessShared', async original => ({ ...(await original<any>()), useApi: () => state.api }))
vi.mock('../utils/i18n', () => ({ useT: () => (text: string) => text, t: (text: string) => text }))
const props = { httpBase: 'https://example.test', orgId: 'one', sessionToken: 'test', onClose: () => {} }
const workflow = { id: 'wf_one', name: 'Billing', updatedAt: '2026-10-29T10:00:00.000Z', enabled: true, trigger: { type: 'webhook' }, steps: [], hookSecret: 'a'.repeat(48), hookUrl: 'https://example.test/hook?secret=old', webhookSignatureRequired: true }
const aiBudget={revision:0,action:'warn' as const,'24h':{limitUsd:0,usedUsd:0,usedMicros:0,reservedMicros:0,projectedMicros:0,unpricedCalls:0,unpricedReservations:0,resetAt:null,exhausted:false},'7d':{limitUsd:0,usedUsd:0,usedMicros:0,reservedMicros:0,projectedMicros:0,unpricedCalls:0,unpricedReservations:0,resetAt:null,exhausted:false},'30d':{limitUsd:0,usedUsd:0,usedMicros:0,reservedMicros:0,projectedMicros:0,unpricedCalls:0,unpricedReservations:0,resetAt:null,exhausted:false}}
const emptySummary={windowStart:'2026-10-17T00:00:00.000Z',windowEnd:'2026-10-24T00:00:00.000Z',timezone:'UTC' as const,windowHours:168,runCount:0,failedCount:0,completedDurationCount:0,typicalDurationMs:null,usage:{trackedRuns:0,calls:0,inputTokens:0,outputTokens:0,unknownCalls:0,unpricedCalls:0,estimatedMicros:0},truncated:false}
let tree: ReturnType<typeof create>
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ agents: [] }) }))
  state.api = {
    workflowNotices: vi.fn().mockResolvedValue({items:[]}),
    workflows: vi.fn().mockResolvedValue({ workflows: [workflow] }), tables: vi.fn().mockResolvedValue({ tables: [] }),
    workflow: vi.fn().mockResolvedValue({ workflow, runs: [], summary:emptySummary, canEdit: true }),
    workflowSource: vi.fn().mockResolvedValue({source:{threadId:'thread_source',channel:'b:ops',body:'Create an automation',createdAt:'2026-10-20T00:00:00.000Z'},canBind:false,candidates:[],nextCursor:null}),
    recoverWorkflowRun: vi.fn().mockResolvedValue({run:{}}),
    reconcileWorkflowExternalWrite: vi.fn().mockResolvedValue({run:{}}),
    cancelWorkflowRun: vi.fn().mockResolvedValue({run:{}}),
    archiveWorkflow: vi.fn().mockResolvedValue({workflow}),
    changeWorkflowHook: vi.fn().mockResolvedValue({ workflow: { ...workflow, hookSecret: undefined, hookUrl: undefined } }),
  }
})
afterEach(() => { if (tree) act(() => tree.unmount()); vi.unstubAllGlobals() })
const button = (label: string) => tree.root.findAllByType('button').find(b => b.children.includes(label))!
async function open() {
  await act(async () => { tree = create(<HarnessWorkflows {...props} />) })
  await act(async () => { tree.root.findByProps({ 'data-workflow': workflow.id }).props.onClick() })
}
test('a failed workflow directory load stops loading and offers an explicit reload', async () => {
  const updated = { ...workflow, name: 'Fresh workflow' }
  state.api.workflows.mockRejectedValueOnce(new Error('Directory unavailable')).mockResolvedValueOnce({ workflows: [updated] })

  await act(async () => { tree = create(<HarnessWorkflows {...props} />) })
  expect(tree.root.findByProps({ role: 'alert' }).children).toContain('Directory unavailable')
  expect(tree.root.findAllByProps({ className: 'empty' })).toHaveLength(0)
  expect(state.api.workflows).toHaveBeenCalledTimes(1)

  await act(async () => { await button('Reload workflows').props.onClick() })
  expect(state.api.workflows).toHaveBeenCalledTimes(2)
  expect(tree.root.findAllByProps({ role: 'alert' })).toHaveLength(0)
  expect(tree.root.findByProps({ 'data-workflow': workflow.id }).findByProps({ className: 'row-main' }).children).toContain(updated.name)
})
test('refreshing the workflow directory hides old rows until access is checked again', async () => {
  await open()
  let rejectRefresh!: (reason: Error) => void
  state.api.workflows.mockReturnValueOnce(new Promise((_, reject) => { rejectRefresh = reject }))
    .mockResolvedValueOnce({ workflows: [] })

  await act(async () => { tree.root.findByProps({ 'aria-label': 'Back' }).props.onClick() })
  const rowsWhileLoading = tree.root.findAllByProps({ 'data-workflow': workflow.id }).length
  await act(async () => { rejectRefresh(new Error('Directory unavailable')) })
  expect(rowsWhileLoading).toBe(0)
  expect(tree.root.findAllByProps({ 'data-workflow': workflow.id })).toHaveLength(0)
  expect(button('Edit workflow')).toBeUndefined()

  await act(async () => { await button('Reload workflows').props.onClick() })
  expect(tree.root.findAllByProps({ 'data-workflow': workflow.id })).toHaveLength(0)
  expect(JSON.stringify(tree.toJSON())).toContain('No workflows yet.')
})
test.each([
  { older: 'success', latest: 'success' },
  { older: 'failure', latest: 'success' },
  { older: 'success', latest: 'failure' },
] as const)('an older directory $older cannot replace a newer $latest', async ({ older, latest }) => {
  const fresh = { ...workflow, id: 'wf_fresh', name: 'Current workflow' }
  let resolveRetry!: (value: { workflows: typeof workflow[] }) => void
  let rejectRetry!: (reason: Error) => void
  const pending = new Promise<{ workflows: typeof workflow[] }>((resolve, reject) => {
    resolveRetry = resolve
    rejectRetry = reject
  })
  state.api.workflows.mockRejectedValueOnce(new Error('Directory unavailable')).mockReturnValueOnce(pending)
  if (latest === 'success') state.api.workflows.mockResolvedValueOnce({ workflows: [fresh] })
  else state.api.workflows.mockRejectedValueOnce(new Error('Current directory failure'))
  state.api.createWorkflow = vi.fn().mockResolvedValue({ workflow: fresh })

  await act(async () => { tree = create(<HarnessWorkflows {...props} />) })
  await act(async () => { button('Set up an automation').props.onClick() })
  await act(async () => { button('Manual setup').props.onClick() })
  await act(async () => { tree.root.findByProps({ 'aria-label': 'Workflow name' }).props.onChange({ target: { value: fresh.name } }) })
  await act(async () => { void button('Reload workflows').props.onClick() })
  expect(button('Save workflow').props.disabled).toBe(false)
  await act(async () => { await button('Save workflow').props.onClick() })
  expect(state.api.workflows).toHaveBeenCalledTimes(3)

  await act(async () => {
    if (older === 'success') resolveRetry({ workflows: [workflow] })
    else rejectRetry(new Error('Older directory failure'))
  })
  expect(tree.root.findAllByProps({ 'data-workflow': workflow.id })).toHaveLength(0)
  expect(tree.root.findAllByProps({ 'data-workflow': fresh.id })).toHaveLength(latest === 'success' ? 1 : 0)
  expect(tree.root.findAllByProps({ role: 'alert' }).flatMap(alert => alert.children))
    .toEqual(latest === 'success' ? [] : ['Current directory failure'])
})
test('opening workflow details after a directory failure discards the pending reload when returning', async () => {
  const fresh = { ...workflow, id: 'wf_fresh', name: 'Current workflow' }
  let resolveRetry!: (value: { workflows: typeof workflow[] }) => void
  state.api.workflows.mockRejectedValueOnce(new Error('Directory unavailable'))
    .mockReturnValueOnce(new Promise<{ workflows: typeof workflow[] }>(resolve => { resolveRetry = resolve }))
    .mockResolvedValue({ workflows: [fresh] })
  state.api.workflow.mockResolvedValue({ workflow: fresh, runs: [], summary: emptySummary, canEdit: true })
  const navigate = vi.fn()

  await act(async () => { tree = create(<HarnessWorkflows {...props} onNavigateWorkflow={navigate} />) })
  await act(async () => { void button('Reload workflows').props.onClick() })
  await act(async () => { tree.update(<HarnessWorkflows {...props} onNavigateWorkflow={navigate} requestedWorkflowId={fresh.id} />) })
  await act(async () => { tree.root.findByProps({ 'aria-label': 'Back' }).props.onClick() })
  expect(navigate).toHaveBeenCalledOnce()
  expect(navigate).toHaveBeenCalledWith()
  await act(async () => { tree.update(<HarnessWorkflows {...props} onNavigateWorkflow={navigate} />) })
  await act(async () => { resolveRetry({ workflows: [workflow] }) })

  expect(tree.root.findAllByProps({ 'data-workflow': workflow.id })).toHaveLength(0)
  expect(tree.root.findAllByProps({ 'data-workflow': fresh.id })).toHaveLength(1)
  expect(tree.root.findAllByProps({ role: 'alert' })).toHaveLength(0)
})
test('failed runs link to the source chat for recovery without rerunning the workflow',async()=>{
 const failed={id:'run_failed',workflowId:workflow.id,startedAt:'2026-10-24T10:00:00.000Z',status:'failed',trigger:'schedule',log:[],usage:null}
 state.api.workflow.mockResolvedValue({workflow,runs:[failed],summary:emptySummary,canEdit:true})
 state.api.runWorkflow=vi.fn()
 await open()
 expect(state.api.workflowSource).toHaveBeenCalledWith(workflow.id,undefined,false)
 expect(tree.root.findByProps({href:'#/t/thread_source/one'}).children).toContain('Ask in chat')
 expect(state.api.runWorkflow).not.toHaveBeenCalled()
})
test('failed runs do not expose Ask in chat when the source conversation is inaccessible',async()=>{
 const failed={id:'run_failed',workflowId:workflow.id,startedAt:'2026-10-24T10:00:00.000Z',status:'failed',trigger:'schedule',log:[],usage:null}
 state.api.workflow.mockResolvedValue({workflow,runs:[failed],summary:emptySummary,canEdit:true})
 state.api.workflowSource.mockResolvedValue({source:null,canBind:false,candidates:[],nextCursor:null})
 await open()
 expect(tree.root.findAllByType('a').some(link=>link.children.includes('Ask in chat'))).toBe(false)
})
test('workflow detail shows a rolling median and labels provider token estimates clearly',async()=>{
 state.api.workflow.mockResolvedValue({workflow,canEdit:true,runs:[],summary:{...emptySummary,runCount:2,failedCount:1,completedDurationCount:2,typicalDurationMs:5000,usage:{...emptySummary.usage,calls:2,trackedRuns:2,unpricedCalls:1,unknownCalls:1,estimatedMicros:1234}}});
 await open();
 const text=JSON.stringify(tree.toJSON());
 expect(text).toContain('Last 7 days');
 expect(text).toContain('Typical duration');
 expect(text).toContain('Median of {count} completed runs');
 expect(text).toContain('Estimated AI usage');
 expect(text).toContain('This is not provider credits or an invoice');
 expect(text).toContain('{count} unpriced calls');
 expect(text).toContain('{count} calls with unknown token usage');
 expect(text).toContain('Recorded on {count} runs');
 expect(text).toContain('$0.001234');
});
test('stalled run recovery requires an explicit no-replay confirmation', async () => {
 const startedAt='2026-10-01T00:00:00.000Z'
 state.api.workflow.mockResolvedValue({workflow,runs:[{id:'stalled',status:'running',trigger:'manual',startedAt,finishedAt:null,log:[]}],canEdit:true})
 await open()
 await act(async()=>button('Review stalled run').props.onClick())
 expect(state.api.recoverWorkflowRun).not.toHaveBeenCalled()
 expect(JSON.stringify(tree.toJSON())).toContain('will never replay it')
 await act(async()=>button('Mark interrupted without replay').props.onClick())
 expect(state.api.recoverWorkflowRun).toHaveBeenCalledWith(workflow.id,'stalled',startedAt)
})
test('unknown external App writes can be annotated after a provider check without retrying',async()=>{
 const startedAt='2026-11-20T12:00:00.000Z',operationId='uncertain-issue-1'
 state.api.workflow.mockResolvedValue({workflow,canEdit:true,runs:[{id:'external-unknown',status:'failed',trigger:'manual',startedAt,finishedAt:'2026-11-20T12:00:02.000Z',log:[{step:1,type:'code',status:'failed',at:'2026-11-20T12:00:02.000Z',error:'External request result is unknown.',externalWrites:[{appId:'app-1',name:'create_issue',method:'POST',operationId,status:'unknown'}]}]}]})
 await open()
 expect(JSON.stringify(tree.toJSON())).toContain('Honmaru will not resend this request')
 await act(async()=>button('Provider confirms not sent…').props.onClick())
 expect(state.api.reconcileWorkflowExternalWrite).not.toHaveBeenCalled()
 expect(JSON.stringify(tree.toJSON())).toContain('This only annotates history; it will not resend the request.')
 await act(async()=>button('Record provider check without resending').props.onClick())
 expect(state.api.reconcileWorkflowExternalWrite).toHaveBeenCalledWith(workflow.id,'external-unknown',startedAt,operationId,'not_sent')
 expect(state.api.workflow).toHaveBeenCalledTimes(2)
})
test('cancelling a running workflow requires confirmation and refreshes run history', async () => {
 const startedAt='2026-11-01T00:00:00.000Z'
 state.api.workflow.mockResolvedValue({workflow,runs:[{id:'active',status:'running',trigger:'manual',startedAt,finishedAt:null,log:[]}],canEdit:true})
 await open()
 await act(async()=>button('Stop run…').props.onClick())
 expect(state.api.cancelWorkflowRun).not.toHaveBeenCalled()
 expect(JSON.stringify(tree.toJSON())).toContain('current step may already have sent a message')
 await act(async()=>button('Stop this run').props.onClick())
 expect(state.api.cancelWorkflowRun).toHaveBeenCalledWith(workflow.id,'active',startedAt)
 expect(state.api.workflow).toHaveBeenCalledTimes(2)
})
test('a run waiting on approval can be cancelled by its maker or an admin, with its own confirmation', async () => {
 const startedAt='2026-11-01T00:00:00.000Z'
 const waiting={id:'gated',status:'waiting',trigger:'schedule',startedAt,finishedAt:null,log:[],cardId:'wf-gated-1'}
 state.api.workflow.mockResolvedValue({workflow,runs:[waiting],summary:emptySummary,canEdit:true})
 await open()
 await act(async()=>button('Stop run…').props.onClick())
 const text=JSON.stringify(tree.toJSON())
 expect(text).toContain('Its approval card will close')
 expect(text).not.toContain('current step may already have sent a message')
 expect(button('Keep waiting')).toBeTruthy()
 await act(async()=>button('Stop this run').props.onClick())
 expect(state.api.cancelWorkflowRun).toHaveBeenCalledWith(workflow.id,'gated',startedAt)
 expect(state.api.workflow).toHaveBeenCalledTimes(2)
})
test('people who cannot change the workflow are not offered cancel on a waiting run', async () => {
 state.api.workflow.mockResolvedValue({workflow,runs:[{id:'gated',status:'waiting',trigger:'schedule',startedAt:'2026-11-01T00:00:00.000Z',finishedAt:null,log:[]}],summary:emptySummary,canEdit:false})
 await open()
 expect(button('Stop run…')).toBeUndefined()
})
test('a cancel refused because the run changed says so and refreshes the history', async () => {
 const { HarnessApiError } = await import('../utils/harness')
 state.api.cancelWorkflowRun.mockRejectedValue(new HarnessApiError('This run is no longer running. Refresh the workflow before cancelling it.',409))
 state.api.workflow.mockResolvedValue({workflow,runs:[{id:'gated',status:'waiting',trigger:'schedule',startedAt:'2026-11-01T00:00:00.000Z',finishedAt:null,log:[]}],summary:emptySummary,canEdit:true})
 await open()
 await act(async()=>button('Stop run…').props.onClick())
 await act(async()=>button('Stop this run').props.onClick())
 expect(tree.root.findAllByProps({role:'alert'}).some(node=>node.children.includes('This run changed before it could be cancelled. Its current status is shown below.'))).toBe(true)
 expect(state.api.workflow).toHaveBeenCalledTimes(2)
})
test('workflow history shows elapsed time without inventing duration for unfinished runs',async()=>{
 state.api.workflow.mockResolvedValue({workflow,canEdit:true,runs:[
  {id:'done-run',status:'done',trigger:'manual',startedAt:'2026-10-24T09:00:00Z',finishedAt:'2026-10-24T09:01:10Z',log:[]},
  {id:'live-run',status:'running',trigger:'manual',startedAt:'2026-10-24T09:02:00Z',finishedAt:null,log:[]},
 ]});
 await open();
 expect(tree.root.findByProps({'data-run':'done-run'}).findAllByProps({title:'Elapsed time, including approval waits'})).toHaveLength(1);
 expect(tree.root.findByProps({'data-run':'live-run'}).findAllByProps({title:'Elapsed time, including approval waits'})).toHaveLength(0);
 expect(tree.root.findByProps({'data-run':'done-run'}).findByType('time').props.dateTime).toBe('2026-10-24T09:00:00Z');
});
test('workflow step details expose bounded input, authorization, usage, duration, and operation id',async()=>{
 state.api.workflow.mockResolvedValue({workflow,canEdit:true,runs:[{id:'trace-run',status:'done',trigger:'manual',startedAt:'2026-10-24T09:00:00Z',finishedAt:'2026-10-24T09:00:02Z',usage:{calls:1,inputTokens:12,outputTokens:4,unknownCalls:0,unpricedCalls:0,estimatedMicros:500,estimatedUsd:0.0005,coverage:'priced-token-estimate',steps:[{stepNumber:1,calls:1,inputTokens:12,outputTokens:4,unknownCalls:0,unpricedCalls:0,estimatedMicros:500}]},log:[{step:1,type:'post',status:'ok',output:'Posted',at:'2026-10-24T09:00:02Z',startedAt:'2026-10-24T09:00:00Z',finishedAt:'2026-10-24T09:00:02Z',durationMs:2000,operationId:'workflow:trace-run:step:1',inputPreview:{mode:'template',input:{text:'Hello {{input.name}}'},note:'Runtime record, message, and connection values are not retained.'},authorization:[{actorName:'Mika',resourceType:'conversation',resourceId:'b:ops',outcome:'allowed',checkedAt:'2026-10-24T09:00:00Z'}]}]}]});
 await open();
 const text=JSON.stringify(tree.toJSON());
 expect(text).toContain('Step duration');
 expect(text).toContain('2 s');
 expect(text).toContain('Operation ID');
 expect(text).toContain('workflow:trace-run:step:1');
 expect(text).toContain('Input template');
 expect(text).toContain('{{input.name}}');
 expect(text).toContain('Runtime record, message, and connection values are not retained.');
 expect(text).toContain('Authorization checks');
 expect(text).toContain('Actor');
 expect(text).toContain('Mika');
 expect(text).not.toContain('agent-1');
 expect(text).toContain('Step AI usage');
 expect(text).toContain('0.000500');
});
test('workflow run history groups dates and filters failed runs on the server',async()=>{
 state.api.workflow.mockResolvedValue({workflow,canEdit:true,runs:[
  {id:'done-new',status:'done',trigger:'manual',startedAt:'2026-10-24T12:00:00Z',log:[]},
  {id:'failed-new',status:'failed',trigger:'manual',startedAt:'2026-10-24T08:00:00Z',log:[]},
  {id:'done-old',status:'done',trigger:'manual',startedAt:'2026-10-22T12:00:00Z',log:[]},
 ]})
 await open()
 expect(tree.root.findAllByProps({className:'hx-run-day'})).toHaveLength(2)
 expect(tree.root.findAll(node=>typeof node.props['data-run']==='string')).toHaveLength(3)
 state.api.workflowRunsPage=vi.fn().mockResolvedValueOnce({runs:[{id:'failed-new',status:'failed',trigger:'manual',startedAt:'2026-10-24T08:00:00Z',log:[]}],hasMore:false,nextCursor:null}).mockResolvedValueOnce({runs:[
  {id:'done-new',status:'done',trigger:'manual',startedAt:'2026-10-24T12:00:00Z',log:[]},
  {id:'failed-new',status:'failed',trigger:'manual',startedAt:'2026-10-24T08:00:00Z',log:[]},
  {id:'done-old',status:'done',trigger:'manual',startedAt:'2026-10-22T12:00:00Z',log:[]},
 ],hasMore:false,nextCursor:null})
 await act(async()=>tree.root.findByProps({'aria-label':'Filter runs'}).props.onChange({target:{value:'failed'}}))
 expect(tree.root.findAllByProps({className:'hx-run-day'})).toHaveLength(1)
 expect(tree.root.findAll(node=>typeof node.props['data-run']==='string').map(run=>run.props['data-run'])).toEqual(['failed-new'])
 expect(state.api.workflowRunsPage).toHaveBeenCalledWith(workflow.id,{limit:50,status:'failed'})
 await act(async()=>tree.root.findByProps({'aria-label':'Filter runs'}).props.onChange({target:{value:''}}))
 expect(tree.root.findAll(node=>typeof node.props['data-run']==='string')).toHaveLength(3)
});
test('workflow run status filter reports when there are no matching runs',async()=>{
 state.api.workflow.mockResolvedValue({workflow,canEdit:true,runs:[{id:'done-only',status:'done',trigger:'manual',startedAt:'2026-10-24T12:00:00Z',log:[]}]})
 await open()
 state.api.workflowRunsPage=vi.fn().mockResolvedValue({runs:[],hasMore:false,nextCursor:null})
 await act(async()=>tree.root.findByProps({'aria-label':'Filter runs'}).props.onChange({target:{value:'failed'}}))
 expect(JSON.stringify(tree.toJSON())).toContain('No runs match this status.')
 expect(tree.root.findAll(node=>typeof node.props['data-run']==='string')).toHaveLength(0)
});
test('a failed run filter request restores the previous filter and history',async()=>{
 state.api.workflow.mockResolvedValue({workflow,canEdit:true,runs:[{id:'still-visible',status:'done',trigger:'manual',startedAt:'2026-10-24T12:00:00Z',log:[]}]})
 await open()
 state.api.workflowRunsPage=vi.fn().mockRejectedValue(new Error('history unavailable'))
 await act(async()=>tree.root.findByProps({'aria-label':'Filter runs'}).props.onChange({target:{value:'failed'}}))
 expect(tree.root.findByProps({'aria-label':'Filter runs'}).props.value).toBe('')
 expect(tree.root.findAll(node=>typeof node.props['data-run']==='string').map(run=>run.props['data-run'])).toEqual(['still-visible'])
 expect(JSON.stringify(tree.toJSON())).toContain('history unavailable')
});
test('workflow run history loads older pages and links waiting runs to their approval card',async()=>{
 const first={id:'waiting-run',status:'waiting',trigger:'manual',startedAt:'2026-10-24T12:00:00Z',log:[],cardId:'approval-card'}
 state.api.workflowRunsPage=vi.fn().mockResolvedValueOnce({runs:[first],hasMore:true,nextCursor:'cursor-next'}).mockResolvedValueOnce({runs:[{id:'old-run',status:'done',trigger:'manual',startedAt:'2026-10-22T12:00:00Z',log:[]}],hasMore:false,nextCursor:null})
 await open()
 expect(tree.root.findByProps({href:'#/feed/approval-card/one'}).children).toContain('Open approval')
 await act(async()=>button('Load older runs').props.onClick())
 expect(state.api.workflowRunsPage).toHaveBeenLastCalledWith(workflow.id,{limit:50,cursor:'cursor-next'})
 expect(tree.root.findAll(node=>typeof node.props['data-run']==='string').map(run=>run.props['data-run'])).toEqual(['waiting-run','old-run'])
});
test('unlimited workflow run budgets do not render a fake unlimited run total',async()=>{
 const unlimited={limit:0,used:0,resetAt:'2026-10-27T00:00:00.000Z',exhausted:false}
 state.api.workflow.mockResolvedValue({workflow:{...workflow,safety:{generation:'g',failure_streak:0,paused_at:null,pause_reason:null,daily_run_limit:0,weekly_run_limit:0,monthly_run_limit:0,budget_revision:0,budget:{revision:0,daily:unlimited,weekly:unlimited,monthly:unlimited,ai:aiBudget}}},canEdit:true,runs:[]})
 await open()
 const text=JSON.stringify(tree.toJSON())
 expect(text).toContain('No limit ({used} used)')
 expect(text).not.toContain('無制限回中')
})
test('webhook revocation requires confirmation, uses the observed secret, and displays revoked state', async () => {
  await open()
  expect(JSON.stringify(tree.toJSON())).toContain('x-webhook-signature')
  expect(JSON.stringify(tree.toJSON())).toContain('HONMARU_WEBHOOK_SECRET')
  await act(async () => { button('Revoke webhook').props.onClick() })
  expect(state.api.changeWorkflowHook).not.toHaveBeenCalled()
  expect(JSON.stringify(tree.toJSON())).toContain('Existing runs are not cancelled.')
  await act(async () => { button('Cancel').props.onClick() })
  expect(state.api.changeWorkflowHook).not.toHaveBeenCalled()
  await act(async () => { button('Revoke webhook').props.onClick() })
  await act(async () => { await button('Revoke webhook').props.onClick() })
  expect(state.api.changeWorkflowHook).toHaveBeenCalledWith(workflow.id, 'revoke', workflow.hookSecret, workflow.updatedAt)
  expect(JSON.stringify(tree.toJSON())).toContain('This webhook is revoked.')
  expect(JSON.stringify(tree.toJSON())).not.toContain(workflow.hookUrl)
  state.api.changeWorkflowHook.mockResolvedValue({ workflow: { ...workflow, hookSecret: 'b'.repeat(48), hookUrl: 'https://example.test/hook?secret=new' } })
  await act(async () => { button('Generate new webhook URL').props.onClick() })
  await act(async () => { await button('Generate new webhook URL').props.onClick() })
  expect(state.api.changeWorkflowHook).toHaveBeenLastCalledWith(workflow.id, 'rotate', null, workflow.updatedAt)
  expect(JSON.stringify(tree.toJSON())).toContain('https://example.test/hook?secret=new')
  // The server keeps only a digest, so the rotation response is the one chance to show the secret.
  expect(JSON.stringify(tree.toJSON())).toContain('X-Hook-Secret header')
  expect(JSON.stringify(tree.toJSON())).toContain('b'.repeat(48))
})
test('legacy webhook senders remain compatible until their credential is rotated', async () => {
  state.api.workflow.mockResolvedValue({ workflow: { ...workflow, webhookSignatureRequired: false }, runs: [], canEdit: true })
  await open()
  const text = JSON.stringify(tree.toJSON())
  expect(text).toContain('Move the secret into the X-Hook-Secret header, then generate a new webhook URL')
  expect(text).not.toContain('x-webhook-signature')
})
test('a conflict retains the current display and reports the failure instead of pretending to rotate', async () => {
  state.api.changeWorkflowHook.mockRejectedValue(new Error('The webhook changed. Reload the workflow and try again.'))
  await open()
  await act(async () => { button('Generate new webhook URL').props.onClick() })
  await act(async () => { await button('Generate new webhook URL').props.onClick() })
  expect(JSON.stringify(tree.toJSON())).toContain('The webhook changed.')
  expect(JSON.stringify(tree.toJSON())).toContain(workflow.hookUrl)
})
test('read-only viewers have no credential management controls', async () => {
  state.api.workflow.mockResolvedValue({ workflow: { ...workflow, hookSecret: undefined, hookUrl: undefined }, runs: [], canEdit: false })
  await open()
  expect(button('Generate new webhook URL')).toBeUndefined()
  expect(button('Revoke webhook')).toBeUndefined()
  expect(JSON.stringify(tree.toJSON())).not.toContain(workflow.hookUrl)
})
test('held events are replayed only after confirmation using the reviewed IDs', async () => {
  const held = { count: 1, oldestExpiry: '2026-10-30T00:00:00Z', events: [{ id: 'held_one', receivedAt: '2026-10-23T00:00:00Z', expiresAt: '2026-10-30T00:00:00Z' }] }
  state.api.workflow.mockResolvedValue({ workflow, runs: [], canEdit: true, held })
  state.api.replayWorkflowEvents = vi.fn().mockResolvedValue({ runs: [{ eventId: 'held_one', runId: 'run_one', status: 'done' }], skipped: 0 })
  await open()
  expect(state.api.replayWorkflowEvents).not.toHaveBeenCalled()
  await act(async () => { button('Review held events').props.onClick() })
  expect(state.api.replayWorkflowEvents).not.toHaveBeenCalled()
  await act(async () => { button('Cancel').props.onClick() })
  expect(state.api.replayWorkflowEvents).not.toHaveBeenCalled()
  await act(async () => { button('Review held events').props.onClick() })
  const checkbox = tree.root.findByProps({ 'aria-label': 'Select held event {number}' })
  await act(async () => checkbox.props.onChange())
  state.api.workflow.mockResolvedValue({ workflow, runs: [], canEdit: true, held: { count: 0, oldestExpiry: null, events: [] } })
  await act(async () => { await button('Replay {count} events').props.onClick() })
  expect(state.api.replayWorkflowEvents).toHaveBeenCalledWith(workflow.id, ['held_one'])
  expect(button('Review held events')).toBeUndefined()
})
test('held events remain reviewable while replay stays disabled for a paused workflow', async () => {
  state.api.workflow.mockResolvedValue({ workflow: { ...workflow, enabled: false }, runs: [], canEdit: true,
    held: { count: 1, oldestExpiry: null, events: [{ id: 'held_one', receivedAt: '2026-10-23T00:00:00Z' }] } })
  await open()
  expect(button('Review held events').props.disabled).toBe(false)
  await act(async () => { button('Review held events').props.onClick() })
  expect(button('Replay {count} events').props.disabled).toBe(true)
})
test('held events paginate and replay only explicitly selected events across pages', async () => {
  const pageOne = Array.from({length:25},(_,i)=>({id:`held_${i}`,receivedAt:'2026-10-23T00:00:00Z'}));
  const pageTwo = [{id:'held_25',receivedAt:'2026-10-24T00:00:00Z'}];
  state.api.workflow.mockImplementation(async (_id:string, offset=0) => ({workflow,canEdit:true,runs:[],held:{count:26,oldestExpiry:null,pageOffset:offset,previousOffset:offset ? 0 : null,nextOffset:offset ? null : 25,events:offset ? pageTwo : pageOne,discardEventIds:[...pageOne,...pageTwo].map(e=>e.id)}}));
  state.api.replayWorkflowEvents=vi.fn().mockResolvedValue({runs:[],skipped:0});
  await open();
  await act(async()=>button('Review held events').props.onClick());
  expect(button('Replay {count} events').props.disabled).toBe(true);
  const checkbox1=tree.root.findAllByProps({'aria-label':'Select held event {number}'})[0];
  await act(async()=>checkbox1.props.onChange());
  await act(async()=>button('Next events').props.onClick());
  expect(state.api.workflow).toHaveBeenLastCalledWith(workflow.id,25);
  expect(JSON.stringify(tree.toJSON())).toContain('Showing events {start}–{end} of {total}');
  const checkbox26=tree.root.findAllByProps({'aria-label':'Select held event {number}'})[0];
  await act(async()=>checkbox26.props.onChange());
  state.api.workflow.mockResolvedValue({workflow,canEdit:true,runs:[],held:{count:0,events:[],discardEventIds:[]}});
  await act(async()=>button('Replay {count} events').props.onClick());
  expect(state.api.replayWorkflowEvents).toHaveBeenCalledWith(workflow.id,['held_0','held_25']);
});

test('paused workflows expose explicit manual run without resuming or replaying', async () => {
  state.api.workflow.mockResolvedValue({ workflow: { ...workflow, enabled: false }, runs: [], canEdit: true })
  state.api.runWorkflow = vi.fn().mockResolvedValue({ run: { id: 'manual_one' } })
  state.api.updateWorkflow = vi.fn()
  state.api.replayWorkflowEvents = vi.fn()
  await open()
  const run = button('Run now')
  expect(run.props.disabled).toBe(false)
  expect(state.api.runWorkflow).not.toHaveBeenCalled()
  await act(async () => { await run.props.onClick() })
  expect(state.api.runWorkflow).toHaveBeenCalledWith(workflow.id, '')
  expect(state.api.updateWorkflow).not.toHaveBeenCalled()
  expect(state.api.replayWorkflowEvents).not.toHaveBeenCalled()
  expect(JSON.stringify(tree.toJSON())).toContain('Automatic triggers are paused.')
})
test('discard requires confirmation and sends the displayed snapshot rather than deleting all arrivals', async () => {
  state.api.workflow.mockResolvedValue({ workflow: { ...workflow, enabled: false }, runs: [], canEdit: true,
    held: { count: 1, oldestExpiry: null, events: [{ id: 'reviewed', receivedAt: '2026-10-23T00:00:00Z' }], discardEventIds: ['reviewed'] } })
  state.api.discardWorkflowEvents = vi.fn().mockResolvedValue({ discarded: 1 })
  await open()
  await act(async () => { button('Discard held events').props.onClick() })
  expect(state.api.discardWorkflowEvents).not.toHaveBeenCalled()
  expect(JSON.stringify(tree.toJSON())).toContain('permanently discarded')
  await act(async () => { button('Cancel').props.onClick() })
  expect(state.api.discardWorkflowEvents).not.toHaveBeenCalled()
  await act(async () => { button('Discard held events').props.onClick() })
  const checkbox = tree.root.findByProps({ 'aria-label': 'Select held event {number}' })
  await act(async () => checkbox.props.onChange())
  state.api.workflow.mockResolvedValue({ workflow, runs: [], canEdit: true, held: { count: 0, events: [], discardEventIds: [] } })
  await act(async () => { await button('Discard {count} events').props.onClick() })
  expect(state.api.discardWorkflowEvents).toHaveBeenCalledWith(workflow.id, ['reviewed'])
  expect(button('Discard held events')).toBeUndefined()
})
test.each(['orgId', 'sessionToken', 'httpBase'] as const)('changing %s clears credentials and pending confirmation', async field => {
  await open()
  await act(async () => { button('Revoke webhook').props.onClick() })
  const previous = state.api
  state.api = { ...previous, workflows: vi.fn().mockResolvedValue({ workflows: [] }) }
  await act(async () => { tree.update(<HarnessWorkflows {...props} {...{ [field]: 'next-scope' }} />) })
  expect(JSON.stringify(tree.toJSON())).not.toContain(workflow.hookUrl)
  expect(button('Revoke webhook')).toBeUndefined()
  expect(previous.changeWorkflowHook).not.toHaveBeenCalled()
})
test('a late detail response from the previous account cannot reopen its secret in the current account', async () => {
  let finish!: (value: any) => void
  state.api.workflow.mockReturnValue(new Promise(resolve => { finish = resolve }))
  await act(async () => { tree = create(<HarnessWorkflows {...props} />) })
  await act(async () => { tree.root.findByProps({ 'data-workflow': workflow.id }).props.onClick() })
  state.api = { ...state.api, workflows: vi.fn().mockResolvedValue({ workflows: [] }) }
  await act(async () => { tree.update(<HarnessWorkflows {...props} sessionToken="next-account" />) })
  await act(async () => { finish({ workflow, runs: [], canEdit: true }) })
  expect(JSON.stringify(tree.toJSON())).not.toContain(workflow.hookUrl)
  expect(button('Revoke webhook')).toBeUndefined()
})
test.each(['resolve', 'reject'] as const)('an older detail request cannot replace the latest selection when it %ss late', async outcome => {
  const second = { ...workflow, id: 'wf_two', name: 'Current selection', hookUrl: 'https://example.test/current' }
  state.api.workflows.mockResolvedValue({ workflows: [workflow, second] })
  let resolve!: (value: any) => void, reject!: (error: Error) => void
  state.api.workflow.mockImplementation((id: string) => id === workflow.id
    ? new Promise((yes, no) => { resolve = yes; reject = no })
    : Promise.resolve({ workflow: second, runs: [], canEdit: true }))
  await act(async () => { tree = create(<HarnessWorkflows {...props} />) })
  await act(async () => { tree.root.findByProps({ 'data-workflow': workflow.id }).props.onClick() })
  await act(async () => { await tree.root.findByProps({ 'data-workflow': second.id }).props.onClick() })
  await act(async () => {
    if (outcome === 'resolve') resolve({ workflow, runs: [], canEdit: true })
    else reject(new Error('Stale detail failure'))
  })
  expect(JSON.stringify(tree.toJSON())).toContain(second.hookUrl)
  expect(JSON.stringify(tree.toJSON())).not.toContain(workflow.hookUrl)
  expect(JSON.stringify(tree.toJSON())).not.toContain('Stale detail failure')
})
test('finishing a manual run after returning to the list does not reopen its detail', async () => {
  let finish!: (value: any) => void
  state.api.runWorkflow = vi.fn().mockReturnValue(new Promise(resolve => { finish = resolve }))
  await open()
  await act(async () => { button('Run now').props.onClick() })
  await act(async () => { tree.root.findByProps({ 'aria-label': 'Back' }).props.onClick() })
  await act(async () => { finish({ run: { id: 'finished' } }) })
  expect(tree.root.findAllByProps({ 'data-workflow': workflow.id })).toHaveLength(1)
  expect(JSON.stringify(tree.toJSON())).not.toContain(workflow.hookUrl)
})
test('run history preserves complete multiline output and errors as text in collapsed details', async () => {
  const output = 'Long result '.repeat(40) + '\n<script>untrusted()</script>\nFinal evidence'
  const error = 'Provider failure '.repeat(30) + '\nFailure details'
  state.api.workflow.mockResolvedValue({ workflow, canEdit: true, runs: [{ id: 'run_full', status: 'failed', trigger: 'manual', startedAt: '2026-10-23T00:00:00Z',
    log: [{ step: 1, type: 'agent', status: 'failed', at: '2026-10-23T00:01:00Z', output, error }, { step: 2, type: 'post', status: 'skipped', at: '2026-10-23T00:01:01Z' }] }] })
  await open()
  const detail = tree.root.findByProps({className:'hx-run-detail'})
  expect(detail.props.open).toBeUndefined()
  expect(detail.findAllByType('pre').map(node => node.children.join(''))).toEqual([output, error])
  expect(detail.findByType('summary').children.join('')).not.toContain('Failure details')
  expect(tree.root.findAllByType('script')).toHaveLength(0)
  expect(detail.findByType('time').props.dateTime).toBe('2026-10-23T00:01:00Z')
})
test('refresh updates run results and held counts without starting work or keeping stale confirmations', async () => {
  await open()
  await act(async () => { button('Revoke webhook').props.onClick() })
  state.api.runWorkflow = vi.fn()
  state.api.replayWorkflowEvents = vi.fn()
  state.api.workflow.mockResolvedValue({ workflow, canEdit: true,
    runs: [{ id: 'run_new', status: 'done', trigger: 'manual', startedAt: '2026-10-23T00:00:00Z', log: [] }],
    held: { count: 1, oldestExpiry: null, events: [{ id: 'new_event', receivedAt: '2026-10-23T00:00:00Z' }], discardEventIds: ['new_event'] } })
  await act(async () => { await button('Refresh').props.onClick() })
  expect(tree.root.findAllByProps({ 'data-run': 'run_new' })).toHaveLength(1)
  expect(button('Review held events')).toBeDefined()
  expect(button('Cancel')).toBeUndefined()
  expect(state.api.changeWorkflowHook).not.toHaveBeenCalled()
  expect(state.api.runWorkflow).not.toHaveBeenCalled()
  expect(state.api.replayWorkflowEvents).not.toHaveBeenCalled()
})
test('held payload is fetched only when expanded and remains inert text', async () => {
  state.api.workflow.mockResolvedValue({ workflow, runs: [], canEdit: true,
    held: { count: 1, oldestExpiry: null, events: [{ id: 'preview_one', receivedAt: '2026-10-23T00:00:00Z' }], discardEventIds: ['preview_one'] } })
  const input = { text: '<script>untrusted()</script>', amount: 12 }
  state.api.heldWorkflowEvent = vi.fn().mockResolvedValue({ event: { input } })
  await open()
  await act(async () => { button('Review held events').props.onClick() })
  expect(state.api.heldWorkflowEvent).not.toHaveBeenCalled()
  await act(async () => { tree.root.findByProps({className:'hx-run-detail'}).props.onToggle({ currentTarget: { open: true } }) })
  expect(state.api.heldWorkflowEvent).toHaveBeenCalledWith(workflow.id, 'preview_one')
  expect(tree.root.findByProps({className:'hx-held-payload'}).children.join('')).toBe(JSON.stringify(input,null,2))
  expect(tree.root.findAllByType('script')).toHaveLength(0)
  await act(async () => { tree.root.findByProps({className:'hx-run-detail'}).props.onToggle({ currentTarget: { open: true } }) })
  expect(state.api.heldWorkflowEvent).toHaveBeenCalledTimes(1)
})
test('workflow deletion requires confirmation and cancellation preserves the workflow', async () => {
  state.api.deleteWorkflow = vi.fn().mockResolvedValue({ deleted: true })
  await open()
  await act(async () => { button('Delete').props.onClick() })
  expect(state.api.deleteWorkflow).not.toHaveBeenCalled()
  expect(JSON.stringify(tree.toJSON())).toContain('This cannot be undone.')
  await act(async () => { button('Cancel').props.onClick() })
  expect(state.api.deleteWorkflow).not.toHaveBeenCalled()
  expect(button('Delete workflow')).toBeUndefined()
  await act(async () => { button('Delete').props.onClick() })
  state.api.workflows.mockResolvedValue({ workflows: [] })
  await act(async () => { await button('Delete workflow').props.onClick() })
  expect(state.api.deleteWorkflow).toHaveBeenCalledWith(workflow.id)
  expect(tree.root.findAllByProps({ 'data-workflow': workflow.id })).toHaveLength(0)
})

test('archiving is separate from deletion, keeps history visible, and requires confirmation',async()=>{
 const archived={...workflow,enabled:false,archivedAt:'2026-11-01T00:00:00Z',archivedPreviousEnabled:true}
 state.api.deleteWorkflow=vi.fn()
 state.api.archiveWorkflow=vi.fn().mockResolvedValue({workflow:archived})
 await open()
 state.api.workflows.mockResolvedValue({workflows:[archived]})
 state.api.workflow.mockResolvedValue({workflow:archived,canEdit:true,runs:[{id:'kept',status:'done',trigger:'manual',startedAt:'2026-10-30T00:00:00Z',log:[]}],summary:emptySummary})
 await act(async()=>button('Archive').props.onClick())
 expect(state.api.archiveWorkflow).not.toHaveBeenCalled()
 expect(JSON.stringify(tree.toJSON())).toContain('Running or approval-waiting runs must be resolved first.')
 await act(async()=>button('Archive automation').props.onClick())
 expect(state.api.archiveWorkflow).toHaveBeenCalledWith(workflow.id,true,workflow.updatedAt)
 const text=JSON.stringify(tree.toJSON())
 expect(text).toContain('This automation is archived.')
 expect(text).toContain('Its definition and run history are retained.')
 expect(text).toContain('kept')
 expect(state.api.deleteWorkflow).not.toHaveBeenCalled()
})

test('archived workflows appear in their own list and restoring warns about resumed triggers',async()=>{
 const archived={...workflow,id:'wf_archived',name:'Archived billing',enabled:false,archivedAt:'2026-11-01T00:00:00Z',archivedPreviousEnabled:true}
 const restored={...archived,enabled:true,archivedAt:null,archivedPreviousEnabled:false}
 state.api.workflows.mockResolvedValue({workflows:[workflow,archived]})
 state.api.workflow.mockResolvedValue({workflow:archived,canEdit:true,runs:[],summary:emptySummary})
 state.api.archiveWorkflow=vi.fn().mockResolvedValue({workflow:restored})
 await act(async()=>{tree=create(<HarnessWorkflows {...props}/>)})
 expect(tree.root.findAllByProps({'data-workflow':workflow.id})).toHaveLength(1)
 await act(async()=>button('Archived automations').props.onClick())
 expect(tree.root.findAllByProps({'data-workflow':archived.id})).toHaveLength(1)
 await act(async()=>tree.root.findByProps({'data-workflow':archived.id}).props.onClick())
 await act(async()=>button('Restore automation').props.onClick())
 expect(JSON.stringify(tree.toJSON())).toContain('Restoring this automation will re-enable its previous schedule or trigger.')
 state.api.workflow.mockResolvedValue({workflow:restored,canEdit:true,runs:[],summary:emptySummary})
 await act(async()=>button('Confirm restore').props.onClick())
 expect(state.api.archiveWorkflow).toHaveBeenCalledWith(archived.id,false,workflow.updatedAt)
 expect(JSON.stringify(tree.toJSON())).not.toContain('This automation is archived.')
})

test('failed held-payload inspection can retry without replaying the event', async () => {
  state.api.workflow.mockResolvedValue({ workflow, runs: [], canEdit: true,
    held: { count: 1, oldestExpiry: null, events: [{ id: 'retry_one', receivedAt: '2026-10-23T00:00:00Z' }] } })
  state.api.heldWorkflowEvent = vi.fn().mockRejectedValueOnce(new Error('Network unavailable')).mockResolvedValue({ event: { input: { ok: true } } })
  state.api.replayWorkflowEvents = vi.fn()
  await open()
  await act(async () => { button('Review held events').props.onClick() })
  await act(async () => { tree.root.findByProps({className:'hx-run-detail'}).props.onToggle({ currentTarget: { open: true } }) })
  expect(tree.root.findByProps({ role: 'alert' }).children).toContain('Network unavailable')
  await act(async () => { button('Retry').props.onClick() })
  expect(state.api.heldWorkflowEvent).toHaveBeenCalledTimes(2)
  expect(tree.root.findByProps({className:'hx-held-payload'}).children.join('')).toContain('"ok": true')
  expect(tree.root.findAllByProps({ role: 'alert' })).toHaveLength(0)
  expect(state.api.replayWorkflowEvents).not.toHaveBeenCalled()
})

test('failure pause blocks manual execution and replays, and resumes using the observed generation',async()=>{
 const paused={...workflow,safety:{generation:'observed',failure_streak:3,paused_at:'2026-10-24T00:00:00Z',pause_reason:'consecutive_failures'}}
 state.api.workflow.mockResolvedValueOnce({workflow:paused,runs:[],canEdit:true}).mockResolvedValue({workflow:{...paused,safety:{...paused.safety,generation:'new',failure_streak:0,paused_at:null}},runs:[],canEdit:true})
 state.api.resumeWorkflow=vi.fn().mockResolvedValue({})
 await open()
 expect(button('Run now').props.disabled).toBe(true)
 expect(JSON.stringify(tree.toJSON())).toContain('Paused after three consecutive failures')
 await act(async()=>button('Resume after review').props.onClick())
 expect(state.api.resumeWorkflow).toHaveBeenCalledWith(workflow.id,'observed')
 expect(button('Run now').props.disabled).toBe(false)
 expect(button('Resume after review')).toBeUndefined()
})
test('an archived Room pause is explained and cannot be manually resumed before the Room is restored',async()=>{
 const paused={...workflow,safety:{generation:'archive-generation',failure_streak:1,paused_at:'2026-10-24T00:00:00Z',pause_reason:'room_archived'}}
 state.api.workflow.mockResolvedValue({workflow:paused,runs:[],canEdit:true})
 state.api.resumeWorkflow=vi.fn()
 await open()
 expect(JSON.stringify(tree.toJSON())).toContain('Paused with archived Room')
 expect(JSON.stringify(tree.toJSON())).toContain('Restore the Room to resume this Automation.')
 expect(button('Run now').props.disabled).toBe(true)
 expect(button('Resume after review')).toBeUndefined()
 expect(state.api.resumeWorkflow).not.toHaveBeenCalled()
})
test('a failed resume keeps the pause visible and read-only members cannot resume',async()=>{
 const paused={...workflow,safety:{generation:'observed',failure_streak:3,paused_at:'now',pause_reason:'consecutive_failures'}}
 state.api.workflow.mockResolvedValue({workflow:paused,runs:[],canEdit:true})
 state.api.resumeWorkflow=vi.fn().mockRejectedValue(new Error('State changed'))
 await open()
 await act(async()=>button('Resume after review').props.onClick())
 expect(JSON.stringify(tree.toJSON())).toContain('State changed')
 expect(button('Run now').props.disabled).toBe(true)
 state.api.workflow.mockResolvedValue({workflow:paused,runs:[],canEdit:false})
 await act(async()=>button('Refresh').props.onClick())
 expect(button('Resume after review')).toBeUndefined()
})

test('requested workflow URLs open details and back navigation clears the target',async()=>{
 const navigate=vi.fn()
 await act(async()=>{tree=create(<HarnessWorkflows {...props} requestedWorkflowId={workflow.id} onNavigateWorkflow={navigate}/> )})
 expect(state.api.workflow).toHaveBeenCalledWith(workflow.id, 0)
 expect(JSON.stringify(tree.toJSON())).toContain('Billing')
 await act(async()=>{tree.root.findByProps({'aria-label':'Back'}).props.onClick()})
 expect(navigate).toHaveBeenCalledWith()
})
test('opening a listed workflow delegates to the durable route before loading details',async()=>{
 const navigate=vi.fn()
 await act(async()=>{tree=create(<HarnessWorkflows {...props} onNavigateWorkflow={navigate}/> )})
 await act(async()=>{tree.root.findByProps({'data-workflow':workflow.id}).props.onClick()})
 expect(navigate).toHaveBeenCalledWith(workflow.id)
 expect(state.api.workflow).not.toHaveBeenCalled()
})

test('editing preserves conditions and submits the observed revision; conflicts retain the draft',async()=>{
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',steps:[{type:'post',channel:'b:ops',text:'Ready',when:{path:['input','ready'],op:'eq',value:true}}]};
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});
 state.api.updateWorkflow=vi.fn().mockRejectedValue(new Error('The workflow changed.'));
 await open();
 await act(async()=>{button('Edit workflow').props.onClick()});
 await act(async()=>{tree.root.findByProps({'aria-label':'Workflow name'}).props.onChange({target:{value:'Changed'}})});
 await act(async()=>{await button('Save workflow').props.onClick()});
 expect(state.api.updateWorkflow).toHaveBeenCalledWith(workflow.id,{name:'Changed',trigger:editable.trigger,steps:editable.steps,expectedUpdatedAt:editable.updatedAt});
 expect(tree.root.findByProps({'aria-label':'Workflow name'}).props.value).toBe('Changed');
 expect(JSON.stringify(tree.toJSON())).toContain('The workflow changed.');
 await act(async()=>{button('Cancel').props.onClick()});
 expect(tree.root.findAllByProps({'aria-label':'Workflow name'})).toHaveLength(0);
});

test('editing a row filter preserves other saved conditions and resolves column names',async()=>{
 const trigger={type:'row',tableId:'tasks',on:'changed',where:{Status:'AB',priority:[1,2],enabled:false,missing:null}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 state.api.tables.mockResolvedValue({tables:[{id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A','AB','Done']},{id:'priority',name:'Priority',type:'number'},{id:'enabled',name:'Enabled',type:'checkbox'}]}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 expect(tree.root.findByProps({'aria-label':'Status'}).props.value).toBe('AB')
 const text=JSON.stringify(tree.toJSON());for(const value of ['priority','1 / 2','enabled','false','missing','null'])expect(text.toLowerCase()).toContain(value.toLowerCase())
 expect(JSON.stringify(tree.toJSON())).toContain('Some saved condition fields are unavailable. Repair them before saving.')
 await act(async()=>{tree.root.findByProps({'aria-label':'Status'}).props.onChange({target:{value:'Done'}})})
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.where).toEqual({Status:['Done'],priority:[1,2],enabled:false,missing:null})
})

test('a complex row predicate is displayed and preserved rather than silently simplified',async()=>{
 const trigger={type:'row',tableId:'tasks',on:'changed',where:{status:['A','AB']}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 state.api.tables.mockResolvedValue({tables:[{id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A','AB']}]}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 expect(tree.root.findByProps({'aria-label':'Status'}).props.disabled).toBe(true)
 expect(JSON.stringify(tree.toJSON())).toContain('A / AB')
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.where).toEqual(trigger.where)
})

test('an empty candidate list remains a match-nothing condition and is explained',async()=>{
 const trigger={type:'row',tableId:'tasks',on:'changed',where:{status:[]}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 state.api.tables.mockResolvedValue({tables:[{id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A']}]}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 expect(tree.root.findByProps({'aria-label':'Status'}).props.disabled).toBe(true)
 expect(JSON.stringify(tree.toJSON())).toContain('An empty candidate list matches no records.')
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.where).toEqual(trigger.where)
})

test('workflow app-record filters compare scalar values exactly and preserve column-name keys',async()=>{
 const trigger={type:'app_record_change',appId:'app',entityId:'primary',events:['update'],when:{where:{Status:'AB',priority:2}}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 const table={id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A','AB']},{id:'priority',name:'Priority',type:'number'}]}
 state.api.apps=vi.fn().mockResolvedValue({apps:[{id:'app',name:'Tasks'}]});state.api.appDatabase=vi.fn().mockResolvedValue({entities:[{key:'primary',table}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 const status=tree.root.findAllByType('fieldset').find(field=>field.findAllByType('legend').some(legend=>legend.children.includes('Status')))!
 const option=(value:string)=>status.findAllByType('label').find(label=>label.children.includes(value))!.findByType('input')
 expect(option('A').props.checked).toBe(false);expect(option('AB').props.checked).toBe(true)
 await act(async()=>{option('A').props.onChange({target:{checked:true}})})
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.when.where).toEqual({Status:['AB','A'],priority:2})
})

test('unsupported and ambiguous app-record predicates remain visible and unchanged',async()=>{
 const trigger={type:'app_record_change',appId:'app',entityId:'primary',events:['update'],when:{where:{status:'A',Status:'AB',priority:[0,1],enabled:null}}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 const table={id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A','AB']},{id:'priority',name:'Priority',type:'number'},{id:'enabled',name:'Enabled',type:'checkbox'}]}
 state.api.apps=vi.fn().mockResolvedValue({apps:[{id:'app',name:'Tasks'}]});state.api.appDatabase=vi.fn().mockResolvedValue({entities:[{key:'primary',table}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 const fields=tree.root.findAllByType('fieldset')
 for(const name of ['Status','Priority','Enabled']){
  const field=fields.find(item=>item.findAllByType('legend').some(legend=>legend.children.includes(name)))!
  expect(field.findAllByType('input').concat(field.findAllByType('select')).every(input=>input.props.disabled)).toBe(true)
 }
 const text=JSON.stringify(tree.toJSON());for(const value of ['A','AB','0 / 1','null'])expect(text).toContain(value)
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.when.where).toEqual(trigger.when.where)
})

test('an unavailable app condition can be explicitly removed without changing other conditions',async()=>{
 const trigger={type:'app_record_change',appId:'app',entityId:'primary',events:['update'],when:{where:{Status:'AB',removed:'old'}}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 const table={id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A','AB']}]}
 state.api.apps=vi.fn().mockResolvedValue({apps:[{id:'app',name:'Tasks'}]});state.api.appDatabase=vi.fn().mockResolvedValue({entities:[{key:'primary',table}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 expect(JSON.stringify(tree.toJSON())).toContain('Some saved condition fields are unavailable. Repair them before saving.')
 const remove=()=>tree.root.findByProps({'aria-label':'Remove condition: removed'})
 await act(async()=>{remove().props.onClick()})
 expect(JSON.stringify(tree.toJSON())).toContain('Removing this condition may cause the workflow to run for more records.')
 expect(state.api.updateWorkflow).not.toHaveBeenCalled()
 const confirmation=tree.root.findAllByType('button').find(node=>node.children.includes('Remove condition')&&!node.props['aria-label'])!
 const parent=confirmation.parent!
 await act(async()=>{parent.findAllByType('button').find(node=>node.children.includes('Cancel'))!.props.onClick()})
 expect(remove()).toBeDefined();expect(state.api.updateWorkflow).not.toHaveBeenCalled()
 await act(async()=>{remove().props.onClick()})
 await act(async()=>{tree.root.findAllByType('button').find(node=>node.children.includes('Remove condition')&&!node.props['aria-label'])!.props.onClick()})
 expect(tree.root.findAllByProps({'aria-label':'Remove condition: removed'})).toHaveLength(0)
 expect(state.api.updateWorkflow).not.toHaveBeenCalled()
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.when.where).toEqual({Status:'AB'})
})

test('removing one ambiguous row alias unlocks that field and retains the other alias',async()=>{
 const trigger={type:'row',tableId:'tasks',on:'changed',where:{status:'A',Status:'AB'}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 state.api.tables.mockResolvedValue({tables:[{id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A','AB']}]}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 expect(tree.root.findByProps({'aria-label':'Status'}).props.disabled).toBe(true)
 await act(async()=>{tree.root.findByProps({'aria-label':'Remove condition: Status'}).props.onClick()})
 await act(async()=>{tree.root.findAllByType('button').find(node=>node.children.includes('Remove condition')&&!node.props['aria-label'])!.props.onClick()})
 expect(tree.root.findByProps({'aria-label':'Status'}).props.disabled).toBe(false)
 expect(tree.root.findByProps({'aria-label':'Status'}).props.value).toBe('A')
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.where).toEqual({status:'A'})
})

test.each(['row','app_record_change'] as const)('clearing the last %s condition keeps an expansion warning until a new filter is set',async type=>{
 const trigger=type==='row'?{type,tableId:'tasks',on:'changed',where:{status:'A'}}:{type,appId:'app',entityId:'primary',events:['update'],when:{where:{status:'A'}}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 const table={id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A']}]}
 state.api.tables.mockResolvedValue({tables:[table]});state.api.apps=vi.fn().mockResolvedValue({apps:[{id:'app',name:'Tasks'}]});state.api.appDatabase=vi.fn().mockResolvedValue({entities:[{key:'primary',table}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 await act(async()=>{tree.root.findByProps({'aria-label':'Remove condition: status'}).props.onClick()})
 await act(async()=>{tree.root.findAllByType('button').find(node=>node.children.includes('Remove condition')&&!node.props['aria-label'])!.props.onClick()})
 expect(JSON.stringify(tree.toJSON())).toContain('All field conditions were removed. More records may trigger this workflow.')
 expect(state.api.updateWorkflow).not.toHaveBeenCalled()
 if(type==='row') {
  await act(async()=>{tree.root.findByProps({'aria-label':'Status'}).props.onChange({target:{value:'A'}})})
  expect(JSON.stringify(tree.toJSON())).not.toContain('All field conditions were removed. More records may trigger this workflow.')
  await act(async()=>{tree.root.findByProps({'aria-label':'Status'}).props.onChange({target:{value:''}})})
 } else {
  const option=()=>tree.root.findAllByType('fieldset').find(item=>item.findAllByType('legend').some(legend=>legend.children.includes('Status')))!.findByType('input')
  await act(async()=>{option().props.onChange({target:{checked:true}})})
  expect(JSON.stringify(tree.toJSON())).not.toContain('All field conditions were removed. More records may trigger this workflow.')
  await act(async()=>{option().props.onChange({target:{checked:false}})})
 }
 expect(JSON.stringify(tree.toJSON())).toContain('All field conditions were removed. More records may trigger this workflow.')
 await act(async()=>{await button('Save workflow').props.onClick()})
 const saved=state.api.updateWorkflow.mock.calls[0][1].trigger
 expect(type==='row'?saved.where:saved.when).toBeUndefined()
})

test('clearing one app field warns until the saved field is restored, while retaining other conditions',async()=>{
 const trigger={type:'app_record_change',appId:'app',entityId:'primary',events:['update'],when:{where:{status:'A',priority:2}}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 const table={id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A']},{id:'priority',name:'Priority',type:'number'}]}
 state.api.apps=vi.fn().mockResolvedValue({apps:[{id:'app',name:'Tasks'}]});state.api.appDatabase=vi.fn().mockResolvedValue({entities:[{key:'primary',table}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 const input=()=>tree.root.findAllByType('fieldset').find(field=>field.findAllByType('legend').some(legend=>legend.children.includes('Priority')))!.findByType('input')
 const warning='A saved condition or watched column was removed. More records may trigger this workflow when saved.'
 await act(async()=>{input().props.onChange({target:{value:''}})})
 expect(JSON.stringify(tree.toJSON())).toContain(warning)
 await act(async()=>{input().props.onChange({target:{value:'2'}})})
 expect(JSON.stringify(tree.toJSON())).not.toContain(warning)
 await act(async()=>{input().props.onChange({target:{value:''}})})
 expect(JSON.stringify(tree.toJSON())).toContain(warning)
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.when.where).toEqual({status:'A'})
})

test('clearing a row select warns even when another condition remains and restoration clears it',async()=>{
 const trigger={type:'row',tableId:'tasks',on:'changed',where:{status:['A'],priority:2}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 state.api.tables.mockResolvedValue({tables:[{id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A']},{id:'priority',name:'Priority',type:'number'}]}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 const select=()=>tree.root.findByProps({'aria-label':'Status'})
 const warning='A saved condition or watched column was removed. More records may trigger this workflow when saved.'
 await act(async()=>{select().props.onChange({target:{value:''}})})
 expect(JSON.stringify(tree.toJSON())).toContain(warning)
 await act(async()=>{select().props.onChange({target:{value:'A'}})})
 expect(JSON.stringify(tree.toJSON())).not.toContain(warning)
 await act(async()=>{select().props.onChange({target:{value:''}})})
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.where).toEqual({priority:2})
})

test('restoring a saved row alias through its column ID clears the warning',async()=>{
 const trigger={type:'row',tableId:'tasks',on:'changed',where:{Status:'A',priority:2}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 state.api.tables.mockResolvedValue({tables:[{id:'tasks',name:'Tasks',columns:[{id:'status',name:'Status',type:'select',options:['A']},{id:'priority',name:'Priority',type:'number'}]}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 const select=()=>tree.root.findByProps({'aria-label':'Status'})
 const warning='A saved condition or watched column was removed. More records may trigger this workflow when saved.'
 await act(async()=>{select().props.onChange({target:{value:''}})})
 expect(JSON.stringify(tree.toJSON())).toContain(warning)
 await act(async()=>{select().props.onChange({target:{value:'A'}})})
 expect(JSON.stringify(tree.toJSON())).not.toContain(warning)
})

test('clearing a watched column by changing to delete events warns before direct save',async()=>{
 const trigger={type:'row',tableId:'tasks',on:'changed',column:'priority'}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 state.api.tables.mockResolvedValue({tables:[{id:'tasks',name:'Tasks',columns:[{id:'priority',name:'Priority',type:'number'}]}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 await act(async()=>{tree.root.findByProps({'aria-label':'When'}).props.onChange({target:{value:'deleted'}})})
 expect(JSON.stringify(tree.toJSON())).toContain('A saved condition or watched column was removed. More records may trigger this workflow when saved.')
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.column).toBeUndefined()
})

test('removing a __proto__ condition does not change the remaining own conditions',async()=>{
 const where=JSON.parse('{"__proto__":"A","priority":2}')
 const trigger={type:'app_record_change',appId:'app',entityId:'primary',events:['update'],when:{where}}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 const table={id:'tasks',name:'Tasks',columns:[{id:'first',name:'status',type:'text'},{id:'status',name:'__proto__',type:'select',options:['A']},{id:'priority',name:'Priority',type:'number'}]}
 state.api.apps=vi.fn().mockResolvedValue({apps:[{id:'app',name:'Tasks'}]});state.api.appDatabase=vi.fn().mockResolvedValue({entities:[{key:'primary',table}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 await act(async()=>{tree.root.findByProps({'aria-label':'Remove condition: __proto__'}).props.onClick()})
 await act(async()=>{tree.root.findAllByType('button').find(node=>node.children.includes('Remove condition')&&!node.props['aria-label'])!.props.onClick()})
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger.when.where).toEqual({priority:2})
})

test.each(['constructor','__proto__'])('a shadowed field ID uses its safe %s name as an own condition key',async alias=>{
 const trigger={type:'app_record_change',appId:'app',entityId:'primary',events:['update']}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 const table={id:'tasks',name:'Tasks',columns:[{id:'first',name:'status',type:'text'},{id:'status',name:alias,type:'select',options:['A']}]}
 state.api.apps=vi.fn().mockResolvedValue({apps:[{id:'app',name:'Tasks'}]});state.api.appDatabase=vi.fn().mockResolvedValue({entities:[{key:'primary',table}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 const field=tree.root.findAllByType('fieldset').find(item=>item.findAllByType('legend').some(legend=>legend.children.includes(alias)))!
 const input=field.findByType('input');expect(input.props.disabled).toBe(false)
 await act(async()=>{input.props.onChange({target:{checked:true}})})
 await act(async()=>{await button('Save workflow').props.onClick()})
 const saved=state.api.updateWorkflow.mock.calls[0][1].trigger.when.where
 expect(Object.hasOwn(saved,alias)).toBe(true);expect(saved[alias]).toEqual(['A']);expect(Object.keys(saved)).toEqual([alias])
 expect(JSON.parse(JSON.stringify(saved))[alias]).toEqual(['A'])
})

test.each(['constructor','__proto__'])('a row filter writes a safe own %s name when its ID is shadowed',async alias=>{
 const trigger={type:'row',tableId:'tasks',on:'changed'}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 state.api.tables.mockResolvedValue({tables:[{id:'tasks',name:'Tasks',columns:[{id:'first',name:'status',type:'text'},{id:'status',name:alias,type:'select',options:['A']}]}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 await act(async()=>{tree.root.findByProps({'aria-label':alias}).props.onChange({target:{value:'A'}})})
 await act(async()=>{await button('Save workflow').props.onClick()})
 const saved=state.api.updateWorkflow.mock.calls[0][1].trigger.where
 expect(Object.hasOwn(saved,alias)).toBe(true);expect(saved[alias]).toEqual(['A']);expect(Object.keys(saved)).toEqual([alias])
})

test('a field with no unambiguous key is not editable',async()=>{
 const trigger={type:'app_record_change',appId:'app',entityId:'primary',events:['update']}
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger,steps:[{type:'post',channel:'b:ops',text:'Ready'}]}
 const table={id:'tasks',name:'Tasks',columns:[{id:'first',name:'status',type:'text'},{id:'status',name:'status',type:'select',options:['A']}]}
 state.api.apps=vi.fn().mockResolvedValue({apps:[{id:'app',name:'Tasks'}]});state.api.appDatabase=vi.fn().mockResolvedValue({entities:[{key:'primary',table}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 const field=tree.root.findAllByType('fieldset').find(item=>item.findAllByType('legend').some(legend=>legend.children.includes('status'))&&item.findAllByType('input').some(input=>input.props.type==='checkbox'))!
 expect(field.findByType('input').props.disabled).toBe(true)
 expect(field.findAllByType('small').some(item=>item.children.includes('This condition cannot be edited here.'))).toBe(true)
})

test('weekly and monthly editors retain and save explicit calendar choices',async()=>{
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00Z',trigger:{type:'schedule',cadence:'weekly',weekday:5,hour:9,minute:30,timezone:'Asia/Tokyo'},steps:[{type:'post',channel:'b:ops',text:'Report'}]};
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});
 state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable});
 await open();
 await act(async()=>{button('Edit workflow').props.onClick()});
 expect(tree.root.findByProps({'aria-label':'Weekday'}).props.value).toBe(5);
 await act(async()=>{tree.root.findByProps({'aria-label':'Weekday'}).props.onChange({target:{value:'0'}})});
 await act(async()=>{await button('Save workflow').props.onClick()});
 expect(state.api.updateWorkflow.mock.calls[0][1].trigger).toMatchObject({weekday:0,timezone:'Asia/Tokyo',hour:9,minute:30});
 await act(async()=>{button('Edit workflow').props.onClick()});
 await act(async()=>{tree.root.findByProps({'aria-label':'Cadence'}).props.onChange({target:{value:'monthly'}})});
 await act(async()=>{tree.root.findByProps({'aria-label':'Day of month'}).props.onChange({target:{value:'31'}})});
 await act(async()=>{await button('Save workflow').props.onClick()});
 expect(state.api.updateWorkflow.mock.calls[1][1].trigger).toMatchObject({cadence:'monthly',monthday:31,timezone:'Asia/Tokyo'});
});

test('invalid schedule time zones keep the draft unsavable until corrected',async()=>{
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00Z',trigger:{type:'schedule',cadence:'daily',hour:9,minute:0,timezone:'Asia/Tokyo'},steps:[{type:'post',channel:'b:ops',text:'Report'}]};
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});
 await open();
 await act(async()=>{button('Edit workflow').props.onClick()});
 await act(async()=>{tree.root.findByProps({'aria-label':'Time zone'}).props.onChange({target:{value:'Wrong/Zone'}})});
 expect(button('Save workflow').props.disabled).toBe(true);
 expect(JSON.stringify(tree.toJSON())).toContain('Enter a valid schedule and time zone.');
 await act(async()=>{tree.root.findByProps({'aria-label':'Time zone'}).props.onChange({target:{value:'UTC'}})});
 expect(button('Save workflow').props.disabled).toBe(false);
});

test('program and form drafts survive format switches and save whole source',async()=>{
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',steps:[{type:'post',channel:'b:ops',text:'Keep this form'}]};
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true});
 state.api.gateways=vi.fn().mockResolvedValue({gateways:[{id:'mini',name:'Mac mini',revokedAt:null}]});
 state.api.apps=vi.fn().mockResolvedValue({apps:[{id:'source-app',name:'Source App'}]});
 state.api.appDatabase=vi.fn().mockResolvedValue({entities:[{key:'primary',table:{id:'source-table',name:'Source Table',columns:[]}},{key:'details',table:{id:'details-table',name:'Details',columns:[]}}]});
 state.api.updateWorkflow=vi.fn().mockRejectedValue(new Error('Conflict'));
 await open();await act(async()=>{button('Edit workflow').props.onClick()});
 const format=(value:string)=>tree.root.findByProps({'aria-label':'Workflow format'}).props.onChange({target:{value}});
 await act(async()=>{format('code')});
 expect(button('Save workflow').props.disabled).toBe(true);
 expect(JSON.stringify(tree.toJSON())).toContain('Workflow programs can run for up to 15 minutes.');
 expect(JSON.stringify(tree.toJSON())).toContain('table.insert requires Allow row creation; table.update and table.delete require Allow row updates and deletes');
 expect(JSON.stringify(tree.toJSON())).toContain('sendMessage(text) stages a report draft in run history; it never posts to a Room.');
 const code="import {state} from '@honmaru/workflow-sdk';\nawait state.get();\nconsole.log('<safe>');";
 await act(async()=>{tree.root.findByProps({'aria-label':'TypeScript source'}).props.onChange({target:{value:code}})});
 await act(async()=>{tree.root.findByProps({'aria-label':'Execution node'}).props.onChange({target:{value:'mini'}})});
 await act(async()=>{tree.root.findByProps({'aria-label':'App/Table source'}).props.onChange({target:{value:'source-app'}})});
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0))});
 expect(tree.root.findByProps({'aria-label':'Include entity: Source App · Details'}).props.checked).toBe(false);
 await act(async()=>{tree.root.findByProps({'aria-label':'Include entity: Source App · Details'}).props.onChange({target:{checked:true}})});
 await act(async()=>{tree.root.findByProps({'aria-label':'Allow row creation: Source App · Details'}).props.onChange({target:{checked:true}})});
 await act(async()=>{format('form')});
 expect(tree.root.findByProps({'aria-label':'Text'}).props.value).toBe('Keep this form');
 await act(async()=>{format('code')});
 expect(tree.root.findByProps({'aria-label':'TypeScript source'}).props.value).toBe(code);
 expect(tree.root.findByProps({'aria-label':'Execution node'}).props.value).toBe('mini');
 await act(async()=>{await button('Save workflow').props.onClick()});
 expect(state.api.updateWorkflow).toHaveBeenCalledWith(workflow.id,expect.objectContaining({steps:[{type:'code',code,gatewayId:'mini',sourceAppId:'source-app',sourceTables:[{entityId:'primary',tableId:'source-table'},{entityId:'details',tableId:'details-table',write:true}]}]}));
 expect(tree.root.findByProps({'aria-label':'TypeScript source'}).props.value).toBe(code);
 await act(async()=>{tree.root.findByProps({'aria-label':'TypeScript source'}).props.onChange({target:{value:'あ'.repeat(16001)}})});
 expect(button('Save workflow').props.disabled).toBe(true);
});

test('running workflow details refresh automatically and stop polling after completion',async()=>{
 vi.useFakeTimers();
 try{
  const live={id:'program-live',status:'running',trigger:'manual',startedAt:'2026-10-25T00:00:00Z',log:[]};
  state.api.workflow.mockResolvedValueOnce({workflow,runs:[live],canEdit:true}).mockResolvedValue({workflow,runs:[{...live,status:'done',finishedAt:'2026-10-25T00:00:01Z',log:[{step:1,type:'code',status:'done',output:'Finished program',at:'2026-10-25T00:00:01Z'}]}],canEdit:true});
  await open();expect(state.api.workflow).toHaveBeenCalledTimes(1);
  await act(async()=>{await vi.advanceTimersByTimeAsync(5000)});
  expect(JSON.stringify(tree.toJSON())).toContain('Finished program');
  await act(async()=>{await vi.advanceTimersByTimeAsync(20000)});
  expect(state.api.workflow).toHaveBeenCalledTimes(2);
 }finally{vi.useRealTimers()}
});
test('refresh failure clears stale run details and reports the error',async()=>{
 vi.useFakeTimers();
 try{
  state.api.workflow.mockResolvedValueOnce({workflow,runs:[{id:'private-run',status:'running',trigger:'manual',startedAt:'2026-10-25T00:00:00Z',log:[]}],canEdit:true}).mockRejectedValue(new Error('Workflow access removed'));
  await open();await act(async()=>{await vi.advanceTimersByTimeAsync(5000)});
  expect(tree.root.findAllByProps({'data-run':'private-run'})).toHaveLength(0);
  expect(tree.root.findAllByProps({'data-workflow':workflow.id})).toHaveLength(0);
  expect(JSON.stringify(tree.toJSON())).toContain('Workflow access removed');
 }finally{vi.useRealTimers()}
});

test('manual setup focuses the builder instead of stacking the generation form above it',async()=>{
 await act(async()=>{tree=create(<HarnessWorkflows {...props}/>)});
 await act(async()=>{button('Set up an automation').props.onClick()});
 expect(tree.root.findAll(node=>node.props.className?.split(' ').includes('hx-generation'))).toHaveLength(1);
 await act(async()=>{button('Manual setup').props.onClick()});
 expect(tree.root.findAll(node=>node.props.className?.split(' ').includes('hx-generation'))).toHaveLength(0);
 expect(tree.root.findAllByProps({className:'hx-builder'})).toHaveLength(1);
});
test('workflow detail edits UTC run limits and shows used, reserved, and projected AI estimates',async()=>{
 const detailed={...workflow,safety:{generation:'g1',failure_streak:0,paused_at:null,pause_reason:null,daily_run_limit:3,weekly_run_limit:0,monthly_run_limit:0,budget_revision:4,budget:{revision:4,daily:{limit:3,used:1,resetAt:'2026-10-27T00:00:00Z',exhausted:false},weekly:{limit:0,used:2,resetAt:'2026-11-02T00:00:00Z',exhausted:false},monthly:{limit:0,used:2,resetAt:'2026-11-01T00:00:00Z',exhausted:false},ai:{...aiBudget,revision:4,'24h':{limitUsd:2,usedUsd:0.25,usedMicros:250000,reservedMicros:12500,projectedMicros:262500,unpricedCalls:0,unpricedReservations:1,resetAt:null,exhausted:false}}}}}
 state.api.workflow.mockResolvedValue({workflow:detailed,runs:[],canEdit:true})
 state.api.updateWorkflowBudget=vi.fn().mockResolvedValue({budget:detailed.safety.budget,safety:detailed.safety})
 await open()
 const budgetInputs=tree.root.findAllByProps({'aria-label':'{period} run limit'})
 expect(budgetInputs).toHaveLength(3)
 const daily=budgetInputs[0]
 expect(daily.props.value).toBe('3')
 expect(JSON.stringify(tree.toJSON())).toContain('{used} of {limit} runs')
 expect(JSON.stringify(tree.toJSON())).toContain('{used} used · {reserved} reserved · {projected} projected of {limit}')
 expect(JSON.stringify(tree.toJSON())).toContain('{count} unpriced reservations')
 await act(async()=>daily.props.onChange({target:{value:'5'}}))
 await act(async()=>{await button('Save budget settings').props.onClick()})
 expect(state.api.updateWorkflowBudget).toHaveBeenCalledWith(workflow.id,{revision:4,dailyLimit:5,weeklyLimit:0,monthlyLimit:0,dailyAiLimitUsd:2,weeklyAiLimitUsd:0,monthlyAiLimitUsd:0,aiBudgetAction:'warn'})
})

test('saving a loaded workflow without editing preserves zero and false values',async()=>{
 const editable={...workflow,updatedAt:'2026-10-25T00:00:00.000Z',trigger:{type:'manual'},steps:[{type:'add_row',tableId:'tasks',values:{quantity:0,approved:false}}]}
 state.api.tables.mockResolvedValue({tables:[{id:'tasks',name:'Tasks',columns:[{id:'quantity',name:'Quantity',type:'number'},{id:'approved',name:'Approved',type:'checkbox'}]}]})
 state.api.workflow.mockResolvedValue({workflow:editable,runs:[],canEdit:true})
 state.api.updateWorkflow=vi.fn().mockResolvedValue({workflow:editable})
 await open();await act(async()=>{button('Edit workflow').props.onClick()})
 const fields=tree.root.findAllByType('input').map(node=>node.props.value)
 expect(fields).toContain('0');expect(fields).toContain('false')
 await act(async()=>{await button('Save workflow').props.onClick()})
 expect(state.api.updateWorkflow).toHaveBeenCalledWith(workflow.id,expect.objectContaining({steps:[{type:'add_row',tableId:'tasks',values:{quantity:0,approved:false}}]}))
})

test('guided setup previews and refines before saving a paused workflow', async () => {
 const proposed={id:'preview',name:'Daily summary',enabled:false,trigger:{type:'manual'},steps:[{type:'send_message',channel:'b:ops',text:'Summarize tasks'}]}
 state.api.previewWorkflow=vi.fn().mockResolvedValue({workflow:proposed})
 state.api.createWorkflow=vi.fn().mockResolvedValue({workflow:{...proposed,id:'saved'},hookUrl:null})
 state.api.workflow.mockResolvedValue({workflow:{...proposed,id:'saved'},runs:[],summary:emptySummary,canEdit:true})
 await act(async()=>{tree=create(<HarnessWorkflows {...props}/>)})
 await act(async()=>button('Set up an automation').props.onClick())
 await act(async()=>tree.root.findByProps({id:'workflow-prompt'}).props.onChange({target:{value:'Summarize tasks every morning'}}))
 await act(async()=>button('Build preview').props.onClick())
 expect(state.api.previewWorkflow).toHaveBeenCalledWith('Summarize tasks every morning')
 expect(state.api.createWorkflow).not.toHaveBeenCalled()
 expect(JSON.stringify(tree.toJSON())).toContain('Nothing has been saved or run yet.')
 await act(async()=>tree.root.findByProps({id:'workflow-refinement'}).props.onChange({target:{value:'Post it in ops'}}))
 await act(async()=>button('Refine proposal').props.onClick())
 expect(state.api.previewWorkflow).toHaveBeenCalledTimes(2)
 expect(state.api.createWorkflow).not.toHaveBeenCalled()
 await act(async()=>button('Save paused automation').props.onClick())
 expect(state.api.createWorkflow).toHaveBeenCalledWith(expect.objectContaining({enabled:false,name:'Daily summary',steps:proposed.steps}))
})
