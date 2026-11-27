import { BillingMathError } from './errors.ts';

/**
 * Calendar dates only — no times, no time zones. Billing periods are whole
 * days and both ends are inclusive, which is how invoices print them.
 */
export interface YMD {
  y: number;
  m: number; // 1-12
  d: number; // 1-31
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

export function daysInMonth(y: number, m: number): number {
  return [31, isLeapYear(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;
}

export function parseDate(value: unknown, field = 'date'): YMD {
  if (typeof value !== 'string') {
    throw new BillingMathError('invalid_date', `${field} must be a date string in YYYY-MM-DD format.`, field);
  }
  if (value.trim() === '') {
    throw new BillingMathError('missing_date', `${field} is required, as a date in YYYY-MM-DD format.`, field);
  }
  const match = DATE_RE.exec(value.trim());
  if (!match) {
    throw new BillingMathError('invalid_date', `${field} "${value}" must be in YYYY-MM-DD format.`, field);
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (y < 1900 || y > 9999) {
    throw new BillingMathError('invalid_date', `${field} "${value}" must be between the years 1900 and 9999.`, field);
  }
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) {
    throw new BillingMathError('invalid_date', `${field} "${value}" is not a real calendar date.`, field);
  }
  return { y, m, d };
}

export function toDayNumber(date: YMD): number {
  return Math.round(Date.UTC(date.y, date.m - 1, date.d) / MS_PER_DAY);
}

export function fromDayNumber(n: number): YMD {
  const dt = new Date(n * MS_PER_DAY);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

export function addDays(date: YMD, n: number): YMD {
  return fromDayNumber(toDayNumber(date) + n);
}

export function compareDates(a: YMD, b: YMD): number {
  return toDayNumber(a) - toDayNumber(b);
}

export function sameDate(a: YMD, b: YMD): boolean {
  return compareDates(a, b) === 0;
}

/** Days from a to b, counting both ends. */
export function daysInclusive(a: YMD, b: YMD): number {
  return toDayNumber(b) - toDayNumber(a) + 1;
}

export function monthIndex(date: YMD): number {
  return date.y * 12 + (date.m - 1);
}

/** The date in month `index` on `day`, clamped to the month's last day (31 → Feb 28). */
export function fromMonthIndex(index: number, day: number): YMD {
  const y = Math.floor(index / 12);
  const m = index - y * 12 + 1;
  return { y, m, d: Math.min(day, daysInMonth(y, m)) };
}

export function formatDate(date: YMD): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(date.y).padStart(4, '0')}-${pad(date.m)}-${pad(date.d)}`;
}

export function humanDate(date: YMD): string {
  return `${MONTHS[date.m - 1]} ${date.d}, ${date.y}`;
}

export function humanRange(a: YMD, b: YMD): string {
  if (a.y === b.y) return `${MONTHS[a.m - 1]} ${a.d} – ${MONTHS[b.m - 1]} ${b.d}, ${b.y}`;
  return `${humanDate(a)} – ${humanDate(b)}`;
}

/** 30E/360 day count between a and an exclusive end b. */
export function days360(a: YMD, bExclusive: YMD): number {
  const d1 = Math.min(a.d, 30);
  const d2 = Math.min(bExclusive.d, 30);
  return (bExclusive.y - a.y) * 360 + (bExclusive.m - a.m) * 30 + (d2 - d1);
}
