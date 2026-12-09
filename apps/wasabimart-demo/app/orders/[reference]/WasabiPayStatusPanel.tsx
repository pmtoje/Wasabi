import { Alert, Timeline, formatDateTime, formatNaira } from '@wasabipay/ui';
import { cn } from '@/lib/cn';
import { syncOrderFromWasabiPay, type OrderRow } from '@/lib/orders';
import { WASABIPAY_OPEN, MILESTONES, PAYMENT_METHOD_LABEL, SHOPPER_ACTION, TERMINAL_NEGATIVE, milestoneIndex, statusCopy } from '@/lib/statuses';
import { WasabiPayMark } from '@/components/brand';
import { AutoRefresh, PayAnotherWay, PayEquity, RefreshButton, RetryWasabiPay } from './OrderActions';
import { BNPL_LABEL, OpenWasabiPayCheckout } from '@/components/WasabiPayEmbed';

const toneBox: Record<string, string> = {
  brand: 'border-brand/40 bg-brand-soft/40',
  success: 'border-success/30 bg-success-soft/50',
  danger: 'border-danger/30 bg-danger-soft/50',
  warning: 'border-warning/30 bg-warning-soft/50',
  info: 'border-info/30 bg-info-soft/40',
  neutral: 'border-border bg-surface-2/50',
};

export async function WasabiPayStatusPanel({ order: initial, fromWasabiPay, autoOpen = false }: { order: OrderRow; fromWasabiPay: boolean; autoOpen?: boolean }) {
  const { order, remote, error } = await syncOrderFromWasabiPay(initial);
  const status = order.wasabipay_status;
  const copy = statusCopy(status);
  const paidElsewhere = order.payment_method !== 'wasabipay';
  const terminal = status ? TERMINAL_NEGATIVE.includes(status) : false;
  const idx = milestoneIndex(status);
  const timeline = remote?.application?.timeline ?? [];
  const fulfilment = remote?.application?.fulfilment ?? [];
  const equity = remote?.application?.equity;
  const pollable = !paidElsewhere && !!status && (WASABIPAY_OPEN.includes(status) || status === 'READY_FOR_RELEASE' || status === 'DISPATCHED');

  return (
    <section className="rounded-lg border border-border bg-surface" aria-labelledby="wasabipay-h">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex items-center gap-3">
          <WasabiPayMark size="sm" />
          <span className="text-xs text-muted">Financing by WasabiPay</span>
        </div>
        <RefreshButton />
      </div>

      <div className="space-y-6 p-5">
        {fromWasabiPay && !error && (
          <p className="text-sm text-muted" role="status">
            We confirmed this status directly with WasabiPay — closing the WasabiPay panel is never treated as proof of approval or payment.
          </p>
        )}
        {error && (
          <Alert tone="warning" title="We couldn’t reach WasabiPay just now">
            Showing the last status we received{order.wasabipay_last_synced_at ? ` (${formatDateTime(order.wasabipay_last_synced_at)})` : ''}. Try refreshing in a moment.
          </Alert>
        )}

        <div className={cn('rounded-lg border p-5', toneBox[paidElsewhere ? 'success' : copy.tone])} aria-live="polite">
          <h2 id="wasabipay-h" className="text-xl font-semibold tracking-tight text-fg">
            {paidElsewhere ? `Paid by ${PAYMENT_METHOD_LABEL[order.payment_method]}` : copy.label}
          </h2>
          <p className="mt-1.5 text-sm leading-relaxed text-muted">
            {paidElsewhere ? 'WasabiPay financing didn’t complete for this order, so you paid another way. Your order is confirmed.' : copy.shopper}
          </p>
          {order.cancel_reason && <p className="mt-2 text-sm text-fg">WasabiMart cancelled this order: {order.cancel_reason}. Nothing further is needed from you.</p>}
          {!paidElsewhere && order.wasabipay_checkout_url && status && SHOPPER_ACTION.includes(status) && (
            <OpenWasabiPayCheckout checkoutUrl={order.wasabipay_checkout_url} autoOpen={autoOpen} label={status === 'CUSTOMER_ACTION_REQUIRED' && !remote?.application?.timeline?.length ? `${BNPL_LABEL} — ${formatNaira(remote?.application?.purchase_amount ?? 0)}` : 'Continue my Buy Now Pay Later application'} />
          )}
          {!paidElsewhere && order.wasabipay_checkout_url && status && !TERMINAL_NEGATIVE.includes(status) && !SHOPPER_ACTION.includes(status) && (
            <OpenWasabiPayCheckout checkoutUrl={order.wasabipay_checkout_url} autoOpen={autoOpen} variant="secondary" label="View my application" />
          )}
          {!paidElsewhere && !status && order.status === 'FINANCING_FAILED' && (
            <p className="mt-2 text-sm text-warning">WasabiPay couldn’t be started for this order.</p>
          )}
        </div>

        {!paidElsewhere && !terminal && equity?.required && (
          <div className={cn('rounded-lg border p-5', toneBox[equity.status === 'CONFIRMED' ? 'success' : equity.payable ? 'brand' : 'neutral'])}>
            <h3 className="text-base font-semibold text-fg">Your equity: {formatNaira(equity.amount)}</h3>
            <dl className="mt-2 grid grid-cols-1 gap-1 text-sm sm:grid-cols-3">
              <div><dt className="text-subtle">Item price</dt><dd className="font-medium tabular-nums text-fg">{formatNaira(remote!.application!.purchase_amount)}</dd></div>
              <div><dt className="text-subtle">Your equity to WasabiMart</dt><dd className="font-medium tabular-nums text-fg">{formatNaira(equity.amount)}</dd></div>
              <div><dt className="text-subtle">Financed by WasabiPay</dt><dd className="font-medium tabular-nums text-fg">{formatNaira(remote!.application!.financed_amount)}</dd></div>
            </dl>
            {equity.status === 'CONFIRMED' ? (
              <p className="mt-2 text-sm text-muted">Received{equity.payment_reference ? ` · ${equity.payment_reference}` : ''}{equity.confirmed_at ? ` · ${formatDateTime(equity.confirmed_at)}` : ''}. WasabiPay will now pay the vendor the financed amount.</p>
            ) : equity.payable ? (
              <>
                <p className="mt-2 text-sm text-muted">Your financing is approved. Pay your equity to WasabiMart so WasabiPay can pay the vendor the remaining amount.</p>
                <PayEquity reference={order.reference} amountLabel={formatNaira(equity.amount)} />
              </>
            ) : (
              <p className="mt-2 text-sm text-muted">You’ll pay this to WasabiMart once WasabiPay approves your financing. Nothing is due yet.</p>
            )}
          </div>
        )}

        {!paidElsewhere && !order.cancel_reason && (terminal || (!status && order.status === 'FINANCING_FAILED')) && (
          <div className="space-y-4">
            <PayAnotherWay reference={order.reference} />
            {(status === 'EXPIRED' || status === 'CANCELLED' || !status) && <RetryWasabiPay reference={order.reference} />}
          </div>
        )}

        {!paidElsewhere && !terminal && status && (
          <div>
            <h3 className="text-sm font-semibold text-fg">Progress</h3>
            <ol className="mt-3 grid grid-cols-4 gap-x-2 gap-y-4 sm:grid-cols-8" aria-label="Financing progress">
              {MILESTONES.map((m, i) => {
                const state = i < idx ? 'done' : i === idx ? 'current' : 'todo';
                return (
                  <li key={m.key} className="min-w-0" aria-current={state === 'current' ? 'step' : undefined}>
                    <span className={cn('block h-1.5 rounded-full', state === 'todo' ? 'bg-border' : status === 'ON_HOLD' ? 'bg-warning' : 'bg-mall')} />
                    <span className={cn('mt-1.5 block text-2xs leading-tight sm:text-xs', state === 'todo' ? 'text-subtle' : 'font-medium text-fg')}>
                      <span className="sr-only">{state === 'done' ? 'Done: ' : state === 'current' ? 'Current: ' : 'Upcoming: '}</span>
                      {m.label}
                    </span>
                  </li>
                );
              })}
            </ol>
          </div>
        )}

        {timeline.length > 0 && (
          <div>
            <h3 className="text-sm font-semibold text-fg">History from WasabiPay</h3>
            <div className="mt-3 pl-2">
              <Timeline
                items={[...timeline].reverse().map((t) => {
                  const c = statusCopy(t.status);
                  const f = t.status === 'DISPATCHED' ? fulfilment.find((x) => x.status === 'DISPATCHED' || x.status === 'COLLECTED') : null;
                  return {
                    title: c.label,
                    meta: formatDateTime(t.at),
                    description: f?.tracking_reference ? `Tracking reference ${f.tracking_reference}` : undefined,
                    tone: c.tone === 'danger' ? 'danger' : c.tone === 'warning' ? 'warning' : c.tone === 'success' ? 'success' : undefined,
                  };
                })}
              />
            </div>
          </div>
        )}

        <dl className="grid grid-cols-1 gap-3 border-t border-border pt-4 text-xs sm:grid-cols-2">
          <div>
            <dt className="text-subtle">Application reference</dt>
            <dd className="mt-0.5 font-mono text-fg">{order.wasabipay_application_reference ?? '—'}</dd>
          </div>
          <div>
            <dt className="text-subtle">Last confirmed with WasabiPay</dt>
            <dd className="mt-0.5 text-fg">{order.wasabipay_last_synced_at ? formatDateTime(order.wasabipay_last_synced_at) : '—'}</dd>
          </div>
        </dl>
      </div>
      {pollable && <AutoRefresh intervalMs={fromWasabiPay ? 4000 : 10000} />}
    </section>
  );
}
