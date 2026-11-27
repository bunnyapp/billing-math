import { BillingMathError } from './errors.ts';
import { daysInclusive, formatDate, humanDate, humanRange, parseDate } from './dates.ts';
import {
  type Rational,
  add,
  formatMoney,
  formatPrice,
  minorToNumber,
  mul,
  parseDecimal,
  rational,
  reduce,
  sub,
  toMinor,
} from './money.ts';
import { makeSchedule, periodAt } from './periods.ts';
import { type CommonOptions, type DateRange, settings } from './proration.ts';
import type { RoundingMode } from './money.ts';

export type RampBilling = 'monthly' | 'quarterly' | 'semiannual' | 'annual' | 'upfront';
export const RAMP_BILLING: readonly RampBilling[] = ['monthly', 'quarterly', 'semiannual', 'annual', 'upfront'];
const BILLING_MONTHS: Record<Exclude<RampBilling, 'upfront'>, number> = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };

/**
 * How revenue is recognized across the term.
 * - `straight_line` (default): evenly over the term. Usual under ASC 606 / IFRS 15 when the
 *   same service is delivered throughout and only the price steps up.
 * - `follows_ramp`: each month's revenue is that month's contract amount. Usual when the
 *   customer gets more (seats, scope) at each step.
 */
export type RecognitionPattern = 'straight_line' | 'follows_ramp';

export interface RampPhase {
  /** Length of this step in whole months. */
  months: number;
  /** Price per unit for one `pricePeriod` (per year by default). 0 for free months. */
  price: number | string;
  quantity?: number | string;
  name?: string;
}

export interface RampDealInput extends Omit<CommonOptions, 'method'> {
  /** First day of the contract. YYYY-MM-DD. */
  startDate: string;
  /** The steps of the ramp, in order. */
  phases: RampPhase[];
  /** What `price` and `listPrice` are quoted per. Default `year`. */
  pricePeriod?: 'year' | 'month';
  /** Invoicing frequency, billed in advance. Default `annual`. */
  billing?: RampBilling;
  /** Undiscounted price per unit per `pricePeriod`, to report the effective discount. */
  listPrice?: number | string;
  recognition?: RecognitionPattern;
}

export interface RampPhaseResult extends DateRange {
  name: string;
  months: number;
  quantity: number;
  price: number;
  /** Recurring revenue rate during the phase (monthly amount × 12). */
  arr: number;
  monthlyAmount: number;
  /** Contract value of the phase. */
  value: number;
}

export interface RampInvoice {
  number: number;
  /** Invoice date: the first day it covers, billed in advance. */
  date: string;
  servicePeriod: DateRange & { months: number };
  amount: number;
  amountMinor: number;
}

export interface ContractYear extends DateRange {
  year: number;
  months: number;
  /** Contract value of the months in this year. */
  contractValue: number;
  billed: number;
  recognized: number;
  /** Cumulative recognized − cumulative billed at year end. Positive: contract asset. Negative: deferred revenue. */
  balance: number;
  balanceType: 'contract_asset' | 'deferred_revenue' | 'none';
}

export interface RampDealResult {
  currency: string;
  rounding: RoundingMode;
  pricePeriod: 'year' | 'month';
  billing: RampBilling;
  recognition: RecognitionPattern;
  term: DateRange & { months: number };
  phases: RampPhaseResult[];
  metrics: {
    /** Total contract value: everything the customer commits to pay. */
    tcv: number;
    /** Average annual contract value: TCV ÷ term in years. */
    acv: number;
    /** Contract value of the first 12 months. */
    firstYearValue: number;
    startingArr: number;
    /** ARR in the final phase: the usual baseline for the renewal. */
    exitArr: number;
    /** TCV at list price, when `listPrice` is given. */
    listValue: number | null;
    /** Discount against list across the whole term, in percent, when `listPrice` is given. */
    discountPercent: number | null;
  };
  invoices: RampInvoice[];
  contractYears: ContractYear[];
  summary: string;
  explanation: string[];
}

const MAX_TERM_MONTHS = 240;

/**
 * Model a ramped (stepped) multi-year deal: contract value, ACV, ARR steps,
 * discount against list, the invoice schedule and how billing and revenue
 * diverge year by year.
 *
 * Amounts over any range of months are rounded on running totals, so phases,
 * invoices and contract years each add up to the TCV exactly.
 */
export function modelRampDeal(input: RampDealInput): RampDealResult {
  const s = settings({ ...input, method: undefined });
  const start = parseDate(input.startDate, 'startDate');
  const pricePeriod = input.pricePeriod ?? 'year';
  if (pricePeriod !== 'year' && pricePeriod !== 'month') {
    throw new BillingMathError('invalid_price_period', 'pricePeriod must be "year" or "month".', 'pricePeriod');
  }
  const billing = input.billing ?? 'annual';
  if (!RAMP_BILLING.includes(billing)) {
    throw new BillingMathError('invalid_billing', `billing must be one of: ${RAMP_BILLING.join(', ')}.`, 'billing');
  }
  const recognition = input.recognition ?? 'straight_line';
  if (recognition !== 'straight_line' && recognition !== 'follows_ramp') {
    throw new BillingMathError('invalid_recognition', 'recognition must be "straight_line" or "follows_ramp".', 'recognition');
  }
  if (!Array.isArray(input.phases) || input.phases.length === 0) {
    throw new BillingMathError('missing_phases', 'Provide at least one phase, e.g. [{ months: 12, price: 1000, quantity: 50 }].', 'phases');
  }
  if (input.phases.length > 60) {
    throw new BillingMathError('too_many_phases', 'A ramp can have at most 60 phases.', 'phases');
  }

  const perMonth = pricePeriod === 'year' ? rational(1, 12) : rational(1);
  const money = (minor: bigint) => formatMoney(minor, s.currency);
  const round = (r: Rational) => toMinor(r, s.decimals, s.rounding);
  const num = (minor: bigint) => minorToNumber(minor, s.decimals);

  // Exact contract amount for every month of the term.
  const monthAmounts: Rational[] = [];
  const parsed = input.phases.map((phase, i) => {
    const f = `phases[${i}]`;
    if (!phase || typeof phase !== 'object') {
      throw new BillingMathError('invalid_phase', `${f} must be an object with months and price.`, f);
    }
    if (typeof phase.months !== 'number' || !Number.isInteger(phase.months) || phase.months < 1 || phase.months > 120) {
      throw new BillingMathError('invalid_months', `${f}.months must be a whole number of months from 1 to 120.`, `${f}.months`);
    }
    const price = parseDecimal(phase.price, `${f}.price`);
    const quantity = phase.quantity === undefined || phase.quantity === null ? rational(1) : parseDecimal(phase.quantity, `${f}.quantity`);
    const monthly = reduce(mul(mul(price, quantity), perMonth));
    const first = monthAmounts.length;
    for (let m = 0; m < phase.months; m++) monthAmounts.push(monthly);
    if (monthAmounts.length > MAX_TERM_MONTHS) {
      throw new BillingMathError('term_too_long', `The phases add up to more than ${MAX_TERM_MONTHS} months.`, 'phases');
    }
    return { phase, price, quantity, monthly, first, name: phase.name ?? `Phase ${i + 1}` };
  });
  const term = monthAmounts.length;

  // cum[k] = exact contract value of months [0, k).
  const cum: Rational[] = [rational(0)];
  for (const amount of monthAmounts) cum.push(add(cum[cum.length - 1]!, amount));
  const cumMinor = cum.map(round);
  const between = (from: number, to: number) => cumMinor[to]! - cumMinor[from]!;
  const tcv = cumMinor[term]!;

  const schedule = makeSchedule(formatDate(start), 1);
  const month = (k: number) => periodAt(schedule, k);
  const span = (from: number, to: number): DateRange => {
    const a = month(from).start;
    const b = month(to - 1).end;
    return { start: formatDate(a), end: formatDate(b), days: daysInclusive(a, b) };
  };

  // Phases.
  const phases: RampPhaseResult[] = parsed.map((p) => {
    const to = p.first + p.phase.months;
    return {
      name: p.name,
      ...span(p.first, to),
      months: p.phase.months,
      quantity: Number(p.quantity.n) / Number(p.quantity.d),
      price: Number(p.price.n) / Number(p.price.d),
      arr: num(round(mul(p.monthly, rational(12)))),
      monthlyAmount: num(round(p.monthly)),
      value: num(between(p.first, to)),
    };
  });

  // Invoices, billed in advance.
  const step = billing === 'upfront' ? term : BILLING_MONTHS[billing];
  const invoices: RampInvoice[] = [];
  for (let from = 0, n = 1; from < term; from += step, n++) {
    const to = Math.min(from + step, term);
    const amount = between(from, to);
    invoices.push({
      number: n,
      date: formatDate(month(from).start),
      servicePeriod: { ...span(from, to), months: to - from },
      amount: num(amount),
      amountMinor: Number(amount),
    });
  }

  // Contract years: billed vs recognized.
  const recognizedCum = (k: number): bigint => {
    if (k >= term) return tcv;
    if (recognition === 'follows_ramp') return cumMinor[k]!;
    return round(mul(cum[term]!, rational(k, term)));
  };
  const billedCum = (k: number): bigint =>
    invoices.reduce((sum, inv, i) => (i * step < k ? sum + BigInt(inv.amountMinor) : sum), 0n);

  const contractYears: ContractYear[] = [];
  const balances: bigint[] = [];
  for (let y = 0; y * 12 < term; y++) {
    const from = y * 12;
    const to = Math.min(from + 12, term);
    const balance = recognizedCum(to) - billedCum(to);
    balances.push(balance);
    contractYears.push({
      year: y + 1,
      ...span(from, to),
      months: to - from,
      contractValue: num(between(from, to)),
      billed: num(billedCum(to) - billedCum(from)),
      recognized: num(recognizedCum(to) - recognizedCum(from)),
      balance: num(balance),
      balanceType: balance > 0n ? 'contract_asset' : balance < 0n ? 'deferred_revenue' : 'none',
    });
  }

  // Metrics.
  const acv = round(mul(cum[term]!, rational(12, term)));
  const firstYear = between(0, Math.min(12, term));
  const startingArr = round(mul(parsed[0]!.monthly, rational(12)));
  const exitArr = round(mul(parsed[parsed.length - 1]!.monthly, rational(12)));

  let listValue: bigint | null = null;
  let discountPercent: number | null = null;
  let listPrice: Rational | null = null;
  if (input.listPrice !== undefined && input.listPrice !== null && input.listPrice !== '') {
    listPrice = parseDecimal(input.listPrice, 'listPrice');
    let listExact = rational(0);
    for (const p of parsed) {
      listExact = add(listExact, mul(mul(mul(listPrice, p.quantity), perMonth), rational(p.phase.months)));
    }
    listValue = round(listExact);
    if (listExact.n > 0n) {
      const off = reduce(sub(listExact, cum[term]!));
      // Percent with 2 decimals: off / list × 100.
      discountPercent = Number(toMinor(mul(mul(off, rational(100)), { n: listExact.d, d: listExact.n }), 2, 'half_up')) / 100;
    }
  }

  // Explanation.
  const termRange = span(0, term);
  const years = term / 12;
  const yearsText = Number.isInteger(years) ? `${years} year${years === 1 ? '' : 's'}` : `${(term / 12).toFixed(2)} years`;
  const per = pricePeriod === 'year' ? 'per year' : 'per month';
  const explanation: string[] = [
    `The contract runs ${term} months (${humanRange(parseDate(termRange.start), parseDate(termRange.end))}) in ${parsed.length} phase${parsed.length === 1 ? '' : 's'}.`,
  ];
  parsed.forEach((p, i) => {
    const r = phases[i]!;
    const qty = r.quantity === 1 ? '' : `${r.quantity} × `;
    explanation.push(
      `${r.name}, months ${p.first + 1}–${p.first + p.phase.months} (${humanRange(parseDate(r.start), parseDate(r.end))}): ` +
        `${qty}${formatPrice(p.price, s.currency)} ${per} = ${money(round(mul(p.monthly, rational(12))))} ARR, ` +
        `${money(between(p.first, p.first + p.phase.months))} over ${p.phase.months} month${p.phase.months === 1 ? '' : 's'}.`,
    );
  });
  explanation.push(`TCV, the total the customer commits to, is the sum of the phases: ${money(tcv)}.`);
  explanation.push(
    `ACV is TCV ÷ ${yearsText} = ${money(acv)}.` +
      (term > 12 && firstYear !== acv
        ? ` First-year value is ${money(firstYear)}; quoting that as ACV ${firstYear < acv ? 'understates' : 'overstates'} a ramp.`
        : ''),
  );
  if (startingArr !== exitArr) {
    explanation.push(`ARR steps from ${money(startingArr)} to ${money(exitArr)} by the final phase, which is usually the starting point for the renewal.`);
  }
  if (listValue !== null && listPrice) {
    explanation.push(
      `At list (${formatPrice(listPrice, s.currency)} per unit ${per}) the same quantities come to ${money(listValue)}, ` +
        (discountPercent !== null && discountPercent > 0
          ? `so the deal is ${discountPercent}% below list.`
          : discountPercent !== null && discountPercent < 0
            ? `so the deal is ${-discountPercent}% above list.`
            : 'the same as the deal.'),
    );
  }
  explanation.push(
    billing === 'upfront'
      ? `Billed upfront: one invoice of ${money(tcv)} on ${humanDate(start)}.`
      : `Billed ${{ monthly: 'monthly', quarterly: 'quarterly', semiannual: 'every 6 months', annual: 'annually' }[billing]} in advance: ${invoices.length} invoice${invoices.length === 1 ? '' : 's'}, the first ${money(BigInt(invoices[0]!.amountMinor))} on ${humanDate(start)}.`,
  );
  if (recognition === 'straight_line') {
    explanation.push(
      `Revenue is recognized straight-line, ${money(round(mul(cum[term]!, rational(1, term))))} a month (TCV ÷ ${term}), the usual ASC 606 treatment when the same service is delivered throughout.`,
    );
  } else {
    explanation.push('Revenue follows the ramp: each month recognizes that month\'s contract amount, the usual treatment when each step adds seats or scope.');
  }
  const firstGap = contractYears.find((y) => y.balanceType !== 'none' && y.year < contractYears.length);
  if (firstGap) {
    const gap = balances[firstGap.year - 1]!;
    const amount = money(gap < 0n ? -gap : gap);
    explanation.push(
      firstGap.balanceType === 'contract_asset'
        ? `By the end of year ${firstGap.year}, ${amount} more has been recognized than billed. That is a contract asset (unbilled revenue) that unwinds as later, larger invoices go out.`
        : `By the end of year ${firstGap.year}, ${amount} has been billed ahead of revenue. That is deferred revenue, recognized as the service is delivered.`,
    );
  }

  const summary =
    `${money(tcv)} TCV over ${term} months: ${money(acv)} ACV, ARR ${startingArr === exitArr ? `flat at ${money(startingArr)}` : `${money(startingArr)} rising to ${money(exitArr)}`}` +
    (discountPercent !== null && discountPercent > 0 ? `, ${discountPercent}% below list.` : '.');

  return {
    currency: s.currency,
    rounding: s.rounding,
    pricePeriod,
    billing,
    recognition,
    term: { ...termRange, months: term },
    phases,
    metrics: {
      tcv: num(tcv),
      acv: num(acv),
      firstYearValue: num(firstYear),
      startingArr: num(startingArr),
      exitArr: num(exitArr),
      listValue: listValue === null ? null : num(listValue),
      discountPercent,
    },
    invoices,
    contractYears,
    summary,
    explanation,
  };
}
