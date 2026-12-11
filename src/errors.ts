export class AxiError extends Error {
  readonly code: string
  readonly exitCode: number

  constructor(code: string, message: string, exitCode = 1) {
    super(message)
    this.name = 'AxiError'
    this.code = code
    this.exitCode = exitCode
  }
}
