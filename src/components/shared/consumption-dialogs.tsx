import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { ArrowRight, Loader2 } from 'lucide-react'
import { toast } from 'sonner'

import {
  allocatePaymentFn,
  billingAdjustmentFn,
  creditAdjustmentFn,
  postAdvanceAdjustmentFn,
  requestMyAdvanceAdjustmentFn,
} from '@/server/finance/consumption.fns'
import { advanceMovePreview } from '@/lib/finance/consumption'
import { dec, formatUsd } from '@/lib/money/money'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { ConsumptionBucket } from '@/lib/finance/consumption'

/**
 * Consumption-billing actions (migration 000077). Each dialog shows what will
 * change before it's confirmed; the database re-checks every cap under row
 * locks, so these previews are a courtesy, never the guard.
 */

const USD_RE = /^\d+(\.\d{1,2})?$/

function accountLabel(b: Pick<ConsumptionBucket, 'account_code' | 'account_name'>): string {
  return `${b.account_code ?? ''} ${b.account_name ?? ''}`.trim()
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong'
}

/** Everything that shows these figures. */
function useInvalidateConsumption() {
  const queryClient = useQueryClient()
  return () => {
    void queryClient.invalidateQueries({ queryKey: ['consumption'] })
    void queryClient.invalidateQueries({ queryKey: ['client-ledger'] })
    void queryClient.invalidateQueries({ queryKey: ['transactions'] })
    void queryClient.invalidateQueries({ queryKey: ['advance-adjustments'] })
    void queryClient.invalidateQueries({ queryKey: ['adjustments'] })
  }
}

// ---------------------------------------------------------------------------
// Adjust advance
// ---------------------------------------------------------------------------

/**
 * Move advance from one of a client's ad accounts onto another's due. The
 * agency posts it straight away (on the client's behalf); a client asks, and
 * the agency approves.
 */
export function AdjustAdvanceDialog({
  open,
  onOpenChange,
  buckets,
  mode,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  buckets: Array<ConsumptionBucket>
  mode: { kind: 'agency'; clientId: string } | { kind: 'client' }
}) {
  const invalidate = useInvalidateConsumption()
  const post = useServerFn(postAdvanceAdjustmentFn)
  const request = useServerFn(requestMyAdvanceAdjustmentFn)
  const accounts = buckets.filter((b) => b.ad_account_id != null)
  const sources = accounts.filter((b) => Number(b.advance_usd) > 0)
  const targets = accounts.filter((b) => Number(b.due_usd) > 0)

  const [source, setSource] = useState('')
  const [target, setTarget] = useState('')
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [key, setKey] = useState('')

  useEffect(() => {
    if (!open) return
    setSource(sources.length === 1 ? (sources[0].ad_account_id as string) : '')
    setTarget(targets.length === 1 ? (targets[0].ad_account_id as string) : '')
    setAmount('')
    setNote('')
    // One key per dialog opening: a double click posts once.
    setKey(crypto.randomUUID())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const src = accounts.find((b) => b.ad_account_id === source)
  const dst = accounts.find((b) => b.ad_account_id === target)
  const preview = src && dst ? advanceMovePreview(src, dst, amount) : null
  const max = src && dst ? dec(src.advance_usd).lt(dec(dst.due_usd)) ? src.advance_usd : dst.due_usd : null

  const mutation = useMutation({
    mutationFn: () => {
      const input = {
        source_account_id: source,
        target_account_id: target,
        amount_usd: amount.trim(),
        note: note.trim() || undefined,
        idempotency_key: key,
      }
      return mode.kind === 'agency'
        ? post({ data: { ...input, client_id: mode.clientId } })
        : request({ data: input }).then(() => undefined)
    },
    onSuccess: () => {
      toast.success(mode.kind === 'agency' ? 'Advance moved' : 'Request sent to your agency')
      invalidate()
      onOpenChange(false)
    },
    onError: (err) => toast.error(errorText(err)),
  })

  const none = sources.length === 0 || targets.length === 0
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Adjust advance</DialogTitle>
          <DialogDescription>
            Use advance paid on one ad account to settle the due on another account of the same
            client.{mode.kind === 'client' ? ' Your agency approves it before anything moves.' : ''}
          </DialogDescription>
        </DialogHeader>

        {none ? (
          <p className="text-sm text-muted-foreground">
            {sources.length === 0
              ? 'No ad account has an advance to move.'
              : 'No ad account has a due to settle.'}
          </p>
        ) : (
          <div className="grid gap-4">
            <div className="grid gap-2">
              <Label htmlFor="adv-source">From (account with advance)</Label>
              <Select value={source} onValueChange={setSource}>
                <SelectTrigger id="adv-source" className="w-full">
                  <SelectValue placeholder="Choose an account" />
                </SelectTrigger>
                <SelectContent>
                  {sources.map((b) => (
                    <SelectItem key={b.ad_account_id} value={b.ad_account_id as string}>
                      {accountLabel(b)} — advance {formatUsd(b.advance_usd)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="adv-target">To (account with a due)</Label>
              <Select value={target} onValueChange={setTarget}>
                <SelectTrigger id="adv-target" className="w-full">
                  <SelectValue placeholder="Choose an account" />
                </SelectTrigger>
                <SelectContent>
                  {targets
                    .filter((b) => b.ad_account_id !== source)
                    .map((b) => (
                      <SelectItem key={b.ad_account_id} value={b.ad_account_id as string}>
                        {accountLabel(b)} — due {formatUsd(b.due_usd)}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="adv-amount">Amount (USD)</Label>
              <div className="flex gap-2">
                <Input
                  id="adv-amount"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
                {max && (
                  <Button type="button" variant="outline" onClick={() => setAmount(dec(max).toFixed(2))}>
                    Max {formatUsd(max)}
                  </Button>
                )}
              </div>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="adv-note">Note (optional)</Label>
              <Textarea id="adv-note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
            </div>

            {src && dst && (
              <div className="grid gap-2 rounded-md border p-3 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">{accountLabel(src)} — advance</span>
                  <span className="num flex items-center gap-1.5">
                    {formatUsd(src.advance_usd)}
                    <ArrowRight className="size-3.5 text-muted-foreground" />
                    {preview?.valid ? formatUsd(preview.sourceAdvanceAfter) : '—'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">{accountLabel(dst)} — due</span>
                  <span className="num flex items-center gap-1.5">
                    {formatUsd(dst.due_usd)}
                    <ArrowRight className="size-3.5 text-muted-foreground" />
                    {preview?.valid ? formatUsd(preview.targetDueAfter) : '—'}
                  </span>
                </div>
                {amount.trim() !== '' && !preview?.valid && (
                  <p className="text-xs text-red-600 dark:text-red-400">
                    Enter up to {max ? formatUsd(max) : '—'}: no more than the advance on the first
                    account or the due on the second.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={none || !preview?.valid || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending && <Loader2 className="size-4 animate-spin" />}
            {mode.kind === 'agency' ? 'Move advance' : 'Send request'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Apply unallocated money to an account
// ---------------------------------------------------------------------------

export function AllocatePaymentDialog({
  open,
  onOpenChange,
  clientId,
  unallocatedUsd,
  buckets,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  clientId: string
  unallocatedUsd: string
  buckets: Array<ConsumptionBucket>
}) {
  const invalidate = useInvalidateConsumption()
  const allocate = useServerFn(allocatePaymentFn)
  const owing = buckets.filter((b) => b.ad_account_id != null && Number(b.due_usd) > 0)
  const all = buckets.filter((b) => b.ad_account_id != null)
  const [account, setAccount] = useState('')
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')

  useEffect(() => {
    if (!open) return
    setAccount(owing.length === 1 ? (owing[0].ad_account_id as string) : '')
    setAmount('')
    setNote('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const valid = USD_RE.test(amount.trim()) && dec(amount.trim()).gt(0) && dec(amount.trim()).lte(dec(unallocatedUsd))
  const mutation = useMutation({
    mutationFn: () =>
      allocate({
        data: { client_id: clientId, ad_account_id: account, amount_usd: amount.trim(), note: note.trim() || undefined },
      }),
    onSuccess: () => {
      toast.success('Payment applied')
      invalidate()
      onOpenChange(false)
    },
    onError: (err) => toast.error(errorText(err)),
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Apply unallocated payment</DialogTitle>
          <DialogDescription>
            {formatUsd(unallocatedUsd)} of this client&apos;s payments isn&apos;t tied to an ad account.
            New spend uses it automatically, oldest due first; apply it here to choose the account.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-2">
            <Label htmlFor="alloc-account">Ad account</Label>
            <Select value={account} onValueChange={setAccount}>
              <SelectTrigger id="alloc-account" className="w-full">
                <SelectValue placeholder="Choose an account" />
              </SelectTrigger>
              <SelectContent>
                {all.map((b) => (
                  <SelectItem key={b.ad_account_id} value={b.ad_account_id as string}>
                    {accountLabel(b)} — due {formatUsd(b.due_usd)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="alloc-amount">Amount (USD)</Label>
            <div className="flex gap-2">
              <Input id="alloc-amount" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
              <Button type="button" variant="outline" onClick={() => setAmount(dec(unallocatedUsd).toFixed(2))}>
                All {formatUsd(unallocatedUsd)}
              </Button>
            </div>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="alloc-note">Note (optional)</Label>
            <Input id="alloc-note" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!account || !valid || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending && <Loader2 className="size-4 animate-spin" />}
            Apply
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Owner only: credit adjustment / billing adjustment
// ---------------------------------------------------------------------------

/** Adds or removes ASSIGNED CREDIT on one account — never what's billed. */
export function CreditAdjustmentDialog({
  open,
  onOpenChange,
  clientId,
  buckets,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  clientId: string
  buckets: Array<ConsumptionBucket>
}) {
  const invalidate = useInvalidateConsumption()
  const adjust = useServerFn(creditAdjustmentFn)
  const accounts = buckets.filter((b) => b.ad_account_id != null)
  const [account, setAccount] = useState('')
  const [direction, setDirection] = useState<'ADD' | 'REMOVE'>('ADD')
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')

  useEffect(() => {
    if (!open) return
    setAccount(accounts.length === 1 ? (accounts[0].ad_account_id as string) : '')
    setDirection('ADD')
    setAmount('')
    setReason('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const acc = accounts.find((b) => b.ad_account_id === account)
  const amt = USD_RE.test(amount.trim()) ? dec(amount.trim()) : null
  const after = acc && amt ? dec(acc.assigned_usd).plus(direction === 'ADD' ? amt : amt.neg()) : null
  const tooMuch = !!acc && !!amt && direction === 'REMOVE' && amt.gt(dec(acc.remaining_usd))
  const valid = !!acc && !!amt && amt.gt(0) && !tooMuch && reason.trim().length > 0

  const mutation = useMutation({
    mutationFn: () =>
      adjust({
        data: {
          client_id: clientId,
          ad_account_id: account,
          amount_usd: `${direction === 'REMOVE' ? '-' : ''}${amt!.toFixed(2)}`,
          reason: reason.trim(),
        },
      }),
    onSuccess: () => {
      toast.success('Credit adjusted')
      invalidate()
      onOpenChange(false)
    },
    onError: (err) => toast.error(errorText(err)),
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Credit adjustment</DialogTitle>
          <DialogDescription>
            Changes the ad credit assigned to one account. It never changes what the client is
            billed — use a billing adjustment for that. Agency owner only.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-2">
            <Label htmlFor="cadj-account">Ad account</Label>
            <Select value={account} onValueChange={setAccount}>
              <SelectTrigger id="cadj-account" className="w-full">
                <SelectValue placeholder="Choose an account" />
              </SelectTrigger>
              <SelectContent>
                {accounts.map((b) => (
                  <SelectItem key={b.ad_account_id} value={b.ad_account_id as string}>
                    {accountLabel(b)} — assigned {formatUsd(b.assigned_usd)}, remaining {formatUsd(b.remaining_usd)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-2">
              <Label htmlFor="cadj-dir">Change</Label>
              <Select value={direction} onValueChange={(v) => setDirection(v as 'ADD' | 'REMOVE')}>
                <SelectTrigger id="cadj-dir" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ADD">Add credit</SelectItem>
                  <SelectItem value="REMOVE">Remove credit</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="cadj-amount">Amount (USD)</Label>
              <Input id="cadj-amount" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </div>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="cadj-reason">Reason</Label>
            <Textarea id="cadj-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          {acc && after && (
            <p className="text-sm text-muted-foreground">
              Assigned credit {formatUsd(acc.assigned_usd)} → <span className="num text-foreground">{formatUsd(after.toFixed(2))}</span>
              {tooMuch && (
                <span className="block text-red-600 dark:text-red-400">
                  Only {formatUsd(acc.remaining_usd)} is unused — credit can&apos;t go below what was spent.
                </span>
              )}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!valid || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending && <Loader2 className="size-4 animate-spin" />}
            Post adjustment
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const CLIENT_LEVEL = '__client__'

/** A charge or discount on what the client owes — on one account or the
 * client as a whole. Never touches ad credit. */
export function BillingAdjustmentDialog({
  open,
  onOpenChange,
  clientId,
  buckets,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  clientId: string
  buckets: Array<ConsumptionBucket>
}) {
  const invalidate = useInvalidateConsumption()
  const adjust = useServerFn(billingAdjustmentFn)
  const accounts = useMemo(() => buckets.filter((b) => b.ad_account_id != null), [buckets])
  const [account, setAccount] = useState(CLIENT_LEVEL)
  const [direction, setDirection] = useState<'CHARGE' | 'DISCOUNT'>('DISCOUNT')
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')

  useEffect(() => {
    if (!open) return
    setAccount(CLIENT_LEVEL)
    setDirection('DISCOUNT')
    setAmount('')
    setReason('')
    setNote('')
  }, [open])

  const valid = USD_RE.test(amount.trim()) && dec(amount.trim()).gt(0) && reason.trim().length > 0
  const mutation = useMutation({
    mutationFn: () =>
      adjust({
        data: {
          client_id: clientId,
          ad_account_id: account === CLIENT_LEVEL ? null : account,
          direction,
          amount_usd: amount.trim(),
          reason: reason.trim(),
          internal_note: note.trim() || undefined,
        },
      }),
    onSuccess: () => {
      toast.success('Billing adjustment posted')
      invalidate()
      onOpenChange(false)
    },
    onError: (err) => toast.error(errorText(err)),
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Billing adjustment</DialogTitle>
          <DialogDescription>
            A charge or a discount (or write-off) on what the client owes. It never changes ad
            credit. Agency owner only.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-2">
            <Label htmlFor="badj-account">Applies to</Label>
            <Select value={account} onValueChange={setAccount}>
              <SelectTrigger id="badj-account" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={CLIENT_LEVEL}>The client (no single account)</SelectItem>
                {accounts.map((b) => (
                  <SelectItem key={b.ad_account_id} value={b.ad_account_id as string}>
                    {accountLabel(b)} — due {formatUsd(b.due_usd)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-2">
              <Label htmlFor="badj-dir">Type</Label>
              <Select value={direction} onValueChange={(v) => setDirection(v as 'CHARGE' | 'DISCOUNT')}>
                <SelectTrigger id="badj-dir" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="DISCOUNT">Discount / write-off</SelectItem>
                  <SelectItem value="CHARGE">Charge</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="badj-amount">Amount (USD)</Label>
              <Input id="badj-amount" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </div>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="badj-reason">Reason (the client sees it)</Label>
            <Textarea id="badj-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="badj-note">Internal note (optional)</Label>
            <Input id="badj-note" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!valid || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending && <Loader2 className="size-4 animate-spin" />}
            Post adjustment
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
