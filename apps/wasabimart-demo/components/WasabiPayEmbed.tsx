'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/cn';

/**
 * WasabiMart's use of the WasabiPay embed SDK (/v1/wasabipay.js, served by WasabiPay's checkout).
 * The shopper never leaves WasabiMart: WasabiPay's checkout opens in a panel on this page and
 * closes back to it. WasabiMart then re-reads the status from WasabiPay on its server — a
 * closed panel or a "complete" event is never treated as proof of approval or payment.
 */
export const BNPL_LABEL = 'Buy Now Pay Later with WasabiPay';

type Sdk = { open: (o: { checkoutUrl: string; onClose?: (e: { reason: string }) => void; onEvent?: (e: { type: string }) => void }) => { close: () => void } };
const loaded = new Map<string, Promise<Sdk>>();

export function loadWasabiPaySdk(checkoutUrl: string): Promise<Sdk> {
  const origin = new URL(checkoutUrl).origin;
  const existing = loaded.get(origin);
  if (existing) return existing;
  const p = new Promise<Sdk>((resolve, reject) => {
    const w = window as unknown as { WasabiPayCheckout?: Sdk & { origin: string } };
    if (w.WasabiPayCheckout && w.WasabiPayCheckout.origin === origin) return resolve(w.WasabiPayCheckout);
    const s = document.createElement('script');
    s.src = `${origin}/v1/wasabipay.js`;
    s.async = true;
    s.onload = () => (w.WasabiPayCheckout ? resolve(w.WasabiPayCheckout) : reject(new Error('WasabiPay did not load')));
    s.onerror = () => {
      loaded.delete(origin);
      reject(new Error('WasabiPay could not be loaded. Check your connection and try again.'));
    };
    document.head.appendChild(s);
  });
  loaded.set(origin, p);
  return p;
}

/** Opens the embedded checkout and refreshes this (server-rendered) page when it closes. */
export function useWasabiPayCheckout() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const open = useCallback(
    async (checkoutUrl: string, afterClose?: (reason: string) => void) => {
      setError(null);
      setOpening(true);
      try {
        const sdk = await loadWasabiPaySdk(checkoutUrl);
        sdk.open({
          checkoutUrl,
          onClose: ({ reason }) => {
            router.refresh();
            afterClose?.(reason);
          },
        });
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setOpening(false);
      }
    },
    [router],
  );
  return { open, error, opening };
}

/** The standard call to action on a payment screen. */
export function BnplButton({ onClick, loading, className, label = BNPL_LABEL, type = 'button' }: { onClick?: () => void; loading?: boolean; className?: string; label?: string; type?: 'button' | 'submit' }) {
  return (
    <button type={type} onClick={onClick} disabled={loading} aria-busy={loading || undefined} className={cn('inline-flex min-h-[48px] w-full items-center justify-center gap-2.5 rounded-lg bg-[#0c0c0d] px-5 text-[15px] font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3a7d1e] focus-visible:ring-offset-2 disabled:opacity-70', className)}>
      <span aria-hidden="true" className="grid h-[22px] w-[22px] place-items-center rounded-md bg-[#3a7d1e] text-[13px] font-extrabold text-[#0c0c0d]">
        A
      </span>
      {loading ? 'Opening secure checkout…' : label}
    </button>
  );
}

/** Order page: open (or continue) the embedded checkout; auto-opens right after the order is placed. */
export function OpenWasabiPayCheckout({ checkoutUrl, label, autoOpen, variant = 'primary' }: { checkoutUrl: string; label: string; autoOpen?: boolean; variant?: 'primary' | 'secondary' }) {
  const { open, error, opening } = useWasabiPayCheckout();
  const router = useRouter();
  const done = useRef(false);
  useEffect(() => {
    if (!autoOpen || done.current) return;
    done.current = true;
    void open(checkoutUrl, () => {
      // Drop ?pay=wasabipay so a page refresh does not reopen the panel.
      router.replace(window.location.pathname + '?from=wasabipay');
    });
  }, [autoOpen, checkoutUrl, open, router]);
  return (
    <div className="mt-4">
      {variant === 'primary' ? (
        <BnplButton onClick={() => void open(checkoutUrl)} loading={opening} label={label} className="sm:w-auto" />
      ) : (
        <button type="button" onClick={() => void open(checkoutUrl)} className="btn-outline h-11 text-sm">
          {label}
        </button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
