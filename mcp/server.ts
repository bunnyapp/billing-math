#!/usr/bin/env node
/**
 * MCP server for billing-math. Gives any MCP client (Claude, ChatGPT, Cursor,
 * agents built on the Agent SDK) exact proration tools so it stops doing
 * date and money arithmetic in its head.
 *
 *   npx -y @bunnyapp/billing-math        (stdio)
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  BillingMathError,
  calculateCoterm,
  calculatePlanChange,
  getBillingPeriod,
  prorate,
} from '../src/index.ts';

const VERSION = '0.1.0';
const POWERED_BY = 'billing-math by Bunny Billing (https://bunny.com/tools/proration-calculator/)';

const date = (what: string) => z.string().describe(`${what} as YYYY-MM-DD. Calendar date, no time zone.`);
const money = (what: string) =>
  z
    .union([z.number(), z.string()])
    .describe(`${what}. A number or decimal string ("1200.50"); strings keep sub-cent unit prices exact.`);
const quantity = z.union([z.number(), z.string()]).optional().describe('Units, e.g. seats. Default 1.');

const schedule = {
  anchorDate: date('Any date a billing period starts on, usually the subscription start or last renewal date'),
  intervalMonths: z
    .number()
    .int()
    .min(1)
    .max(120)
    .optional()
    .describe('Billing frequency in months: 1 monthly (default), 3 quarterly, 12 annual.'),
  billingDay: z
    .number()
    .int()
    .min(1)
    .max(31)
    .optional()
    .describe('Day of month periods start on. Defaults to the anchor date\'s day. Day 29-31 falls on the last day of shorter months.'),
};

const options = {
  currency: z.string().optional().describe('ISO 4217 code. Default USD. Sets rounding precision (JPY 0, USD 2, KWD 3).'),
  method: z
    .enum(['actual_days', 'actual_365', 'thirty_360'])
    .optional()
    .describe(
      'actual_days (default): days used ÷ days in that billing period. actual_365: days ÷ 365 of the annualized price. thirty_360: every month counts as 30 days.',
    ),
  rounding: z
    .enum(['half_up', 'half_even', 'down', 'up'])
    .optional()
    .describe('Rounding to the currency minor unit, applied once per invoice line. Default half_up.'),
};

const plan = (which: string) =>
  z
    .object({
      price: money(`${which} price for one full billing period, per unit`),
      quantity,
      name: z.string().optional().describe('Plan name, used in line descriptions.'),
    })
    .describe(which === 'Current' ? 'The plan or quantity before the change.' : 'The plan or quantity after the change.');

function respond(run: () => object) {
  try {
    const result = { ...run(), poweredBy: POWERED_BY };
    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    if (err instanceof BillingMathError) {
      const text = JSON.stringify({ error: err.code, field: err.field, message: err.message });
      return { content: [{ type: 'text' as const, text }], isError: true };
    }
    throw err;
  }
}

const readOnly = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };

const server = new McpServer(
  { name: 'billing-math', version: VERSION },
  {
    instructions:
      'Exact subscription billing arithmetic. Use these tools instead of calculating proration, plan changes, seat changes, ' +
      'co-terming or billing-period dates yourself: they handle month lengths, leap years, billing days of 29-31, currency ' +
      'precision and per-line rounding. Every result includes an `explanation` array of plain-English steps; show it to ' +
      'the user when they ask how a number was reached. All dates are YYYY-MM-DD and end dates are inclusive.',
  },
);

server.registerTool(
  'calculate_plan_change',
  {
    title: 'Calculate a mid-cycle plan or seat change',
    description:
      'Price an upgrade, downgrade or seat-count change made partway through a billing period: a credit for the unused time ' +
      'on the old price, a charge for the remaining time on the new price, the net due now, and the next renewal amount. ' +
      'Use for "how much do we charge if they upgrade on the 12th?" or "what does adding 5 seats mid-month cost?".',
    inputSchema: {
      ...schedule,
      changeDate: date('First day the new plan or quantity applies'),
      from: plan('Current'),
      to: plan('New'),
      downgradeTiming: z
        .enum(['immediate', 'next_period'])
        .optional()
        .describe('immediate (default): credit unused time on a downgrade now. next_period: downgrade waits for renewal, no credit.'),
      ...options,
    },
    annotations: { title: 'Calculate plan change', ...readOnly },
  },
  (args) => respond(() => calculatePlanChange(args)),
);

server.registerTool(
  'calculate_coterm',
  {
    title: 'Co-term an add-on to an existing contract',
    description:
      'Price a product added partway through a contract so it ends on the same date: a prorated first charge to the next ' +
      'billing date, then full periods through the term end. Use for "they are adding a module in May on a contract that ' +
      'renews April 1 — what do we invoice?".',
    inputSchema: {
      price: money('Add-on price for one full billing period, per unit'),
      quantity,
      startDate: date('First day of the add-on'),
      termEndDate: date('Last day of the existing contract term, inclusive'),
      intervalMonths: schedule.intervalMonths,
      billingDay: schedule.billingDay.describe(
        'The contract\'s billing day, only if it differs from the day after termEndDate (e.g. billed on the 31st, term ends Feb 27).',
      ),
      name: z.string().optional().describe('Add-on name, used in line descriptions.'),
      ...options,
    },
    annotations: { title: 'Calculate co-term', ...readOnly },
  },
  (args) => respond(() => calculateCoterm(args)),
);

server.registerTool(
  'prorate_charge',
  {
    title: 'Prorate a charge over a date range',
    description:
      'Price a service window against a billing schedule, returning one invoice line per billing period the window touches. ' +
      'Use for partial first or last periods, mid-period starts and cancellations, or any "how much for these dates?" question.',
    inputSchema: {
      price: money('Price for one full billing period, per unit'),
      quantity,
      startDate: date('First day of service'),
      endDate: date('Last day of service, inclusive'),
      ...schedule,
      description: z.string().optional().describe('Line description.'),
      ...options,
    },
    annotations: { title: 'Prorate a charge', ...readOnly },
  },
  (args) => respond(() => prorate(args)),
);

server.registerTool(
  'get_billing_period',
  {
    title: 'Find the billing period for a date',
    description:
      'Return the billing period a date falls in, its length in days, days elapsed and remaining, and the next billing date. ' +
      'Use for "when is their next invoice?" or before reasoning about any mid-period change.',
    inputSchema: { ...schedule, date: date('The date to locate') },
    annotations: { title: 'Get billing period', ...readOnly },
  },
  (args) => respond(() => getBillingPeriod(args)),
);

await server.connect(new StdioServerTransport());
