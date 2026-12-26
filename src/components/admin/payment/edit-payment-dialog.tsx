import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'

import { editPaymentFn } from '@/server/payments/payment.fns'
import { PAYMENT_METHODS } from '@/schemas/payment'
import { dec, formatBdt, formatUsd } from '@/lib/money/money'
import { formatRate } from '@/lib/money/currency'
import { draftFor, planPaymentEdit } from '@/lib/payments/edit'
import type { EditablePayment, PaymentEditDraft } from '@/lib/payments/edit'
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
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

export interface EditPaymentTarget extends EditablePayment {
  id: string
  payment_number: string
  clientName: string | null
}

/**
 * Edit a payment in any status (000080). Pending: amount, Send to, reference,
 * note — the rate is still chosen when it's approved. Approved: also the USD
 * rate; an amount or rate change corrects the ledger (the original credit is
 * reversed and the corrected one posted). Settled payments need a reason; the
 * page only offers this to whoever may edit (Super Admin for settled ones).
 */
export function EditPaymentDialog({
  payment,
  open,
  onOpenChange,
}: {
  payment: EditPaymentTarget | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const queryClient = useQueryClient()
  const edit = useServerFn(editPaymentFn)
  const [draft, setDraft] = useState<PaymentEditDraft | null>(null)
  // Start from the payment each time the dialog opens — not on every render
  // (callers pass a fresh object each time, which would wipe the typing).
  const [openedFor, setOpenedFor] = useState<string | null>(null)
  const target = open ? (payment?.id ?? null) : null
  if (target !== openedFor) {
    setOpenedFor(target)
    if (target && payment) setDraft(draftFor(payment))
  }

  const mutation = useMutation({
    mutationFn: (patch: ReturnType<typeof planPaymentEdit>['patch']) =>
      edit({
        data: {
          id: payment!.id,
          ...patch,
          // Only ever a list value: an off-list old value is offered but, if
          // kept, isn't a change and isn't sent.
          payment_method: patch.payment_method as (typeof PAYMENT_METHODS)[number] | undefined,
        },
      }),
    onSuccess: async (r) => {
      toast.success(
        r.money_changed
          ? `${payment!.payment_number} corrected — the ledger and the client's balance are updated`
          : `${payment!.payment_number} updated`,
      )
      // Payment lists, its detail, and every balance it can move.
      await queryClient.invalidateQueries()
      onOpenChange(false)
    },
    onError: (e: Error) => toast.error(e.message),
  })

  if (!payment || !draft) return null
  const plan = planPaymentEdit(payment, draft)
  const approved = payment.status === 'APPROVED'
  const pending = payment.status === 'PENDING'
  const set = (k: keyof PaymentEditDraft) => (v: string) => setDraft({ ...draft, [k]: v })
  const methods: Array<string> = [...PAYMENT_METHODS]
  if (payment.payment_method && !methods.includes(payment.payment_method)) {
    methods.unshift(payment.payment_method)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edit {payment.payment_number}</DialogTitle>
          <DialogDescription>
            {payment.clientName ? `${payment.clientName} · ` : ''}
            {payment.status.charAt(0) + payment.status.slice(1).toLowerCase()}
            {approved && ' — changing the amount or rate corrects the client’s ledger.'}
          </DialogDescription>
        </DialogHeader>

        <form
          method="post"
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            if (plan.error == null && plan.changed) mutation.mutate(plan.patch)
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="edit-amount">Amount (৳)</Label>
              <Input
                id="edit-amount"
                type="number"
                inputMode="decimal"
                min="0.01"
                step="0.01"
                value={draft.amount}
                onChange={(e) => set('amount')(e.target.value)}
              />
            </div>
            {approved ? (
              <div className="space-y-2">
                <Label htmlFor="edit-rate">USD rate (৳ per $1)</Label>
                <Input
                  id="edit-rate"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="0.0001"
                  value={draft.rate}
                  onChange={(e) => set('rate')(e.target.value)}
                />
              </div>
            ) : (
              <div className="space-y-2">
                <Label>USD rate</Label>
                <p className="pt-2 text-sm text-muted-foreground">
                  {pending ? 'Set when the payment is approved' : 'Not converted — never approved'}
                </p>
              </div>
            )}
            <div className="space-y-2">
              <Label>Send to</Label>
              <Select value={draft.method || undefined} onValueChange={set('method')}>
                <SelectTrigger aria-label="Send to">
                  <SelectValue placeholder="Choose…" />
                </SelectTrigger>
                <SelectContent>
                  {methods.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-ref">Reference</Label>
              <Input
                id="edit-ref"
                maxLength={200}
                value={draft.reference}
                onChange={(e) => set('reference')(e.target.value)}
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="edit-note">Note</Label>
            <Textarea
              id="edit-note"
              rows={2}
              maxLength={1000}
              value={draft.note}
              onChange={(e) => set('note')(e.target.value)}
            />
          </div>

          {approved && plan.moneyChanged && plan.newUsd != null && (
            <div
              role="status"
              className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
            >
              <p>
                Counts as <span className="num font-medium">{formatUsd(plan.newUsd)}</span>{' '}
                ({formatBdt(draft.amount)} at {formatRate(draft.rate)}) instead of{' '}
                <span className="num">{formatUsd(String(payment.amount_usd ?? 0))}</span>
                {plan.deltaUsd != null && (
                  <>
                    {' '}—{' '}
                    <span className="num font-medium">
                      {dec(plan.deltaUsd).isNegative() ? '−' : '+'}
                      {formatUsd(dec(plan.deltaUsd).abs().toFixed(2))}
                    </span>{' '}
                    to the client&rsquo;s payments.
                  </>
                )}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                The original ledger entry stays, with a reversal and the corrected entry beside it.
                The client is notified.
              </p>
            </div>
          )}

          {!pending && (
            <div className="space-y-2">
              <Label htmlFor="edit-reason">Reason for the change</Label>
              <Textarea
                id="edit-reason"
                rows={2}
                maxLength={500}
                placeholder="Recorded in the audit log"
                value={draft.reason}
                onChange={(e) => set('reason')(e.target.value)}
              />
            </div>
          )}

          {plan.error && <p className="text-xs text-destructive">{plan.error}</p>}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!plan.changed || plan.error != null || mutation.isPending}>
              {mutation.isPending && <Loader2 className="size-4 animate-spin" />}
              {plan.moneyChanged ? 'Correct payment' : 'Save changes'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
