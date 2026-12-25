import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'

import {
  assignAccountFn,
  listActiveClientsFn,
  releaseAccountFn,
  releasePreviewFn,
} from '@/server/ad-accounts/assignment.fns'
import { dec, formatBdt, formatCurrencyAmount, formatUsd } from '@/lib/money/money'
import { cn } from '@/lib/utils'
import { Skeleton } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { AdAccount } from '@/types/domain'

function invalidateAccount(
  queryClient: ReturnType<typeof useQueryClient>,
  accountId: string,
) {
  void queryClient.invalidateQueries({ queryKey: ['ad-accounts'] })
  void queryClient.invalidateQueries({ queryKey: ['ad-account', accountId] })
  void queryClient.invalidateQueries({ queryKey: ['assignment-history', accountId] })
  void queryClient.invalidateQueries({ queryKey: ['clients'] })
  // Assign/transfer/release post credit rows (consumption billing, 000077).
  void queryClient.invalidateQueries({ queryKey: ['consumption'] })
  void queryClient.invalidateQueries({ queryKey: ['transactions'] })
}

/** Assign this (available) account to a chosen client — spec §15. */
export function AssignToClientDialog({
  open,
  onOpenChange,
  account,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  account: AdAccount
}) {
  const queryClient = useQueryClient()
  const listClients = useServerFn(listActiveClientsFn)
  const assign = useServerFn(assignAccountFn)
  const [clientId, setClientId] = useState('')
  const [notes, setNotes] = useState('')

  useEffect(() => {
    if (open) {
      setClientId('')
      setNotes('')
    }
  }, [open])

  const { data: clients } = useQuery({
    queryKey: ['active-clients'],
    queryFn: () => listClients(),
    enabled: open,
  })

  const mutation = useMutation({
    mutationFn: () =>
      assign({
        data: {
          ad_account_id: account.id,
          client_id: clientId,
          notes: notes || undefined,
        },
      }),
    onSuccess: () => {
      toast.success('Account assigned')
      invalidateAccount(queryClient, account.id)
      onOpenChange(false)
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Assign account</DialogTitle>
          <DialogDescription>
            Opening balance {formatUsd(account.current_limit_usd)} carries over
            and creates no due. The account&apos;s USD rate is set to the
            client&apos;s rate.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label>Client</Label>
            <Select value={clientId} onValueChange={setClientId}>
              <SelectTrigger>
                <SelectValue placeholder="Select a client" />
              </SelectTrigger>
              <SelectContent>
                {clients?.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.client_code} — {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label>Notes (optional)</Label>
            <Textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={!clientId || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending && <Loader2 className="size-4 animate-spin" />}
            Assign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Release the active assignment — account returns to Available (spec §17). */
type BalanceChoice = 'REFUND' | 'MOVE' | 'KEEP'

/**
 * Release an account and settle the client's unused balance (migration
 * 000071). The balance is read live from Meta: min(limit, Meta cap) − spent,
 * the same measure as Net Receivable and Move credit. When there is one, the
 * admin must choose: credit it back, move it (Move credit, before releasing),
 * or leave it on the account. No default — the choice is about money.
 */
export function ReleaseDialog({
  open,
  onOpenChange,
  account,
  canMoveCredit = false,
  onMoveCredit,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  account: AdAccount
  /** The admin may use Move credit on this account (permission + Meta link). */
  canMoveCredit?: boolean
  /** Opens Move credit for this account; the release dialog closes first. */
  onMoveCredit?: () => void
}) {
  const queryClient = useQueryClient()
  const release = useServerFn(releaseAccountFn)
  const getPreview = useServerFn(releasePreviewFn)
  const [notes, setNotes] = useState('')
  const [choice, setChoice] = useState<BalanceChoice | null>(null)

  useEffect(() => {
    if (open) {
      setNotes('')
      setChoice(null)
    }
  }, [open])

  const {
    data: preview,
    isLoading: previewLoading,
    error: previewError,
  } = useQuery({
    queryKey: ['release-preview', account.id],
    queryFn: () => getPreview({ data: { ad_account_id: account.id } }),
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })

  // Consumption billing (000077): the client pays for what the account spent,
  // so releasing just takes back the remaining credit — no refund choice.
  const live = preview?.consumptionLive === true
  const bucket = preview?.consumption ?? null
  const unused = !live && preview?.unusedUsd != null ? dec(preview.unusedUsd) : null
  const hasUnused = unused != null && unused.gte(0.01)
  const over = preview?.overLimitUsd != null ? dec(preview.overLimitUsd) : null
  const clientName = preview?.client?.name ?? 'the client'

  const refundDisabledReason = !preview
    ? null
    : !preview.canRefund
      ? "You don't have permission to create adjustments"
      : preview.refundBlocked
  const moveDisabledReason = !preview
    ? null
    : !canMoveCredit || !onMoveCredit
      ? "You don't have permission to move credit on this account"
      : preview.otherAccounts === 0
        ? `${clientName} has no other active ad account`
        : null

  const mutation = useMutation({
    mutationFn: () =>
      release({
        data: {
          ad_account_id: account.id,
          notes: notes || undefined,
          balance_action: !hasUnused ? 'NONE' : choice === 'REFUND' ? 'REFUND' : 'KEEP',
          unused_usd: hasUnused ? Number(preview!.unusedUsd) : undefined,
        },
      }),
    onSuccess: (r) => {
      if (r.refund_bdt && r.meta === 'failed') {
        toast.warning(`Released — ${formatBdt(r.refund_bdt)} credited back`, {
          description:
            "Meta's spend cap couldn't be lowered yet; the automatic retry will try again. See the account for details.",
        })
      } else if (r.refund_bdt) {
        toast.success(`Released — ${formatBdt(r.refund_bdt)} credited back to ${clientName}`)
      } else {
        toast.success('Account released')
      }
      invalidateAccount(queryClient, account.id)
      void queryClient.invalidateQueries({ queryKey: ['client-financials'] })
      void queryClient.invalidateQueries({ queryKey: ['client-net-receivable'] })
      void queryClient.invalidateQueries({ queryKey: ['agency-net-receivable'] })
      void queryClient.invalidateQueries({ queryKey: ['adjustments'] })
      void queryClient.invalidateQueries({ queryKey: ['ledger'] })
      onOpenChange(false)
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })

  const ready = !previewLoading && (Boolean(preview) || Boolean(previewError))
  const needsChoice = hasUnused && choice == null
  const confirm = () => {
    if (choice === 'MOVE' && hasUnused) {
      onOpenChange(false)
      onMoveCredit?.()
      return
    }
    mutation.mutate()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Release account</DialogTitle>
          <DialogDescription>
            Closes {preview?.client ? `${preview.client.name}'s` : 'the current'}{' '}
            assignment and marks {account.account_code} Available. History is preserved.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="rounded-md border p-3 text-sm" data-testid="release-figures">
            {previewLoading ? (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">Reading the account from Meta…</p>
                <Skeleton className="h-14 w-full" />
              </div>
            ) : previewError ? (
              <p className="text-danger">
                {previewError instanceof Error ? previewError.message : "Couldn't load the account"}
              </p>
            ) : preview && live ? (
              <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
                <dt className="text-muted-foreground">Credit assigned</dt>
                <dd className="num text-right">{formatUsd(bucket?.assigned_usd ?? '0')}</dd>
                <dt className="text-muted-foreground">Credit consumed</dt>
                <dd className="num text-right">{formatUsd(bucket?.consumed_usd ?? '0')}</dd>
                <dt className="font-medium">Remaining credit — taken back</dt>
                <dd className="num text-right font-medium">
                  {formatUsd(
                    dec(bucket?.remaining_usd ?? 0).gt(0) ? (bucket?.remaining_usd ?? '0') : '0',
                  )}
                </dd>
                <dt className="text-muted-foreground">Outstanding due on this account</dt>
                <dd className="num text-right">
                  {formatUsd(bucket?.due_usd ?? '0')}
                  {bucket?.due_bdt != null && dec(bucket.due_usd).gt(0) && (
                    <span className="block text-xs text-muted-foreground">
                      ≈ {formatBdt(bucket.due_bdt)}
                    </span>
                  )}
                </dd>
                {bucket && dec(bucket.advance_usd).gt(0) && (
                  <>
                    <dt className="text-muted-foreground">Advance on this account</dt>
                    <dd className="num text-right">{formatUsd(bucket.advance_usd)}</dd>
                  </>
                )}
              </dl>
            ) : preview ? (
              <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
                <dt className="text-muted-foreground">Billed limit</dt>
                <dd className="num text-right">{formatUsd(preview.limitUsd)}</dd>
                {preview.meta.ok && (
                  <>
                    <dt className="text-muted-foreground">Meta spend cap</dt>
                    <dd className="num text-right">
                      {preview.meta.spendCap == null
                        ? 'None'
                        : formatCurrencyAmount(preview.meta.spendCap, preview.meta.currency)}
                    </dd>
                    <dt className="text-muted-foreground">Spent on Meta</dt>
                    <dd className="num text-right">
                      {formatCurrencyAmount(preview.meta.amountSpent ?? '0', preview.meta.currency)}
                    </dd>
                  </>
                )}
                {unused != null && (
                  <>
                    <dt className="font-medium">Unused balance</dt>
                    <dd className="num text-right font-medium">
                      {formatUsd(preview.unusedUsd!)}
                      {hasUnused && preview.unusedBdt && (
                        <span className="block text-xs font-normal text-muted-foreground">
                          ≈ {formatBdt(preview.unusedBdt)}
                        </span>
                      )}
                    </dd>
                  </>
                )}
              </dl>
            ) : null}
          </div>

          {preview && live && (
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>
                Today&apos;s spend is read from Meta first, so {clientName} is billed for
                everything spent up to the release. The due and any advance stay with{' '}
                {clientName}; the remaining credit leaves with the account.
              </p>
              {bucket && dec(bucket.remaining_usd).gt(0) && !moveDisabledReason && (
                <p>
                  Want the remaining credit on another of {clientName}&apos;s accounts
                  instead?{' '}
                  <button
                    type="button"
                    className="font-medium text-primary underline-offset-4 hover:underline"
                    onClick={() => {
                      onOpenChange(false)
                      onMoveCredit?.()
                    }}
                  >
                    Move credit first
                  </button>
                  .
                </p>
              )}
            </div>
          )}

          {preview && !live && !preview.meta.ok && (
            <p className="text-sm text-muted-foreground">
              {preview.meta.reason}, so the unused balance can&apos;t be worked out. The
              account will be released without settling it.
            </p>
          )}
          {!live && preview?.meta.ok && unused == null && preview.refundBlocked && (
            <p className="text-sm text-muted-foreground">
              {preview.refundBlocked}, so the unused balance can&apos;t be worked out. The
              account will be released without settling it.
            </p>
          )}

          {!live && over != null && over.gte(0.01) && (
            <p className="rounded-md border border-danger/40 bg-danger-bg p-3 text-sm text-danger" role="alert">
              {clientName} spent {formatUsd(over.toFixed(2))} past the billed limit. That
              isn&apos;t billed yet, and releasing won&apos;t bill it — raise the limit or post
              an adjustment first if it should be.
            </p>
          )}

          {hasUnused && preview && (
            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-medium">
                What happens to the unused {formatUsd(preview.unusedUsd!)}?
              </legend>
              <BalanceOption
                value="REFUND"
                checked={choice === 'REFUND'}
                onSelect={setChoice}
                disabledReason={refundDisabledReason}
                title={`Credit it back to ${clientName}`}
                description={`Lowers their due by ${formatBdt(preview.unusedBdt ?? '0')} (at ৳${preview.usdRate}/USD) and the account's limit by ${formatUsd(preview.unusedUsd!)}, then lowers the spend cap on Meta. Pause the account's ads first if they're still running.`}
              />
              <BalanceOption
                value="MOVE"
                checked={choice === 'MOVE'}
                onSelect={setChoice}
                disabledReason={moveDisabledReason}
                title={`Move it to another of ${clientName}'s accounts`}
                description={
                  preview.isPlatform
                    ? 'Opens Move credit. On a platform account the platform carries the move out — release this account once it has.'
                    : 'Opens Move credit. Release this account after the move.'
                }
              />
              <BalanceOption
                value="KEEP"
                checked={choice === 'KEEP'}
                onSelect={setChoice}
                disabledReason={null}
                title="Leave it on the account"
                description={`Nothing is credited. Whoever gets this account next can spend the ${formatUsd(preview.unusedUsd!)} without being billed for it.`}
              />
            </fieldset>
          )}

          <div className="space-y-2">
            <Label htmlFor="release-notes">Notes (optional)</Label>
            <Textarea
              id="release-notes"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant={choice === 'MOVE' && hasUnused ? 'default' : 'destructive'}
            disabled={!ready || needsChoice || mutation.isPending}
            onClick={confirm}
          >
            {mutation.isPending && <Loader2 className="size-4 animate-spin" />}
            {choice === 'MOVE' && hasUnused
              ? 'Open Move credit'
              : choice === 'REFUND' && hasUnused
                ? 'Release and credit back'
                : 'Release'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function BalanceOption({
  value,
  checked,
  onSelect,
  disabledReason,
  title,
  description,
}: {
  value: BalanceChoice
  checked: boolean
  onSelect: (value: BalanceChoice) => void
  disabledReason: string | null
  title: string
  description: string
}) {
  const disabled = disabledReason != null
  return (
    <label
      className={cn(
        'flex gap-3 rounded-md border p-3 text-sm transition-colors',
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-muted/50',
        checked && 'border-primary bg-primary/5',
      )}
    >
      <input
        type="radio"
        name="release-balance"
        value={value}
        checked={checked}
        disabled={disabled}
        onChange={() => onSelect(value)}
        className="mt-0.5 size-4 shrink-0 accent-primary"
      />
      <span className="space-y-0.5">
        <span className="block font-medium">{title}</span>
        <span className="block text-muted-foreground">
          {disabled ? disabledReason : description}
        </span>
      </span>
    </label>
  )
}
