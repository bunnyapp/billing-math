import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BillingMathError, modelRampDeal, type RampBilling, type RampPhase } from '../src/index.ts';

const threeYear = {
  startDate: '2026-01-15',
  listPrice: 1200,
  phases: [
    { months: 12, quantity: 50, price: 900 },
    { months: 12, quantity: 80, price: 1000 },
    { months: 12, quantity: 110, price: 1100 },
  ],
};

const throwsCode = (fn: () => unknown, code: string) =>
  assert.throws(fn, (err: unknown) => err instanceof BillingMathError && err.code === code);

describe('modelRampDeal', () => {
  it('computes TCV, ACV, ARR steps and the discount against list', () => {
    const r = modelRampDeal(threeYear);
    assert.deepEqual(r.metrics, {
      tcv: 246000,
      acv: 82000,
      firstYearValue: 45000,
      startingArr: 45000,
      exitArr: 121000,
      listValue: 288000,
      discountPercent: 14.58,
    });
    assert.deepEqual(r.term, { start: '2026-01-15', end: '2029-01-14', days: 1096, months: 36 });
    assert.deepEqual(r.phases.map((p) => [p.start, p.end, p.arr, p.value]), [
      ['2026-01-15', '2027-01-14', 45000, 45000],
      ['2027-01-15', '2028-01-14', 80000, 80000],
      ['2028-01-15', '2029-01-14', 121000, 121000],
    ]);
  });

  it('bills annually in advance by default', () => {
    const r = modelRampDeal(threeYear);
    assert.deepEqual(r.invoices.map((i) => [i.date, i.amount]), [
      ['2026-01-15', 45000],
      ['2027-01-15', 80000],
      ['2028-01-15', 121000],
    ]);
  });

  it('shows the contract asset that straight-line recognition creates', () => {
    const r = modelRampDeal(threeYear);
    assert.deepEqual(r.contractYears.map((y) => [y.billed, y.recognized, y.balance, y.balanceType]), [
      [45000, 82000, 37000, 'contract_asset'],
      [80000, 82000, 39000, 'contract_asset'],
      [121000, 82000, 0, 'none'],
    ]);
  });

  it('shows deferred revenue when billed upfront', () => {
    const r = modelRampDeal({ ...threeYear, billing: 'upfront' });
    assert.equal(r.invoices.length, 1);
    assert.equal(r.invoices[0]!.amount, 246000);
    assert.deepEqual(r.contractYears.map((y) => [y.balance, y.balanceType]), [
      [-164000, 'deferred_revenue'],
      [-82000, 'deferred_revenue'],
      [0, 'none'],
    ]);
  });

  it('recognizes revenue as the ramp steps when asked', () => {
    const r = modelRampDeal({ ...threeYear, billing: 'quarterly', recognition: 'follows_ramp' });
    assert.equal(r.invoices.length, 12);
    assert.equal(r.invoices[0]!.amount, 11250);
    assert.deepEqual(r.contractYears.map((y) => y.recognized), [45000, 80000, 121000]);
    assert.ok(r.contractYears.every((y) => y.balance === 0));
  });

  it('handles free months at the start', () => {
    const r = modelRampDeal({
      startDate: '2026-03-01',
      billing: 'quarterly',
      phases: [
        { months: 2, quantity: 20, price: 0, name: 'Free onboarding' },
        { months: 10, quantity: 20, price: 1200 },
      ],
    });
    assert.equal(r.metrics.tcv, 20000);
    assert.equal(r.metrics.startingArr, 0);
    assert.equal(r.metrics.exitArr, 24000);
    assert.deepEqual(r.invoices.map((i) => i.amount), [2000, 6000, 6000, 6000]);
  });

  it('handles a partial final contract year', () => {
    const r = modelRampDeal({ startDate: '2026-01-01', phases: [{ months: 12, price: 12000 }, { months: 6, price: 18000 }] });
    assert.equal(r.metrics.tcv, 21000);
    assert.equal(r.metrics.acv, 14000);
    assert.deepEqual(r.contractYears.map((y) => [y.months, y.contractValue, y.billed]), [
      [12, 12000, 12000],
      [6, 9000, 9000],
    ]);
  });

  it('accepts monthly prices', () => {
    const r = modelRampDeal({ startDate: '2026-01-01', pricePeriod: 'month', billing: 'monthly', phases: [{ months: 6, price: 1000 }, { months: 6, price: 1500 }] });
    assert.equal(r.metrics.tcv, 15000);
    assert.equal(r.metrics.startingArr, 12000);
    assert.equal(r.metrics.exitArr, 18000);
  });

  it('clamps month boundaries for a start on the 31st', () => {
    const r = modelRampDeal({ startDate: '2026-01-31', billing: 'monthly', phases: [{ months: 3, price: 1200 }] });
    assert.deepEqual(r.invoices.map((i) => [i.date, i.servicePeriod.end]), [
      ['2026-01-31', '2026-02-27'],
      ['2026-02-28', '2026-03-30'],
      ['2026-03-31', '2026-04-29'],
    ]);
  });

  it('respects zero-decimal currencies', () => {
    const r = modelRampDeal({ startDate: '2026-01-01', currency: 'JPY', billing: 'monthly', phases: [{ months: 12, price: 1000000 }] });
    assert.deepEqual(r.invoices.slice(0, 3).map((i) => i.amount), [83333, 83334, 83333]);
    assert.equal(r.metrics.tcv, 1000000);
  });

  it('always reconciles phases, invoices and contract years to the TCV (randomized)', () => {
    let seed = 7;
    const rand = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
    const billings: RampBilling[] = ['monthly', 'quarterly', 'semiannual', 'annual', 'upfront'];
    for (let i = 0; i < 500; i++) {
      const phases: RampPhase[] = Array.from({ length: 1 + rand(5) }, () => ({
        months: 1 + rand(18),
        quantity: 1 + rand(300),
        price: `${rand(5000)}.${String(rand(100)).padStart(2, '0')}`,
      }));
      const r = modelRampDeal({
        startDate: `202${rand(9)}-0${1 + rand(9)}-${10 + rand(19)}`,
        billing: billings[rand(5)]!,
        recognition: rand(2) ? 'straight_line' : 'follows_ramp',
        phases,
      });
      const cents = (xs: number[]) => xs.reduce((a, b) => a + Math.round(b * 100), 0);
      const tcv = Math.round(r.metrics.tcv * 100);
      assert.equal(cents(r.phases.map((p) => p.value)), tcv);
      assert.equal(cents(r.invoices.map((x) => x.amount)), tcv);
      assert.equal(cents(r.contractYears.map((y) => y.billed)), tcv);
      assert.equal(cents(r.contractYears.map((y) => y.recognized)), tcv);
      assert.equal(cents(r.contractYears.map((y) => y.contractValue)), tcv);
      assert.equal(r.contractYears.at(-1)!.balance, 0);
    }
  });

  it('rejects bad input', () => {
    throwsCode(() => modelRampDeal({ ...threeYear, phases: [] }), 'missing_phases');
    throwsCode(() => modelRampDeal({ ...threeYear, phases: [{ months: 0, price: 1 }] }), 'invalid_months');
    throwsCode(() => modelRampDeal({ ...threeYear, phases: [{ months: 2.5, price: 1 }] }), 'invalid_months');
    throwsCode(() => modelRampDeal({ ...threeYear, phases: [{ months: 12, price: -1 }] }), 'invalid_number');
    throwsCode(() => modelRampDeal({ ...threeYear, billing: 'weekly' as never }), 'invalid_billing');
    throwsCode(() => modelRampDeal({ ...threeYear, recognition: 'ratable' as never }), 'invalid_recognition');
    throwsCode(() => modelRampDeal({ ...threeYear, phases: Array(3).fill({ months: 100, price: 1 }) }), 'term_too_long');
    throwsCode(() => modelRampDeal({ ...threeYear, startDate: '' }), 'missing_date');
  });
});
