import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { toast } from 'sonner'

import { closeClientFn, closeClientPreviewFn } from '@/server/clients/client-close.fns'
import { PAYMENT_METHODS } from '@/schemas/payment'
import { dec, formatBdt, formatUsd } from '@/lib/money/money'
import { closeClientSummary } from '@/lib/money/close-client'
import { formatBdtOf } from '@/lib/money/currency'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { PaybackFields, invalidateClientMoney, isPositive } from './payback-dialog'

type Method = (typeof PAYMENT_METHODS)[number]

function usd(v: string | null): string {
  return v == null ? '—' : formatUsd(v)
}

/**
 * Close client (owner, 2026-12-22; migration 000074). Reads every active ad
 * account live from Meta, then — in one transaction on confirm — releases
 * them all, credits each unused balance back, optionally charges spend past
 * the billed limit, optionally records the payback, and marks the client
 * inactive. The server re-reads Meta before writing and refuses if spend
 * moved on.
 */
export function CloseClientDialog({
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
  const getPreview = useServerFn(closeClientPreviewFn)
  const closeClient = useServerFn(closeClientFn)

  const { data: preview, isFetching, error: previewError } = useQuery({
    queryKey: ['close-client-preview', clientId],
    queryFn: () => getPreview({ data: { client_id: clientId } }),
    enabled: open,
    // Money from a live Meta read: never reuse an old one.
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })

  const [chargeOver, setChargeOver] = useState(true)
  const [recordPayback, setRecordPayback] = useState(true)
  const [deactivate, setDeactivate] = useState(true)
  const [amount, setAmount] = useState('')
  const [rate, setRate] = useState('')
  const [method, setMethod] = useState<Method | ''>('')
  const [reference, setReference] = useState('')

  const summary = preview
    ? closeClientSummary({
        dueUsd: preview.dueUsd,
        accounts: preview.accounts.map((a) => ({
          unusedUsd: a.unusedUsd ?? '0',
          overUsd: a.overUsd ?? '0',
        })),
        chargeOver,
      })
    : null
  // Consumption billing (000077): nothing to settle per account; what can be
  // paid back is the advance, and a due can stand next to it.
  const live = preview?.consumptionLive === true
  const paybackDue = live ? (preview?.creditUsd ?? '0.00') : (summary?.paybackUsd ?? '0.00')
  const owesClient = dec(paybackDue).gt(0)
  const clientRate = preview && dec(preview.client.usdRate).gt(0) ? String(Number(preview.client.usdRate)) : ''

  useEffect(() => {
    if (open) {
      setChargeOver(true)
      setRecordPayback(true)
      setDeactivate(true)
      setMethod('')
      setReference('')
    }
  }, [open])
  // The payback follows the balance until the admin edits it.
  useEffect(() => {
    setAmount(owesClient ? paybackDue : '')
  }, [paybackDue, owesClient])
  useEffect(() => {
    setRate(clientRate)
  }, [clientRate])

  const withPayback = owesClient && recordPayback && !!preview?.canPayback
  const paybackValid =
    !withPayback ||
    (isPositive(amount) && dec(amount).lte(dec(paybackDue)) && isPositive(rate) && method !== '')
  const nothingToDo =
    !!preview && preview.accounts.length === 0 && !withPayback && (!deactivate || preview.client.status !== 'ACTIVE')
  const canSubmit =
    !!preview && !isFetching && preview.canClose && preview.blockers.length === 0 && paybackValid && !nothingToDo

  const mutation = useMutation({
    mutationFn: () =>
      closeClient({
        data: {
          client_id: clientId,
          accounts: preview!.accounts.map((a) => ({
            account_id: a.id,
            unused_usd: Number(a.unusedUsd ?? 0),
            over_usd: Number(a.overUsd ?? 0),
          })),
          charge_over: chargeOver,
          payback: withPayback
            ? {
                amount_usd: Number(amount),
                usd_rate: Number(rate),
                payment_method: method as Method,
                reference: reference.trim() || undefined,
              }
            : undefined,
          deactivate,
        },
      }),
    onSuccess: (r) => {
      const bits = [`${r.released} account${r.released === 1 ? '' : 's'} released`]
      if (r.payback_usd) bits.push(`${formatUsd(r.payback_usd)} (${formatBdt(r.payback_bdt!)}) paid back`)
      toast.success(`${clientName} closed — ${bits.join(', ')}`)
      if (r.meta_failed.length > 0) {
        toast.warning(`Meta's spend cap didn't update on ${r.meta_failed.join(', ')}`, {
          description: "It's flagged and retried automatically. Check those accounts on Meta.",
        })
      }
      invalidateClientMoney(queryClient, clientId)
      onOpenChange(false)
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Close {clientName}</DialogTitle>
          <DialogDescription>
            {live
              ? 'Bills spend up to now, releases every ad account, and records what you pay back — all in one step.'
              : <>Releases every ad account, settles what&apos;s left on them, and records
            what you pay back — all in one step.</>}
          </DialogDescription>
        </DialogHeader>

        <p className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>
            Pause {clientName}&apos;s ads on Meta before you close. Spend after this
            moment isn&apos;t billed to anyone.
          </span>
        </p>

        {previewError ? (
          <p className="rounded-md border border-danger/40 bg-danger-bg p-3 text-sm text-danger" role="alert">
            {previewError instanceof Error ? previewError.message : 'Couldn’t load the figures'}
          </p>
        ) : !preview || isFetching ? (
          <div className="space-y-2" aria-busy="true">
            <p className="text-sm text-muted-foreground">Reading the ad accounts from Meta…</p>
            <Skeleton className="h-32 w-full" />
          </div>
        ) : (
          // min-w-0: the dialog is a grid, and a grid item won't shrink below
          // its widest child — without it the accounts table widens the dialog
          // past a phone's screen instead of scrolling in its own box.
          <div className="min-w-0 space-y-4">
            {preview.accounts.length > 0 ? (
              <div className="overflow-x-auto rounded-md border">
                <Table data-testid="close-accounts">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Account</TableHead>
                      <TableHead className="text-right">{live ? 'Credit assigned' : 'Billed limit'}</TableHead>
                      <TableHead className="text-right">{live ? 'Consumed' : 'Spent'}</TableHead>
                      {!live && <TableHead className="text-right">Unused</TableHead>}
                      {!live && <TableHead className="text-right">Over limit</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {preview.accounts.map((a) => (
                      <TableRow key={a.id}>
                        <TableCell>
                          <div className="font-mono text-xs">{a.code}</div>
                          <div className="max-w-[12rem] truncate text-xs text-muted-foreground">{a.name}</div>
                          {a.problem && <div className="text-xs text-danger">{a.problem}</div>}
                        </TableCell>
                        <TableCell className="num text-right">{formatUsd(a.limitUsd)}</TableCell>
                        <TableCell className="num text-right">{usd(a.spentUsd)}</TableCell>
                        {!live && <TableCell className="num text-right">{usd(a.unusedUsd)}</TableCell>}
                        {!live && (
                          <TableCell
                            className={`num text-right ${a.overUsd && dec(a.overUsd).gt(0) ? 'text-danger' : ''}`}
                          >
                            {usd(a.overUsd)}
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <p className="rounded-md border p-3 text-sm text-muted-foreground">
                {clientName} has no ad accounts assigned.
              </p>
            )}

            {live && (
              <dl className="divide-y rounded-md border text-sm" data-testid="close-summary">
                <div className="flex justify-between gap-3 px-3 py-2">
                  <dt>Outstanding due</dt>
                  <dd className="num text-right">
                    {formatUsd(preview.dueUsd)}
                    {clientRate && dec(preview.dueUsd).gt(0) && (
                      <span className="block text-xs text-muted-foreground">
                        = {formatBdtOf(preview.dueUsd, clientRate)} at ৳{clientRate}
                      </span>
                    )}
                  </dd>
                </div>
                <div className="flex justify-between gap-3 bg-muted/50 px-3 py-2 font-semibold">
                  <dt>{owesClient ? `Advance — you pay ${clientName} back` : 'Advance'}</dt>
                  <dd className="num text-right">
                    {formatUsd(preview.creditUsd)}
                    {clientRate && owesClient && (
                      <span className="block text-xs font-normal text-muted-foreground">
                        = {formatBdtOf(preview.creditUsd, clientRate)} at ৳{clientRate}
                      </span>
                    )}
                  </dd>
                </div>
              </dl>
            )}
            {live && owesClient && dec(preview.dueUsd).gt(0) && (
              <p className="text-xs text-muted-foreground">
                {clientName} has both a due and an advance (on different ad accounts). To settle
                one against the other, use Adjust advance before closing.
              </p>
            )}

            {summary && !live && (
              <dl className="divide-y rounded-md border text-sm" data-testid="close-summary">
                <div className="flex justify-between gap-3 px-3 py-2">
                  <dt>{dec(summary.dueUsd).lt(0) ? 'Credit they hold now' : 'They owe now'}</dt>
                  <dd className="num">{formatUsd(dec(summary.dueUsd).abs().toFixed(2))}</dd>
                </div>
                <div className="flex justify-between gap-3 px-3 py-2">
                  <dt>Unused balance credited back</dt>
                  <dd className="num">−{formatUsd(summary.creditedUsd)}</dd>
                </div>
                {dec(summary.overUsd).gt(0) && (
                  <div className="flex items-center justify-between gap-3 px-3 py-2">
                    <dt>
                      <label className="flex cursor-pointer items-center gap-2">
                        <Checkbox
                          checked={chargeOver}
                          onCheckedChange={(v) => setChargeOver(v === true)}
                          aria-label="Charge spend past the billed limit"
                        />
                        Charge spend past the billed limit
                      </label>
                    </dt>
                    <dd className={`num ${chargeOver ? '' : 'text-muted-foreground line-through'}`}>
                      +{formatUsd(summary.overUsd)}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between gap-3 bg-muted/50 px-3 py-2 font-semibold">
                  <dt>
                    {owesClient
                      ? `You pay ${clientName} back`
                      : dec(summary.owedByClientUsd).gt(0)
                        ? `${clientName} still owes you`
                        : 'Settled'}
                  </dt>
                  <dd className="num text-right">
                    {formatUsd(owesClient ? summary.paybackUsd : summary.owedByClientUsd)}
                    {clientRate && (owesClient || dec(summary.owedByClientUsd).gt(0)) && (
                      <span className="block text-xs font-normal text-muted-foreground">
                        = {formatBdtOf(owesClient ? summary.paybackUsd : summary.owedByClientUsd, clientRate)} at ৳
                        {clientRate}
                      </span>
                    )}
                  </dd>
                </div>
              </dl>
            )}

            {!live && !chargeOver && summary && dec(summary.overUsd).gt(0) && (
              <p className="text-xs text-muted-foreground">
                Not charged: the {formatUsd(summary.overUsd)} stays on those accounts, and whoever gets them
                next starts past their limit.
              </p>
            )}

            {owesClient &&
              (preview.canPayback ? (
                <div className="space-y-3 rounded-md border p-3">
                  <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
                    <Checkbox checked={recordPayback} onCheckedChange={(v) => setRecordPayback(v === true)} />
                    Record the payback now
                  </label>
                  {recordPayback ? (
                    <PaybackFields
                      idPrefix="close-payback"
                      maxUsd={paybackDue}
                      amount={amount}
                      onAmount={setAmount}
                      rate={rate}
                      onRate={setRate}
                      method={method}
                      onMethod={setMethod}
                      reference={reference}
                      onReference={setReference}
                    />
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      {clientName} keeps a credit of {formatUsd(paybackDue)}. Record it later with Pay back.
                    </p>
                  )}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {clientName} keeps a credit of {formatUsd(paybackDue)}. Someone with Approve payments records
                  the payback with Pay back.
                </p>
              ))}

            {preview.client.status === 'ACTIVE' && (
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <Checkbox checked={deactivate} onCheckedChange={(v) => setDeactivate(v === true)} />
                Mark {clientName} inactive (no new accounts can be assigned)
              </label>
            )}

            {preview.blockers.length > 0 && (
              <ul
                className="list-disc space-y-1 rounded-md border border-danger/40 bg-danger-bg p-3 pl-7 text-sm text-danger"
                role="alert"
              >
                {preview.blockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            )}
            {!preview.canClose && (
              <p className="text-sm text-danger" role="alert">
                Closing a client takes Assign ad accounts and Create adjustments — your role doesn&apos;t have
                both.
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={!canSubmit || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending && <Loader2 className="size-4 animate-spin" />}
            Close client
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
