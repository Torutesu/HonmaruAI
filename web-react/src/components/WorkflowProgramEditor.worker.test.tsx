import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { HarnessApi } from '../utils/harness'
import type { WorkflowSyntaxResult } from './workflowSyntax'

class SyntaxWorker {
  static instances: SyntaxWorker[] = []
  onmessage?: (event: { data: WorkflowSyntaxResult }) => void
  onerror?: () => void
  postMessage = vi.fn<(code: string) => void>()
  terminate = vi.fn()

  constructor() {
    SyntaxWorker.instances.push(this)
  }

  respond(output: string) {
    this.onmessage?.({ data: { diagnostics: [], output } })
  }
}

const api = {
  gateways: async () => ({ gateways: [] }),
  workflowAgents: async () => ({ agents: [] }),
} as unknown as HarnessApi
let tree: ReactTestRenderer | undefined
let WorkflowProgramEditor: typeof import('./WorkflowProgramEditor').WorkflowProgramEditor

function editor(code: string) {
  return <WorkflowProgramEditor api={api} step={{ type: 'code', code }} onChange={() => {}} />
}

async function show(code: string) {
  await act(async () => {
    if (tree) tree.update(editor(code))
    else tree = create(editor(code))
  })
}

function diagnostics() {
  return tree!.root.findByProps({ 'aria-label': 'Program syntax diagnostics' })
}

async function debounce() {
  await act(async () => { await vi.advanceTimersByTimeAsync(300) })
}

async function closeEditor() {
  await act(async () => tree?.unmount())
  tree = undefined
}

async function finishFirstEditor() {
  await show('const first = 1')
  await debounce()
  await act(async () => SyntaxWorker.instances[0].respond('const first = 1;'))
  await closeEditor()
}

beforeEach(async () => {
  vi.resetModules()
  const module = await import('./WorkflowProgramEditor')
  WorkflowProgramEditor = module.WorkflowProgramEditor
  vi.useFakeTimers()
  vi.stubGlobal('Worker', SyntaxWorker)
  SyntaxWorker.instances = []
})

afterEach(async () => {
  await closeEditor()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('keeps only the latest queued edit and reuses the worker after a slow first result', async () => {
  await show('const first = 1')
  expect(SyntaxWorker.instances).toHaveLength(0)
  await debounce()
  expect(SyntaxWorker.instances).toHaveLength(1)
  const [worker] = SyntaxWorker.instances
  await show('const middle = 2')
  await debounce()
  await show('const latest = 3')
  await debounce()
  expect(worker.postMessage.mock.calls).toEqual([['const first = 1']])

  await act(async () => worker.respond('stale output'))
  expect(diagnostics().findAllByType('code')).toHaveLength(0)
  expect(worker.postMessage.mock.calls).toEqual([['const first = 1'], ['const latest = 3']])

  await act(async () => worker.respond('const latest = 3;'))
  expect(diagnostics().findByType('code').props.children).toBe('const latest = 3;')
  expect(SyntaxWorker.instances).toHaveLength(1)
})

test('never checks blank or oversized source and discards its previous result', async () => {
  await show('  ')
  await debounce()
  expect(SyntaxWorker.instances).toHaveLength(0)
  await show('const first = 1')
  await debounce()
  const [worker] = SyntaxWorker.instances
  await show('あ'.repeat(16001))
  await debounce()
  await act(async () => worker.respond('stale output'))
  expect(diagnostics().findAllByType('code')).toHaveLength(0)
  expect(worker.postMessage).toHaveBeenCalledTimes(1)
})

test('falls back after a worker load failure and still reports syntax errors and JavaScript', async () => {
  await show('const bad: = 1')
  await debounce()
  const [worker] = SyntaxWorker.instances
  await act(async () => {
    worker.onerror?.()
    await vi.dynamicImportSettled()
  })
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(diagnostics().findByType('li').props.children.join('')).toContain('Line 1, column 12')

  await show('export const repaired: number = 1')
  await debounce()
  await act(async () => { await vi.dynamicImportSettled() })
  expect(diagnostics().findByType('code').props.children).toBe('export const repaired = 1;\n')
  expect(SyntaxWorker.instances).toHaveLength(1)
})

test('terminates the worker on unmount and drops queued edits', async () => {
  await show('const first = 1')
  await debounce()
  const [worker] = SyntaxWorker.instances
  await show('const waiting = 2')
  await debounce()
  await closeEditor()
  expect(worker.terminate).toHaveBeenCalledOnce()
  await act(async () => worker.respond('stale output'))
  expect(worker.postMessage).toHaveBeenCalledTimes(1)
})

test('shares one worker between editors and isolates each result', async () => {
  const programs = (showFirst: boolean) => <>
    {showFirst && editor('const first = 1')}
    {editor('const second = 2')}
  </>
  await act(async () => { tree = create(programs(true)) })
  await debounce()
  expect(SyntaxWorker.instances).toHaveLength(1)
  const [worker] = SyntaxWorker.instances
  expect(worker.postMessage.mock.calls).toEqual([['const first = 1']])
  await act(async () => tree?.update(programs(false)))
  expect(worker.terminate).not.toHaveBeenCalled()

  await act(async () => worker.respond('const first = 1;'))
  expect(diagnostics().findAllByType('code')).toHaveLength(0)
  expect(worker.postMessage.mock.calls).toEqual([['const first = 1'], ['const second = 2']])
  await act(async () => worker.respond('const second = 2;'))
  expect(diagnostics().findByType('code').props.children).toBe('const second = 2;')
})

test('starts a used compiler during an eligible reopen without posting before the debounce', async () => {
  await finishFirstEditor()
  await show('  ')
  await debounce()
  await show('あ'.repeat(16001))
  await debounce()
  expect(SyntaxWorker.instances).toHaveLength(1)

  await show('const reopened = 2')
  expect(SyntaxWorker.instances).toHaveLength(2)
  const worker = SyntaxWorker.instances[1]
  expect(worker.postMessage).not.toHaveBeenCalled()
  await show('const edited = 3')
  await debounce()
  expect(worker.postMessage.mock.calls).toEqual([['const edited = 3']])
  await closeEditor()
  expect(worker.terminate).toHaveBeenCalledOnce()
})

test('handles a warm worker failure during the debounce and cleans up an unused warm worker', async () => {
  await finishFirstEditor()
  await show('const abandoned = 2')
  const abandoned = SyntaxWorker.instances[1]
  await closeEditor()
  expect(abandoned.terminate).toHaveBeenCalledOnce()
  expect(abandoned.postMessage).not.toHaveBeenCalled()

  await show('export const repaired: number = 3')
  const failed = SyntaxWorker.instances[2]
  await act(async () => failed.onerror?.())
  expect(failed.terminate).toHaveBeenCalledOnce()
  expect(diagnostics().findAllByType('code')).toHaveLength(0)
  await debounce()
  await act(async () => { await vi.dynamicImportSettled() })
  expect(diagnostics().findByType('code').props.children).toBe('export const repaired = 3;\n')
  expect(SyntaxWorker.instances).toHaveLength(3)
})

test('a stalled check yields to another editor, retries once and ignores late worker events', async () => {
  await act(async () => { tree = create(<>{editor('const first = 1')}{editor('const second = 2')}</>) })
  await debounce()
  const [stalled] = SyntaxWorker.instances
  const lateReply = stalled.onmessage
  const lateError = stalled.onerror
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(stalled.terminate).toHaveBeenCalledOnce()
  const replacement = SyntaxWorker.instances[1]
  expect(replacement.postMessage.mock.calls).toEqual([['const second = 2']])
  await act(async () => {
    lateReply?.({ data: { diagnostics: [], output: 'wrong editor' } })
    lateError?.()
  })
  expect(replacement.terminate).not.toHaveBeenCalled()
  expect(tree!.root.findAllByType('code')).toHaveLength(0)
  await act(async () => replacement.respond('second'))
  expect(replacement.postMessage.mock.calls[1]).toEqual(['const first = 1'])
  await act(async () => replacement.respond('first'))
  expect(tree!.root.findAllByType('code').map(node => node.props.children)).toEqual(['first', 'second'])
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
  expect(replacement.terminate).not.toHaveBeenCalled()
})

test('a stalled superseded edit cannot replace the latest draft and repeated stalls are bounded', async () => {
  await show('const old = 1')
  await debounce()
  await show('const latest = 2')
  await debounce()
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(SyntaxWorker.instances.map(worker => worker.postMessage.mock.calls)).toEqual([
    [['const old = 1']], [['const latest = 2']], [['const latest = 2']],
  ])
  expect(diagnostics().findByProps({role:'status'}).children.join('')).toContain('Saving is still available')
  await show('const next = 3')
  await debounce()
  await act(async () => SyntaxWorker.instances[3].respond('next'))
  expect(diagnostics().findByType('code').props.children).toBe('next')
})
