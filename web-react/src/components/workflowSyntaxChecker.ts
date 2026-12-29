import type { WorkflowSyntaxResult } from './workflowSyntax'

const timedOut = Symbol('worker timeout')
type WorkerResult = WorkflowSyntaxResult | typeof timedOut | undefined

type Request = {
  retried?: boolean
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
  let completeWorkerCheck: ((result?: WorkerResult) => void) | undefined
  let workerAvailable = true
  let disposed = false
  let checking = false
  const editors = new Set<symbol>()
  const pending = new Map<symbol, Request>()

  function stopWorker(reason?: typeof timedOut) {
    worker?.terminate()
    worker = undefined
    completeWorkerCheck?.(reason)
    completeWorkerCheck = undefined
  }

  function failWorker() {
    workerAvailable = false
    stopWorker()
  }

  function startWorker() {
    if (worker || !workerAvailable) return worker
    try {
      const target = new Worker(new URL('./workflowSyntax.worker.ts', import.meta.url), { type: 'module' })
      worker = target
      target.onmessage = ({ data }: MessageEvent<WorkflowSyntaxResult | undefined>) => {
        if (worker !== target || !completeWorkerCheck) return
        workerHasResponded = true
        completeWorkerCheck(data)
      }
      target.onerror = target.onmessageerror = () => {
        if (worker === target) failWorker()
      }
    } catch {
      failWorker()
    }
    return worker
  }

  function checkInWorker(code: string) {
    const target = startWorker()
    if (!target) return undefined
    return new Promise<WorkerResult>(resolve => {
      const deadline = setTimeout(() => stopWorker(timedOut), 10_000)
      completeWorkerCheck = result => {
        clearTimeout(deadline)
        completeWorkerCheck = undefined
        resolve(result)
      }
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
    const [editor, request] = next
    const { code, signal, publish } = request
    pending.delete(editor)
    checking = true
    try {
      if (signal.aborted) return
      let result = workerAvailable ? await checkInWorker(code) : undefined
      if (disposed || signal.aborted || !editors.has(editor)) return
      if (result === timedOut) {
        // Give other editors their turn before retrying. Never run a stalled draft on the UI thread.
        if (pending.has(editor)) return
        if (request.retried) publish(undefined)
        else pending.set(editor, { ...request, retried: true })
        return
      }
      if (!workerAvailable) {
        if (request.retried) return publish(undefined)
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
