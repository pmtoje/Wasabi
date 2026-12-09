import { CreditDeskReportingService } from './credit-desk-reporting.service';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { ProviderError } from '@wasabipay/integrations';
import { hmacSha256Hex, randomToken, redact, safeEqual, sha256Hex } from '@wasabipay/security';
import { CONFIG, type AppConfig } from '../config';
import { AppError } from '../common/errors';
import { CryptoService } from '../common/crypto.service';
import { PrismaService } from '../common/prisma.service';
import { AuditService, StateService, SYSTEM_ACTOR, toJsonRaw, type Actor } from '../common/core.services';
import { ProvidersService } from '../common/providers.service';
import { AppContextService } from '../applications/app-context.service';
import { JourneyService } from '../customer/journey.service';
import { OperationsService } from '../operations/operations.service';

export const creditDeskEventSchema = z
  .object({
    event_id: z.string().min(6).max(80),
    credit_desk_reference: z.string().min(3).max(80),
    sequence: z.number().int().nonnegative(),
    /** BOOKED and VENDOR_PAID: the Credit Desk’s CAD booked the financing / paid the vendor (no core banking here, D-038). */
    stage: z.enum(['UNDER_REVIEW', 'INFO_REQUESTED', 'INFO_PROVIDED', 'APPROVED', 'REJECTED', 'BOOKED', 'VENDOR_PAID']),
    booking_reference: z.string().min(3).max(80).optional(),
    payment_reference: z.string().min(3).max(80).optional(),
    amount_kobo: z.union([z.string().regex(/^\d{1,15}$/), z.number().int().positive()]).optional(),
    decision: z.string().max(80).optional(),
    note: z.string().max(1000).optional(),
    actor_name: z.string().max(120).optional(),
    occurred_at: z.string().datetime(),
  })
  .strict();

export type CreditDeskEvent = z.infer<typeof creditDeskEventSchema>;

const MAX_SUBMISSION_ATTEMPTS = 8;

@Injectable()
export class CreditDeskService {
  private readonly logger = new Logger('CREDIT_DESK');

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly state: StateService,
    private readonly providers: ProvidersService,
    private readonly ctx: AppContextService,
    private readonly journey: JourneyService,
    private readonly operations: OperationsService,
    private readonly creditDeskReports: CreditDeskReportingService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Build the WasabiPay handover payload (spec §32). Documents are passed by secure reference. */
  async buildPayload(applicationId: string) {
    const app = await this.prisma.financingApplication.findUniqueOrThrow({ where: { id: applicationId } });
    const [customer, account, credit, analysis, afford, offer, order, items, consents, vendor, partner, idv] = await Promise.all([
      this.prisma.customer.findUniqueOrThrow({ where: { id: app.customerId! } }),
      this.prisma.customerAccount.findUniqueOrThrow({ where: { id: app.selectedAccountId! } }),
      this.prisma.creditAssessment.findFirst({ where: { applicationId, status: 'COMPLETED' }, orderBy: { createdAt: 'desc' } }),
      this.prisma.statementAnalysisResult.findFirst({ where: { applicationId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.affordabilityAssessment.findFirst({ where: { applicationId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.financingOffer.findFirstOrThrow({ where: { applicationId, status: 'ACCEPTED' }, include: { instalments: { orderBy: { number: 'asc' } } } }),
      this.prisma.merchantOrder.findUniqueOrThrow({ where: { id: app.orderId } }),
      this.prisma.orderItem.findMany({ where: { orderId: app.orderId } }),
      this.prisma.customerConsent.findMany({ where: { applicationId } }),
      this.prisma.vendor.findUniqueOrThrow({ where: { id: app.vendorId }, include: { settlementAccounts: { where: { status: 'ACTIVE' } } } }),
      this.prisma.partner.findUniqueOrThrow({ where: { id: app.partnerId } }),
      this.prisma.identityVerification.findFirst({ where: { applicationId, status: 'VERIFIED' } }),
    ]);
    const docs = await this.prisma.storedDocument.findMany({ where: { ownerType: 'APPLICATION', ownerId: applicationId } });
    const s = (v: bigint | null | undefined) => (v === null || v === undefined ? null : v.toString());
    return {
      application_reference: app.reference,
      partner_id: partner.partnerCode,
      partner_name: partner.tradingName,
      merchant_order_reference: order.merchantOrderReference,
      vendor_reference: vendor.vendorReference,
      customer: {
        first_name: customer.firstName,
        last_name: customer.lastName,
        verified_bvn: this.crypto.decrypt(customer.bvnEncrypted, 'customer-bvn'),
        identity_verification_reference: idv?.providerReference,
        income_profile: app.incomeProfile,
      },
      partner_bank_account: { account_number: this.crypto.decrypt(account.accountNumberEncrypted, `acct:${account.customerId}`), account_name: account.accountName, product: account.productName, source: account.source },
      seedfi_assessment: credit ? { reference: credit.providerReference, score: credit.score, band: credit.band, bureau_monthly_obligations_kobo: s(credit.bureauMonthlyObligationsKobo), delinquency_indicators: credit.delinquencyIndicators, assessed_at: credit.assessedAt } : null,
      periculum_analysis: analysis ? { reference: analysis.analysisReference, period: [analysis.periodStart, analysis.periodEnd], average_inflow_kobo: s(analysis.averageMonthlyInflowKobo), recurring_obligations_kobo: s(analysis.recurringObligationsKobo), statement_quality: analysis.statementQuality, stress_indicators: analysis.stressIndicators } : null,
      affordability: afford ? { income_basis: afford.incomeProfile, repayment_ceiling: afford.incomeProfile === 'BUSINESS_OWNER' ? 'TOTAL_OBLIGATIONS_MAX_10PCT_OF_MONTHLY_TURNOVER' : 'TOTAL_OBLIGATIONS_MAX_33_3PCT_OF_MONTHLY_SALARY', recognised_income_kobo: s(afford.recognisedMonthlyIncomeKobo), existing_obligations_kobo: s(afford.existingMonthlyObligationsKobo), capacity_kobo: s(afford.capacityKobo), max_eligible_kobo: s(afford.maxEligibleKobo), remaining_exposure_kobo: s(afford.remainingExposureKobo) } : null,
      financing: {
        purchase_amount_kobo: s(offer.purchaseAmountKobo),
        // Equity is paid by the customer to the merchant; only the remainder is financed and charged interest.
        customer_equity_kobo: s(offer.contributionKobo),
        requested_amount_kobo: s(offer.financingAmountKobo),
        eligible_amount_kobo: s(app.eligibleAmountKobo),
        contribution_kobo: s(offer.contributionKobo),
        tenor_months: offer.tenorMonths,
        annual_interest_rate_bps: offer.annualInterestRateBps,
        interest_bps_total: offer.interestBps,
        interest_kobo: s(offer.interestKobo),
        total_repayable_kobo: s(offer.totalRepayableKobo),
        schedule: offer.instalments.map((i) => ({ n: i.number, due: i.dueDate, amount_kobo: i.amountKobo.toString() })),
      },
      cart_snapshot: items.map((i) => ({ sku: i.sku, name: i.name, quantity: i.quantity, unit_amount_kobo: i.unitAmountKobo.toString(), category: i.category })),
      vendor_invoice_reference: `INV-${app.reference}`,
      // the Credit Desk’s CAD pays the vendor (D-038), so WasabiPay receives the full verified settlement account (encrypted at rest there).
      settlement_beneficiary: vendor.settlementAccounts[0]
        ? {
            bank: vendor.settlementAccounts[0].bankName,
            bank_code: vendor.settlementAccounts[0].bankCode,
            account_number: this.crypto.decrypt(vendor.settlementAccounts[0].accountNumberEncrypted, `settlement:${vendor.id}`),
            account_masked: vendor.settlementAccounts[0].accountNumberMasked,
            account_name: vendor.settlementAccounts[0].verifiedName ?? vendor.settlementAccounts[0].accountName,
          }
        : null,
      consents: consents.map((c) => ({ type: c.consentType, version: c.version, accepted_at: c.acceptedAt })),
      document_references: docs.map((d) => ({ id: d.id, kind: d.kind, sha256: d.sha256 })),
      policy_version_id: app.creditPolicyVersionId,
      submitted_at: new Date().toISOString(),
    };
  }

  /**
   * Idempotent submission. On timeout we first ask WasabiPay whether the application already exists
   * (by idempotency key) before any retry. The customer is told "submitted" only after WasabiPay acknowledges.
   */
  async submit(applicationId: string): Promise<void> {
    const sub = await this.prisma.creditDeskSubmission.findUnique({ where: { applicationId } });
    if (!sub || sub.status === 'ACKNOWLEDGED' || sub.status === 'FAILED') return;
    const app = await this.prisma.financingApplication.findUniqueOrThrow({ where: { id: applicationId } });
    if (app.status !== 'CREDIT_DESK_SUBMISSION_PENDING') return;
    const c = { correlationId: `credit-desk-${sub.id}`, applicationReference: app.reference, applicationId };
    const creditDesk = this.providers.for(app.environment).creditDesk;
    const payload = await this.buildPayload(applicationId);
    const payloadHash = sha256Hex(JSON.stringify(payload));
    await this.prisma.creditDeskSubmission.update({ where: { id: sub.id }, data: { status: 'SUBMITTING', attempts: { increment: 1 }, payloadHash } });
    let creditDeskReference: string | null = null;
    try {
      if (sub.status === 'UNCERTAIN' || sub.attempts > 0) {
        const existing = await this.providers.call(app.environment, 'CREDIT_DESK', 'find_by_key', c, () => creditDesk.findByIdempotencyKey(sub.idempotencyKey, c));
        creditDeskReference = existing?.creditDeskReference ?? null;
      }
      if (!creditDeskReference) {
        const submitPayload = app.environment === 'SANDBOX' ? (redact(payload) as Record<string, unknown>) : payload;
        ({ creditDeskReference } = await this.providers.call(app.environment, 'CREDIT_DESK', 'submit', c, () => creditDesk.submit({ ...submitPayload, application_reference: app.reference }, sub.idempotencyKey, c)));
      }
    } catch (e) {
      const timeout = e instanceof ProviderError && e.code === 'TIMEOUT';
      const attempts = sub.attempts + 1;
      const failed = attempts >= MAX_SUBMISSION_ATTEMPTS;
      await this.prisma.creditDeskSubmission.update({
        where: { id: sub.id },
        data: { status: failed ? 'FAILED' : timeout ? 'UNCERTAIN' : 'RETRY_SCHEDULED', lastError: (e as Error).message.slice(0, 300), nextAttemptAt: new Date(Date.now() + Math.min(600_000, 5_000 * 2 ** attempts)) },
      });
      if (attempts >= 3) {
        await this.prisma.$transaction((tx) =>
          this.ctx.raiseException(tx, { code: 'CREDIT_DESK_UNAVAILABLE', category: 'CREDIT_DESK_SUBMISSION', application: app, severity: failed ? 'HIGH' : 'MEDIUM', responsibleTeam: 'TECHNOLOGY', retryEligible: true, detail: `WasabiPay submission failing after ${attempts} attempts: ${(e as Error).message}`.slice(0, 500) }, SYSTEM_ACTOR),
        );
      }
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      const locked = await this.ctx.lockApplication(tx, applicationId);
      await tx.creditDeskSubmission.update({ where: { id: sub.id }, data: { status: 'ACKNOWLEDGED', creditDeskReference, acknowledgedAt: new Date(), lastError: null } });
      await this.state.transitionApplication(tx, locked, 'CREDIT_DESK_SUBMITTED', SYSTEM_ACTOR, { data: { creditDeskReference, submittedAt: new Date() } });
      await this.journey.emitMerchant(tx, locked, 'application.submitted');
      await this.journey.notifyCustomer(tx, locked, 'APPLICATION_SUBMITTED');
      await this.ctx.resolveExceptions(tx, applicationId, ['CREDIT_DESK_UNAVAILABLE'], 'WasabiPay acknowledged submission', SYSTEM_ACTOR);
      await this.audit.record(SYSTEM_ACTOR, { action: 'creditDesk.submitted', resourceType: 'APPLICATION', resourceId: applicationId, partnerId: locked.partnerId, after: { creditDeskReference } }, tx);
    });
  }

  async retryDueSubmissions(): Promise<number> {
    const due = await this.prisma.creditDeskSubmission.findMany({ where: { status: { in: ['PENDING', 'RETRY_SCHEDULED', 'UNCERTAIN'] }, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] }, take: 20 });
    for (const s of due) await this.submit(s.applicationId).catch((e) => this.logger.error(`submit ${s.applicationId}: ${(e as Error).message}`));
    return due.length;
  }

  // ---- Inbound status events (authoritative Credit Desk workflow → WasabiPay) --------------

  /**
   * WasabiPay callbacks. Connected to the real Credit Desk: `X-WasabiPay-Signature: v1=<HMAC-SHA256(CREDIT_DESK_INTEGRATION_SECRET,
   * "<timestamp>.POST./api/callbacks/credit-desk.<raw body>")>` with `X-WasabiPay-Timestamp` within 300 s. The sandbox
   * simulator path keeps its internal signature.
   */
  private verifyCallback(rawBody: Buffer, signature: string, timestamp?: string): boolean {
    if (this.config.CREDIT_DESK_MODE === 'connected' && this.config.CREDIT_DESK_INTEGRATION_SECRET) {
      const t = Number(timestamp);
      if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > 300) return false;
      const expected = `v1=${hmacSha256Hex(this.config.CREDIT_DESK_INTEGRATION_SECRET, Buffer.concat([Buffer.from(`${t}.POST./api/callbacks/credit-desk.`), rawBody]))}`;
      return safeEqual(signature, expected);
    }
    return safeEqual(signature, hmacSha256Hex(this.config.INTERNAL_CALLBACK_SECRET, rawBody));
  }

  async callback(rawBody: Buffer | undefined, signature: string | undefined, timestamp?: string) {
    if (!rawBody || !signature || !this.verifyCallback(rawBody, signature, timestamp)) throw new AppError('UNAUTHENTICATED');
    return this.ingest(creditDeskEventSchema.parse(JSON.parse(rawBody.toString('utf8'))), { type: 'PROVIDER', id: 'creditDesk', label: 'Credit Desk workflow' });
  }

  async ingest(event: CreditDeskEvent, actor: Actor) {
    const app = await this.prisma.financingApplication.findFirst({ where: { creditDeskReference: event.credit_desk_reference } });
    if (!app) throw new AppError('NOT_FOUND');
    const dup = await this.prisma.creditDeskStatusEvent.findUnique({ where: { eventId: event.event_id } });
    if (dup) return { outcome: 'DUPLICATE' };
    const last = await this.prisma.creditDeskStatusEvent.findFirst({ where: { applicationId: app.id, outcome: 'APPLIED' }, orderBy: { sequence: 'desc' } });
    const record = await this.prisma.creditDeskStatusEvent.create({
      data: { applicationId: app.id, creditDeskReference: event.credit_desk_reference, eventId: event.event_id, sequence: event.sequence, stage: event.stage, decision: event.decision, note: event.note, actorName: event.actor_name, occurredAt: new Date(event.occurred_at) },
    });
    // Out-of-order protection: a stale event never overwrites a newer authoritative status.
    if (last && event.sequence <= last.sequence) {
      await this.prisma.creditDeskStatusEvent.update({ where: { id: record.id }, data: { outcome: 'IGNORED_STALE', processedAt: new Date() } });
      return { outcome: 'IGNORED_STALE' };
    }
    let mismatch = false;
    try {
      await this.prisma.$transaction(async (tx) => {
        const locked = await this.ctx.lockApplication(tx, app.id);
        switch (event.stage) {
          case 'UNDER_REVIEW':
          case 'INFO_PROVIDED':
            await this.state.transitionApplication(tx, locked, 'CREDIT_DESK_UNDER_REVIEW', actor, { reason: event.stage });
            if (event.stage === 'UNDER_REVIEW') await this.journey.emitMerchant(tx, locked, 'application.under_review');
            break;
          case 'INFO_REQUESTED':
            if (locked.status === 'CREDIT_DESK_SUBMITTED') await this.state.transitionApplication(tx, locked, 'CREDIT_DESK_UNDER_REVIEW', actor);
            await this.state.transitionApplication(tx, locked, 'ADDITIONAL_INFORMATION_REQUIRED', actor, { reason: event.note });
            await this.journey.emitMerchant(tx, locked, 'application.action_required');
            await this.journey.notifyCustomer(tx, locked, 'ADDITIONAL_INFO_REQUIRED');
            break;
          case 'REJECTED':
            if (locked.status === 'CREDIT_DESK_SUBMITTED') await this.state.transitionApplication(tx, locked, 'CREDIT_DESK_UNDER_REVIEW', actor);
            await this.state.transitionApplication(tx, locked, 'DECLINED', actor, { reason: 'CREDIT_DESK_REJECTED', data: { declineReasonCode: 'CREDIT_DESK_REJECTED' } });
            await tx.exposureReservation.updateMany({ where: { applicationId: app.id, status: 'ACTIVE' }, data: { status: 'RELEASED', releasedAt: new Date() } });
            await this.journey.emitMerchant(tx, locked, 'application.declined');
            await this.journey.notifyCustomer(tx, locked, 'FINANCING_DECLINED');
            break;
          case 'APPROVED':
            if (locked.status === 'CREDIT_DESK_SUBMITTED') await this.state.transitionApplication(tx, locked, 'CREDIT_DESK_UNDER_REVIEW', actor);
            await this.state.transitionApplication(tx, locked, 'FINANCING_APPROVED', actor, { reason: event.decision });
            await this.journey.emitMerchant(tx, locked, 'financing.approved');
            await this.operations.onFinancingApproved(tx, locked, actor);
            break;
          case 'BOOKED':
            if (!event.booking_reference) throw new AppError('VALIDATION_FAILED');
            await this.operations.creditDeskBooked(tx, locked, event.booking_reference, actor);
            break;
          case 'VENDOR_PAID':
            if (!event.payment_reference || event.amount_kobo === undefined) throw new AppError('VALIDATION_FAILED');
            mismatch = (await this.operations.creditDeskVendorPaid(tx, locked, { reference: event.payment_reference, amountKobo: BigInt(event.amount_kobo) }, actor)) === 'AMOUNT_MISMATCH';
            break;
        }
        await tx.creditDeskStatusEvent.update({ where: { id: record.id }, data: { outcome: mismatch ? 'REJECTED_INVALID' : 'APPLIED', processedAt: new Date() } });
      });
      if (mismatch) throw new AppError('VALIDATION_FAILED', undefined, 'Vendor payment amount does not match the financed amount.');
      // The vendor is paid: run the release gate (outside the transaction, as the rest of the system does).
      if (event.stage === 'VENDOR_PAID') await this.operations.evaluateRelease(app.id, actor);
    } catch (e) {
      await this.prisma.creditDeskStatusEvent.update({ where: { id: record.id }, data: { outcome: 'REJECTED_INVALID', processedAt: new Date() } });
      throw e;
    }
    return { outcome: 'APPLIED' };
  }

  /** Customer responds to an WasabiPay information request. */
  async customerProvidesInfo(applicationId: string, note: string, actor: Actor) {
    const app = await this.prisma.financingApplication.findUniqueOrThrow({ where: { id: applicationId } });
    if (app.status !== 'ADDITIONAL_INFORMATION_REQUIRED' || !app.creditDeskReference) throw new AppError('INVALID_STATE');
    if (this.config.CREDIT_DESK_MODE === 'connected') {
      // The real WasabiPay receives the customer's answer and returns the case to review (INFO_PROVIDED callback).
      await this.prisma.$transaction((tx) => this.creditDeskReports.record(tx, app, 'CUSTOMER_INFORMATION_PROVIDED', { note: note.slice(0, 1000) }));
      await this.audit.record(actor, { action: 'creditDesk.customer_information_sent', resourceType: 'APPLICATION', resourceId: app.id });
      return { outcome: 'SENT_TO_CREDIT_DESK' };
    }
    if (app.environment === 'SANDBOX') {
      const c = await this.prisma.simCreditDeskCase.findUniqueOrThrow({ where: { creditDeskReference: app.creditDeskReference } });
      await this.prisma.simCreditDeskAction.create({ data: { caseId: c.id, stage: c.stage, action: 'CUSTOMER_RESPONDED', actorId: 'customer', actorName: 'Customer', note: note.slice(0, 1000) } });
      await this.simResumeAfterInfo(c.id);
      return this.simEmit(c.id, 'INFO_PROVIDED', 'Customer provided information', actor);
    }
    throw new AppError('INTEGRATION_NOT_CONFIGURED');
  }

  // ---- SANDBOX Credit Desk workflow simulator ---------------------------------------------------

  private async simEmit(caseId: string, stage: CreditDeskEvent['stage'], note: string, actor: Actor, decision?: string) {
    const c = await this.prisma.simCreditDeskCase.update({ where: { id: caseId }, data: { sequence: { increment: 1 } } });
    return this.ingest(
      { event_id: randomToken('wasabipayevt_', 20), credit_desk_reference: c.creditDeskReference, sequence: c.sequence, stage, note, decision, actor_name: actor.label, occurred_at: new Date().toISOString() },
      { ...actor, type: 'PROVIDER', label: `Credit Desk simulator (${actor.label})` },
    );
  }

  async simCases(stage?: string) {
    const cases = await this.prisma.simCreditDeskCase.findMany({ where: { stage: stage || undefined }, include: { actions: { orderBy: { createdAt: 'asc' } } }, orderBy: { createdAt: 'desc' }, take: 200 });
    const apps = new Map((await this.prisma.financingApplication.findMany({ where: { reference: { in: cases.map((c) => c.applicationRef) } } })).map((a) => [a.reference, a]));
    return cases.map((c) => {
      const app = apps.get(c.applicationRef);
      return {
        id: c.id,
        credit_desk_reference: c.creditDeskReference,
        application_reference: c.applicationRef,
        application_id: app?.id,
        application_status: app?.status,
        stage: c.stage,
        financing_amount: app?.financingAmountKobo ? Number(app.financingAmountKobo) : null,
        created_at: c.createdAt,
        actions: c.actions.map((a) => ({ stage: a.stage, action: a.action, actor: a.actorName, note: a.note, at: a.createdAt })),
      };
    });
  }

  /**
   * Proposed sandbox route: RECEIVED → BUSINESS_EVALUATION → CREDIT_REVIEW → APPROVAL → APPROVED.
   * The real WasabiPay hierarchy must be inherited from WasabiPay's workflow (not invented here).
   */
  async simAct(caseId: string, body: unknown, actor: Actor) {
    const { action, note } = z.object({ action: z.enum(['START_EVALUATION', 'COMPLETE_EVALUATION', 'REQUEST_INFO', 'RECOMMEND_APPROVAL', 'APPROVE', 'REJECT', 'RETURN_FOR_CORRECTION']), note: z.string().min(3).max(1000) }).strict().parse(body);
    const c = await this.prisma.simCreditDeskCase.findUnique({ where: { id: caseId }, include: { actions: true } });
    if (!c) throw new AppError('NOT_FOUND');
    const perms = actor.permissions ?? [];
    const need = action === 'APPROVE' ? 'creditDesk.simulator.approve' : 'creditDesk.simulator.operate';
    if (!perms.includes(need) && !(action === 'REJECT' && perms.includes('creditDesk.simulator.approve'))) throw new AppError('FORBIDDEN');
    const transitions: Record<string, { from: string[]; to: string }> = {
      START_EVALUATION: { from: ['RECEIVED'], to: 'BUSINESS_EVALUATION' },
      COMPLETE_EVALUATION: { from: ['BUSINESS_EVALUATION'], to: 'CREDIT_REVIEW' },
      REQUEST_INFO: { from: ['BUSINESS_EVALUATION', 'CREDIT_REVIEW'], to: 'INFO_REQUESTED' },
      RETURN_FOR_CORRECTION: { from: ['APPROVAL'], to: 'CREDIT_REVIEW' },
      RECOMMEND_APPROVAL: { from: ['CREDIT_REVIEW'], to: 'APPROVAL' },
      APPROVE: { from: ['APPROVAL'], to: 'APPROVED' },
      REJECT: { from: ['BUSINESS_EVALUATION', 'CREDIT_REVIEW', 'APPROVAL'], to: 'REJECTED' },
    };
    const t = transitions[action];
    if (!t.from.includes(c.stage)) throw new AppError('INVALID_STATE');
    if (action === 'APPROVE') {
      const recommender = [...c.actions].reverse().find((a) => a.action === 'RECOMMEND_APPROVAL');
      // Maker-checker: the approver cannot be the officer who recommended approval.
      if (recommender?.actorId === actor.id) throw new AppError('MAKER_CHECKER_VIOLATION');
    }
    await this.prisma.$transaction([
      this.prisma.simCreditDeskCase.update({ where: { id: caseId }, data: { stage: t.to } }),
      this.prisma.simCreditDeskAction.create({ data: { caseId, stage: c.stage, action, actorId: actor.id!, actorName: actor.label ?? 'Staff', note } }),
    ]);
    await this.audit.record(actor, { action: `credit_desk_simulator.${action.toLowerCase()}`, resourceType: 'SIM_CREDIT_DESK_CASE', resourceId: caseId, reason: note });
    if (action === 'START_EVALUATION') return this.simEmit(caseId, 'UNDER_REVIEW', note, actor);
    if (action === 'REQUEST_INFO') return this.simEmit(caseId, 'INFO_REQUESTED', note, actor);
    if (action === 'APPROVE') return this.simEmit(caseId, 'APPROVED', note, actor, 'APPROVED');
    if (action === 'REJECT') return this.simEmit(caseId, 'REJECTED', note, actor, 'REJECTED');
    return { outcome: 'STAGE_UPDATED' };
  }

  /** Sandbox: after the customer responds, move the simulated case back to its prior stage. */
  async simResumeAfterInfo(caseId: string) {
    const c = await this.prisma.simCreditDeskCase.findUniqueOrThrow({ where: { id: caseId }, include: { actions: { orderBy: { createdAt: 'desc' } } } });
    if (c.stage !== 'INFO_REQUESTED') return;
    const prev = c.actions.find((a) => a.action === 'REQUEST_INFO')?.stage ?? 'BUSINESS_EVALUATION';
    await this.prisma.simCreditDeskCase.update({ where: { id: caseId }, data: { stage: prev } });
  }

  stageList() {
    return toJsonRaw(['RECEIVED', 'BUSINESS_EVALUATION', 'CREDIT_REVIEW', 'APPROVAL', 'APPROVED', 'INFO_REQUESTED', 'REJECTED']);
  }
}
