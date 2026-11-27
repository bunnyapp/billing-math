import { BillingMathError } from './errors.ts';

/**
 * Exact rational arithmetic on BigInt. Prices are parsed from their decimal
 * text, multiplied by quantities and proration fractions exactly, and rounded
 * once — to the currency's minor unit — at the end of each invoice line.
 */
export interface Rational {
  n: bigint;
  d: bigint; // always > 0
}

export type RoundingMode = 'half_up' | 'half_even' | 'down' | 'up';
export const ROUNDING_MODES: readonly RoundingMode[] = ['half_up', 'half_even', 'down', 'up'];

const DECIMAL_RE = /^(-)?(\d*)(?:\.(\d+))?$/;

// ISO 4217 minor units for currencies that are not the usual 2.
const CURRENCY_DECIMALS: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0,
  RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

export function normalizeCurrency(value: unknown): string {
  if (value === undefined || value === null || value === '') return 'USD';
  if (typeof value !== 'string' || !/^[A-Za-z]{3}$/.test(value.trim())) {
    throw new BillingMathError('invalid_currency', 'currency must be a three-letter ISO 4217 code such as USD, EUR or JPY.', 'currency');
  }
  return value.trim().toUpperCase();
}

export function currencyDecimals(currency: string): number {
  return CURRENCY_DECIMALS[currency] ?? 2;
}

export function parseDecimal(value: unknown, field: string, { allowNegative = false } = {}): Rational {
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new BillingMathError('invalid_number', `${field} must be a finite number.`, field);
    }
    text = /e/i.test(String(value)) ? value.toFixed(12) : String(value);
  } else if (typeof value === 'string') {
    text = value.trim().replace(/,/g, '');
  } else {
    throw new BillingMathError('invalid_number', `${field} must be a number or a decimal string such as "1200.50".`, field);
  }
  const match = DECIMAL_RE.exec(text);
  if (!match || (match[2] === '' && match[3] === undefined)) {
    throw new BillingMathError('invalid_number', `${field} "${String(value)}" is not a decimal number.`, field);
  }
  const negative = match[1] === '-';
  const frac = match[3] ?? '';
  let n = BigInt((match[2] || '0') + frac);
  if (negative) n = -n;
  if (n < 0n && !allowNegative) {
    throw new BillingMathError('invalid_number', `${field} cannot be negative.`, field);
  }
  return { n, d: 10n ** BigInt(frac.length) };
}

export function rational(n: bigint | number, d: bigint | number = 1n): Rational {
  return { n: BigInt(n), d: BigInt(d) };
}

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  while (b) [a, b] = [b, a % b];
  return a || 1n;
}

/** Reduce to lowest terms so long sums don't grow huge denominators. */
export function reduce(r: Rational): Rational {
  const g = gcd(r.n, r.d);
  return { n: r.n / g, d: r.d / g };
}

export function add(a: Rational, b: Rational): Rational {
  return reduce({ n: a.n * b.d + b.n * a.d, d: a.d * b.d });
}

export function mul(a: Rational, b: Rational): Rational {
  return { n: a.n * b.n, d: a.d * b.d };
}

export function sub(a: Rational, b: Rational): Rational {
  return { n: a.n * b.d - b.n * a.d, d: a.d * b.d };
}

export function compareRational(a: Rational, b: Rational): number {
  const diff = a.n * b.d - b.n * a.d;
  return diff === 0n ? 0 : diff > 0n ? 1 : -1;
}

/** Round to an integer count of minor units (cents). */
export function toMinor(value: Rational, decimals: number, mode: RoundingMode): bigint {
  const num = value.n * 10n ** BigInt(decimals);
  const den = value.d;
  const sign = num < 0n ? -1n : 1n;
  const absNum = num < 0n ? -num : num;
  let q = absNum / den;
  const rem = absNum % den;
  if (rem !== 0n) {
    const twice = rem * 2n;
    if (mode === 'up') q += 1n;
    else if (mode === 'half_up' && twice >= den) q += 1n;
    else if (mode === 'half_even' && (twice > den || (twice === den && q % 2n === 1n))) q += 1n;
  }
  return sign * q;
}

export function minorToNumber(minor: bigint, decimals: number): number {
  return Number(minor) / 10 ** decimals;
}

export function formatMoney(minor: bigint, currency: string): string {
  const decimals = currencyDecimals(currency);
  const amount = minorToNumber(minor, decimals);
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    }).format(amount);
  } catch {
    return `${amount < 0 ? '-' : ''}${currency} ${Math.abs(amount).toFixed(decimals)}`;
  }
}

/** Format a price that may carry more precision than the currency (e.g. $0.0045). */
export function formatPrice(value: Rational, currency: string): string {
  const decimals = currencyDecimals(currency);
  const exact = toMinor(value, decimals, 'down');
  if (exact * value.d === value.n * 10n ** BigInt(decimals)) return formatMoney(exact, currency);
  const amount = Number(value.n) / Number(value.d);
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: decimals,
      maximumFractionDigits: 6,
    }).format(amount);
  } catch {
    return `${currency} ${amount}`;
  }
}
