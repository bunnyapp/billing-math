import { BillingMathError } from './errors.ts';
import {
  type YMD,
  addDays,
  compareDates,
  days360,
  daysInclusive,
  formatDate,
  humanDate,
  humanRange,
  parseDate,
  sameDate,
} from './dates.ts';
import {
  type Rational,
  type RoundingMode,
  ROUNDING_MODES,
  compareRational,
  currencyDecimals,
  formatMoney,
  formatPrice,
  minorToNumber,
  mul,
  normalizeCurrency,
  parseDecimal,
  rational,
  toMinor,
} from './money.ts';
import { type Period, type Schedule, makeSchedule, periodContaining, periodsOverlapping } from './periods.ts';

/**
 * How a partial period is turned into a fraction of the full-period price.
 *
 * - `actual_days` (default): days used ÷ days in that billing period. A day in
 *   February is worth more than a day in March. This is what Bunny Billing does.
 * - `actual_365`: days used ÷ 365, applied to the annualized price. Every day
 *   is worth the same all year.
 * - `thirty_360`: every month counts as 30 days (30E/360), so half of any
 *   month is worth exactly half the monthly price.
 */
export type ProrationMethod = 'actual_days' | 'actual_365' | 'thirty_360';
export const PRORATION_METHODS: readonly ProrationMethod[] = ['actual_days', 'actual_365', 'thirty_360'];

export interface DateRange {
  start: string;
  end: string; // inclusive
  days: number;
}

export interface Fraction {
  numerator: number;
  denominator: number;
  decimal: number;
  label: string;
}

export interface InvoiceLine {
  description: string;
  kind: 'charge' | 'credit';
  servicePeriod: DateRange;
  billingPeriod: DateRange;
  prorated: boolean;
  fraction: Fraction;
  /** Undiscounted price of a full billing period for this line (unit price × quantity). */
  periodPrice: number;
  /** Signed: credits are negative. */
  amount: number;
  /** `amount` in the currency's minor unit (cents), as an integer. */
  amountMinor: number;
}

export interface CommonOptions {
  /** ISO 4217 code. Default USD. Sets the rounding precision (JPY 0, USD 2, KWD 3). */
  currency?: string;
  method?: ProrationMethod;
  /** Applied once per invoice line. Default `half_up` (half away from zero). */
  rounding?: RoundingMode;
}

export interface ScheduleOptions {
  /** Any date a billing period starts on, e.g. the subscription start. YYYY-MM-DD. */
  anchorDate: string;
  /** Billing frequency in months. 1 = monthly, 3 = quarterly, 12 = annual. Default 1. */
  intervalMonths?: number;
  /** Day of the month periods start on. Defaults to the anchor date's day. */
  billingDay?: number;
}

export interface Settings {
  currency: string;
  decimals: number;
  method: ProrationMethod;
  rounding: RoundingMode;
}

/** @internal Shared by the other calculators; not part of the public API. */
export function settings(options: CommonOptions): Settings {
  const currency = normalizeCurrency(options.currency);
  const method = options.method ?? 'actual_days';
  if (!PRORATION_METHODS.includes(method)) {
    throw new BillingMathError('invalid_method', `method must be one of: ${PRORATION_METHODS.join(', ')}.`, 'method');
  }
  const rounding = options.rounding ?? 'half_up';
  if (!ROUNDING_MODES.includes(rounding)) {
    throw new BillingMathError('invalid_rounding', `rounding must be one of: ${ROUNDING_MODES.join(', ')}.`, 'rounding');
  }
  return { currency, decimals: currencyDecimals(currency), method, rounding };
}

function parseQuantity(value: unknown, field: string): Rational {
  if (value === undefined || value === null) return rational(1);
  return parseDecimal(value, field);
}

function range(start: YMD, end: YMD): DateRange {
  return { start: formatDate(start), end: formatDate(end), days: daysInclusive(start, end) };
}

function periodRange(period: Period): DateRange {
  return range(period.start, period.end);
}

function prorationFraction(
  method: ProrationMethod,
  start: YMD,
  end: YMD,
  period: Period,
  intervalMonths: number,
): Fraction {
  const days = daysInclusive(start, end);
  if (sameDate(start, period.start) && sameDate(end, period.end)) {
    return { numerator: 1, denominator: 1, decimal: 1, label: 'full period' };
  }
  let numerator: number;
  let denominator: number;
  let label: string;
  if (method === 'actual_days') {
    numerator = days;
    denominator = period.days;
    label = `${days}/${period.days} days`;
  } else if (method === 'actual_365') {
    numerator = days * 12;
    denominator = 365 * intervalMonths;
    const avg = (365 * intervalMonths) / 12;
    label = `${days}/${Number.isInteger(avg) ? avg : avg.toFixed(2)} days (365-day year)`;
  } else {
    numerator = days360(start, addDays(end, 1));
    denominator = 30 * intervalMonths;
    label = `${numerator}/${denominator} days (30/360)`;
  }
  if (numerator > denominator) {
    // A partial period can never cost more than the full one.
    numerator = denominator;
    label += ', capped at the full period';
  }
  return { numerator, denominator, decimal: Math.round((numerator / denominator) * 1e6) / 1e6, label };
}

interface RateRequest {
  schedule: Schedule;
  from: YMD;
  to: YMD;
  periodPrice: Rational;
  kind: 'charge' | 'credit';
  description: string;
  settings: Settings;
}

/** Split [from, to] across billing periods and price each piece as an invoice line. */
function rateLines(req: RateRequest): { lines: InvoiceLine[]; minor: bigint[]; explanation: string[] } {
  const { schedule, from, to, periodPrice, kind, description, settings: s } = req;
  const lines: InvoiceLine[] = [];
  const minor: bigint[] = [];
  const explanation: string[] = [];
  const sign = kind === 'credit' ? -1n : 1n;
  const periodPriceMinor = toMinor(periodPrice, s.decimals, s.rounding);

  for (const period of periodsOverlapping(schedule, from, to)) {
    const start = compareDates(from, period.start) > 0 ? from : period.start;
    const end = compareDates(to, period.end) < 0 ? to : period.end;
    const fraction = prorationFraction(s.method, start, end, period, schedule.intervalMonths);
    const exact = mul(periodPrice, rational(fraction.numerator, fraction.denominator));
    const amountMinor = sign * toMinor(exact, s.decimals, s.rounding);
    const prorated = fraction.label !== 'full period';

    lines.push({
      description,
      kind,
      servicePeriod: range(start, end),
      billingPeriod: periodRange(period),
      prorated,
      fraction,
      periodPrice: minorToNumber(periodPriceMinor, s.decimals),
      amount: minorToNumber(amountMinor, s.decimals),
      amountMinor: Number(amountMinor),
    });
    minor.push(amountMinor);

    const verb = kind === 'credit' ? 'Credit' : 'Charge';
    const magnitude = formatMoney(amountMinor < 0n ? -amountMinor : amountMinor, s.currency);
    if (prorated) {
      const days = daysInclusive(start, end);
      const share = s.method === 'actual_days' ? `${days} of ${period.days} days` : `${days} day${days === 1 ? '' : 's'}`;
      explanation.push(
        `${verb} for ${humanRange(start, end)} (${share} of the ${humanRange(period.start, period.end)} ` +
          `billing period): ${formatPrice(periodPrice, s.currency)} × ${fraction.label} = ${magnitude}.`,
      );
    } else {
      explanation.push(`${verb} for the full ${humanRange(start, end)} billing period: ${magnitude}.`);
    }
  }
  return { lines, minor, explanation };
}

function sum(values: bigint[]): bigint {
  return values.reduce((a, b) => a + b, 0n);
}

function methodNote(s: Settings): string {
  if (s.method === 'actual_days') return 'Prorated by actual days in each billing period.';
  if (s.method === 'actual_365') return 'Prorated by actual days over a 365-day year.';
  return 'Prorated on a 30/360 basis: every month counts as 30 days.';
}

// ---------------------------------------------------------------------------
// getBillingPeriod
// ---------------------------------------------------------------------------

export interface BillingPeriodInput extends ScheduleOptions {
  /** The date to locate. YYYY-MM-DD. */
  date: string;
}

export interface BillingPeriodResult extends DateRange {
  /** First day of the following period: the next invoice date when billing in advance. */
  nextBillingDate: string;
  daysElapsed: number;
  daysRemaining: number;
  explanation: string[];
}

/** Which billing period a date falls in, and how far through it the date is. */
export function getBillingPeriod(input: BillingPeriodInput): BillingPeriodResult {
  const schedule = makeSchedule(input.anchorDate, input.intervalMonths, input.billingDay);
  const date = parseDate(input.date, 'date');
  const period = periodContaining(schedule, date);
  const elapsed = daysInclusive(period.start, date) - 1;
  const explanation = [
    `${humanDate(date)} falls in the ${humanRange(period.start, period.end)} billing period (${period.days} days).`,
    `${elapsed} day${elapsed === 1 ? '' : 's'} before it in the period, ${period.days - elapsed} from it to the period end, counting the date itself.`,
  ];
  if (schedule.billingDay > 28) {
    explanation.push(
      `Billing day ${schedule.billingDay} falls on the last day of shorter months, then returns to day ${schedule.billingDay}.`,
    );
  }
  return {
    ...periodRange(period),
    nextBillingDate: formatDate(addDays(period.end, 1)),
    daysElapsed: elapsed,
    daysRemaining: period.days - elapsed,
    explanation,
  };
}

// ---------------------------------------------------------------------------
// prorate
// ---------------------------------------------------------------------------

export interface ProrateInput extends ScheduleOptions, CommonOptions {
  /** Price for one full billing period, per unit. */
  price: number | string;
  quantity?: number | string;
  /** First day of service. YYYY-MM-DD. */
  startDate: string;
  /** Last day of service, inclusive. YYYY-MM-DD. */
  endDate: string;
  description?: string;
}

export interface ProrationResult {
  currency: string;
  method: ProrationMethod;
  rounding: RoundingMode;
  lines: InvoiceLine[];
  total: number;
  totalMinor: number;
  explanation: string[];
}

/** Price a service window against a billing schedule, one line per billing period it touches. */
export function prorate(input: ProrateInput): ProrationResult {
  const s = settings(input);
  const schedule = makeSchedule(input.anchorDate, input.intervalMonths, input.billingDay);
  const from = parseDate(input.startDate, 'startDate');
  const to = parseDate(input.endDate, 'endDate');
  const periodPrice = mul(parseDecimal(input.price, 'price'), parseQuantity(input.quantity, 'quantity'));
  const rated = rateLines({
    schedule,
    from,
    to,
    periodPrice,
    kind: 'charge',
    description: input.description ?? 'Prorated charge',
    settings: s,
  });
  const total = sum(rated.minor);
  return {
    currency: s.currency,
    method: s.method,
    rounding: s.rounding,
    lines: rated.lines,
    total: minorToNumber(total, s.decimals),
    totalMinor: Number(total),
    explanation: [...rated.explanation, `Total: ${formatMoney(total, s.currency)}. ${methodNote(s)}`],
  };
}

// ---------------------------------------------------------------------------
// calculatePlanChange
// ---------------------------------------------------------------------------

export interface PlanSide {
  /** Price for one full billing period, per unit. */
  price: number | string;
  quantity?: number | string;
  name?: string;
}

export interface PlanChangeInput extends ScheduleOptions, CommonOptions {
  /** First day the new plan or quantity applies. YYYY-MM-DD. */
  changeDate: string;
  from: PlanSide;
  to: PlanSide;
  /**
   * `immediate` (default): a downgrade credits the unused part of the old plan now.
   * `next_period`: a downgrade waits for the next billing period and nothing is credited.
   * Upgrades always apply immediately.
   */
  downgradeTiming?: 'immediate' | 'next_period';
}

export interface PlanChangeResult extends ProrationResult {
  direction: 'upgrade' | 'downgrade' | 'no_change';
  /** First day the new price applies. */
  effectiveDate: string;
  billingPeriod: DateRange;
  remainingPeriod: DateRange | null;
  /** Charge (positive) or credit (negative) due now. Same as `total`. */
  net: number;
  netMinor: number;
  nextRenewal: { date: string; amount: number; amountMinor: number };
  summary: string;
}

/**
 * A mid-period upgrade, downgrade or seat change: credit the unused time on
 * the old price, charge the remaining time on the new one.
 */
export function calculatePlanChange(input: PlanChangeInput): PlanChangeResult {
  const s = settings(input);
  const schedule = makeSchedule(input.anchorDate, input.intervalMonths, input.billingDay);
  const changeDate = parseDate(input.changeDate, 'changeDate');
  if (!input.from || !input.to) {
    throw new BillingMathError('missing_plan', 'Provide both `from` (current plan) and `to` (new plan).', input.from ? 'to' : 'from');
  }
  const timing = input.downgradeTiming ?? 'immediate';
  if (timing !== 'immediate' && timing !== 'next_period') {
    throw new BillingMathError('invalid_timing', 'downgradeTiming must be "immediate" or "next_period".', 'downgradeTiming');
  }
  // A quantity-only change reads better as "12 units" than "new plan".
  const quantityOnly = String(input.from.price) === String(input.to.price) && input.from.quantity !== input.to.quantity;
  const fromName = input.from.name ?? (quantityOnly ? `${input.from.quantity ?? 1} units` : 'current plan');
  const toName = input.to.name ?? (quantityOnly ? `${input.to.quantity ?? 1} units` : 'new plan');
  const fromTotal = mul(parseDecimal(input.from.price, 'from.price'), parseQuantity(input.from.quantity, 'from.quantity'));
  const toTotal = mul(parseDecimal(input.to.price, 'to.price'), parseQuantity(input.to.quantity, 'to.quantity'));
  const cmp = compareRational(toTotal, fromTotal);
  const direction = cmp > 0 ? 'upgrade' : cmp < 0 ? 'downgrade' : 'no_change';

  const period = periodContaining(schedule, changeDate);
  const nextStart = addDays(period.end, 1);
  const renewalMinor = toMinor(toTotal, s.decimals, s.rounding);
  const nextRenewal = {
    date: formatDate(nextStart),
    amount: minorToNumber(renewalMinor, s.decimals),
    amountMinor: Number(renewalMinor),
  };
  const base = {
    currency: s.currency,
    method: s.method,
    rounding: s.rounding,
    direction,
    billingPeriod: periodRange(period),
    nextRenewal,
  } as const;

  const intro = `${humanDate(changeDate)} falls in the ${humanRange(period.start, period.end)} billing period (${period.days} days).`;

  if (direction === 'downgrade' && timing === 'next_period') {
    const summary = `Downgrade from ${fromName} to ${toName} takes effect on ${humanDate(nextStart)}; nothing is credited or charged now.`;
    return {
      ...base,
      effectiveDate: formatDate(nextStart),
      remainingPeriod: null,
      lines: [],
      total: 0,
      totalMinor: 0,
      net: 0,
      netMinor: 0,
      summary,
      explanation: [
        intro,
        `${summary} The customer keeps ${fromName} until ${humanDate(period.end)}.`,
        `Next renewal on ${humanDate(nextStart)}: ${formatMoney(renewalMinor, s.currency)}.`,
      ],
    };
  }

  const credit = rateLines({
    schedule,
    from: changeDate,
    to: period.end,
    periodPrice: fromTotal,
    kind: 'credit',
    description: `Unused time on ${fromName}`,
    settings: s,
  });
  const charge = rateLines({
    schedule,
    from: changeDate,
    to: period.end,
    periodPrice: toTotal,
    kind: 'charge',
    description: `Remaining time on ${toName}`,
    settings: s,
  });
  const net = sum(credit.minor) + sum(charge.minor);
  const remaining = range(changeDate, period.end);
  const netText = formatMoney(net < 0n ? -net : net, s.currency);
  const summary =
    net > 0n
      ? `Charge ${netText} now for ${direction === 'upgrade' ? 'the upgrade' : 'the change'} to ${toName}.`
      : net < 0n
        ? `Credit ${netText} now for the downgrade to ${toName}.`
        : `Nothing is due now for the change to ${toName}.`;

  return {
    ...base,
    effectiveDate: formatDate(changeDate),
    remainingPeriod: remaining,
    lines: [...credit.lines, ...charge.lines],
    total: minorToNumber(net, s.decimals),
    totalMinor: Number(net),
    net: minorToNumber(net, s.decimals),
    netMinor: Number(net),
    summary,
    explanation: [
      intro,
      `The change leaves ${remaining.days} day${remaining.days === 1 ? '' : 's'} (${humanRange(changeDate, period.end)}).`,
      ...credit.explanation,
      ...charge.explanation,
      `${summary} ${methodNote(s)}`,
      `Next renewal on ${humanDate(nextStart)}: ${formatMoney(renewalMinor, s.currency)}.`,
    ],
  };
}

// ---------------------------------------------------------------------------
// calculateCoterm
// ---------------------------------------------------------------------------

export interface CotermInput extends CommonOptions {
  /** Price for one full billing period, per unit. */
  price: number | string;
  quantity?: number | string;
  /** First day of the add-on. YYYY-MM-DD. */
  startDate: string;
  /** Last day of the existing contract term the add-on ends with, inclusive. YYYY-MM-DD. */
  termEndDate: string;
  /** Billing frequency of the existing contract in months. Default 1. */
  intervalMonths?: number;
  /**
   * The contract's billing day, if it differs from the day after termEndDate
   * (e.g. a contract billed on the 31st whose term ends Feb 27).
   */
  billingDay?: number;
  name?: string;
}

export interface CotermResult extends ProrationResult {
  /** The first (usually prorated) invoice for the add-on. */
  firstInvoice: { date: string; amount: number; amountMinor: number };
  summary: string;
}

/**
 * Add a product mid-term and end it with the existing contract: one prorated
 * stub to the next billing date, then full periods to the term end.
 */
export function calculateCoterm(input: CotermInput): CotermResult {
  const s = settings(input);
  const start = parseDate(input.startDate, 'startDate');
  const termEnd = parseDate(input.termEndDate, 'termEndDate');
  if (compareDates(start, termEnd) > 0) {
    throw new BillingMathError('invalid_range', 'startDate must be on or before termEndDate.', 'startDate');
  }
  const renewal = addDays(termEnd, 1);
  const schedule = makeSchedule(formatDate(renewal), input.intervalMonths, input.billingDay);
  const name = input.name ?? 'Add-on';
  const periodPrice = mul(parseDecimal(input.price, 'price'), parseQuantity(input.quantity, 'quantity'));
  const rated = rateLines({ schedule, from: start, to: termEnd, periodPrice, kind: 'charge', description: name, settings: s });
  const total = sum(rated.minor);
  const first = rated.lines[0]!;
  const summary =
    `${name} co-terms over ${rated.lines.length} billing period${rated.lines.length === 1 ? '' : 's'}: ` +
    `${formatMoney(BigInt(first.amountMinor), s.currency)} on ${humanDate(start)}` +
    (first.prorated ? ' (prorated)' : '') +
    `, ${formatMoney(total, s.currency)} in total through ${humanDate(termEnd)}.`;
  return {
    currency: s.currency,
    method: s.method,
    rounding: s.rounding,
    lines: rated.lines,
    total: minorToNumber(total, s.decimals),
    totalMinor: Number(total),
    firstInvoice: { date: formatDate(start), amount: first.amount, amountMinor: first.amountMinor },
    summary,
    explanation: [
      `The contract renews on ${humanDate(renewal)}, so ${name} is billed on the same schedule and ends ${humanDate(termEnd)}.`,
      ...rated.explanation,
      `${summary} ${methodNote(s)}`,
    ],
  };
}
