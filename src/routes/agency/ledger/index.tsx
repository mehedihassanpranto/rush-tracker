import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { BookText } from 'lucide-react'

import { listLedgerFn } from '@/server/ledger/ledger.fns'
import { agencyConsumptionModeFn } from '@/server/finance/consumption.fns'
import { listClientsFn } from '@/server/clients/client.fns'
import { listAdAccountsFn } from '@/server/ad-accounts/ad-account.fns'
import { hasPermission } from '@/lib/auth/types'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import { TransactionHistory } from '@/components/shared/transaction-history'
import { formatBdt, formatUsd } from '@/lib/money/money'
import { PageHeader } from '@/components/shared/page-header'
import { StatusBadge } from '@/components/shared/status-badge'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'

export const Route = createFileRoute('/agency/ledger/')({
  component: LedgerPage,
})

function fmtDate(value: string): string {
  return new Date(value).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

function LedgerPage() {
  const { user } = Route.useRouteContext()
  const listLedger = useServerFn(listLedgerFn)
  const getMode = useServerFn(agencyConsumptionModeFn)
  const listClients = useServerFn(listClientsFn)
  const listAccounts = useServerFn(listAdAccountsFn)
  // Consumption billing (000077): after the switch-over the ledger is the
  // filterable transaction history (credit, spend, payments, advance).
  const { data: mode } = useQuery({
    queryKey: ['consumption', 'mode'],
    queryFn: () => getMode(),
  })
  const live = mode?.live === true
  const { data: entries, isLoading: ledgerLoading } = useQuery({
    queryKey: ['ledger'],
    queryFn: () => listLedger(),
    enabled: mode !== undefined && !live,
  })
  // Filter options — best-effort: a role without these pages just gets
  // fewer filters.
  const { data: clients } = useQuery({
    queryKey: ['clients'],
    queryFn: () => listClients(),
    enabled: live && hasPermission(user, PERMISSIONS.CLIENTS_VIEW),
    retry: false,
    throwOnError: false,
  })
  const { data: accounts } = useQuery({
    queryKey: ['ad-accounts'],
    queryFn: () => listAccounts(),
    enabled: live && hasPermission(user, PERMISSIONS.AD_ACCOUNTS_VIEW),
    retry: false,
    throwOnError: false,
  })

  const isLoading = ledgerLoading || mode === undefined

  if (live) {
    return (
      <div>
        <PageHeader
          title="Ledger"
          description="Every credit, spend, payment and advance movement across clients (newest first)."
        />
        <TransactionHistory
          mode={{ kind: 'agency', showClient: true }}
          clients={(clients ?? []).map((c) => ({ id: c.id, code: c.client_code, name: c.name }))}
          accounts={(accounts ?? []).map((a) => ({ id: a.id, code: a.account_code, name: a.name }))}
          reverse={{
            allowed: hasPermission(user, PERMISSIONS.ADJUSTMENTS_CREATE),
            isOwner: user?.role === 'SUPER_ADMIN',
          }}
        />
      </div>
    )
  }

  return (
    <div>
      <PageHeader
        title="Ledger"
        description="All financial transactions across clients (most recent first)."
      />

      <Card className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Transaction</TableHead>
              <TableHead>Client</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Description</TableHead>
              <TableHead className="text-right">Debit (USD)</TableHead>
              <TableHead className="text-right">Credit (USD)</TableHead>
              <TableHead className="text-right whitespace-nowrap">Taka recorded</TableHead>
              <TableHead>Date</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading &&
              Array.from({ length: 5 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={8}>
                    <Skeleton className="h-6 w-full" />
                  </TableCell>
                </TableRow>
              ))}

            {!isLoading && (entries?.length ?? 0) === 0 && (
              <TableRow>
                <TableCell colSpan={8}>
                  <div className="flex flex-col items-center gap-2 py-10 text-center text-sm text-muted-foreground">
                    <BookText className="size-8 opacity-40" />
                    No ledger entries yet.
                  </div>
                </TableCell>
              </TableRow>
            )}

            {entries?.map((e) => (
              <TableRow key={e.id}>
                <TableCell className="font-mono text-xs">
                  {e.transaction_number}
                </TableCell>
                <TableCell>
                  {e.client ? (
                    <Link
                      to="/agency/clients/$clientId"
                      params={{ clientId: e.client.id }}
                      className="text-primary underline-offset-4 hover:underline"
                    >
                      {e.client.name}
                    </Link>
                  ) : (
                    '—'
                  )}
                </TableCell>
                <TableCell>
                  <StatusBadge status={e.type} />
                </TableCell>
                <TableCell className="max-w-xs truncate text-muted-foreground">
                  {e.description ?? '—'}
                </TableCell>
                {/* Debit and credit move money in opposite directions, so
                    they should never look identical at a glance. The empty
                    side is dimmed so the eye lands on the real figure. */}
                <TableCell className="num text-right">
                  {Number(e.debit_usd) > 0 ? (
                    <span className="font-medium text-foreground">
                      {formatUsd(e.debit_usd)}
                    </span>
                  ) : (
                    <span className="text-muted-foreground/40">—</span>
                  )}
                </TableCell>
                <TableCell className="num text-right">
                  {Number(e.credit_usd) > 0 ? (
                    <span className="font-medium text-[var(--success)]">
                      {formatUsd(e.credit_usd)}
                    </span>
                  ) : (
                    <span className="text-muted-foreground/40">—</span>
                  )}
                </TableCell>
                {/* The taka written on the row when it happened — a record,
                    never used to work out a due. */}
                <TableCell className="num text-right text-muted-foreground">
                  {Number(e.debit_bdt) > 0
                    ? formatBdt(e.debit_bdt)
                    : Number(e.credit_bdt) > 0
                      ? formatBdt(e.credit_bdt)
                      : '—'}
                </TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground">
                  {fmtDate(e.created_at)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </div>
  )
}
