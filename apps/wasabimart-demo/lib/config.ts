import 'server-only';

/** Server-side configuration. The WasabiPay secret key and webhook secret never leave the server. */
export const config = {
  wasabipayApiUrl: (process.env.WASABIPAY_API_URL ?? 'http://localhost:4000').replace(/\/$/, ''),
  wasabipaySecretKey: process.env.WASABIPAY_SECRET_KEY ?? '',
  wasabipayWebhookSecret: process.env.WASABIPAY_WEBHOOK_SECRET ?? '',
  wasabimartUrl: (process.env.WASABIMART_URL ?? 'http://localhost:3005').replace(/\/$/, ''),
  databaseUrl: process.env.WASABIMART_DATABASE_URL ?? 'postgresql://wasabipay:wasabipay_local_dev@localhost:5432/wasabipaymart',
  /**
   * Set to `wasabimart` when the demo store shares the WasabiPay Supabase project.
   * The schema must exist and be writable by the database role; the app refuses to
   * create its tables in `public` when this is set.
   */
  dbSchema: (process.env.WASABIMART_DB_SCHEMA ?? '').trim(),
  /** Demo back-office password (sandbox only). Override with WASABIMART_VENDOR_PASSWORD. */
  vendorPassword: process.env.WASABIMART_VENDOR_PASSWORD ?? 'Vendor-Demo-2026!',
  webhookToleranceSeconds: 300,
  secureCookies: (process.env.WASABIMART_URL ?? '').startsWith('https://'),
};
