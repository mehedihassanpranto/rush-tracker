import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { ArrowLeftRight, FileText, Wallet } from 'lucide-react'
import { toast } from 'sonner'

import {
  cancelMyPaymentFn,
  getMyDueFn,
  getMyPaymentProofUrlFn,
  listMyPaymentsFn,
} from '@/server/payments/payment.fns'
import { formatBdt, formatBdtOf, formatRate, formatUsd, rateNote } from '@/lib/money/currency'
import { ProofViewerDialog } from '@/components/shared/proof-viewer'
import { PageHeader } from '@/components/shared/page-header'
import { StatusBadge } from '@/components/shared/status-badge'
import { PayDialog } from '@/components/client/pay-dialog'
import { myConsumptionFn } from '@/server/finance/consumption.fns'
import {
  AccountPositionCard,
  AdCreditSummary,
  ConsumptionBreakdownTable,
  ConsumptionFinancialSummary,
} from '@/components/shared/consumption'
import { AdjustAdvanceDialog } from '@/components/shared/consumption-dialogs'
import { AdvanceRequests } from '@/components/shared/advance-requests'
import { TransactionHistory } from '@/components/shared/transaction-history'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
} from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useClientCan } from '@/components/client/use-client-can'
import { CLIENT_PERMISSIONS } from '@/lib/permissions/client-permissions'

export const Route = createFileRoute('/client/due/')({
  component: DuePage,
})

function fmtDateTime(value: string): string {
  const d = new Date(value)
  const datePart = d.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
  let hours = d.getHours()
  const ampm = hours >= 12 ? 'pm' : 'am'
  hours = hours % 12 || 12
  const hh = String(hours).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${datePart}, ${hh}:${mm} ${ampm}`
}

function DuePage() {
  const canPay = useClientCan(CLIENT_PERMISSIONS.PAYMENTS_CREATE)
  const queryClient = useQueryClient()
  const getDue = useServerFn(getMyDueFn)
  const listPayments = useServerFn(listMyPaymentsFn)
  const getProofUrl = useServerFn(getMyPaymentProofUrlFn)
  const cancelPayment = useServerFn(cancelMyPaymentFn)
  const getConsumption = useServerFn(myConsumptionFn)
  const [payOpen, setPayOpen] = useState(false)
  const [advanceOpen, setAdvanceOpen] = useState(false)
  const [proofId, setProofId] = useState<string | null>(null)

  const { data: due, isLoading } = useQuery({
    queryKey: ['my-due'],
    queryFn: () => getDue(),
  })
  const { data: payments } = useQuery({
    queryKey: ['my-payments'],
    queryFn: () => listPayments(),
  })
  // Consumption billing (000077): billed on what each ad account spends.
  // Only fetched once getMyDueFn says the agency has switched over.
  const live = due?.consumption_live === true
  const { data: consumption, isLoading: consumptionLoading } = useQuery({
    queryKey: ['consumption', 'mine'],
    queryFn: () => getConsumption(),
    enabled: live,
  })
  const buckets = consumption?.buckets ?? []
  const accountBuckets = buckets.filter((b) => b.ad_account_id !== null)
  const hasAdvance = accountBuckets.some((b) => Number(b.advance_usd) > 0)

  const cancelMutation = useMutation({
    mutationFn: (id: string) => cancelPayment({ data: { id } }),
    onSuccess: () => {
      toast.success('Payment cancelled')
      void queryClient.invalidateQueries({ queryKey: ['my-due'] })
      void queryClient.invalidateQueries({ queryKey: ['my-payments'] })
      void queryClient.invalidateQueries({ queryKey: ['consumption'] })
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })

  function viewProof(id: string) {
    setProofId(id)
  }

  // Payable when dollars are owed and, with a rate, some taka is still
  // uncovered by payments awaiting review.
  const hasOutstanding =
    due != null &&
    Number(due.current_due_usd) > 0 &&
    (due.max_submit_bdt == null || Number(due.max_submit_bdt) > 0)
  // Switched over: a payment beyond the due is kept as advance, so paying is
  // always open.
  const canSubmit = live || hasOutstanding

  return (
    <div>
      <PageHeader
        title="Due & Payments"
        description="Pay your outstanding due and track your payments."
      >
        {canPay && live && hasAdvance && (
          <Button variant="outline" onClick={() => setAdvanceOpen(true)}>
            <ArrowLeftRight className="size-4" />
            Adjust advance
          </Button>
        )}
        {canPay && (
          <Button disabled={!canSubmit} onClick={() => setPayOpen(true)}>
            <Wallet className="size-4" />
            {live ? 'Make a payment' : 'Pay due'}
          </Button>
        )}
      </PageHeader>

      {isLoading || !due ? (
        <Skeleton className="mb-6 h-24 w-full" />
      ) : live ? (
        <div className="mb-6 space-y-4">
          <AccountPositionCard figures={consumption?.client} loading={consumptionLoading} audience="client" />
          <AdCreditSummary
            figures={consumption?.client}
            loading={consumptionLoading}
            reviewCount={consumption?.client.review_accounts ?? 0}
          />
          <ConsumptionFinancialSummary
            figures={consumption?.client}
            loading={consumptionLoading}
            audience="client"
          />
          {Number(due.pending_bdt) > 0 && (
            <p className="text-sm text-muted-foreground">
              <span className="num">{formatBdt(due.pending_bdt)}</span> awaiting
              review — counted once approved.
            </p>
          )}
          <section className="space-y-2" aria-label="Ad accounts — credit and billing">
            <h2 className="text-sm font-medium text-muted-foreground">
              Ad accounts — credit and billing
            </h2>
            <ConsumptionBreakdownTable
              buckets={buckets}
              total={consumption?.client}
              linkTo="client"
              emptyText="No ad accounts yet."
            />
          </section>
          <AdvanceRequests mode={{ kind: 'client', canCancel: canPay }} />
        </div>
      ) : (
        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Card>
            <CardContent className="py-4">
              <CardDescription>Owes (USD)</CardDescription>
              <div
                className={`num mt-1 text-2xl font-semibold ${
                  Number(due.current_due_usd) > 0
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
                data-testid="owes-usd"
              >
                {formatUsd(due.current_due_usd)}
              </div>
              {Number(due.current_due_usd) === 0 && (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  You're all settled up
                </p>
              )}
              {Number(due.current_due_usd) < 0 && (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Below zero: you hold a credit
                </p>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardContent className="py-4">
              <CardDescription>Owes (BDT)</CardDescription>
              <div className="num mt-1 text-2xl font-semibold" data-testid="owes-bdt">
                {formatBdtOf(due.current_due_usd, due.usd_rate) ?? '—'}
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {rateNote(due.usd_rate)}
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="py-4">
              <CardDescription>Pending (awaiting review)</CardDescription>
              <div className="num mt-1 text-2xl font-semibold">
                {formatBdt(due.pending_bdt)}
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Converted to dollars when approved
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="py-4">
              <CardDescription>You can still pay</CardDescription>
              <div className="num mt-1 text-2xl font-semibold" data-testid="max-submit">
                {due.max_submit_bdt != null ? formatBdt(due.max_submit_bdt) : '—'}
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      <h2 className="mb-3 text-sm font-medium text-muted-foreground">
        Payment history
      </h2>
      <Card className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Payment</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead className="text-right whitespace-nowrap">USD credited</TableHead>
              <TableHead>Send to</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Date</TableHead>
              <TableHead>Notes</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(payments?.length ?? 0) === 0 && (
              <TableRow>
                <TableCell colSpan={8}>
                  <div className="py-8 text-center text-sm text-muted-foreground">
                    No payments yet.
                  </div>
                </TableCell>
              </TableRow>
            )}
            {payments?.map((p) => (
              <TableRow key={p.id}>
                <TableCell className="font-mono text-xs">
                  {p.payment_number}
                </TableCell>
                <TableCell className="num text-right font-medium">
                  {formatBdt(p.amount_bdt)}
                </TableCell>
                <TableCell className="num text-right text-muted-foreground">
                  {p.amount_usd != null ? (
                    <span title={p.usd_rate ? `at ${formatRate(p.usd_rate)} per $1` : undefined}>
                      {formatUsd(p.amount_usd)}
                    </span>
                  ) : (
                    <span title="Converted to dollars when approved">—</span>
                  )}
                </TableCell>
                <TableCell className="text-muted-foreground">
                  {p.payment_method ?? '—'}
                </TableCell>
                <TableCell>
                  <StatusBadge status={p.status} />
                </TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground">
                  {fmtDateTime(p.created_at)}
                </TableCell>
                <TableCell className="max-w-xs truncate text-muted-foreground">
                  {p.admin_note ?? p.rejection_reason ?? '—'}
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex justify-end gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void viewProof(p.id)}
                    >
                      <FileText className="size-4" />
                      Proof
                    </Button>
                    {p.status === 'PENDING' && canPay && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={cancelMutation.isPending}
                        onClick={() => cancelMutation.mutate(p.id)}
                      >
                        Cancel
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>

      {live && (
        <section className="mt-8 space-y-2" aria-label="Transactions">
          <h2 className="text-sm font-medium text-muted-foreground">
            Transactions
          </h2>
          <TransactionHistory
            mode={{ kind: 'client' }}
            accounts={accountBuckets.map((b) => ({
              id: b.ad_account_id as string,
              code: b.account_code,
              name: b.account_name,
            }))}
          />
        </section>
      )}

      <PayDialog
        open={payOpen}
        onOpenChange={setPayOpen}
        owesUsd={due?.current_due_usd ?? '0'}
        rate={due?.usd_rate ?? null}
        maxBdt={due?.max_submit_bdt ?? null}
        accounts={
          live
            ? accountBuckets
                .filter((b) => b.active || Number(b.due_usd) > 0)
                .map((b) => ({
                  id: b.ad_account_id as string,
                  label: [b.account_code, b.account_name].filter(Boolean).join(' · '),
                  dueUsd: b.due_usd,
                }))
            : undefined
        }
      />
      {live && (
        <AdjustAdvanceDialog
          open={advanceOpen}
          onOpenChange={setAdvanceOpen}
          buckets={buckets}
          mode={{ kind: 'client' }}
        />
      )}
      <ProofViewerDialog
        open={proofId !== null}
        onOpenChange={(o) => {
          if (!o) setProofId(null)
        }}
        fetchUrl={() => getProofUrl({ data: { id: proofId! } })}
        title="Payment proof"
      />
    </div>
  )
}
