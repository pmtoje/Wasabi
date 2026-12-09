import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  CreditDeskHttpProvider,
  PericulumHttpProvider,
  PaystackCardProvider,
  PaystackNameEnquiryProvider,
  SandboxCardProvider,
  SeedfiHttpProvider,
  EmailRoutingNotificationProvider,
  EncryptedFileStorage,
  IntegrationNotConfiguredError,
  ProviderError,
  ResendEmailProvider,
  SandboxAccountOpeningProvider,
  SandboxPartnerBankProvider,
  SandboxIdentityProvider,
  SandboxMalwareScanner,
  SandboxMonoProvider,
  SandboxNotificationProvider,
  SandboxPaymentProvider,
  SandboxPericulumProvider,
  SandboxRemitaProvider,
  SandboxSeedFiProvider,
  liveProviders,
  FORCED,
  type CreditDeskStatusReport,
  type CreditDeskWorkflowProvider,
  type CallContext,
  type NotificationProvider,
  type ProviderSet,
  type SimStore,
} from '@wasabipay/integrations';
import { randomBase62 } from '@wasabipay/security';
import type { Environment } from '@wasabipay/database';
import { CONFIG, type AppConfig } from '../config';
import { CryptoService } from './crypto.service';
import { toJsonRaw } from './core.services';
import { PrismaService } from './prisma.service';

/** SimStore backed by the sim_records table (sandbox simulators only). */
class PrismaSimStore implements SimStore {
  constructor(private readonly prisma: PrismaService) {}
  async get<T>(kind: string, key: string): Promise<T | null> {
    const r = await this.prisma.simRecord.findUnique({ where: { kind_key: { kind, key } } });
    return (r?.data as T) ?? null;
  }
  async put<T>(kind: string, key: string, data: T): Promise<void> {
    const json = toJsonRaw(data);
    await this.prisma.simRecord.upsert({ where: { kind_key: { kind, key } }, create: { kind, key, data: json }, update: { data: json } });
  }
}

/**
 * Sandbox Credit Desk workflow: creates a case in the simulator tables (operated by WasabiPay staff in
 * the admin portal's "WasabiPay Workflow Simulator"). Submission is idempotent on the key.
 */
class SandboxCreditDeskProvider implements CreditDeskWorkflowProvider {
  readonly name = 'Credit Desk workflow (sandbox simulator)';
  constructor(private readonly prisma: PrismaService) {}
  async submit(payload: Record<string, unknown>, idempotencyKey: string) {
    const existing = await this.prisma.simCreditDeskCase.findUnique({ where: { idempotencyKey } });
    if (existing) return { creditDeskReference: existing.creditDeskReference };
    const creditDeskReference = `WSB-SBX-${randomBase62(8).toUpperCase()}`;
    await this.prisma.simCreditDeskCase.create({
      data: { creditDeskReference, applicationRef: String(payload.application_reference), idempotencyKey, stage: 'RECEIVED', submission: toJsonRaw(payload) },
    });
    return { creditDeskReference };
  }
  async findByIdempotencyKey(idempotencyKey: string) {
    const c = await this.prisma.simCreditDeskCase.findUnique({ where: { idempotencyKey } });
    return c ? { creditDeskReference: c.creditDeskReference } : null;
  }
  /** Simulated WasabiPay receipt of execution status: idempotent on eventId, visible in the case history. */
  async reportStatus(report: CreditDeskStatusReport) {
    const c = await this.prisma.simCreditDeskCase.findUnique({ where: { creditDeskReference: report.creditDeskReference } });
    if (!c) throw new ProviderError('CREDIT_DESK', 'NOT_FOUND', 'Unknown WasabiPay case');
    const forced = await this.prisma.simRecord.findUnique({ where: { kind_key: { kind: FORCED, key: c.applicationRef } } });
    if ((forced?.data as { outcomes?: string[] } | undefined)?.outcomes?.includes('CREDIT_DESK_REPORTING_FAILURE')) throw new ProviderError('CREDIT_DESK', 'UNAVAILABLE', 'WasabiPay reporting endpoint unavailable (simulated)');
    const seen = await this.prisma.simRecord.findUnique({ where: { kind_key: { kind: 'CREDIT_DESK_REPORT', key: report.eventId } } });
    if (seen) return { acknowledged: true as const, creditDeskEventReference: (seen.data as { ref: string }).ref };
    const ref = `WSB-EVT-${randomBase62(10).toUpperCase()}`;
    await this.prisma.$transaction([
      this.prisma.simRecord.create({ data: { kind: 'CREDIT_DESK_REPORT', key: report.eventId, data: toJsonRaw({ ref, sequence: report.sequence, type: report.type }) } }),
      this.prisma.simCreditDeskAction.create({ data: { caseId: c.id, stage: c.stage, action: `REPORTED:${report.type}`, actorId: 'wasabipay', actorName: 'WasabiPay (execution report)', note: JSON.stringify(report.data).slice(0, 1000) } }),
    ]);
    return { acknowledged: true as const, creditDeskEventReference: ref };
  }
}

export interface SandboxProviderSet extends ProviderSet {
  accountOpening: SandboxAccountOpeningProvider;
  mono: SandboxMonoProvider;
  remita: SandboxRemitaProvider;
  payments: SandboxPaymentProvider;
  cards: SandboxCardProvider;
}

@Injectable()
export class ProvidersService {
  private readonly logger = new Logger('Integrations');
  readonly simStore: SimStore;
  readonly sandbox: SandboxProviderSet;
  private readonly live: ProviderSet;
  private connectedCreditDesk: CreditDeskHttpProvider | null = null;
  /** Real providers that replace a simulator in BOTH environments (each switched on by its *_MODE=connected). */
  private connected: Partial<ProviderSet> = {};
  readonly storage: EncryptedFileStorage;

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    crypto: CryptoService,
  ) {
    this.simStore = new PrismaSimStore(prisma);
    const deps = {
      store: this.simStore,
      now: () => new Date(),
      checkoutBaseUrl: config.CHECKOUT_BASE_URL,
      asyncDelayMs: config.SANDBOX_ASYNC_DELAY_MS,
      onSandboxMessage: async (m: { channel: string; destination: string; body: string; applicationReference?: string }) => {
        const app = m.applicationReference ? await prisma.financingApplication.findUnique({ where: { reference: m.applicationReference }, select: { id: true } }) : null;
        await prisma.sandboxMessage.create({ data: { applicationId: app?.id, channel: m.channel, destination: m.destination, body: m.body } });
      },
    };
    const partnerBank = new SandboxPartnerBankProvider(deps);
    const emailProvider: NotificationProvider | null =
      config.RESEND_API_KEY && config.EMAIL_FROM
        ? new ResendEmailProvider({ apiKey: config.RESEND_API_KEY, from: config.EMAIL_FROM })
        : null;
    const sandboxNotifications = new SandboxNotificationProvider(deps);
    this.sandbox = {
      identity: new SandboxIdentityProvider(),
      credit: new SandboxSeedFiProvider(),
      bankAccounts: partnerBank,
      coreBanking: partnerBank,
      accountOpening: new SandboxAccountOpeningProvider(deps),
      mono: new SandboxMonoProvider(deps),
      periculum: new SandboxPericulumProvider(deps),
      creditDesk: new SandboxCreditDeskProvider(prisma),
      remita: new SandboxRemitaProvider(deps),
      cards: new SandboxCardProvider(deps),
      nameEnquiry: { name: 'Name enquiry (sandbox simulator)', resolve: (bankCode: string, accountNumber: string) => partnerBank.nameEnquiry(bankCode, accountNumber) },
      payments: new SandboxPaymentProvider(deps),
      notifications: emailProvider ? new EmailRoutingNotificationProvider(emailProvider, sandboxNotifications) : sandboxNotifications,
      malware: new SandboxMalwareScanner(),
    };
    const live = liveProviders();
    this.live = emailProvider
      ? { ...live, notifications: new EmailRoutingNotificationProvider(emailProvider, live.notifications) }
      : live;
    // Connected to the real the Credit Desk: both environments use it instead of the simulator.
    if (config.CREDIT_DESK_MODE === 'connected' && config.CREDIT_DESK_BASE_URL && config.CREDIT_DESK_INTEGRATION_SECRET) {
      this.connectedCreditDesk = new CreditDeskHttpProvider({ baseUrl: config.CREDIT_DESK_BASE_URL, secret: config.CREDIT_DESK_INTEGRATION_SECRET });
      this.connected.creditDesk = this.connectedCreditDesk;
    }
    if (config.SEEDFI_MODE === 'connected' && config.SEEDFI_BASE_URL && config.SEEDFI_API_KEY) {
      this.connected.credit = new SeedfiHttpProvider({
        baseUrl: config.SEEDFI_BASE_URL,
        apiKey: config.SEEDFI_API_KEY,
        assessPath: config.SEEDFI_ASSESS_PATH,
        timeoutMs: config.SEEDFI_TIMEOUT_MS,
        // Production records never accept SeedFi staging (dummy) responses.
        rejectDummyData: config.PLATFORM_ENVIRONMENT === 'PRODUCTION',
      });
    }
    if (config.PAYSTACK_MODE === 'connected' && config.PAYSTACK_SECRET_KEY) {
      this.connected.cards = new PaystackCardProvider({ secretKey: config.PAYSTACK_SECRET_KEY, baseUrl: config.PAYSTACK_BASE_URL });
      this.connected.nameEnquiry = new PaystackNameEnquiryProvider({ secretKey: config.PAYSTACK_SECRET_KEY, baseUrl: config.PAYSTACK_BASE_URL });
    }
    if (config.PERICULUM_MODE === 'connected' && config.PERICULUM_CLIENT_ID && config.PERICULUM_CLIENT_SECRET) {
      this.connected.periculum = new PericulumHttpProvider({
        baseUrl: config.PERICULUM_BASE_URL,
        authUrl: config.PERICULUM_AUTH_URL,
        clientId: config.PERICULUM_CLIENT_ID,
        clientSecret: config.PERICULUM_CLIENT_SECRET,
        timeoutMs: config.PERICULUM_TIMEOUT_MS,
      });
    }
    this.storage = new EncryptedFileStorage(config.STORAGE_DIR, crypto.encryptor);
  }

  /**
   * Provider set for a record environment. SANDBOX records always use simulators;
   * PRODUCTION records always use live adapters (which fail closed until configured).
   * There is no code path that serves a PRODUCTION record with a simulator.
   */
  for(environment: Environment): ProviderSet {
    if (environment === 'SANDBOX') {
      if (!this.config.isSandbox) throw new IntegrationNotConfiguredError('Sandbox simulators are disabled in this deployment');
      return { ...this.sandbox, ...this.connected };
    }
    if (!this.config.LIVE_OPERATIONS_ENABLED) throw new IntegrationNotConfiguredError('Live operations');
    return { ...this.live, ...this.connected };
  }

  /** Whether a provider (by its call name) is served by a real, connected adapter. */
  private isConnected(provider: string): boolean {
    return (provider === 'CREDIT_DESK' && !!this.connected.creditDesk) || (provider === 'SEEDFI' && !!this.connected.credit) || (provider === 'PERICULUM' && !!this.connected.periculum) || (provider === 'PAYSTACK' && !!this.connected.cards) || (provider === 'NAME_ENQUIRY' && !!this.connected.nameEnquiry);
  }

  isSimulated(environment: Environment): boolean {
    return environment === 'SANDBOX';
  }

  /** Wrap a provider call with timing, normalised errors and a payload-free integration log. */
  async call<T>(
    environment: Environment,
    provider: string,
    operation: string,
    ctx: CallContext & { applicationId?: string },
    fn: () => Promise<T>,
    timeoutMs = 15_000,
  ): Promise<T> {
    const started = Date.now();
    let outcome = 'SUCCESS';
    let errorCode: string | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_r, reject) => setTimeout(() => reject(new ProviderError(provider, 'TIMEOUT')), timeoutMs)),
      ]);
    } catch (e) {
      outcome = e instanceof ProviderError ? (e.code === 'TIMEOUT' ? 'TIMEOUT' : e.code === 'INVALID_RESPONSE' ? 'INVALID_RESPONSE' : 'FAILURE') : 'FAILURE';
      errorCode = e instanceof ProviderError ? e.code : e instanceof IntegrationNotConfiguredError ? 'NOT_CONFIGURED' : 'UNEXPECTED';
      throw e;
    } finally {
      const latencyMs = Date.now() - started;
      this.prisma.integrationLog
        .create({
          data: { provider, operation, environment, isSimulated: environment === 'SANDBOX' && !this.isConnected(provider), applicationId: ctx.applicationId, correlationId: ctx.correlationId, outcome, errorCode, latencyMs },
        })
        .catch((err) => this.logger.warn(`integration log failed: ${(err as Error).message}`));
    }
  }
}
