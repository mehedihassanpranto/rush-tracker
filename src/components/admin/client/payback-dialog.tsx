import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'

import { clientDollarBalanceFn, recordPaybackFn } from '@/server/clients/client-close.fns'
import { PAYMENT_METHODS } from '@/schemas/payment'
import { dec, formatBdt, formatUsd } from '@/lib/money/money'
import { formatBdtOf, usdToBdt } from '@/lib/money/currency'
import { Button } from '@/components/ui/button'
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
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

/** Query keys a payback or a close changes — the client page re-reads them. */
export function invalidateClientMoney(
  queryClient: ReturnType<typeof useQueryClient>,
  clientId: string,
) {
  for (const key of [
    ['client', clientId],
    ['client-financials', clientId],
    ['client-ledger', clientId],
    ['client-net-receivable', clientId],
    ['client-dollar-balance', clientId],
    ['client-accounts', clientId],
    ['adjustments', clientId],
    ['adjustments'],
    ['ledger'],
    ['admin-dashboard-stats'],
    ['consumption'],
    ['transactions'],
  ]) {
    void queryClient.invalidateQueries({ queryKey: key })
  }
}

type Method = (typeof PAYMENT_METHODS)[number]

/** The payback fields, shared with Close client. Amount and rate are text so
 * the admin can type freely; the parent validates. */
export function PaybackFields({
  idPrefix,
  maxUsd,
  amount,
  onAmount,
  rate,
  onRate,
  method,
  onMethod,
  reference,
  onReference,
}: {
  idPrefix: string
  maxUsd: string
  amount: string
  onAmount: (v: string) => void
  rate: string
  onRate: (v: string) => void
  method: Method | ''
  onMethod: (v: Method) => void
  reference: string
  onReference: (v: string) => void
}) {
  const amountOk = isPositive(amount) && dec(amount).lte(dec(maxUsd))
  const taka = isPositive(amount) ? usdToBdt(amount, rate) : null
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-4">
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-amount`}>Dollars paid back</Label>
          <Input
            id={`${idPrefix}-amount`}
            type="number"
            inputMode="decimal"
            min="0"
            step="0.01"
            value={amount}
            onChange={(e) => onAmount(e.target.value)}
            aria-invalid={amount !== '' && !amountOk}
          />
          {amount !== '' && isPositive(amount) && !amountOk && (
            <p className="text-xs text-danger">At most {formatUsd(maxUsd)}</p>
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-rate`}>Rate (৳ per $1)</Label>
          <Input
            id={`${idPrefix}-rate`}
            type="number"
            inputMode="decimal"
            min="0"
            step="0.01"
            value={rate}
            onChange={(e) => onRate(e.target.value)}
          />
        </div>
      </div>
      <p className="rounded-md bg-muted/60 px-3 py-2 text-sm">
        You pay{' '}
        <span className="num font-semibold" data-testid={`${idPrefix}-taka`}>
          {taka ? formatBdt(taka) : '—'}
        </span>
      </p>
      <div className="grid grid-cols-2 gap-4">
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-method`}>Paid by</Label>
          <Select value={method} onValueChange={(v) => onMethod(v as Method)}>
            <SelectTrigger id={`${idPrefix}-method`} className="w-full">
              <SelectValue placeholder="Choose" />
            </SelectTrigger>
            <SelectContent>
              {PAYMENT_METHODS.map((m) => (
                <SelectItem key={m} value={m}>
                  {m}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-ref`}>Reference (optional)</Label>
          <Input
            id={`${idPrefix}-ref`}
            value={reference}
            onChange={(e) => onReference(e.target.value)}
            placeholder="Transaction ID"
          />
        </div>
      </div>
    </div>
  )
}

export function isPositive(v: string): boolean {
  if (v.trim() === '') return false
  const n = Number(v)
  return Number.isFinite(n) && n > 0
}

/**
 * Pay back (owner, 2026-12-22; migration 000074): record money handed back to
 * a client that holds a credit. In dollars — the client's ledger is in dollars
 * — with the taka actually paid at the rate used. Can't exceed the credit.
 */
export function PaybackDialog({
  open,
  onOpenChange,
  clientId,
  clientName,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  clientId: string
  clientName: string
}) {
  const queryClient = useQueryClient()
  const getBalance = useServerFn(clientDollarBalanceFn)
  const recordPayback = useServerFn(recordPaybackFn)

  const { data: balance, isLoading } = useQuery({
    queryKey: ['client-dollar-balance', clientId],
    queryFn: () => getBalance({ data: { client_id: clientId } }),
    enabled: open,
  })

  const [amount, setAmount] = useState('')
  const [rate, setRate] = useState('')
  const [method, setMethod] = useState<Method | ''>('')
  const [reference, setReference] = useState('')
  const [note, setNote] = useState('')

  useEffect(() => {
    if (open && balance) {
      setAmount(dec(balance.creditUsd).gt(0) ? balance.creditUsd : '')
      setRate(dec(balance.client.usdRate).gt(0) ? String(Number(balance.client.usdRate)) : '')
      setMethod('')
      setReference('')
      setNote('')
    }
  }, [open, balance])

  const credit = balance?.creditUsd ?? '0.00'
  const hasCredit = dec(credit).gt(0)
  const valid =
    hasCredit && isPositive(amount) && dec(amount).lte(dec(credit)) && isPositive(rate) && method !== ''

  const mutation = useMutation({
    mutationFn: () =>
      recordPayback({
        data: {
          client_id: clientId,
          amount_usd: Number(amount),
          usd_rate: Number(rate),
          payment_method: method as Method,
          reference: reference.trim() || undefined,
          note: note.trim() || undefined,
        },
      }),
    onSuccess: (r) => {
      toast.success(`Recorded: ${formatUsd(r.amount_usd)} (${formatBdt(r.amount_bdt)}) paid back to ${clientName}`)
      invalidateClientMoney(queryClient, clientId)
      onOpenChange(false)
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Pay back {clientName}</DialogTitle>
          <DialogDescription>
            Record money you handed back to the client. It lowers the balance
            they hold with you (their advance) and shows on their statement.
          </DialogDescription>
        </DialogHeader>

        {isLoading || !balance ? (
          <Skeleton className="h-40 w-full" />
        ) : !hasCredit ? (
          <p className="rounded-md border p-3 text-sm text-muted-foreground">
            {clientName} doesn&apos;t hold an advance or credit, so there&apos;s nothing to pay back.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="rounded-md border p-3 text-sm" data-testid="payback-credit">
              You owe {clientName}{' '}
              <span className="num font-semibold">{formatUsd(credit)}</span>
              {dec(balance.client.usdRate).gt(0) && (
                <span className="text-muted-foreground">
                  {' '}
                  = {formatBdtOf(credit, balance.client.usdRate)} at ৳
                  {Number(balance.client.usdRate)}
                </span>
              )}
            </div>
            <PaybackFields
              idPrefix="payback"
              maxUsd={credit}
              amount={amount}
              onAmount={setAmount}
              rate={rate}
              onRate={setRate}
              method={method}
              onMethod={setMethod}
              reference={reference}
              onReference={setReference}
            />
            <div className="space-y-2">
              <Label htmlFor="payback-note">Internal note (optional, admin-only)</Label>
              <Textarea id="payback-note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!valid || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending && <Loader2 className="size-4 animate-spin" />}
            Record payback
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
