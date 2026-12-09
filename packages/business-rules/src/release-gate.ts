import type { Kobo } from './money';

/**
 * Goods release gate (spec §37).
 *
 * The vendor gets paid before the vendor releases goods. Eligibility, approval, booking
 * and payment initiation are NOT release authorisation. Release is authorised only when
 * every condition below holds. The gate is a pure function so it is exhaustively testable;
 * the API re-evaluates it inside the same database transaction that creates the authorisation.
 */

/**
 * Customer equity is paid to the merchant after WasabiPay approves the financing and before the
 * WasabiPay pays the vendor. WasabiPay never pays the vendor while equity is outstanding.
 */
export const EQUITY_PAYABLE_STATES = ['FINANCING_APPROVED', 'DOCUMENTATION_PENDING', 'MANDATE_PENDING', 'BOOKING_PENDING', 'FINANCING_BOOKED'] as const;

export type PaymentStatus =
  | 'NOT_INITIATED'
  | 'PENDING_APPROVAL'
  | 'INITIATED'
  | 'PROCESSING'
  | 'CONFIRMED'
  | 'FAILED'
  | 'UNKNOWN'
  | 'REVERSED'
  | 'RECONCILIATION_REQUIRED';

export interface ReleaseGateInput {
  payment: {
    status: PaymentStatus;
    /** Confirmation came from the authoritative payment system (not a dashboard toggle). */
    confirmedByAuthoritativeSource: boolean;
    amount: Kobo;
    beneficiaryAccountId: string;
  } | null;
  expectedVendorPaymentAmount: Kobo;
  approvedBeneficiaryAccountId: string;
  requiredConditions: Array<{ code: string; satisfied: boolean }>;
  contribution: { required: boolean; verified: boolean };
  activeHolds: string[]; // cancellation, compliance, dispute holds
  orderValid: boolean;
  financingApproved: boolean;
}

export type ReleaseBlocker =
  | 'PAYMENT_NOT_INITIATED'
  | 'PAYMENT_NOT_CONFIRMED'
  | 'PAYMENT_NOT_AUTHORITATIVE'
  | 'PAYMENT_AMOUNT_MISMATCH'
  | 'BENEFICIARY_MISMATCH'
  | 'CONTRACTUAL_CONDITION_PENDING'
  | 'CONTRIBUTION_NOT_VERIFIED'
  | 'ACTIVE_HOLD'
  | 'ORDER_INVALID'
  | 'FINANCING_NOT_APPROVED';

export interface ReleaseGateResult {
  authorized: boolean;
  blockers: ReleaseBlocker[];
  pendingConditions: string[];
}

export function evaluateReleaseGate(input: ReleaseGateInput): ReleaseGateResult {
  const blockers: ReleaseBlocker[] = [];
  if (!input.financingApproved) blockers.push('FINANCING_NOT_APPROVED');
  if (!input.payment) {
    blockers.push('PAYMENT_NOT_INITIATED');
  } else {
    if (input.payment.status !== 'CONFIRMED') blockers.push('PAYMENT_NOT_CONFIRMED');
    if (!input.payment.confirmedByAuthoritativeSource) blockers.push('PAYMENT_NOT_AUTHORITATIVE');
    if (input.payment.amount !== input.expectedVendorPaymentAmount) blockers.push('PAYMENT_AMOUNT_MISMATCH');
    if (input.payment.beneficiaryAccountId !== input.approvedBeneficiaryAccountId) blockers.push('BENEFICIARY_MISMATCH');
  }
  const pendingConditions = input.requiredConditions.filter((c) => !c.satisfied).map((c) => c.code);
  if (pendingConditions.length) blockers.push('CONTRACTUAL_CONDITION_PENDING');
  if (input.contribution.required && !input.contribution.verified) blockers.push('CONTRIBUTION_NOT_VERIFIED');
  if (input.activeHolds.length) blockers.push('ACTIVE_HOLD');
  if (!input.orderValid) blockers.push('ORDER_INVALID');
  return { authorized: blockers.length === 0, blockers, pendingConditions };
}

/**
 * Proposed BNPL credit conditions (subject to Legal, Compliance and Credit Risk approval). Codes are stable identifiers; the required set is configured per product.
 */
export const LOAN_CONDITIONS = {
  LOAN_TERMS_ACCEPTED: 'Customer signed the credit agreement and offer letter',
  MANDATE_ACTIVE: 'Repayment mandate verified active',
  VENDOR_DISBURSED: 'WasabiPay paid the vendor on the customer’s behalf (disbursement confirmed)',
  VENDOR_RECEIPT_CONFIRMED: 'Vendor receipt / invoice in the customer’s name evidenced',
  COST_OF_CREDIT_DISCLOSED: 'Interest, fees and total repayable disclosed to the customer',
  CREDIT_AGREEMENT_EXECUTED: 'Customer acknowledged the disbursement and repayment schedule',
} as const;

export type LoanConditionCode = keyof typeof LOAN_CONDITIONS;

/** Conditions that must be satisfied before WasabiPay's vendor payment may be initiated. */
export const PRE_PAYMENT_CONDITIONS: LoanConditionCode[] = ['LOAN_TERMS_ACCEPTED', 'MANDATE_ACTIVE'];

/** Conditions that must be satisfied before goods release. */
export const PRE_RELEASE_CONDITIONS: LoanConditionCode[] = [
  'LOAN_TERMS_ACCEPTED',
  'MANDATE_ACTIVE',
  'VENDOR_DISBURSED',
  'VENDOR_RECEIPT_CONFIRMED',
  'COST_OF_CREDIT_DISCLOSED',
  'CREDIT_AGREEMENT_EXECUTED',
];

export interface VendorPaymentPreconditionInput {
  financingApproved: boolean;
  bookingConfirmed: boolean;
  bookingRequiredBeforePayment: boolean;
  beneficiaryVerified: boolean;
  invoiceApproved: boolean;
  orderValid: boolean;
  prePaymentConditions: Array<{ code: string; satisfied: boolean }>;
  contribution: { required: boolean; verified: boolean };
  existingLivePaymentInstruction: boolean;
  activeHolds: string[];
}

export function evaluateVendorPaymentPreconditions(input: VendorPaymentPreconditionInput): string[] {
  const blockers: string[] = [];
  if (!input.financingApproved) blockers.push('FINANCING_NOT_APPROVED');
  if (input.bookingRequiredBeforePayment && !input.bookingConfirmed) blockers.push('BOOKING_NOT_CONFIRMED');
  if (!input.beneficiaryVerified) blockers.push('BENEFICIARY_NOT_VERIFIED');
  if (!input.invoiceApproved) blockers.push('INVOICE_NOT_APPROVED');
  if (!input.orderValid) blockers.push('ORDER_INVALID');
  for (const c of input.prePaymentConditions) if (!c.satisfied) blockers.push(`CONDITION_PENDING:${c.code}`);
  if (input.contribution.required && !input.contribution.verified) blockers.push('CONTRIBUTION_NOT_VERIFIED');
  if (input.existingLivePaymentInstruction) blockers.push('DUPLICATE_PAYMENT_INSTRUCTION');
  if (input.activeHolds.length) blockers.push('ACTIVE_HOLD');
  return blockers;
}
