import { Link } from '@tanstack/react-router'
import { ChevronRight } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

export interface StripStat {
  label: string
  value: React.ReactNode
  /** A few words under the label (what the figure covers). */
  hint?: string
  /** Opens the page behind the figure (e.g. the pending queue). */
  to?: string
  /** 'attention' marks a queue with work in it; 'due'/'clear' colour money. */
  tone?: 'attention' | 'due' | 'clear'
}

const TONE: Record<NonNullable<StripStat['tone']>, string> = {
  attention: 'text-amber-600 dark:text-amber-400',
  due: 'text-red-600 dark:text-red-400',
  clear: 'text-emerald-600 dark:text-emerald-400',
}

/** Column count per breakpoint, by how many figures the strip holds. */
const COLS: Record<number, string> = {
  2: 'grid-cols-2',
  3: 'grid-cols-2 sm:grid-cols-3',
  4: 'grid-cols-2 lg:grid-cols-4',
  5: 'grid-cols-2 sm:grid-cols-3 xl:grid-cols-5',
  6: 'grid-cols-2 sm:grid-cols-3 xl:grid-cols-6',
}

/**
 * A row of secondary figures in ONE card, split by hairlines (2026-11-30) —
 * counts and totals that used to be a full card each, so the headline cards
 * above them stand out. Two per row on a phone. A figure with `to` is a link
 * to the page behind it.
 */
export function StatStrip({
  stats,
  loading = false,
  className,
}: {
  stats: Array<StripStat>
  loading?: boolean
  className?: string
}) {
  return (
    <Card className={cn('gap-0 overflow-hidden py-0', className)}>
      {/* Hairlines are each cell's right and bottom border; the negative
          margins push the outer ones under the card's clipped edge, and a
          short last row leaves plain card behind it, not a grey block. */}
      <div className={cn('-mr-px -mb-px grid', COLS[stats.length] ?? COLS[6])}>
        {stats.map((s) => {
          const body = (
            <>
              <span className="flex items-center gap-1 text-xs leading-snug text-muted-foreground">
                {s.label}
                {s.to && (
                  <ChevronRight className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
                )}
              </span>
              {s.hint && (
                <span className="mt-0.5 text-[11px] leading-snug text-muted-foreground/80">{s.hint}</span>
              )}
              <span
                className={cn(
                  'num mt-auto pt-2 text-xl font-semibold tracking-tight',
                  s.tone && TONE[s.tone],
                )}
              >
                {loading ? <Skeleton className="h-6 w-16" /> : s.value}
              </span>
            </>
          )
          const cell = 'flex min-h-20 flex-col border-r border-b px-4 py-3'
          return s.to ? (
            <Link
              key={s.label}
              to={s.to}
              className={cn(
                cell,
                'group text-foreground no-underline transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:relative focus-visible:z-10',
              )}
            >
              {body}
            </Link>
          ) : (
            <div key={s.label} className={cell}>
              {body}
            </div>
          )
        })}
      </div>
    </Card>
  )
}
