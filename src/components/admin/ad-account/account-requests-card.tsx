import { useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { ChevronDown } from 'lucide-react'
import { toast } from 'sonner'

import {
  cancelAccountRequestFn,
  listMyAccountRequestsFn,
} from '@/server/ad-accounts/account-request.fns'
import { StatusBadge } from '@/components/shared/status-badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { cn } from '@/lib/utils'

function fmtDate(value: string): string {
  return new Date(value).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

/** This browser's last open/closed choice — a convenience, so it may be lost. */
const OPEN_KEY = 'rt.agency.accountRequests.open'

function readOpenChoice(): boolean | null {
  try {
    const v = window.localStorage.getItem(OPEN_KEY)
    return v === '1' ? true : v === '0' ? false : null
  } catch {
    return null
  }
}

function saveOpenChoice(open: boolean) {
  try {
    window.localStorage.setItem(OPEN_KEY, open ? '1' : '0')
  } catch {
    // Private window or blocked storage — the toggle still works this visit.
  }
}

/**
 * This agency's own "Request Ad Account" submissions, so it can track them
 * without a separate screen (spec §4.4 step 4). Renders nothing until there
 * is at least one — an empty card on every visit to the accounts list would
 * be noise for an agency that has never asked.
 *
 * Collapsible, one line per request (owner, 2026-12-01): the list grew to
 * fill the screen above the accounts table. It starts open only while a
 * request is still pending; the header always says how many are, and the
 * browser remembers the last open/closed choice.
 */
export function AccountRequestsCard({ canManage }: { canManage: boolean }) {
  const queryClient = useQueryClient()
  const listRequests = useServerFn(listMyAccountRequestsFn)
  const cancelRequest = useServerFn(cancelAccountRequestFn)

  const { data: requests } = useQuery({
    queryKey: ['my-account-requests'],
    queryFn: () => listRequests(),
  })

  const cancel = useMutation({
    mutationFn: (id: string) => cancelRequest({ data: { id } }),
    onSuccess: () => {
      toast.success('Request withdrawn')
      void queryClient.invalidateQueries({ queryKey: ['my-account-requests'] })
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })

  const pending = (requests ?? []).filter((r) => r.status === 'PENDING')
  const [choice, setChoice] = useState<boolean | null>(null)
  useEffect(() => setChoice(readOpenChoice()), [])
  const open = choice ?? pending.length > 0

  if (!requests || requests.length === 0) return null

  // Everything still open first, then the most recent resolved ones.
  const visible = [...pending, ...requests.filter((r) => r.status !== 'PENDING').slice(0, 5)]
  const latest = requests[0]

  function toggle() {
    setChoice(!open)
    saveOpenChoice(!open)
  }

  return (
    <Card className="mb-6 gap-0 py-0">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-controls="account-requests-list"
        className="flex w-full items-center gap-3 px-5 py-3.5 text-left"
      >
        <span className="text-base font-semibold">Ad account requests</span>
        {pending.length > 0 ? (
          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-950 dark:text-amber-300">
            {pending.length} pending
          </span>
        ) : (
          !open && (
            <span className="hidden min-w-0 truncate text-sm text-muted-foreground sm:inline">
              Latest: <span className="font-mono text-xs">{latest.request_number}</span>{' '}
              {latest.status.toLowerCase()} {fmtDate(latest.created_at)}
            </span>
          )
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1 text-sm text-muted-foreground">
          {open ? 'Hide' : 'Show'}
          <ChevronDown className={cn('size-4 transition-transform', open && 'rotate-180')} />
        </span>
      </button>

      {open && (
        <ul id="account-requests-list" className="divide-y border-t">
          {visible.map((r) => (
            <li
              key={r.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-sm"
            >
              <span className="font-mono text-xs">{r.request_number}</span>
              <StatusBadge status={r.status} />
              <span className="text-xs text-muted-foreground">{fmtDate(r.created_at)}</span>
              {r.notes && (
                <span
                  className="min-w-0 basis-full truncate text-muted-foreground sm:max-w-xs sm:basis-auto"
                  title={r.notes}
                >
                  {r.notes}
                </span>
              )}
              <span className="flex min-w-0 items-center gap-3 sm:ml-auto">
                {r.status === 'FULFILLED' && r.fulfilled_ad_account && (
                  <span className="min-w-0 truncate">
                    <span className="text-muted-foreground">Assigned </span>
                    <Link
                      to="/agency/ad-accounts/$accountId"
                      params={{ accountId: r.fulfilled_ad_account.id }}
                      className="text-primary underline-offset-4 hover:underline"
                    >
                      {r.fulfilled_ad_account.account_code} — {r.fulfilled_ad_account.name}
                    </Link>
                  </span>
                )}
                {r.status === 'REJECTED' && r.decision_reason && (
                  <span className="min-w-0 truncate text-destructive" title={r.decision_reason}>
                    Declined: {r.decision_reason}
                  </span>
                )}
                {r.status === 'PENDING' && canManage && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7"
                    disabled={cancel.isPending}
                    onClick={() => cancel.mutate(r.id)}
                  >
                    Withdraw
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
