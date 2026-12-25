import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { Loader2, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'

import { myTransactionsFn, transactionsFn } from '@/server/finance/consumption.fns'
import { reverseLedgerEntryFn } from '@/server/adjustments/adjustment.fns'
import { LEDGER_TYPE_LABEL } from '@/lib/finance/consumption'
import { formatUsd } from '@/lib/money/money'
import { StatusBadge } from '@/components/shared/status-badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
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
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import type { TransactionRow } from '@/lib/finance/consumption'

/**
 * Transaction history on consumption billing (migration 000077): every ledger
 * row with its type, account, amount, the document behind it, who posted it
 * and whether it was reversed. Filters: type, date range, ad account. No
 * running balance — a top-up assigns credit, it isn't money owed, so the
 * balances live in the summaries instead.
 */

const ALL = '__all__'
/** Rows the system posts from assignments and credit moves — corrected with a
 * credit adjustment, never reversed by hand (the database refuses too). */
const SYSTEM_TYPES = new Set(['CREDIT_ASSIGNMENT', 'ASSIGNMENT_REVERSAL', 'CREDIT_TRANSFER_OUT', 'CREDIT_TRANSFER_IN'])
const OWNER_REVERSAL_TYPES = new Set(['ADJUSTMENT_DEBIT', 'ADJUSTMENT_CREDIT', 'CREDIT_ADJUSTMENT'])

function fmtDate(value: string): string {
  return new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

export function TransactionHistory({
  mode,
  accounts,
  clients,
  reverse,
}: {
  mode: { kind: 'agency'; clientId?: string; showClient?: boolean } | { kind: 'client' }
  /** Accounts offered in the account filter. */
  accounts: Array<{ id: string; code: string | null; name: string | null }>
  /** Agency-wide view: clients offered in a client filter. */
  clients?: Array<{ id: string; code: string; name: string }>
  /** Agency only: who may reverse what (the database enforces the same). */
  reverse?: { allowed: boolean; isOwner: boolean }
}) {
  const listAgency = useServerFn(transactionsFn)
  const listMine = useServerFn(myTransactionsFn)
  const [type, setType] = useState(ALL)
  const [account, setAccount] = useState(ALL)
  const [client, setClient] = useState(ALL)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [target, setTarget] = useState<TransactionRow | null>(null)

  const filter = {
    type: type === ALL ? undefined : type,
    account_id: account === ALL ? undefined : account,
    from: from || undefined,
    to: to || undefined,
  }
  const clientId =
    mode.kind === 'agency' ? (mode.clientId ?? (client === ALL ? undefined : client)) : undefined
  const { data, isLoading } = useQuery({
    queryKey: ['transactions', mode.kind, clientId ?? null, filter],
    queryFn: () =>
      mode.kind === 'agency'
        ? listAgency({ data: { ...filter, client_id: clientId } })
        : listMine({ data: filter }),
  })
  const clientFilter = mode.kind === 'agency' && !mode.clientId && !!clients
  const showClient = mode.kind === 'agency' && !!mode.showClient
  const canReverseRow = (r: TransactionRow) =>
    !!reverse?.allowed &&
    r.type !== 'REVERSAL' &&
    !r.reversed &&
    !SYSTEM_TYPES.has(r.type) &&
    (!OWNER_REVERSAL_TYPES.has(r.type) || reverse.isOwner)
  const cols = 8 + (showClient ? 1 : 0) + (reverse?.allowed ? 1 : 0)

  return (
    <div className="space-y-3">
      <div className={`grid grid-cols-2 gap-3 ${clientFilter ? 'sm:grid-cols-3 lg:grid-cols-5' : 'sm:grid-cols-4'}`}>
        {clientFilter && (
          <div className="grid gap-1.5">
            <Label htmlFor="tx-client" className="text-xs text-muted-foreground">Client</Label>
            <Select value={client} onValueChange={setClient}>
              <SelectTrigger id="tx-client" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All clients</SelectItem>
                {clients!.map((c) => (
                  <SelectItem key={c.id} value={c.id}>{`${c.code} ${c.name}`}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="grid gap-1.5">
          <Label htmlFor="tx-type" className="text-xs text-muted-foreground">Type</Label>
          <Select value={type} onValueChange={setType}>
            <SelectTrigger id="tx-type" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All types</SelectItem>
              {Object.entries(LEDGER_TYPE_LABEL).map(([k, v]) => (
                <SelectItem key={k} value={k}>{v}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="tx-account" className="text-xs text-muted-foreground">Ad account</Label>
          <Select value={account} onValueChange={setAccount}>
            <SelectTrigger id="tx-account" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All accounts</SelectItem>
              {accounts.map((a) => (
                <SelectItem key={a.id} value={a.id}>{`${a.code ?? ''} ${a.name ?? ''}`.trim()}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="tx-from" className="text-xs text-muted-foreground">From</Label>
          <Input id="tx-from" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="tx-to" className="text-xs text-muted-foreground">To</Label>
          <Input id="tx-to" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
        </div>
      </div>

      <Card className="p-0">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Transaction</TableHead>
                <TableHead>Type</TableHead>
                {showClient && <TableHead>Client</TableHead>}
                <TableHead>Account</TableHead>
                <TableHead className="text-right">Amount (USD)</TableHead>
                <TableHead>Reference</TableHead>
                <TableHead>Description</TableHead>
                <TableHead>Posted by</TableHead>
                {reverse?.allowed && <TableHead className="text-right">Actions</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading && (
                <TableRow>
                  <TableCell colSpan={cols}>
                    <Skeleton className="h-8 w-full" />
                  </TableCell>
                </TableRow>
              )}
              {!isLoading && (data?.length ?? 0) === 0 && (
                <TableRow>
                  <TableCell colSpan={cols}>
                    <div className="py-8 text-center text-sm text-muted-foreground">No transactions match.</div>
                  </TableCell>
                </TableRow>
              )}
              {data?.map((r) => (
                <TableRow key={r.id} className={r.reversed ? 'opacity-60' : undefined}>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{fmtDate(r.created_at)}</TableCell>
                  <TableCell className="font-mono text-xs">{r.transaction_number}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1">
                      <StatusBadge status={r.type} label={LEDGER_TYPE_LABEL[r.type] ?? undefined} />
                      {r.reversed && <StatusBadge status="REVERSED" />}
                    </div>
                  </TableCell>
                  {showClient && (
                    <TableCell className="whitespace-nowrap">
                      <span className="font-mono text-xs text-muted-foreground">{r.client_code}</span> {r.client_name}
                    </TableCell>
                  )}
                  <TableCell className="font-mono text-xs">{r.account_code ?? '—'}</TableCell>
                  <TableCell className="num text-right">{formatUsd(r.amount_usd)}</TableCell>
                  <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">{r.reference ?? '—'}</TableCell>
                  <TableCell className="max-w-xs truncate text-muted-foreground" title={r.description ?? undefined}>
                    {r.description ?? '—'}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{r.created_by_name ?? 'System'}</TableCell>
                  {reverse?.allowed && (
                    <TableCell className="text-right">
                      {canReverseRow(r) && (
                        <Button size="sm" variant="ghost" onClick={() => setTarget(r)}>
                          <RotateCcw className="size-4" />
                          Reverse
                        </Button>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>
      {data && data.length >= 500 && (
        <p className="text-xs text-muted-foreground">Showing the newest 500 — narrow the filters to see older ones.</p>
      )}
      {reverse?.allowed && <ReverseTransactionDialog row={target} onClose={() => setTarget(null)} />}
    </div>
  )
}

function ReverseTransactionDialog({ row, onClose }: { row: TransactionRow | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  const reverse = useServerFn(reverseLedgerEntryFn)
  const [reason, setReason] = useState('')
  const mutation = useMutation({
    mutationFn: () => reverse({ data: { ledger_id: row!.id, reason: reason.trim() } }),
    onSuccess: () => {
      toast.success('Transaction reversed')
      void queryClient.invalidateQueries({ queryKey: ['transactions'] })
      void queryClient.invalidateQueries({ queryKey: ['consumption'] })
      void queryClient.invalidateQueries({ queryKey: ['adjustments'] })
      setReason('')
      onClose()
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })
  return (
    <Dialog open={!!row} onOpenChange={(o) => { if (!o) { setReason(''); onClose() } }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Reverse {row?.transaction_number}</DialogTitle>
          <DialogDescription>
            {row ? `${LEDGER_TYPE_LABEL[row.type] ?? row.type}, ${formatUsd(row.amount_usd)}.` : ''} The original
            stays in the history; a reversing entry cancels it.
            {row?.type.startsWith('ADVANCE_ADJUSTMENT') ? ' Both sides of the advance move are reversed together.' : ''}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <Label htmlFor="rev-reason">Reason</Label>
          <Textarea id="rev-reason" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={!reason.trim() || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending && <Loader2 className="size-4 animate-spin" />}
            Reverse
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
