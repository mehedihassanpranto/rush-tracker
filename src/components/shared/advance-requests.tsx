import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { Check, Loader2, X } from 'lucide-react'
import { toast } from 'sonner'

import {
  advanceAdjustmentsFn,
  approveAdvanceAdjustmentFn,
  cancelMyAdvanceAdjustmentFn,
  myAdvanceAdjustmentsFn,
  rejectAdvanceAdjustmentFn,
} from '@/server/finance/consumption.fns'
import type { AdvanceAdjustment } from '@/server/finance/consumption.fns'
import { formatUsd } from '@/lib/money/money'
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
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'

/**
 * Advance adjustment requests (ADV-…): a client asks to move advance from one
 * of its ad accounts onto another's due; the agency approves or rejects. A
 * pending request holds its amount so it can't be promised twice. Shows
 * nothing when there are no requests.
 */
export function AdvanceRequests({
  mode,
}: {
  mode: { kind: 'agency'; clientId: string; canApprove: boolean } | { kind: 'client'; canCancel: boolean }
}) {
  const queryClient = useQueryClient()
  const listAgency = useServerFn(advanceAdjustmentsFn)
  const listMine = useServerFn(myAdvanceAdjustmentsFn)
  const approve = useServerFn(approveAdvanceAdjustmentFn)
  const reject = useServerFn(rejectAdvanceAdjustmentFn)
  const cancel = useServerFn(cancelMyAdvanceAdjustmentFn)
  const [rejecting, setRejecting] = useState<AdvanceAdjustment | null>(null)
  const [reason, setReason] = useState('')

  const { data } = useQuery({
    queryKey: ['advance-adjustments', mode.kind, mode.kind === 'agency' ? mode.clientId : null],
    queryFn: () =>
      mode.kind === 'agency' ? listAgency({ data: { client_id: mode.clientId } }) : listMine(),
  })
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['advance-adjustments'] })
    void queryClient.invalidateQueries({ queryKey: ['consumption'] })
    void queryClient.invalidateQueries({ queryKey: ['transactions'] })
  }
  const act = useMutation({
    mutationFn: (input: { kind: 'approve' | 'reject' | 'cancel'; id: string; reason?: string }) =>
      input.kind === 'approve'
        ? approve({ data: { id: input.id } })
        : input.kind === 'reject'
          ? reject({ data: { id: input.id, reason: input.reason ?? '' } })
          : cancel({ data: { id: input.id } }),
    onSuccess: (_d, input) => {
      toast.success(input.kind === 'approve' ? 'Advance moved' : input.kind === 'reject' ? 'Request rejected' : 'Request cancelled')
      setRejecting(null)
      setReason('')
      refresh()
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })

  if (!data || data.length === 0) return null
  const pending = data.filter((r) => r.status === 'PENDING').length
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">
          Advance adjustment requests{pending > 0 ? ` (${pending} pending)` : ''}
        </CardTitle>
      </CardHeader>
      <CardContent className="divide-y p-0">
        {data.slice(0, 10).map((r) => (
          <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-6 py-3 text-sm">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs text-muted-foreground">{r.request_number}</span>
                <span className="num font-medium">{formatUsd(r.amount_usd)}</span>
                <span className="text-muted-foreground">
                  {r.source_code} → {r.target_code}
                </span>
                <StatusBadge status={r.status} />
              </div>
              <p className="text-xs text-muted-foreground">
                Asked by {r.requested_by_name ?? 'the agency'}, {new Date(r.requested_at).toLocaleDateString()}
                {r.reviewed_by_name ? ` · ${r.status.toLowerCase()} by ${r.reviewed_by_name}` : ''}
                {r.rejection_reason ? ` — ${r.rejection_reason}` : ''}
                {r.note ? ` · “${r.note}”` : ''}
              </p>
            </div>
            {r.status === 'PENDING' && mode.kind === 'agency' && mode.canApprove && (
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => setRejecting(r)} disabled={act.isPending}>
                  <X className="size-4" />
                  Reject
                </Button>
                <Button size="sm" onClick={() => act.mutate({ kind: 'approve', id: r.id })} disabled={act.isPending}>
                  {act.isPending ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
                  Approve
                </Button>
              </div>
            )}
            {r.status === 'PENDING' && mode.kind === 'client' && mode.canCancel && (
              <Button size="sm" variant="outline" onClick={() => act.mutate({ kind: 'cancel', id: r.id })} disabled={act.isPending}>
                Cancel request
              </Button>
            )}
          </div>
        ))}
      </CardContent>

      <Dialog open={!!rejecting} onOpenChange={(o) => { if (!o) setRejecting(null) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Reject {rejecting?.request_number}</DialogTitle>
            <DialogDescription>The client sees the reason.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="adv-reject">Reason</Label>
            <Textarea id="adv-reject" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRejecting(null)}>Cancel</Button>
            <Button
              disabled={!reason.trim() || act.isPending}
              onClick={() => rejecting && act.mutate({ kind: 'reject', id: rejecting.id, reason: reason.trim() })}
            >
              Reject
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}
