import type { ReactNode } from 'react'
import { BarChart3, Gauge, ReceiptText } from 'lucide-react'
import { Logo } from '@/components/brand/logo'
import { cn } from '@/lib/utils'

const POINTS = [
  { icon: Gauge, text: 'Ad account limits and requests, approved in one place' },
  { icon: BarChart3, text: 'Live Meta spend, balances and Meta Due' },
  { icon: ReceiptText, text: 'Client dues and payments on one ledger' },
]

/**
 * Every page outside the app areas — sign in, forgot/reset password, the
 * two-factor steps, email confirmation (2026-11-30). From lg up a dark brand
 * panel sits beside the form; on a phone it's the logo above the card.
 */
export function AuthShell({
  children,
  subtitle,
  wide = false,
}: {
  children: ReactNode
  subtitle?: string
  /** Room for a QR code (two-factor setup). */
  wide?: boolean
}) {
  return (
    <div className="grid min-h-svh bg-muted/40 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <aside className="relative hidden overflow-hidden bg-sidebar p-10 text-sidebar-foreground lg:flex lg:flex-col">
        {/* A soft blue glow — decoration only. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-32 -left-32 size-[28rem] rounded-full bg-[radial-gradient(closest-side,rgba(47,111,237,0.35),transparent)]"
        />
        <Logo tone="light" className="relative" />
        <div className="relative mt-auto max-w-sm">
          <h2 className="text-2xl leading-snug font-semibold text-white">
            Every ad account, limit and payment — on one ledger.
          </h2>
          <ul className="mt-8 space-y-4">
            {POINTS.map(({ icon: Icon, text }) => (
              <li key={text} className="flex items-start gap-3 text-sm text-sidebar-foreground/80">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-white/10">
                  <Icon className="size-4 text-white" />
                </span>
                <span className="pt-1.5">{text}</span>
              </li>
            ))}
          </ul>
        </div>
        <p className="relative mt-10 text-xs text-sidebar-foreground/50">
          Ad account limit, billing &amp; payment management
        </p>
      </aside>

      <main className="flex flex-col items-center justify-center px-4 py-10">
        <h1 className="sr-only">Rush Tracker</h1>
        <div className="mb-8 flex flex-col items-center text-center lg:hidden">
          <Logo />
          {subtitle && <p className="mt-2 text-sm text-muted-foreground">{subtitle}</p>}
        </div>
        <div className={cn('w-full', wide ? 'max-w-lg' : 'max-w-sm')}>{children}</div>
      </main>
    </div>
  )
}
