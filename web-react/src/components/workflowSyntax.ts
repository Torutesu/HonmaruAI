import ts from 'typescript'

export type WorkflowSyntaxResult = {
  diagnostics: Array<{ line: number; column: number; message: string }>
  output: string
}

export function compileWorkflowSyntax(code: string): WorkflowSyntaxResult {
  const result = ts.transpileModule(code, {
    fileName: 'workflow.ts',
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.Preserve,
      verbatimModuleSyntax: true,
    },
  })
  const diagnostics = (result.diagnostics || [])
    .filter(item => item.category === ts.DiagnosticCategory.Error)
    .map(item => {
      const location = item.file && item.start !== undefined
        ? item.file.getLineAndCharacterOfPosition(item.start)
        : null
      return {
        line: location ? location.line + 1 : 0,
        column: location ? location.character + 1 : 0,
        message: ts.flattenDiagnosticMessageText(item.messageText, '\n'),
      }
    })
  return { diagnostics, output: result.outputText }
}
