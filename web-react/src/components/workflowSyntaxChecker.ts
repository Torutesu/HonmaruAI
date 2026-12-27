import type { WorkflowSyntaxResult } from './workflowSyntax'

type Request = {
  code: string
  signal: AbortSignal
  publish: (result: WorkflowSyntaxResult | undefined) => void
}

let sharedChecker: ReturnType<typeof createSharedChecker> | undefined
let workerHasResponded = false

export function createWorkflowSyntaxChecker() {
  return (sharedChecker ??= createSharedChecker()).open()
}

function createSharedChecker() {
  let worker: Worker | undefined
  let completeWorkerCheck: ((result?: WorkflowSyntaxResult) => void) | undefined
  let workerAvailable = true
  let disposed = false
  let checking = false
  const editors = new Set<symbol>()
  const pending = new Map<symbol, Request>()

  function stopWorker() {
    worker?.terminate()
    worker = undefined
    completeWorkerCheck?.()
    completeWorkerCheck = undefined
  }

  function failWorker() {
    workerAvailable = false
    stopWorker()
  }

  function startWorker() {
    if (worker || !workerAvailable) return worker
    try {
      worker = new Worker(new URL('./workflowSyntax.worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = ({ data }: MessageEvent<WorkflowSyntaxResult | undefined>) => {
        if (!completeWorkerCheck) return
        workerHasResponded = true
        completeWorkerCheck(data)
      }
      worker.onerror = failWorker
      worker.onmessageerror = failWorker
    } catch {
      failWorker()
    }
    return worker
  }

  function checkInWorker(code: string) {
    const target = startWorker()
    if (!target) return undefined
    return new Promise<WorkflowSyntaxResult | undefined>(resolve => {
      completeWorkerCheck = resolve
      try {
        target.postMessage(code)
      } catch {
        failWorker()
      }
    })
  }

  async function checkNext() {
    if (disposed || checking) return
    const next = pending.entries().next().value
    if (!next) return
    const [editor, { code, signal, publish }] = next
    pending.delete(editor)
    checking = true
    try {
      if (signal.aborted) return
      let result = workerAvailable ? await checkInWorker(code) : undefined
      completeWorkerCheck = undefined
      if (disposed || signal.aborted) return
      if (!workerAvailable) {
        const { compileWorkflowSyntax } = await import('./workflowSyntax')
        if (disposed || signal.aborted) return
        result = compileWorkflowSyntax(code)
      }
      publish(result)
    } catch {
      if (!disposed && !signal.aborted) publish(undefined)
    } finally {
      checking = false
      void checkNext()
    }
  }

  return {
    open() {
      const editor = Symbol()
      editors.add(editor)
      return {
        prepare() {
          // On reopen, overlap worker startup with the debounce once this page has used the compiler.
          if (workerHasResponded) startWorker()
        },
        check(code: string, signal: AbortSignal, publish: Request['publish']) {
          // App automations can show several programs. Keep one compiler and one waiting draft per editor.
          pending.set(editor, { code, signal, publish })
          void checkNext()
        },
        dispose() {
          pending.delete(editor)
          if (!editors.delete(editor) || editors.size > 0) return
          disposed = true
          sharedChecker = undefined
          stopWorker()
        },
      }
    },
  }
}
