export { BillingMathError } from './errors.ts';
export {
  PRORATION_METHODS,
  calculateCoterm,
  calculatePlanChange,
  getBillingPeriod,
  prorate,
} from './proration.ts';
export type {
  BillingPeriodInput,
  BillingPeriodResult,
  CommonOptions,
  CotermInput,
  CotermResult,
  DateRange,
  Fraction,
  InvoiceLine,
  PlanChangeInput,
  PlanChangeResult,
  PlanSide,
  ProrateInput,
  ProrationMethod,
  ProrationResult,
  ScheduleOptions,
} from './proration.ts';
export { RAMP_BILLING, modelRampDeal } from './ramp.ts';
export type { ContractYear, RampBilling, RampDealInput, RampDealResult, RampInvoice, RampPhase, RampPhaseResult, RecognitionPattern } from './ramp.ts';
export { ROUNDING_MODES } from './money.ts';
export type { RoundingMode } from './money.ts';
