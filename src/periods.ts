import { BillingMathError } from './errors.ts';
import {
  type YMD,
  addDays,
  compareDates,
  daysInclusive,
  fromMonthIndex,
  monthIndex,
  parseDate,
  toDayNumber,
} from './dates.ts';

/**
 * A billing schedule: periods start every `intervalMonths` months on
 * `billingDay`, in phase with `anchor`. A billing day past the end of a short
 * month falls on its last day (day 31 bills on Feb 28, then Mar 31).
 */
export interface Schedule {
  anchor: YMD;
  intervalMonths: number;
  billingDay: number;
}

export interface Period {
  start: YMD;
  end: YMD; // inclusive
  days: number;
}

export function makeSchedule(
  anchorDate: unknown,
  intervalMonths: unknown = 1,
  billingDay?: unknown,
  anchorField = 'anchorDate',
): Schedule {
  const anchor = parseDate(anchorDate, anchorField);
  const interval = intervalMonths ?? 1;
  if (typeof interval !== 'number' || !Number.isInteger(interval) || interval < 1 || interval > 120) {
    throw new BillingMathError(
      'invalid_interval',
      'intervalMonths must be a whole number of months from 1 to 120 (1 = monthly, 3 = quarterly, 12 = annual).',
      'intervalMonths',
    );
  }
  const day = billingDay ?? anchor.d;
  if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 31) {
    throw new BillingMathError('invalid_billing_day', 'billingDay must be a whole number from 1 to 31.', 'billingDay');
  }
  return { anchor, intervalMonths: interval, billingDay: day };
}

function periodStart(schedule: Schedule, k: number): YMD {
  return fromMonthIndex(monthIndex(schedule.anchor) + k * schedule.intervalMonths, schedule.billingDay);
}

function periodIndexFor(schedule: Schedule, date: YMD): number {
  let k = Math.floor((monthIndex(date) - monthIndex(schedule.anchor)) / schedule.intervalMonths);
  if (toDayNumber(periodStart(schedule, k)) > toDayNumber(date)) k -= 1;
  return k;
}

export function periodAt(schedule: Schedule, k: number): Period {
  const start = periodStart(schedule, k);
  const end = addDays(periodStart(schedule, k + 1), -1);
  return { start, end, days: daysInclusive(start, end) };
}

export function periodContaining(schedule: Schedule, date: YMD): Period {
  return periodAt(schedule, periodIndexFor(schedule, date));
}

export function periodsOverlapping(schedule: Schedule, from: YMD, to: YMD): Period[] {
  if (compareDates(from, to) > 0) {
    throw new BillingMathError('invalid_range', 'The start date must be on or before the end date.', 'startDate');
  }
  const first = periodIndexFor(schedule, from);
  const last = periodIndexFor(schedule, to);
  if (last - first > 1200) {
    throw new BillingMathError('range_too_long', 'The date range spans more than 1,200 billing periods.', 'endDate');
  }
  const periods: Period[] = [];
  for (let k = first; k <= last; k++) periods.push(periodAt(schedule, k));
  return periods;
}
