import { compileWorkflowSyntax } from './workflowSyntax'

self.onmessage = ({ data }: MessageEvent<string>) => {
  try {
    self.postMessage(compileWorkflowSyntax(data))
  } catch {
    self.postMessage(undefined)
  }
}
