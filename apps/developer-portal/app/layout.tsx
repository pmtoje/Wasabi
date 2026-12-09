import type { Metadata, Viewport } from 'next';
import { themeInitScript } from '@wasabipay/ui';
import { DocsShell } from '@/components/docs-shell';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'WasabiPay — Developers', template: '%s · WasabiPay Developers' },
  description: 'WasabiPay — embedded Buy Now Pay Later at checkout (sandbox build).',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#0C0C0D' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-NG" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body>
        <DocsShell>{children}</DocsShell>
      </body>
    </html>
  );
}
