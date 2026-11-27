import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BillingMathError,
  calculateCoterm,
  calculatePlanChange,
  getBillingPeriod,
  prorate,
} from '../src/index.ts';
import { toMinor, parseDecimal } from '../src/money.ts';

const period = (anchorDate: string, date: string, extra: Record<string, number> = {}) => {
  const p = getBillingPeriod({ anchorDate, date, ...extra });
  return [p.start, p.end, p.days];
};

const throwsCode = (fn: () => unknown, code: string) =>
  assert.throws(fn, (err: unknown) => err instanceof BillingMathError && err.code === code);

describe('getBillingPeriod', () => {
  it('finds a plain monthly period', () => {
    assert.deepEqual(period('2026-01-15', '2026-02-01'), ['2026-01-15', '2026-02-14', 31]);
  });

  it('clamps billing day 31 to the end of short months and returns to 31', () => {
    assert.deepEqual(period('2026-01-31', '2026-02-10'), ['2026-01-31', '2026-02-27', 28]);
    assert.deepEqual(period('2026-01-31', '2026-02-28'), ['2026-02-28', '2026-03-30', 31]);
    assert.deepEqual(period('2026-01-31', '2026-04-15'), ['2026-03-31', '2026-04-29', 30]);
    assert.deepEqual(period('2026-01-31', '2026-04-30'), ['2026-04-30', '2026-05-30', 31]);
  });

  it('keeps a Feb 29 annual anchor on the 29th in leap years', () => {
    assert.deepEqual(period('2024-02-29', '2025-06-01', { intervalMonths: 12 }), ['2025-02-28', '2026-02-27', 365]);
    assert.deepEqual(period('2024-02-29', '2028-03-01', { intervalMonths: 12 }), ['2028-02-29', '2029-02-27', 365]);
    assert.deepEqual(period('2024-02-29', '2027-12-31', { intervalMonths: 12 }), ['2027-02-28', '2028-02-28', 366]);
  });

  it('handles calendar billing, quarterly billing and dates before the anchor', () => {
    assert.deepEqual(period('2026-01-01', '2026-02-15'), ['2026-02-01', '2026-02-28', 28]);
    assert.deepEqual(period('2026-01-15', '2026-05-20', { intervalMonths: 3 }), ['2026-04-15', '2026-07-14', 91]);
    assert.deepEqual(period('2026-06-01', '2026-03-05'), ['2026-03-01', '2026-03-31', 31]);
  });

  it('uses an explicit billing day later than the anchor day', () => {
    assert.deepEqual(period('2026-02-15', '2026-02-16', { billingDay: 20 }), ['2026-01-20', '2026-02-19', 31]);
  });

  it('reports days elapsed and remaining', () => {
    const p = getBillingPeriod({ anchorDate: '2026-01-15', date: '2026-02-01' });
    assert.equal(p.daysElapsed, 17);
    assert.equal(p.daysRemaining, 14);
    assert.equal(p.nextBillingDate, '2026-02-15');
  });
});

describe('calculatePlanChange', () => {
  const upgrade = {
    anchorDate: '2026-01-15',
    changeDate: '2026-02-01',
    from: { price: 100, name: 'Starter' },
    to: { price: 300, name: 'Growth' },
  };

  it('credits unused time and charges remaining time on an upgrade', () => {
    const r = calculatePlanChange(upgrade);
    assert.equal(r.direction, 'upgrade');
    assert.deepEqual(r.lines.map((l) => l.amount), [-45.16, 135.48]);
    assert.equal(r.net, 90.32);
    assert.equal(r.netMinor, 9032);
    assert.deepEqual(r.remainingPeriod, { start: '2026-02-01', end: '2026-02-14', days: 14 });
    assert.deepEqual(r.nextRenewal, { date: '2026-02-15', amount: 300, amountMinor: 30000 });
  });

  it('returns a net credit on an immediate downgrade', () => {
    const r = calculatePlanChange({ ...upgrade, from: upgrade.to, to: upgrade.from });
    assert.equal(r.direction, 'downgrade');
    assert.equal(r.net, -90.32);
  });

  it('defers a downgrade to the next period when asked', () => {
    const r = calculatePlanChange({ ...upgrade, from: upgrade.to, to: upgrade.from, downgradeTiming: 'next_period' });
    assert.equal(r.lines.length, 0);
    assert.equal(r.net, 0);
    assert.equal(r.effectiveDate, '2026-02-15');
    assert.equal(r.remainingPeriod, null);
  });

  it('rounds credit and charge lines separately, the way they print on an invoice', () => {
    // 10 → 15 seats at $20 with 21 of 31 days left. Prorating the $100 difference
    // would give $67.74; two rounded lines give $135.48 credit and $203.23 charge.
    const r = calculatePlanChange({
      anchorDate: '2026-03-01',
      changeDate: '2026-03-11',
      from: { price: 20, quantity: 10 },
      to: { price: 20, quantity: 15 },
    });
    assert.deepEqual(r.lines.map((l) => l.amount), [-135.48, 203.23]);
    assert.equal(r.net, 67.75);
  });

  it('does not prorate a change on the first day of the period', () => {
    const r = calculatePlanChange({ ...upgrade, changeDate: '2026-01-15' });
    assert.ok(r.lines.every((l) => !l.prorated));
    assert.equal(r.net, 200);
  });

  it('prorates a single day on the last day of the period', () => {
    const r = calculatePlanChange({ ...upgrade, changeDate: '2026-02-14' });
    assert.equal(r.lines[0]!.fraction.label, '1/31 days');
    assert.deepEqual(r.lines.map((l) => l.amount), [-3.23, 9.68]);
  });

  it('respects zero-decimal and three-decimal currencies', () => {
    const jpy = calculatePlanChange({ ...upgrade, currency: 'jpy', from: { price: 10000 }, to: { price: 30000 } });
    assert.deepEqual(jpy.lines.map((l) => l.amount), [-4516, 13548]);
    const kwd = calculatePlanChange({ ...upgrade, currency: 'KWD' });
    assert.deepEqual(kwd.lines.map((l) => l.amount), [-45.161, 135.484]);
  });

  it('reports no_change when the totals match', () => {
    const r = calculatePlanChange({ ...upgrade, to: { price: 100, name: 'Starter (renamed)' } });
    assert.equal(r.direction, 'no_change');
    assert.equal(r.net, 0);
  });
});

describe('prorate', () => {
  it('splits a window across billing periods', () => {
    const r = prorate({ price: 1000, anchorDate: '2026-01-01', startDate: '2026-02-10', endDate: '2026-04-20' });
    assert.deepEqual(r.lines.map((l) => l.amount), [678.57, 1000, 666.67]);
    assert.equal(r.total, 2345.24);
  });

  it('supports actual_365 and thirty_360', () => {
    const base = { price: 1000, anchorDate: '2026-01-01', startDate: '2026-02-10', endDate: '2026-04-20' };
    assert.deepEqual(prorate({ ...base, method: 'actual_365' }).lines.map((l) => l.amount), [624.66, 1000, 657.53]);
    assert.deepEqual(prorate({ ...base, method: 'thirty_360' }).lines.map((l) => l.amount), [700, 1000, 666.67]);
  });

  it('never charges a full period under actual_365 at more than the period price', () => {
    const r = prorate({ price: 100, anchorDate: '2026-01-01', startDate: '2026-01-01', endDate: '2026-01-31', method: 'actual_365' });
    assert.equal(r.total, 100);
  });

  it('keeps sub-cent unit prices exact until the final rounding', () => {
    const r = prorate({ price: '0.0045', quantity: 1_000_000, anchorDate: '2026-01-15', startDate: '2026-02-01', endDate: '2026-02-14' });
    assert.equal(r.total, 2032.26);
    const floaty = prorate({ price: 0.1, quantity: 3, anchorDate: '2026-01-01', startDate: '2026-01-01', endDate: '2026-01-31' });
    assert.equal(floaty.total, 0.3);
  });
});

describe('calculateCoterm', () => {
  it('prorates an annual add-on to the contract end', () => {
    const r = calculateCoterm({ price: 12000, startDate: '2026-05-10', termEndDate: '2027-03-31', intervalMonths: 12 });
    assert.equal(r.lines.length, 1);
    assert.equal(r.total, 10717.81);
    assert.deepEqual(r.lines[0]!.billingPeriod, { start: '2026-04-01', end: '2027-03-31', days: 365 });
  });

  it('bills a monthly add-on as a stub then full months', () => {
    const r = calculateCoterm({ price: 100, startDate: '2026-03-20', termEndDate: '2026-12-31' });
    assert.equal(r.lines.length, 10);
    assert.equal(r.firstInvoice.amount, 38.71);
    assert.equal(r.total, 938.71);
  });

  it('uses an explicit billing day when the term ends in a short month', () => {
    const r = calculateCoterm({ price: 280, startDate: '2027-02-10', termEndDate: '2027-02-27', billingDay: 31 });
    assert.deepEqual(r.lines[0]!.billingPeriod, { start: '2027-01-31', end: '2027-02-27', days: 28 });
    assert.equal(r.total, 180);
  });
});

describe('rounding', () => {
  it('implements each rounding mode', () => {
    const v = parseDecimal('0.125', 'v');
    assert.equal(toMinor(v, 2, 'half_up'), 13n);
    assert.equal(toMinor(v, 2, 'half_even'), 12n);
    assert.equal(toMinor(v, 2, 'down'), 12n);
    assert.equal(toMinor(v, 2, 'up'), 13n);
    assert.equal(toMinor(parseDecimal('-0.125', 'v', { allowNegative: true }), 2, 'half_up'), -13n);
    assert.equal(toMinor(parseDecimal('0.135', 'v'), 2, 'half_even'), 14n);
  });
});

describe('validation', () => {
  const ok = { anchorDate: '2026-01-15', changeDate: '2026-02-01', from: { price: 100 }, to: { price: 300 } };

  it('rejects impossible dates', () => {
    throwsCode(() => calculatePlanChange({ ...ok, changeDate: '2026-02-30' }), 'invalid_date');
    throwsCode(() => calculatePlanChange({ ...ok, changeDate: '02/01/2026' }), 'invalid_date');
    throwsCode(() => calculatePlanChange({ ...ok, changeDate: '' }), 'missing_date');
  });

  it('rejects bad numbers, intervals, methods and ranges', () => {
    throwsCode(() => calculatePlanChange({ ...ok, from: { price: -5 } }), 'invalid_number');
    throwsCode(() => calculatePlanChange({ ...ok, from: { price: 'ten' } }), 'invalid_number');
    throwsCode(() => calculatePlanChange({ ...ok, intervalMonths: 0 }), 'invalid_interval');
    throwsCode(() => calculatePlanChange({ ...ok, method: 'daily' as never }), 'invalid_method');
    throwsCode(() => calculatePlanChange({ ...ok, currency: 'dollars' }), 'invalid_currency');
    throwsCode(
      () => prorate({ price: 1, anchorDate: '2026-01-01', startDate: '2026-03-01', endDate: '2026-02-01' }),
      'invalid_range',
    );
  });

  it('accepts comma-formatted strings', () => {
    assert.equal(calculatePlanChange({ ...ok, from: { price: '1,000' }, to: { price: '3,000.00' } }).net, 903.23);
  });
});

describe('schedule invariants (randomized)', () => {
  it('produces contiguous, non-overlapping periods of sane length for any anchor and billing day', () => {
    let seed = 42;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
    for (let i = 0; i < 2000; i++) {
      const y = 2020 + rand(10);
      const m = 1 + rand(12);
      const d = 1 + rand(28);
      const anchorDate = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const intervalMonths = [1, 1, 3, 6, 12][rand(5)]!;
      const billingDay = 1 + rand(31);
      let date = `${y - 1}-06-15`;
      let prevEnd: string | null = null;
      for (let k = 0; k < 6; k++) {
        const p = getBillingPeriod({ anchorDate, intervalMonths, billingDay, date });
        assert.ok(p.days >= 28 * intervalMonths && p.days <= 31 * intervalMonths + 3, `${anchorDate} ${billingDay} ${p.start}`);
        if (prevEnd) {
          const next = new Date(`${prevEnd}T00:00:00Z`);
          next.setUTCDate(next.getUTCDate() + 1);
          assert.equal(p.start, next.toISOString().slice(0, 10));
        }
        prevEnd = p.end;
        date = p.nextBillingDate;
      }
    }
  });
});
