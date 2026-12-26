import { useState } from 'react'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { ArrowLeft, FileText, Loader2, Pencil } from 'lucide-react'
import { toast } from 'sonner'

import {
  approvePaymentFn,
  getPaymentDetailFn,
  getPaymentProofUrlFn,
  rejectPaymentFn,
} from '@/server/payments/payment.fns'
import { formatBdt, formatUsd } from '@/lib/money/money'
import { clientConsumptionFn } from '@/server/finance/consumption.fns'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { convertForeignPaymentToUsdAtEntry, formatRate, usableRate } from '@/lib/money/currency'
import { hasPermission } from '@/lib/auth/types'
import { canEditPayment } from '@/lib/payments/edit'
import { EditPaymentDialog } from '@/components/admin/payment/edit-payment-dialog'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import { ProofViewerDialog } from '@/components/shared/proof-viewer'
import { PageHeader } from '@/components/shared/page-header'
import { StatusBadge } from '@/components/shared/status-badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'

const ANY_ACCOUNT = '__any__'

export const Route = createFileRoute('/agency/payments/$paymentId')({
  component: PaymentDetailPage,
})

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between py-1.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium">{value}</span>
    </div>
  )
}

function PaymentDetailPage() {
  const { paymentId } = Route.useParams()
  const { user } = Route.useRouteContext()
  const canApprove = hasPermission(user, PERMISSIONS.PAYMENTS_APPROVE)
  const queryClient = useQueryClient()
  const getDetail = useServerFn(getPaymentDetailFn)
  const getProofUrl = useServerFn(getPaymentProofUrlFn)
  const approve = useServerFn(approvePaymentFn)
  const reject = useServerFn(rejectPaymentFn)
  const getConsumption = useServerFn(clientConsumptionFn)

  const [note, setNote] = useState('')
  const [rejectOpen, setRejectOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [proofOpen, setProofOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [editingAmount, setEditingAmount] = useState(false)
  const [amountDraft, setAmountDraft] = useState('')
  // null = untouched: the client's own rate.
  const [rateDraft, setRateDraft] = useState<string | null>(null)

  const { data: payment, isLoading } = useQuery({
    queryKey: ['payment', paymentId],
    queryFn: () => getDetail({ data: { id: paymentId } }),
  })
  // Consumption billing (000077): a payment can be applied to one ad account;
  // none = oldest due first. Only offered while it's pending.
  const { data: consumption } = useQuery({
    queryKey: ['consumption', 'client', payment?.client_id],
    queryFn: () => getConsumption({ data: { client_id: payment!.client_id } }),
    enabled: payment?.status === 'PENDING' && canApprove,
    retry: false,
    throwOnError: false,
  })
  const live = consumption?.live === true
  const payAccounts = (consumption?.buckets ?? []).filter(
    (b) => b.ad_account_id && (b.active || Number(b.due_usd) > 0),
  )
  // undefined = untouched: keep what the client chose.
  const [accountDraft, setAccountDraft] = useState<string | undefined>(undefined)
  const accountValue = accountDraft ?? payment?.ad_account_id ?? ANY_ACCOUNT

  // Every pending payment can be corrected before approval, whatever the
  // client's segment (owner, 2026-12-24). The payments a prepaid top-up
  // records itself (approve_limit_request) are APPROVED at once and never
  // reach this form.
  const parsedAmount = Number(amountDraft)
  const amountValid =
    amountDraft.trim() !== '' && Number.isFinite(parsedAmount) && parsedAmount > 0
  const approveAmount =
    editingAmount && amountValid ? amountDraft : undefined
  // The rate it converts at, once — pre-filled with the client's (000072).
  const clientRate = usableRate(payment?.client?.usd_rate ?? null)
  const rateValue = rateDraft ?? clientRate ?? ''
  const rate = usableRate(rateValue)
  const creditedUsd = payment
    ? convertForeignPaymentToUsdAtEntry(approveAmount ?? String(payment.amount_bdt), rate)
    : null

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['payment', paymentId] })
    void queryClient.invalidateQueries({ queryKey: ['payments'] })
    void queryClient.invalidateQueries({ queryKey: ['admin-dashboard-stats'] })
    void queryClient.invalidateQueries({ queryKey: ['consumption'] })
    void queryClient.invalidateQueries({ queryKey: ['transactions'] })
  }

  const approveMutation = useMutation({
    mutationFn: () =>
      approve({
        data: {
          id: paymentId,
          admin_note: note || undefined,
          amount_bdt: approveAmount,
          usd_rate: rate == null ? undefined : Number(rate),
          ...(live && accountDraft !== undefined
            ? { ad_account_id: accountDraft === ANY_ACCOUNT ? null : accountDraft }
            : {}),
        },
      }),
    onSuccess: () => {
      toast.success('Payment approved')
      invalidate()
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })

  const rejectMutation = useMutation({
    mutationFn: () =>
      reject({ data: { id: paymentId, rejection_reason: reason } }),
    onSuccess: () => {
      toast.success('Payment rejected')
      setRejectOpen(false)
      invalidate()
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })

  function viewProof() {
    setProofOpen(true)
  }

  if (isLoading || !payment) {
    return <Skeleton className="h-80 w-full" />
  }

  // Only a role that approves payments gets the controls (the fns agree).
  const canDecide = payment.status === 'PENDING' && canApprove

  return (
    <div className="mx-auto max-w-2xl">
      <Link
        to="/agency/payments"
        className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" />
        Payments
      </Link>

      <PageHeader title={payment.payment_number}>
        <StatusBadge status={payment.status} />
      </PageHeader>

      <div className="grid gap-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
            <CardTitle className="text-base">Payment</CardTitle>
            {user && canEditPayment(user, payment.status) && (
              <Button variant="outline" size="sm" onClick={() => setEditOpen(true)}>
                <Pencil className="size-4" />
                Edit
              </Button>
            )}
          </CardHeader>
          <CardContent>
            <Row
              label="Client"
              value={
                payment.client ? (
                  <Link
                    to="/agency/clients/$clientId"
                    params={{ clientId: payment.client.id }}
                    className="text-primary underline-offset-4 hover:underline"
                  >
                    {payment.client.name}
                  </Link>
                ) : (
                  '—'
                )
              }
            />
            <Row label="Amount" value={formatBdt(payment.amount_bdt)} />
            {payment.amount_usd != null && payment.usd_rate != null ? (
              <>
                <Row label="USD rate" value={<span className="num">{formatRate(payment.usd_rate)}</span>} />
                <Row label="USD credited" value={<span className="num">{formatUsd(payment.amount_usd)}</span>} />
              </>
            ) : (
              payment.status === 'PENDING' && (
                <Row
                  label="USD"
                  value={<span className="font-normal text-muted-foreground">Converted when approved</span>}
                />
              )
            )}
            <Row label="Send to" value={payment.payment_method ?? '—'} />
            <Row
              label="Reference"
              value={payment.transaction_reference ?? '—'}
            />
            {payment.status === 'REJECTED' && (
              <Row label="Rejection reason" value={payment.rejection_reason ?? '—'} />
            )}
            {payment.admin_note && (
              <Row label="Admin note" value={payment.admin_note} />
            )}
            <div className="mt-3">
              <Button variant="outline" size="sm" onClick={() => void viewProof()}>
                <FileText className="size-4" />
                View proof
              </Button>
            </div>
          </CardContent>
        </Card>

        {canDecide && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Verify</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label>Amount received</Label>
                {editingAmount ? (
                  <>
                    <Input
                      type="number"
                      min="0.01"
                      step="0.01"
                      autoFocus
                      value={amountDraft}
                      onChange={(e) => setAmountDraft(e.target.value)}
                    />
                    <div className="flex items-center justify-between">
                      {!amountValid && (
                        <span className="text-xs text-danger">
                          Enter an amount greater than zero.
                        </span>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="ml-auto"
                        onClick={() => setEditingAmount(false)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </>
                ) : (
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">
                      {formatBdt(payment.amount_bdt)}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setAmountDraft(String(payment.amount_bdt))
                        setEditingAmount(true)
                      }}
                    >
                      Edit amount
                    </Button>
                  </div>
                )}
                <p className="text-xs text-muted-foreground">
                  Correct this before approving if the proof shows a
                  different figure than what was submitted — only the
                  corrected amount is credited to the ledger.
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="approve-rate">USD rate (৳ per $1)</Label>
                <Input
                  id="approve-rate"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="0.0001"
                  value={rateValue}
                  onChange={(e) => setRateDraft(e.target.value)}
                  aria-invalid={rate == null}
                />
                <p className="text-xs text-muted-foreground">
                  {rate == null
                    ? 'Enter the rate this payment converts at.'
                    : clientRate != null && rate === clientRate
                      ? "The client's rate. Change it if this payment was made at another."
                      : clientRate != null
                        ? `The client's rate is ${formatRate(clientRate)}.`
                        : 'This client has no rate set.'}{' '}
                  The dollars it credits are fixed when you approve.
                </p>
              </div>
              {live && payAccounts.length > 0 && (
                <div className="space-y-2">
                  <Label>Apply to</Label>
                  <Select value={accountValue} onValueChange={setAccountDraft}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY_ACCOUNT}>Any ad account — oldest due first</SelectItem>
                      {payAccounts.map((b) => (
                        <SelectItem key={b.ad_account_id} value={b.ad_account_id as string}>
                          {[b.account_code, b.account_name].filter(Boolean).join(' · ')}
                          {Number(b.due_usd) > 0 && ` — due ${formatUsd(b.due_usd)}`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    {payment.ad_account_id ? 'The client chose this account.' : 'The client didn’t pick an account.'}{' '}
                    Anything beyond that account&apos;s due stays as its advance.
                  </p>
                </div>
              )}
              <div className="space-y-2">
                <Label>Admin note (optional)</Label>
                <Textarea
                  rows={2}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </div>
              <div className="flex justify-end gap-2 border-t pt-4">
                <Button variant="outline" onClick={() => setRejectOpen(true)}>
                  Reject
                </Button>
                <Button
                  disabled={
                    approveMutation.isPending || (editingAmount && !amountValid) || rate == null
                  }
                  onClick={() => approveMutation.mutate()}
                >
                  {approveMutation.isPending && (
                    <Loader2 className="size-4 animate-spin" />
                  )}
                  Approve payment
                </Button>
              </div>
              <p className="text-right text-xs text-muted-foreground" data-testid="approve-credits">
                {creditedUsd != null ? (
                  <>
                    Approving credits{' '}
                    <span className="num font-medium text-foreground">{formatUsd(creditedUsd)}</span>{' '}
                    ({formatBdt(approveAmount ?? payment.amount_bdt)} at {formatRate(rate!)}) to the
                    client&apos;s ledger.
                  </>
                ) : (
                  'Enter a rate to see the dollars this credits.'
                )}
              </p>
            </CardContent>
          </Card>
        )}
      </div>

      <Dialog open={rejectOpen} onOpenChange={setRejectOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reject payment</DialogTitle>
            <DialogDescription>
              The client will see this reason. No ledger entry is created.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label>Reason</Label>
            <Textarea
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRejectOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={!reason.trim() || rejectMutation.isPending}
              onClick={() => rejectMutation.mutate()}
            >
              {rejectMutation.isPending && (
                <Loader2 className="size-4 animate-spin" />
              )}
              Reject payment
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <EditPaymentDialog
        payment={{ ...payment, clientName: payment.client?.name ?? null }}
        open={editOpen}
        onOpenChange={setEditOpen}
      />

      <ProofViewerDialog
        open={proofOpen}
        onOpenChange={setProofOpen}
        fetchUrl={() => getProofUrl({ data: { id: paymentId } })}
        title="Payment proof"
      />
    </div>
  )
}
