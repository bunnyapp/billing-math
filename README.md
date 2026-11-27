# billing-math

Exact, explainable subscription billing math for SaaS: **proration, mid-cycle upgrades and downgrades, seat changes, co-terming and ramped multi-year deals**.

- **Correct where it is usually wrong.** Short months, leap years, billing days of 29–31, zero- and three-decimal currencies, sub-cent unit prices, and rounding per invoice line.
- **Explainable.** Every result carries an `explanation` array of plain-English steps, so a person, a support ticket or an LLM can show its working.
- **Agent-ready.** Ships with an MCP server, so Claude, ChatGPT, Cursor and your own agents call exact functions instead of guessing at date arithmetic.
- **Zero-dependency core.** Plain TypeScript and BigInt rational arithmetic. Runs in Node, browsers and edge runtimes.

Built by [Bunny Billing](https://bunny.com). It uses the same proration convention as the product: actual days in the billing period, with billing days clamped to the end of short months. Try it in the browser with the [proration calculator](https://bunny.com/tools/proration-calculator/) and the [ramp deal calculator](https://bunny.com/tools/ramp-deal-calculator/).

## Install

```sh
npm install @bunnyapp/billing-math
```

## Mid-cycle upgrade

```ts
import { calculatePlanChange } from '@bunnyapp/billing-math';

const result = calculatePlanChange({
  anchorDate: '2026-01-15',          // any date a billing period starts on
  intervalMonths: 1,                 // monthly
  changeDate: '2026-02-01',          // first day of the new plan
  from: { price: 100, name: 'Starter' },
  to: { price: 300, name: 'Growth' },
});

result.net;          // 90.32
result.lines;        // [{ kind: 'credit', amount: -45.16, ... }, { kind: 'charge', amount: 135.48, ... }]
result.nextRenewal;  // { date: '2026-02-15', amount: 300, amountMinor: 30000 }
result.explanation;
// [
//   'Feb 1, 2026 falls in the Jan 15 – Feb 14, 2026 billing period (31 days).',
//   'The change leaves 14 days (Feb 1 – Feb 14, 2026).',
//   'Credit for Feb 1 – Feb 14, 2026 (14 of 31 days of the Jan 15 – Feb 14, 2026 billing period): $100.00 × 14/31 days = $45.16.',
//   'Charge for Feb 1 – Feb 14, 2026 (14 of 31 days of the Jan 15 – Feb 14, 2026 billing period): $300.00 × 14/31 days = $135.48.',
//   'Charge $90.32 now for the upgrade to Growth. Prorated by actual days in each billing period.',
//   'Next renewal on Feb 15, 2026: $300.00.'
// ]
```

For a seat change, keep the price and change the quantity: `from: { price: 20, quantity: 10 }, to: { price: 20, quantity: 15 }`.

For a downgrade that waits until renewal, pass `downgradeTiming: 'next_period'`.

## Co-terming an add-on

```ts
import { calculateCoterm } from '@bunnyapp/billing-math';

calculateCoterm({
  price: 12000,                // per year
  intervalMonths: 12,
  startDate: '2026-05-10',
  termEndDate: '2027-03-31',   // the existing contract's end date
  name: 'Analytics module',
}).summary;
// 'Analytics module co-terms over 1 billing period: $10,717.81 on May 10, 2026 (prorated), $10,717.81 in total through Mar 31, 2027.'
```

## Ramp deals

```ts
import { modelRampDeal } from '@bunnyapp/billing-math';

const deal = modelRampDeal({
  startDate: '2026-01-15',
  billing: 'annual',            // monthly | quarterly | semiannual | annual | upfront
  listPrice: 1200,              // optional, per unit per year
  phases: [
    { months: 12, quantity: 50, price: 900 },
    { months: 12, quantity: 80, price: 1000 },
    { months: 12, quantity: 110, price: 1100 },
  ],
});

deal.metrics;
// { tcv: 246000, acv: 82000, firstYearValue: 45000, startingArr: 45000,
//   exitArr: 121000, listValue: 288000, discountPercent: 14.58 }

deal.contractYears.map((y) => [y.billed, y.recognized, y.balance, y.balanceType]);
// [[45000, 82000, 37000, 'contract_asset'],
//  [80000, 82000, 39000, 'contract_asset'],
//  [121000, 82000, 0, 'none']]
```

ACV is TCV ÷ term in years. Revenue is recognized `straight_line` by default (the usual ASC 606 treatment when the same service is delivered throughout); pass `recognition: 'follows_ramp'` when each step adds seats or scope. Free months are a phase with `price: 0`. Phases, invoices and contract years are rounded on running totals, so each adds up to the TCV to the cent.

## Prorating any date range

```ts
import { prorate } from '@bunnyapp/billing-math';

prorate({ price: 1000, anchorDate: '2026-01-01', startDate: '2026-02-10', endDate: '2026-04-20' }).lines.map((l) => l.amount);
// [678.57, 1000, 666.67]  (one line per billing period touched)
```

## Finding a billing period

```ts
import { getBillingPeriod } from '@bunnyapp/billing-math';

getBillingPeriod({ anchorDate: '2026-01-31', date: '2026-02-10' });
// { start: '2026-01-31', end: '2026-02-27', days: 28, nextBillingDate: '2026-02-28', ... }
```

## Conventions

| | |
|---|---|
| Dates | `YYYY-MM-DD` calendar dates. No times, no time zones. **End dates are inclusive.** |
| Billing day | Defaults to the anchor date's day. A billing day of 29–31 falls on the last day of shorter months, then returns (Jan 31 → Feb 28 → Mar 31). |
| Prices | Price for **one full billing period, per unit**. Pass decimal strings (`"0.0045"`) to keep sub-cent prices exact. |
| Rounding | Exact rational arithmetic, rounded once per invoice line to the currency's minor unit. Credits and charges are separate lines, so a net can differ by a cent from prorating the difference. That is deliberate: it matches what prints on the invoice. |
| Results | Amounts as numbers in major units (`amount`), plus integers in minor units (`amountMinor`). Credits are negative. |
| Errors | Throws `BillingMathError` with a stable `code`, the offending `field`, and a message that says how to fix it. |

### Proration methods

| `method` | Fraction | Use when |
|---|---|---|
| `actual_days` (default) | days used ÷ days in that billing period | You want a day in February to cost more than a day in March, so every full period costs the same. Bunny Billing and most billing systems work this way. |
| `actual_365` | days used ÷ 365, on the annualized price | You want every day of the year to cost the same. |
| `thirty_360` | 30E/360: every month counts as 30 days | Your contracts say "a month is 30 days", or finance wants half a month to cost exactly half. |

A partial period never costs more than the full one, whatever the method.

## MCP server

The package includes a stdio MCP server with five read-only tools: `calculate_plan_change`, `calculate_coterm`, `prorate_charge`, `get_billing_period` and `model_ramp_deal`.

```json
{
  "mcpServers": {
    "billing-math": { "command": "npx", "args": ["-y", "@bunnyapp/billing-math"] }
  }
}
```

With Claude Code: `claude mcp add billing-math -- npx -y @bunnyapp/billing-math`.

Each tool returns the full result as JSON, including the `explanation` steps. Invalid input returns `isError` with the error code and field, so the agent can correct itself.

## Development

```sh
npm install
npm test          # node --test, runs the TypeScript directly (Node 23.6+)
npm run build     # dist/ for npm
npm run mcp       # run the MCP server from source
```

## License

MIT © Bunny, Inc.
