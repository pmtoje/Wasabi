import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, drain, staff, staffEmail, type Harness } from './harness';
import { cart, createCheckout, latestOtp, linkBackupCard, onboardPartner, openCheckout, toOfferAccepted, type OnboardedPartner } from './flows';

/**
 * Connected mode: WasabiPay talks to the real Credit Desk's integration API (here a stand-in server that checks the
 * contract v1 signatures exactly as WasabiPay does) instead of the built-in simulator, and WasabiPay staff sign in to the
 * admin portal with their WasabiPay account.
 */
const SECRET = 'connected-test-secret-0123456789abcdef01234';
const sign = (t: number, method: string, path: string, body: string) => `v1=${createHmac('sha256', SECRET).update(`${t}.${method}.${path}.${body}`).digest('hex')}`;

interface Seen {
  method: string;
  path: string;
  body: string;
  valid: boolean;
}

class FakeCreditDesk {
  server!: Server;
  seen: Seen[] = [];
  /** code → identity returned by the token exchange */
  codes = new Map<string, { email: string; name: string; auth_time: number; amr: string[] }>();
  cases = new Map<string, string>(); // idempotency key → reference
  n = 0;
  get url() {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async start() {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const path = req.url ?? '';
        const t = Number(req.headers['x-pwa-timestamp']);
        const valid = Math.abs(Date.now() / 1000 - t) <= 300 && req.headers['x-pwa-signature'] === sign(t, req.method ?? '', path, body);
        this.seen.push({ method: req.method ?? '', path, body, valid });
        const send = (status: number, json: unknown) => {
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(json));
        };
        if (!valid) return send(401, { error: 'UNAUTHENTICATED' });
        if (req.method === 'POST' && path === '/api/sso/wasabipay/token') {
          const { code } = JSON.parse(body) as { code: string };
          const id = this.codes.get(code);
          this.codes.delete(code);
          return id ? send(200, id) : send(400, { error: 'INVALID_GRANT' });
        }
        if (req.method === 'POST' && path === '/api/integrations/wasabipay/applications') {
          const key = String(req.headers['idempotency-key']);
          const existing = this.cases.get(key);
          if (existing) return send(200, { credit_desk_reference: existing });
          const ref = `PWA-2026-${String(++this.n).padStart(6, '0')}`;
          this.cases.set(key, ref);
          return send(201, { credit_desk_reference: ref });
        }
        if (req.method === 'GET' && path.startsWith('/api/integrations/wasabipay/applications/by-key/')) {
          const ref = this.cases.get(decodeURIComponent(path.split('/').pop()!));
          return ref ? send(200, { credit_desk_reference: ref }) : send(404, { error: 'NOT_FOUND' });
        }
        if (req.method === 'POST' && path === '/api/integrations/wasabipay/reports') return send(200, { acknowledged: true, event_reference: randomUUID() });
        send(404, { error: 'NOT_FOUND' });
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
  }
}

const ENV = ['CREDIT_DESK_MODE', 'CREDIT_DESK_BASE_URL', 'CREDIT_DESK_INTEGRATION_SECRET', 'CREDIT_DESK_SSO_ENABLED'] as const;

describe('Connected to the real Credit Desk', () => {
  let h: Harness;
  let creditDesk: FakeCreditDesk;
  let mall: OnboardedPartner;
  const saved: Record<string, string | undefined> = {};
  let seq = 0;

  /** WasabiPay's signed callback, as its worker sends it. */
  function callback(ref: string, stage: string, extra: Record<string, unknown> = {}, opts: { secret?: string; skew?: number } = {}) {
    const body = JSON.stringify({ event_id: `credit-desk-${randomUUID()}`, credit_desk_reference: ref, sequence: ++seq, stage, occurred_at: new Date().toISOString(), ...extra });
    const t = Math.floor(Date.now() / 1000) - (opts.skew ?? 0);
    const sig = `v1=${createHmac('sha256', opts.secret ?? SECRET).update(`${t}.POST./api/callbacks/credit-desk.${body}`).digest('hex')}`;
    return request(h.http).post('/api/callbacks/credit-desk').set('Content-Type', 'application/json').set('X-WasabiPay-Timestamp', String(t)).set('X-WasabiPay-Signature', sig).send(body);
  }

  beforeAll(async () => {
    creditDesk = new FakeCreditDesk();
    await creditDesk.start();
    for (const k of ENV) saved[k] = process.env[k];
    Object.assign(process.env, { CREDIT_DESK_MODE: 'connected', CREDIT_DESK_BASE_URL: creditDesk.url, CREDIT_DESK_INTEGRATION_SECRET: SECRET, CREDIT_DESK_SSO_ENABLED: 'true' });
    h = await createHarness();
    mall = await onboardPartner(h, { name: 'ConnectedMall' });
  }, 180_000);

  afterAll(async () => {
    await h?.close();
    creditDesk.server.close();
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('submits to WasabiPay, follows its signed decisions, and reports the customer reply and execution steps', async () => {
    const created = await createCheckout(h, mall, cart(`CON-${Date.now()}`));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const c = await openCheckout(h, created.body.session_id);
    await toOfferAccepted(h, c, '22200000001', '1990-04-12');
    const app = await h.prisma.financingApplication.findUniqueOrThrow({ where: { reference: created.body.application_reference } });
    expect(app.status).toBe('CREDIT_DESK_SUBMITTED');
    expect(app.creditDeskReference).toMatch(/^PWA-2026-/);
    const submitted = creditDesk.seen.find((s) => s.path === '/api/integrations/wasabipay/applications');
    expect(submitted?.valid).toBe(true);
    expect(JSON.parse(submitted!.body).application_reference).toBe(app.reference);
    expect(JSON.parse(submitted!.body).partner_name).toBe('ConnectedMall');
    // No simulator case is created in connected mode.
    expect(await h.prisma.simCreditDeskCase.count({ where: { creditDeskReference: app.creditDeskReference! } })).toBe(0);

    const ref = app.creditDeskReference!;
    expect((await callback(ref, 'UNDER_REVIEW')).status).toBe(200);
    expect((await callback(ref, 'INFO_REQUESTED', { note: 'Upload your latest payslip.' })).status).toBe(200);
    const asked = await c.state();
    expect(asked.state).toBe('ADDITIONAL_INFORMATION_REQUIRED');
    // The verified customer sees WasabiPay's question in the checkout.
    expect(asked.information_request?.question).toBe('Upload your latest payslip.');

    const reply = await c.post('/information', { note: 'Payslip uploaded to the bank portal.' });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    await drain(h, 2);
    const reports = creditDesk.seen.filter((s) => s.path === '/api/integrations/wasabipay/reports').map((s) => JSON.parse(s.body) as { type: string; creditDeskReference: string });
    expect(reports.some((r) => r.type === 'CUSTOMER_INFORMATION_PROVIDED' && r.creditDeskReference === ref)).toBe(true);

    expect((await callback(ref, 'INFO_PROVIDED')).status).toBe(200);
    expect((await callback(ref, 'APPROVED', { decision: 'APPROVED', actor_name: 'Olu Unit-Head' })).status).toBe(200);
    const approved = await h.prisma.financingApplication.findUniqueOrThrow({ where: { id: app.id } });
    // Approval hands over to documentation (offer letter) before booking.
    expect(approved.status).toBe('DOCUMENTATION_PENDING');
    expect(creditDesk.seen.every((s) => s.valid)).toBe(true);
  });

  it('hands booking and vendor payment to WasabiPay, and releases the goods only after WasabiPay reports the vendor paid', async () => {
    const created = await createCheckout(h, mall, cart(`CON-PAY-${Date.now()}`));
    const c = await openCheckout(h, created.body.session_id);
    await toOfferAccepted(h, c, '22200000019', '1990-01-19');
    const app = await h.prisma.financingApplication.findUniqueOrThrow({ where: { reference: created.body.application_reference } });
    const ref = app.creditDeskReference!;
    expect((await callback(ref, 'APPROVED', { decision: 'APPROVED' })).status).toBe(200);

    // The customer signs and sets up repayments; WasabiPay then tells the Credit Desk the case is ready to book.
    await c.post('/documents/otp', { purpose: 'DOCUMENT_SIGNING' });
    expect((await c.post('/documents/sign', { code: await latestOtp(h, created.body.session_id) })).body.state).toBe('MANDATE_PENDING');
    const m = await c.post('/mandate/start');
    await request(h.http).post(`/api/sandbox/remita/${m.body.authorization_url.split('/').pop()}/authorize`).send({ approve: true });
    await c.post('/mandate/verify');
    expect((await linkBackupCard(h, c)).body.state).toBe('BOOKING_PENDING');
    await drain(h, 2);
    const ready = creditDesk.seen.map((s) => (s.path.endsWith('/reports') ? (JSON.parse(s.body) as { type: string; creditDeskReference: string }) : null)).filter((r) => r?.type === 'READY_FOR_BOOKING');
    expect(ready.map((r) => r!.creditDeskReference)).toContain(ref);

    // Booking and vendor payment are the Credit Desk's: WasabiPay's own buttons refuse.
    const cad = await staff(h, 'cad');
    const settlement = await staff(h, 'settlement');
    expect((await cad.post(`/api/admin/applications/${app.id}/booking`)).status).toBeGreaterThanOrEqual(400);
    expect((await settlement.post(`/api/admin/applications/${app.id}/vendor-payment`)).status).toBeGreaterThanOrEqual(400);

    expect((await callback(ref, 'BOOKED', { booking_reference: 'BK-WSB-0001' })).status).toBe(200);
    let now = await h.prisma.financingApplication.findUniqueOrThrow({ where: { id: app.id } });
    expect(now.status).toBe('FINANCING_BOOKED');
    expect((await h.prisma.bookingRecord.findUniqueOrThrow({ where: { applicationId: app.id } })).bookingReference).toBe('BK-WSB-0001');

    // A payment that is not the financed amount is refused and raised as a critical exception; nothing is released.
    const offer = await h.prisma.financingOffer.findFirstOrThrow({ where: { applicationId: app.id, status: 'ACCEPTED' } });
    const wrong = await callback(ref, 'VENDOR_PAID', { payment_reference: 'NIP-WRONG', amount_kobo: String(offer.financingAmountKobo - 100n) });
    expect(wrong.status).toBe(422);
    expect(await h.prisma.operationalException.count({ where: { applicationId: app.id, severity: 'CRITICAL', detail: { contains: 'NIP-WRONG' } } })).toBe(1);
    now = await h.prisma.financingApplication.findUniqueOrThrow({ where: { id: app.id } });
    expect(now.status).toBe('FINANCING_BOOKED');

    expect((await callback(ref, 'VENDOR_PAID', { payment_reference: 'NIP-0001', amount_kobo: String(offer.financingAmountKobo) })).status).toBe(200);
    const ins = await h.prisma.vendorPaymentInstruction.findFirstOrThrow({ where: { applicationId: app.id } });
    expect(ins).toMatchObject({ status: 'CONFIRMED', providerReference: 'NIP-0001', amountKobo: offer.financingAmountKobo });
    now = await h.prisma.financingApplication.findUniqueOrThrow({ where: { id: app.id } });
    expect(['VENDOR_PAYMENT_CONFIRMED', 'RELEASE_AUTHORIZED']).toContain(now.status);
    expect(creditDesk.seen.every((s) => s.valid)).toBe(true);
  });

  it('refuses callbacks with the wrong secret, a stale timestamp, or the old simulator signature', async () => {
    const ref = 'PWA-2026-999999';
    expect((await callback(ref, 'UNDER_REVIEW', {}, { secret: 'wrong-secret-wrong-secret-wrong-secret-00' })).status).toBe(401);
    expect((await callback(ref, 'UNDER_REVIEW', {}, { skew: 900 })).status).toBe(401);
    const body = JSON.stringify({ event_id: `credit-desk-${randomUUID()}`, credit_desk_reference: ref, sequence: 1, stage: 'UNDER_REVIEW', occurred_at: new Date().toISOString() });
    const legacy = createHmac('sha256', process.env.INTERNAL_CALLBACK_SECRET!).update(body).digest('hex');
    expect((await request(h.http).post('/api/callbacks/credit-desk').set('Content-Type', 'application/json').set('X-WasabiPay-Signature', legacy).send(body)).status).toBe(401);
  });

  describe('staff sign-in with an WasabiPay account', () => {
    async function start() {
      const agent = request.agent(h.http);
      const s = await agent.get('/api/auth/admin/sso/start');
      expect(s.status).toBe(302);
      const to = new URL(s.headers.location);
      expect(`${to.origin}${to.pathname}`).toBe(`${creditDesk.url}/sso/wasabipay`);
      expect(to.searchParams.get('redirect_uri')).toMatch(/\/api\/auth\/admin\/sso\/callback$/);
      return { agent, state: to.searchParams.get('state')! };
    }
    const identity = (email: string, authAgo = 60) => ({ email, name: 'Test Staff', auth_time: Math.floor(Date.now() / 1000) - authAgo, amr: ['otp'] });

    it('is offered on the sign-in page', async () => {
      const r = await request(h.http).get('/api/auth/admin/sso/config');
      expect(r.body).toMatchObject({ enabled: true, provider: 'CREDIT_DESK' });
    });

    it('signs a provisioned staff member in with full portal access', async () => {
      const { agent, state } = await start();
      const code = randomUUID();
      creditDesk.codes.set(code, identity(staffEmail('analyst')));
      const cb = await agent.get(`/api/auth/admin/sso/callback?code=${code}&state=${state}`);
      expect(cb.status).toBe(302);
      expect(cb.headers.location).not.toContain('sso_error');
      const me = await agent.get('/api/auth/admin/me');
      expect(me.status, JSON.stringify(me.body)).toBe(200);
      expect(me.body.user.email).toBe(staffEmail('analyst'));
      expect(me.body.mfa_verified).toBe(true);
      // The code is single-use at WasabiPay.
      const again = await agent.get(`/api/auth/admin/sso/callback?code=${code}&state=${state}`);
      expect(again.headers.location).toContain('sso_error=STATE');
    });

    it('refuses a forged state, unknown people, other email domains and stale WasabiPay sign-ins', async () => {
      const forged = await request(h.http).get(`/api/auth/admin/sso/callback?code=x&state=${randomUUID()}`);
      expect(forged.headers.location).toContain('sso_error=STATE');

      const cases: [ReturnType<typeof identity>, string][] = [
        [identity('nobody@wasabipay.ng'), 'NOT_PROVISIONED'],
        [identity('someone@gmail.com'), 'DOMAIN'],
        [identity(staffEmail('analyst'), 13 * 3600), 'DENIED'],
      ];
      for (const [id, expected] of cases) {
        const { agent, state } = await start();
        const code = randomUUID();
        creditDesk.codes.set(code, id);
        const cb = await agent.get(`/api/auth/admin/sso/callback?code=${code}&state=${state}`);
        expect(cb.headers.location, id.email).toContain(`sso_error=${expected}`);
        expect((await agent.get('/api/auth/admin/me')).status).toBe(401);
      }
      const { agent, state } = await start();
      const bad = await agent.get(`/api/auth/admin/sso/callback?code=unknown-code&state=${state}`);
      expect(bad.headers.location).toContain('sso_error=EXCHANGE');
    });
  });
});
