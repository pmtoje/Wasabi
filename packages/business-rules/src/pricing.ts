import { floorDiv, mulRoundHalfUp, rational, type Kobo, type Rational } from './money';
import type { CreditPolicyRules } from './policy';

/**
 * Conventional BNPL instalment-loan pricing (flat interest on the amount financed).
 *
 * The interest is quoted PER ANNUM and set per financing product (each partner's product
 * carries its own approved rate; the proposed default is 25% p.a.). Interest is flat: it is
 * computed once on the amount financed and does not reduce as instalments are paid. It applies only to the FINANCED amount — the
 * purchase price less any customer equity already paid to the merchant.
 *
 *   Total interest        = annual rate × tenor ÷ 12          (25% p.a. → 12 m = 25%, 24 m = 50%)
 *   Interest              = round_half_up(Financing × annualRateBps × tenor ÷ 120_000)
 *   Total Repayable = Financing + Interest
 *   Instalments         = ceil(DSP / tenor) for the first (tenor − 1) months; the final
 *                         instalment is adjusted down so the schedule reconciles exactly to
 *                         the total repayable. The regular instalment is therefore the
 *                         largest, and it grows monotonically with the financing amount,
 *                         which keeps affordability searches exact.
 *                         (Degenerate tiny amounts where that would make the final instalment
 *                         non-positive fall back to floor-based instalments.)
 */

/** The pricing of one financing product (snapshotted onto each application and offer). */
export interface ProductPricing {
  /** Interest rate per annum in basis points (2500 = 25% p.a.). */
  annualInterestRateBps: number;
}

export class UnsupportedTenorError extends Error {
  constructor(public readonly tenorMonths: number) {
    super(`Tenor of ${tenorMonths} months is not supported by the applicable policy`);
  }
}

export class InvalidInterestRateError extends Error {
  constructor(public readonly annualInterestRateBps: number) {
    super(`Annual interest rate of ${annualInterestRateBps} bps is invalid`);
  }
}

function assertTenor(tenorMonths: number, policy: CreditPolicyRules) {
  if (!Number.isInteger(tenorMonths) || tenorMonths <= 0 || tenorMonths > policy.maxTenorMonths) throw new UnsupportedTenorError(tenorMonths);
}

function assertRate(pricing: ProductPricing) {
  const r = pricing.annualInterestRateBps;
  if (!Number.isInteger(r) || r < 0 || r > 10_000) throw new InvalidInterestRateError(r);
}

/** Exact total interest over the tenor as a fraction of the financed amount. */
export function totalInterestRate(tenorMonths: number, policy: CreditPolicyRules, pricing: ProductPricing): Rational {
  assertTenor(tenorMonths, policy);
  assertRate(pricing);
  return rational(pricing.annualInterestRateBps * tenorMonths, 120_000);
}

/** Total interest over the tenor in basis points, for display (may be fractional, e.g. 2500 p.a. × 7 m = 1458.33). */
export function totalInterestBps(tenorMonths: number, policy: CreditPolicyRules, pricing: ProductPricing): number {
  const m = totalInterestRate(tenorMonths, policy, pricing);
  return Number((m.num * 1_000_000n) / m.den) / 100;
}

export function isApprovedTenor(tenorMonths: number, policy: CreditPolicyRules): boolean {
  return policy.approvedTenorsMonths.includes(tenorMonths) && tenorMonths <= policy.maxTenorMonths;
}

/** 1 + total interest, exact. */
export function repaymentFactor(tenorMonths: number, policy: CreditPolicyRules, pricing: ProductPricing): Rational {
  const m = totalInterestRate(tenorMonths, policy, pricing);
  return rational(m.den + m.num, m.den);
}

export interface Instalment {
  number: number;
  amount: Kobo;
}

export interface LoanPricing {
  financingAmount: Kobo;
  tenorMonths: number;
  annualInterestRateBps: number;
  /** Total interest over the tenor in bps (display; may be fractional). */
  interestBps: number;
  interestAmount: Kobo;
  totalRepayable: Kobo;
  /** The regular (non-final) instalment. */
  monthlyRepayment: Kobo;
  /** The largest instalment in the schedule — used for affordability. */
  maxInstalment: Kobo;
  instalments: Instalment[];
}

export function priceLoan(financingAmount: Kobo, tenorMonths: number, policy: CreditPolicyRules, pricing: ProductPricing): LoanPricing {
  if (financingAmount < 0n) throw new RangeError('Financing amount cannot be negative');
  const interestAmount = mulRoundHalfUp(financingAmount, totalInterestRate(tenorMonths, policy, pricing));
  const totalRepayable = financingAmount + interestAmount;
  const tenor = BigInt(tenorMonths);
  let base = -floorDiv(-totalRepayable, tenor); // ceil
  let finalAmount = totalRepayable - base * (tenor - 1n);
  if (finalAmount <= 0n && tenorMonths > 1) {
    base = floorDiv(totalRepayable, tenor);
    finalAmount = totalRepayable - base * (tenor - 1n);
  }
  const instalments: Instalment[] = [];
  for (let i = 1; i <= tenorMonths; i++) {
    instalments.push({ number: i, amount: i === tenorMonths ? finalAmount : base });
  }
  return {
    financingAmount,
    tenorMonths,
    annualInterestRateBps: pricing.annualInterestRateBps,
    interestBps: totalInterestBps(tenorMonths, policy, pricing),
    interestAmount,
    totalRepayable,
    monthlyRepayment: base,
    maxInstalment: finalAmount > base ? finalAmount : base,
    instalments,
  };
}

/**
 * WasabiPay merchant fee: a percentage of the purchase amount applied for (the full price, whether or
 * not the customer paid equity), charged to the MERCHANT and invoiced separately. It never changes
 * the customer's price or the amount WasabiPay pays the vendor.
 */
export function merchantFee(purchaseAmount: Kobo, feeBps: number): Kobo {
  if (purchaseAmount < 0n) throw new RangeError('Purchase amount cannot be negative');
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) throw new RangeError('Invalid fee rate');
  return mulRoundHalfUp(purchaseAmount, rational(feeBps, 10_000));
}

/** Add calendar months to a date (UTC), clamping to the end of shorter months. */
export function addMonths(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const target = new Date(Date.UTC(y, m, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return target;
}

export function scheduleWithDates(pricing: LoanPricing, firstDueDate: Date) {
  return pricing.instalments.map((i) => ({
    number: i.number,
    amount: i.amount,
    dueDate: addMonths(firstDueDate, i.number - 1).toISOString().slice(0, 10),
  }));
}
