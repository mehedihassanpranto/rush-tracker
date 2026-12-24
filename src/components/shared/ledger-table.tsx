import { RotateCcw } from 'lucide-react'
import { formatBdt, formatUsd } from '@/lib/money/money'
import { StatusBadge } from '@/components/shared/status-badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import type { LedgerEntryWithBalance } from '@/types/domain'

function fmtDate(value: string): string {
  return new Date(value).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

/** The taka on the row as recorded — whichever side it was on. */
function recordedTaka(e: LedgerEntryWithBalance): string {
  if (Number(e.debit_bdt) > 0) return formatBdt(e.debit_bdt)
  if (Number(e.credit_bdt) > 0) return formatBdt(e.credit_bdt)
  return '—'
}

/**
 * Ledger table with running balance (spec §36, §37), in DOLLARS — the
 * ledger's authoritative amounts (docs/USD_SWITCH.md). "Taka recorded" is
 * the taka written on the row when it happened (a payment's taka, a top-up's
 * taka at its rate) — a record, never used to work out a balance. Optionally
 * shows a per-row reverse action for admins with adjustments.create.
 */
export function LedgerTable({
  entries,
  showBalance = true,
  onReverse,
}: {
  entries: Array<LedgerEntryWithBalance>
  showBalance?: boolean
  onReverse?: (entry: LedgerEntryWithBalance) => void
}) {
  const cols = 7 + (showBalance ? 1 : 0) + (onReverse ? 1 : 0)
  return (
    <Card className="p-0">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Transaction</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Description</TableHead>
            <TableHead className="text-right">Debit (USD)</TableHead>
            <TableHead className="text-right">Credit (USD)</TableHead>
            <TableHead className="text-right whitespace-nowrap">Taka recorded</TableHead>
            {showBalance && <TableHead className="text-right">Balance (USD)</TableHead>}
            <TableHead>Date</TableHead>
            {onReverse && <TableHead className="text-right">Actions</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {entries.length === 0 && (
            <TableRow>
              <TableCell colSpan={cols}>
                <div className="py-8 text-center text-sm text-muted-foreground">
                  No transactions yet.
                </div>
              </TableCell>
            </TableRow>
          )}
          {entries.map((e) => (
            <TableRow key={e.id}>
              <TableCell className="font-mono text-xs">
                {e.transaction_number}
              </TableCell>
              <TableCell>
                <StatusBadge status={e.type} />
              </TableCell>
              <TableCell className="max-w-xs truncate text-muted-foreground">
                {e.description ?? '—'}
              </TableCell>
              <TableCell className="num text-right">
                {Number(e.debit_usd) > 0 ? formatUsd(e.debit_usd) : '—'}
              </TableCell>
              <TableCell className="num text-right">
                {Number(e.credit_usd) > 0 ? formatUsd(e.credit_usd) : '—'}
              </TableCell>
              <TableCell className="num text-right text-muted-foreground">
                {recordedTaka(e)}
              </TableCell>
              {showBalance && (
                <TableCell className="num text-right font-medium">
                  {formatUsd(e.balance_after_usd)}
                </TableCell>
              )}
              <TableCell className="whitespace-nowrap text-muted-foreground">
                {fmtDate(e.created_at)}
              </TableCell>
              {onReverse && (
                <TableCell className="text-right">
                  {e.type !== 'REVERSAL' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onReverse(e)}
                    >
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
    </Card>
  )
}
