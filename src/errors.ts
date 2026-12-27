/** Stable error identifiers are available to callers independently of diagnostics. */
export class SvmError extends Error {
  constructor(
    readonly code: string,
    message = code,
    readonly pc?: number,
    readonly customCode?: bigint,
  ) {
    super(pc === undefined ? message : `${message} at pc ${pc}`);
    this.name = "SvmError";
  }
}
export function check(
  condition: unknown,
  code: string,
  message?: string,
): asserts condition {
  if (!condition) throw new SvmError(code, message);
}
export function asError(error: unknown) {
  return error instanceof SvmError
    ? error
    : new SvmError("ProgramFailedToComplete", String(error));
}
