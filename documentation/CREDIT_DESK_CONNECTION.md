# Connecting WasabiPay to the real Credit Desk

The Credit Desk is the credit workflow application that approves, books and funds WasabiPay applications (today a single funder; multiple funding sources to be added). It has its
own repository, database and @wasabipay.ng email-OTP sign-in. WasabiPay stays a separate
application. The two talk over a small signed HTTP contract (D-034). The Credit Desk side is documented in
the Credit Desk repository.

## What the connection does

| Direction | What | When |
|---|---|---|
| WasabiPay → Credit Desk | Submit an application (checks, affordability, offer, schedule, consents) | Customer accepts the offer |
| WasabiPay → Credit Desk | Look up a submission by idempotency key | After a timeout, before any retry |
| Credit Desk → WasabiPay | Signed decision callbacks: `UNDER_REVIEW`, `INFO_REQUESTED`, `INFO_PROVIDED`, `APPROVED`, `REJECTED` | Credit staff act in the Credit Desk |
| WasabiPay → Credit Desk | Report `READY_FOR_BOOKING` | Customer has signed, activated the direct debit and linked a backup card |
| Credit Desk → WasabiPay | Signed callbacks `BOOKED` (`booking_reference`) and `VENDOR_PAID` (`payment_reference`, `amount_kobo`) | The Credit Desk's CAD books, then pays the vendor (maker-checker) (D-038) |
| WasabiPay → Credit Desk | Execution reports: customer reply, release, delivery, refunds | As each step happens |

When connected, WasabiPay's own "Request booking" and "Initiate vendor payment" actions are switched off.
`BOOKED` moves the application to *Financing booked*. `VENDOR_PAID` records the payment as confirmed by an
authoritative source and runs the goods-release gate. A `VENDOR_PAID` amount that is not the financed amount
is refused (HTTP 422), raised as a critical exception, and nothing is released.
| Browser → Credit Desk → WasabiPay | Staff sign-in to the admin portal with a Credit Desk account | "Sign in with Credit Desk (@wasabipay.ng)" |

## Settings

| WasabiPay | Credit Desk | Notes |
|---|---|---|
| `CREDIT_DESK_MODE=connected` | `WASABIPAY_ENABLED=true` | `simulator` keeps the built-in sandbox workflow. |
| `CREDIT_DESK_BASE_URL` | — | Credit Desk's URL; https in production. |
| `CREDIT_DESK_INTEGRATION_SECRET` | `WASABIPAY_SECRET` | The same value, at least 32 characters, from the secrets manager. |
| — | `WASABIPAY_CALLBACK_URL` | `https://<api host>/api/callbacks/credit-desk` |
| `CREDIT_DESK_SSO_ENABLED=true` | `WASABIPAY_SSO_REDIRECT_URIS` | `https://<admin portal>/api/auth/admin/sso/callback` |
| `STAFF_EMAIL_DOMAINS` | `STAFF_EMAIL_DOMAIN` | `wasabipay.ng` in production (example domains are refused). |

WasabiPay refuses to start in these cases:

* `CREDIT_DESK_MODE=connected` or `CREDIT_DESK_SSO_ENABLED=true` is set without both the URL and the secret.
* In production, `CREDIT_DESK_BASE_URL` is not https.
* In production, `STAFF_EMAIL_DOMAINS` includes an example domain.

## Signing (contract v1)

```
X-PWA-Signature  = "v1=" + hex(HMAC-SHA256(secret, `${t}.${METHOD}.${path}.${body}`))   (to Credit Desk)
X-WasabiPay-Signature = "v1=" + hex(HMAC-SHA256(secret, `${t}.POST./api/callbacks/credit-desk.${body}`)) (to us)
```

* `t` is Unix seconds, sent as `X-PWA-Timestamp` or `X-WasabiPay-Timestamp`. Anything more than 300 seconds
  out is refused.
* In connected mode the simulator's signature (`INTERNAL_CALLBACK_SECRET`) is not accepted on
  `/api/callbacks/credit-desk`.

## Failure handling

* **Submission timeout:** the outcome is unknown. WasabiPay asks Credit Desk by idempotency key before
  any retry, so an application is never submitted twice. The customer sees "submitted" only after Credit Desk
  acknowledges.
* **Callbacks:**
  * Credit Desk retries with backoff and delivers each case's callbacks in order.
  * WasabiPay de-duplicates by `event_id` and ignores stale sequences.
  * After 10 failed attempts Credit Desk notifies its Super Admins, who can send the update again from the case.
* **Execution reports:** WasabiPay's outbox retries in order. Credit Desk de-duplicates by `eventId`.
* **Credit Desk unavailable:** applications wait in `CREDIT_DESK_SUBMISSION_PENDING` and are retried by the worker.
  Nothing is approved without Credit Desk.

## Staff sign-in

1. `GET /api/auth/admin/sso/start` sets a short-lived state cookie and redirects to
   `{Credit Desk}/sso/wasabipay?redirect_uri&state`.
2. Credit Desk signs the person in if needed (email OTP), checks the redirect against its allowlist, and returns
   a single-use 60-second `code`.
3. `GET /api/auth/admin/sso/callback` checks the state, then exchanges the code server-to-server
   (signed). It admits the person only if all of these hold:
   * the email is in `STAFF_EMAIL_DOMAINS`;
   * the Credit Desk sign-in is less than 12 hours old;
   * a matching **active staff user already exists here**.
4. The session is issued as MFA-verified (Credit Desk's email OTP was the second factor). It is audited as
   `auth.login` with method `CREDIT_DESK_SSO`.
5. A refusal returns to `/login?sso_error=…`:

| Code | Meaning |
|---|---|
| `STATE` | The state check failed. |
| `EXCHANGE` | Credit Desk refused the code. |
| `UNAVAILABLE` | Credit Desk could not be reached. |
| `DOMAIN` | The email is outside the staff domains. |
| `NOT_PROVISIONED` | No staff user here has that email. |
| `DENIED` | The account is inactive or the Credit Desk sign-in is too old. |

Roles stay here. Credit Desk never grants permissions in WasabiPay. New staff are still invited by a Super
Admin under maker-checker.

## Bringing it up locally

1. Start Credit Desk on `http://localhost:3000` with these settings:
   * `WASABIPAY_ENABLED=true`
   * `WASABIPAY_SECRET=<s>`
   * `WASABIPAY_CALLBACK_URL=http://localhost:4000/api/callbacks/credit-desk`
   * `WASABIPAY_SSO_REDIRECT_URIS=http://localhost:3003/api/auth/admin/sso/callback` (the admin
     portal's URL)
   * Run Credit Desk's worker too.
2. Start WasabiPay with these settings:
   * `CREDIT_DESK_MODE=connected`
   * `CREDIT_DESK_BASE_URL=http://localhost:3000`
   * `CREDIT_DESK_INTEGRATION_SECRET=<s>`
   * `CREDIT_DESK_SSO_ENABLED=true`
3. Give the Credit Desk staff member a matching staff user in WasabiPay (same email).

Tests: `apps/api/test/credit-desk-connected.test.ts` here (against a stand-in that checks the signatures),
`tests/wasabipay.test.ts` in Credit Desk.
