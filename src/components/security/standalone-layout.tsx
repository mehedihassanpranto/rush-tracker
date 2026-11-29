import type { ReactNode } from 'react'
import { AuthShell } from '@/components/brand/auth-shell'

/** Single-card layout for sign-in steps that sit outside the app areas
 * (two-factor code, mandatory setup, email confirmation) — the same shell as
 * the login page. */
export function StandaloneLayout({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return <AuthShell wide={wide}>{children}</AuthShell>
}
