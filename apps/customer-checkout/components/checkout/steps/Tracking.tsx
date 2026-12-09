'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Badge, Button, Field, OtpInput, Textarea, cn, formatDate, formatDateTime, formatNaira } from '@wasabipay/ui';
import { errorCode, retryAfter, safeHref } from '@/lib/api';
import { docLabel, milestones, type Milestone } from '@/lib/journey';
import type { OtpSent } from '@/lib/types';
import { useAction, useCheckout } from '../context';
import { CheckIcon, ErrorNotice, MerchantLink, ResendButton, Row, StepCard, Why, useCountdown } from '../ui';

const TONE: Record<string, 'info' | 'brand' | 'success' | 'danger' | 'neutral'> = { progress: 'info', action: 'brand', success: 'success', negative: 'danger', neutral: 'neutral' };

export function TrackingStep() {
  const { view, summary } = useCheckout();
  const s = view.state;
  let action: ReactNode = null;
  if (s === 'ADDITIONAL_INFORMATION_REQUIRED') action = <InformationRequest question={view.information_request?.question ?? null} />;
  else if (s === 'DOCUMENTATION_PENDING') action = <DocumentSigning />;
  else if (s === 'MANDATE_PENDING') action = <RepaymentSetup />;
  else if (s === 'VENDOR_PAYMENT_CONFIRMED') action = <DisbursementAck />;
  else if (s === 'GOODS_DISPATCHED') action = <DeliveryConfirm />;

  const done = s === 'COMPLETED' || s === 'GOODS_DELIVERED';
  const notApproved = ['CREDIT_DESK_SUBMITTED', 'CREDIT_DESK_UNDER_REVIEW', 'ADDITIONAL_INFORMATION_REQUIRED'].includes(s);

  return (
    <div className="space-y-5">
      <StepCard
        eyebrow="Track your application"
        title={view.status.label}
        description={
          <>
            {view.status.description}
            {notApproved && s !== 'ADDITIONAL_INFORMATION_REQUIRED' && ' We will notify you as soon as there is a decision.'}
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={TONE[view.status.tone] ?? 'neutral'}>{view.status.label}</Badge>
          <span className="text-xs text-subtle">Updates automatically</span>
        </div>
        {s === 'EXCEPTION' && <Alert tone="info" title="We’re resolving an issue">{view.exception?.message ?? 'We are resolving an issue with your application. No action is needed from you — we will contact you if anything is needed.'}</Alert>}
        {s !== 'EXCEPTION' && view.exception?.message && <Alert tone="warning">{view.exception.message}</Alert>}
        {view.equity?.required && view.equity.status !== 'DUE_AFTER_APPROVAL' && <EquityPayment />}
        {action}
        {done && (
          <Alert tone="success" title="Enjoy your purchase">
            Your item has been delivered. Repayments of {view.offer ? formatNaira(view.offer.monthly_repayment) : 'the agreed amount'} are collected by direct debit according to your schedule.
          </Alert>
        )}
      </StepCard>

      <section className="rounded-lg border border-border bg-surface px-5 py-5 sm:px-7" aria-labelledby="progress-title">
        <h2 id="progress-title" className="mb-4 text-sm font-semibold text-fg">
          Progress
        </h2>
        <Milestones items={milestones(view)} />
      </section>

      {view.offer && <AgreedTerms />}
      {(view.documents ?? []).length > 0 && s !== 'DOCUMENTATION_PENDING' && <DocumentsList />}

      <div className="flex flex-col gap-3 sm:flex-row">
        <MerchantLink href={summary.return_url}>Back to {summary.partner.name}</MerchantLink>
      </div>
    </div>
  );
}

function Milestones({ items }: { items: Milestone[] }) {
  return (
    <ol className="space-y-0">
      {items.map((m, i) => (
        <li key={m.id} className="relative flex gap-3 pb-4 last:pb-0" aria-current={m.state === 'current' || m.state === 'attention' ? 'step' : undefined}>
          {i < items.length - 1 && <span className={cn('absolute left-[11px] top-6 h-[calc(100%-1.25rem)] w-px', m.state === 'done' ? 'bg-brand' : 'bg-border')} aria-hidden="true" />}
          <span
            className={cn(
              'relative z-10 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2',
              m.state === 'done' && 'border-brand bg-brand text-white dark:text-[#0c0c0d]',
              m.state === 'current' && 'border-brand bg-surface',
              m.state === 'attention' && 'border-brand bg-brand-soft',
              m.state === 'upcoming' && 'border-border bg-surface',
            )}
            aria-hidden="true"
          >
            {m.state === 'done' ? <CheckIcon className="h-3.5 w-3.5" /> : m.state !== 'upcoming' ? <span className="h-2 w-2 rounded-full bg-brand" /> : null}
          </span>
          <div className="min-w-0 pt-0.5">
            <p className={cn('text-sm font-medium', m.state === 'upcoming' ? 'text-subtle' : 'text-fg')}>
              {m.title}
              <span className="sr-only">{m.state === 'done' ? ' — complete' : m.state === 'upcoming' ? ' — upcoming' : m.state === 'attention' ? ' — action needed' : ' — in progress'}</span>
              {m.state === 'attention' && <span className="ml-2 rounded-sm bg-brand-soft px-1.5 py-0.5 text-2xs font-semibold text-brand-strong">Action needed</span>}
            </p>
            {m.state !== 'upcoming' && m.state !== 'done' && <p className="text-xs text-muted">{m.description}</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Equity is paid to the merchant, not WasabiPay. WasabiPay pays the vendor only after the merchant confirms receipt. */
function EquityPayment() {
  const { view, summary } = useCheckout();
  const eq = view.equity!;
  if (eq.status === 'CONFIRMED') {
    return (
      <Alert tone="success" title="Equity received">
        {summary.partner.name} confirmed your equity of {formatNaira(eq.amount)}{eq.payment_reference ? ` (receipt ${eq.payment_reference})` : ''}. WasabiPay finances the remaining {formatNaira(eq.financed_amount ?? 0)}.
      </Alert>
    );
  }
  return (
    <Alert tone="brand" title={`Pay your equity of ${formatNaira(eq.amount)} to ${summary.partner.name}`}>
      <p>Your financing is approved. Pay your agreed equity directly to {summary.partner.name}. Once they confirm it, WasabiPay pays the vendor the financed {formatNaira(eq.financed_amount ?? 0)}.</p>
      {eq.pay_url && (
        <div className="mt-3">
          <MerchantLink href={eq.pay_url} variant="primary" reason="equity">
            Pay {formatNaira(eq.amount)} equity at {summary.partner.name}
          </MerchantLink>
        </div>
      )}
    </Alert>
  );
}

function AgreedTerms() {
  const { view } = useCheckout();
  const o = view.offer!;
  return (
    <details className="group rounded-lg border border-border bg-surface">
      <summary className="flex min-h-[52px] cursor-pointer list-none items-center justify-between px-5 text-sm font-semibold text-fg sm:px-7 [&::-webkit-details-marker]:hidden">
        Your financing terms
        <span className="text-xs font-normal text-muted group-open:hidden">
          {formatNaira(o.monthly_repayment)} × {o.tenor_months}
        </span>
      </summary>
      <div className="border-t border-border px-5 pb-4 sm:px-7">
        <dl className="divide-y divide-border">
          <Row label="Item price" value={formatNaira(o.purchase_amount)} />
          {o.contribution > 0 && <Row label="Your equity (paid to the merchant)" value={formatNaira(o.contribution)} />}
          <Row label="Amount financed" value={formatNaira(o.financing_amount)} />
          <Row label={`Interest (${o.annual_interest_rate_percent}% p.a. × ${o.tenor_months} months)`} value={formatNaira(o.interest)} />
          <Row label="Total repayable" value={formatNaira(o.total_repayable)} strong />
          <Row label="Monthly repayment" value={`${formatNaira(o.monthly_repayment)} × ${o.tenor_months}`} />
          {o.schedule[0] && <Row label="First instalment due" value={formatDate(o.schedule[0].due_date)} />}
          <Row label="Repayment account" value={view.account ? <span className="font-mono">{view.account.account_number}</span> : '—'} />
        </dl>
      </div>
    </details>
  );
}

function DocLinks({ types }: { types?: string[] }) {
  const { view, base } = useCheckout();
  const docs = (view.documents ?? []).filter((d) => !types || types.includes(d.type));
  if (!docs.length) return null;
  return (
    <ul className="divide-y divide-border rounded-md border border-border">
      {docs.map((d) => (
        <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-fg">{docLabel(d.type)}</p>
            <p className="text-xs text-muted">
              Version {d.version} · {d.status === 'SIGNED' ? `Signed ${formatDateTime(d.signed_at)}` : 'Awaiting your signature'}
            </p>
          </div>
          <a href={`${base}/documents/${encodeURIComponent(d.id)}.pdf`} target="_blank" rel="noopener" className="inline-flex h-11 items-center rounded-md border border-border-strong px-4 text-sm font-medium text-fg hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
            Read<span className="sr-only"> {docLabel(d.type)}</span> (PDF)
          </a>
        </li>
      ))}
    </ul>
  );
}

function DocumentsList() {
  return (
    <section className="rounded-lg border border-border bg-surface px-5 py-5 sm:px-7" aria-labelledby="docs-title">
      <h2 id="docs-title" className="mb-3 text-sm font-semibold text-fg">
        Your documents
      </h2>
      <DocLinks />
    </section>
  );
}

/** Request a one-time code, then confirm an action with it. */
function OtpConfirm({ purpose, endpoint, cta, confirmLabel, onPreconditions }: { purpose: 'DOCUMENT_SIGNING' | 'DISBURSEMENT_ACK'; endpoint: string; cta: string; confirmLabel: string; onPreconditions?: (e: unknown) => boolean }) {
  const { api, base, notifyOtpSent } = useCheckout();
  const { busy, error, run } = useAction();
  const [sent, setSent] = useState<{ to: string | null } | null>(null);
  const [code, setCode] = useState('');
  const [cooldown, setCooldown] = useCountdown(0);
  const last = useRef('');

  const request = () =>
    run(
      'otp',
      async () => {
        const r = await api.post<OtpSent>(`${base}/documents/otp`, { purpose });
        setSent({ to: r.otp_sent_to });
        setCooldown(60);
        setCode('');
        notifyOtpSent();
      },
      {
        onError: (e) => {
          if (errorCode(e) === 'OTP_RESEND_COOLDOWN') {
            setCooldown(retryAfter(e) ?? 60);
            if (!sent) {
              setSent({ to: null });
              return true;
            }
          }
          return false;
        },
      },
    );

  const confirm = (value = code) => {
    if (!/^\d{6}$/.test(value)) return;
    void run('sign', () => api.post(`${base}/${endpoint}`, { code: value }), {
      onError: (e) => {
        if (errorCode(e) === 'OTP_INVALID') setCode('');
        return onPreconditions?.(e) ?? false;
      },
    });
  };

  useEffect(() => {
    if (code.length === 6 && code !== last.current && !busy) {
      last.current = code;
      confirm(code);
    }
  }, [code]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!sent)
    return (
      <div className="space-y-3">
        <ErrorNotice error={error} />
        <Button size="lg" block loading={busy === 'otp'} onClick={() => void request()}>
          {cta}
        </Button>
      </div>
    );
  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); confirm(); }}>
      <p className="text-sm text-muted" role="status" aria-live="polite">
        {sent.to ? <>Enter the code sent to <span className="font-medium text-fg">{sent.to}</span>.</> : 'Enter the code we recently sent to the phone linked to your BVN.'}
      </p>
      <OtpInput value={code} onChange={setCode} disabled={busy === 'sign'} label="6-digit signing code" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ResendButton cooldown={cooldown} busy={busy === 'otp'} onResend={() => void request()} />
        <Button type="submit" size="lg" loading={busy === 'sign'} disabled={code.length !== 6}>
          {confirmLabel}
        </Button>
      </div>
      <ErrorNotice error={error} />
    </form>
  );
}

function ActionBox({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-4 rounded-md border border-brand/50 bg-brand-soft/30 px-4 py-4">
      <p className="text-sm font-semibold text-fg">{title}</p>
      {children}
    </div>
  );
}

function InformationRequest({ question }: { question: string | null }) {
  const { api, base } = useCheckout();
  const { busy, error, run } = useAction();
  const [note, setNote] = useState('');
  const [sent, setSent] = useState(false);
  const tooShort = note.trim().length < 3;
  return (
    <ActionBox title="We need a little more information">
      {question ? (
        <div className="rounded-md border border-border bg-surface px-3 py-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted">WasabiPay asks</p>
          <p className="mt-1 text-sm text-fg">{question}</p>
        </div>
      ) : null}
      <p className="text-sm text-muted">{question ? 'Reply below' : 'Please share any details that help us finish checking your application'}. Don’t include passwords, PINs or full card numbers.</p>
      {sent && <Alert tone="success">Thank you — we’ve received your information.</Alert>}
      <Field label="Your response" hint="Up to 1,000 characters.">
        {({ id, describedBy }) => <Textarea id={id} aria-describedby={describedBy} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />}
      </Field>
      <ErrorNotice error={error} />
      <Button
        size="lg"
        block
        disabled={tooShort}
        loading={busy === 'info'}
        onClick={() =>
          void run('info', async () => {
            const v = await api.post(`${base}/information`, { note: note.trim() });
            setNote('');
            setSent(true);
            return v;
          })
        }
      >
        Send to WasabiPay
      </Button>
    </ActionBox>
  );
}

function DocumentSigning() {
  return (
    <ActionBox title="Review and sign your documents">
      <p className="text-sm text-muted">Your financing has been approved. Please read each document, then sign them together with a one-time code sent to the phone linked to your BVN.</p>
      <DocLinks types={['CREDIT_AGREEMENT', 'OFFER_LETTER']} />
      <OtpConfirm purpose="DOCUMENT_SIGNING" endpoint="documents/sign" cta="Send code to sign my credit agreement and offer letter" confirmLabel="Sign my documents" />
      <Why>Signing the credit agreement lets WasabiPay pay the store for you. Your repayments follow the schedule in the offer letter.</Why>
    </ActionBox>
  );
}

/** Repayments: the direct-debit mandate on the partner bank account, plus a backup debit card from any bank. */
function RepaymentSetup() {
  const { view } = useCheckout();
  const mandateDone = view.mandate?.status === 'ACTIVE';
  const card = view.repayment_card;
  const cardDone = !card?.required || card.status === 'ACTIVE';
  return (
    <div className="space-y-4">
      {mandateDone ? (
        <Alert tone="success" title="Direct debit authorised">
          Repayments will be collected from {view.account?.account_number ?? 'your partner bank account'}.
        </Alert>
      ) : (
        <MandateSetup />
      )}
      {cardDone ? (
        card?.status === 'ACTIVE' && (
          <Alert tone="success" title="Backup card added">
            {[card.card_type?.toUpperCase(), card.bank, card.last4 ? `•••• ${card.last4}` : null].filter(Boolean).join(' · ')}
          </Alert>
        )
      ) : (
        <BackupCardSetup />
      )}
    </div>
  );
}

function BackupCardSetup() {
  const { api, base, view } = useCheckout();
  const { busy, error, run } = useAction();
  const failed = view.repayment_card?.status === 'FAILED';
  const pending = view.repayment_card?.status === 'PENDING';
  return (
    <ActionBox title={failed ? 'That card couldn’t be added' : 'Add a backup debit card'}>
      <p className="text-sm text-muted">
        {failed
          ? 'Please try again, or use a different debit card. It can be from any bank.'
          : `If your partner bank account doesn’t have enough on a due date, we’ll charge this card instead. It can be a debit card from any bank. We charge ₦50 to check the card and refund it straight away.`}
      </p>
      <ErrorNotice error={error} />
      <Button
        size="lg"
        block
        loading={busy === 'card'}
        onClick={() =>
          void run('card', async () => {
            const r = await api.post<{ authorization_url: string }>(`${base}/repayment-card/start`);
            const url = safeHref(r.authorization_url);
            if (!url) throw new Error('The card link is not valid. Please try again.');
            window.location.assign(url);
            await new Promise((resolve) => setTimeout(resolve, 10_000));
          })
        }
      >
        {failed ? 'Try again: add my debit card' : 'Add my debit card (₦50 check, refunded)'}
      </Button>
      {pending && (
        <Button variant="ghost" block loading={busy === 'verify'} onClick={() => void run('verify', () => api.post(`${base}/repayment-card/verify`, {}))}>
          I’ve added it — check my card now
        </Button>
      )}
    </ActionBox>
  );
}

function MandateSetup() {
  const { api, base, view } = useCheckout();
  const { busy, error, run } = useAction();
  const failed = view.mandate?.status === 'FAILED';
  const awaiting = view.mandate?.status === 'AWAITING_AUTHORIZATION';
  return (
    <ActionBox title={failed ? 'Your repayment mandate wasn’t activated' : 'Authorise your repayment mandate'}>
      <p className="text-sm text-muted">
        {failed
          ? 'You can try again — you’ll be taken to Remita to authorise the direct debit.'
          : awaiting
            ? 'We’re waiting for your authorisation. If you closed the Remita page, continue below.'
            : `Repayments of ${view.offer ? formatNaira(view.offer.monthly_repayment) : 'your instalments'} will be collected monthly by direct debit${view.account ? ` from ${view.account.account_number}` : ''}. You’ll authorise this securely with Remita.`}
      </p>
      <ErrorNotice error={error} />
      <Button
        size="lg"
        block
        loading={busy === 'mandate'}
        onClick={() =>
          void run('mandate', async () => {
            const r = await api.post<{ authorization_url: string }>(`${base}/mandate/start`);
            const url = safeHref(r.authorization_url);
            if (!url) throw new Error('The mandate link is not valid. Please try again.');
            window.location.assign(url);
            await new Promise((resolve) => setTimeout(resolve, 10_000));
          })
        }
      >
        {`${failed ? 'Try again: authorise' : awaiting ? 'Continue: authorise' : 'Authorise'} ${view.offer ? formatNaira(view.offer.monthly_repayment) : 'your'} monthly direct debit with Remita`}
      </Button>
      {awaiting && (
        <Button variant="ghost" block loading={busy === 'verify'} onClick={() => void run('verify', () => api.post(`${base}/mandate/verify`))}>
          I’ve authorised it — check my mandate now
        </Button>
      )}
    </ActionBox>
  );
}

function DisbursementAck() {
  const { view } = useCheckout();
  const [notReady, setNotReady] = useState(false);
  const doc = (view.documents ?? []).find((d) => d.type === 'DISBURSEMENT_ACKNOWLEDGEMENT');
  if (!doc || doc.status === 'SIGNED' || notReady)
    return (
      <Alert tone="info" title={doc?.status === 'SIGNED' ? 'Disbursement confirmed' : 'WasabiPay has paid the vendor'}>
        {doc?.status === 'SIGNED'
          ? 'Thank you. We’re authorising the vendor to release your item.'
          : 'We’re confirming the vendor’s receipt. We’ll notify you when your disbursement acknowledgement is ready to sign.'}
      </Alert>
    );
  return (
    <ActionBox title="Confirm your disbursement">
      <p className="text-sm text-muted">WasabiPay has paid the vendor for your item. Please read the acknowledgement, then confirm it with a one-time code.</p>
      <DocLinks types={['DISBURSEMENT_ACKNOWLEDGEMENT']} />
      <OtpConfirm
        purpose="DISBURSEMENT_ACK"
        endpoint="disbursement-ack/sign"
        cta={`Send code to confirm the disbursement (${view.offer ? formatNaira(view.offer.total_repayable) : 'total repayable'})`}
        confirmLabel={`Confirm — total repayable ${view.offer ? formatNaira(view.offer.total_repayable) : 'the agreed price'}`}
        onPreconditions={(e) => {
          if (errorCode(e) === 'PRECONDITIONS_NOT_MET') {
            setNotReady(true);
            return true;
          }
          return false;
        }}
      />
    </ActionBox>
  );
}

function DeliveryConfirm() {
  const { api, base, view } = useCheckout();
  const { busy, error, run } = useAction();
  const shipped = [...(view.fulfilment ?? [])].reverse().find((f) => f.tracking_reference || f.carrier);
  return (
    <ActionBox title="Your item is on its way">
      {shipped ? (
        <dl className="divide-y divide-border rounded-md border border-border bg-surface px-4">
          {shipped.carrier && <Row label="Carrier" value={shipped.carrier} />}
          {shipped.tracking_reference && <Row label="Tracking reference" value={<span className="font-mono">{shipped.tracking_reference}</span>} />}
          <Row label="Dispatched" value={formatDateTime(shipped.at)} />
        </dl>
      ) : (
        <p className="text-sm text-muted">The vendor has dispatched your item.</p>
      )}
      <ErrorNotice error={error} />
      <Button size="lg" block loading={busy === 'deliver'} onClick={() => void run('deliver', () => api.post(`${base}/delivery/confirm`))}>
        Confirm I received it
      </Button>
      <p className="text-xs text-muted">Only confirm once the item is in your hands and in good condition.</p>
    </ActionBox>
  );
}

export function EndedStep() {
  const { view, summary } = useCheckout();
  const s = view.state;
  if (s === 'DECLINED')
    return (
      <StepCard eyebrow="WasabiPay" title="We can’t offer financing for this purchase" description="We are unable to offer financing for this purchase based on our current credit eligibility requirements.">
        <p className="text-sm leading-relaxed text-muted">
          Thank you for considering WasabiPay. You can return to {summary.partner.name} and choose another payment method to complete your order. This decision applies to this application only.
        </p>
        <MerchantLink href={summary.cancel_url} variant="primary" block reason="cancel">
          Choose another payment method
        </MerchantLink>
      </StepCard>
    );
  return (
    <StepCard
      eyebrow="WasabiPay"
      title={s === 'CANCELLED' ? 'Application cancelled' : 'This application has expired'}
      description={s === 'CANCELLED' ? 'Your financing application has been cancelled. Nothing further is needed from you.' : 'This application expired before it was completed. Please start again from the merchant.'}
    >
      <MerchantLink href={summary.cancel_url} variant="primary" block reason="cancel">
        Back to {summary.partner.name}
      </MerchantLink>
    </StepCard>
  );
}
