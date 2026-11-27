/**
 * Thrown for any invalid input. `code` is stable and machine-readable; `field`
 * names the offending input when there is one; `message` says how to fix it.
 */
export class BillingMathError extends Error {
  readonly code: string;
  readonly field: string | undefined;

  constructor(code: string, message: string, field?: string) {
    super(message);
    this.name = 'BillingMathError';
    this.code = code;
    this.field = field;
  }
}
