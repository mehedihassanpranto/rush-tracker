import { cn } from '@/lib/utils'

/**
 * The Rush Tracker mark (2026-11-30): a blue rounded square with two forward
 * chevrons — "rush". Drawn inline so it needs no asset and stays crisp at
 * any size; the same shape is the browser-tab icon (FAVICON_HREF).
 */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={cn('size-7 shrink-0', className)}>
      <rect width="32" height="32" rx="8" fill="var(--brand-accent, #2f6fed)" />
      <path
        d="M9 9.5 15.5 16 9 22.5M16.5 9.5 23 16l-6.5 6.5"
        fill="none"
        stroke="#fff"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** Mark + name. `tone="light"` for the dark top bar and brand panel. */
export function Logo({
  className,
  tone = 'default',
}: {
  className?: string
  tone?: 'default' | 'light'
}) {
  return (
    <span className={cn('inline-flex items-center gap-2', className)}>
      <LogoMark />
      <span
        className={cn(
          'text-[15px] font-semibold tracking-tight',
          tone === 'light' ? 'text-white' : 'text-foreground',
        )}
      >
        Rush Tracker
      </span>
    </span>
  )
}

/** The mark as an SVG data URI for <link rel="icon"> — no file to serve. */
export const FAVICON_HREF =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#2f6fed"/><path d="M9 9.5 15.5 16 9 22.5M16.5 9.5 23 16l-6.5 6.5" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  )
