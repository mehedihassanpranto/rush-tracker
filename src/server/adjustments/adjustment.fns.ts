import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import { requireAdmin } from '@/server/auth/guards.server'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import { adjustmentCreateSchema, reverseSchema } from '@/schemas/adjustment'
import type { AdjustmentWithClient } from '@/types/domain'
import { consumptionLive } from '@/server/finance/consumption.service'
import { writeAudit } from '@/server/audit/audit.service'
import { UserError } from '@/lib/errors/user-error'

function friendlyRpcError(message: string): string {
  return message.replace(/^.*?:\s*/, '').trim() || message
}

export const listAdjustmentsFn = createServerFn({ method: 'GET' })
  .validator(z.object({ client_id: z.uuid().optional() }))
  .handler(async ({ data }): Promise<Array<AdjustmentWithClient>> => {
    const actor = await requireAdmin(PERMISSIONS.ADJUSTMENTS_VIEW)
    const admin = getSupabaseAdminClient()
    let query = admin
      .from('adjustments')
      .select(
        'id, adjustment_number, client_id, type, amount_bdt, amount_usd, usd_rate, reference_type, reference_id, reason, internal_note, created_at, client:clients(id, client_code, name)',
      )
      .eq('organization_id', actor.organizationId)
      .order('created_at', { ascending: false })
      .limit(200)
    if (data.client_id) query = query.eq('client_id', data.client_id)

    const { data: rows, error } = await query
    if (error) throw new Error(error.message)
    return rows as unknown as Array<AdjustmentWithClient>
  })

export const createAdjustmentFn = createServerFn({ method: 'POST' })
  .validator(adjustmentCreateSchema)
  .handler(async ({ data }): Promise<{ adjustment_id: string }> => {
    const actor = await requireAdmin(PERMISSIONS.ADJUSTMENTS_CREATE)
    const admin = getSupabaseAdminClient()

    // Consumption billing (000077): a change to what's owed is a billing
    // adjustment — agency owner only (the RPC enforces it too), optionally on
    // one ad account.
    if (await consumptionLive(admin, actor.organizationId)) {
      if (actor.role !== 'SUPER_ADMIN') {
        throw new UserError('Only the agency owner can change what a client owes')
      }
      const { data: ledgerId, error } = await admin.rpc('create_billing_adjustment', {
        p_organization_id: actor.organizationId,
        p_client_id: data.client_id,
        p_ad_account_id: data.ad_account_id ?? null,
        p_direction: data.type === 'ADD_DUE' ? 'CHARGE' : 'DISCOUNT',
        p_amount_usd: data.amount_usd,
        p_reason: data.reason,
        p_internal_note: data.internal_note ?? null,
        p_actor: actor.id,
      })
      if (error) {
        const coded = /^[A-Z_]+:\s*(.+)$/s.exec(error.message)
        throw coded ? new UserError(coded[1].trim()) : new Error(error.message)
      }
      await writeAudit({
        actorUserId: actor.id,
        action: 'BILLING_ADJUSTMENT_POSTED',
        entityType: 'CLIENT',
        entityId: data.client_id,
        newValues: { ledger_id: ledgerId, ...data },
        organizationId: actor.organizationId,
      })
      const { data: adj } = await admin
        .from('adjustments')
        .select('id')
        .eq('ledger_entry_id', ledgerId as string)
        .maybeSingle()
      return { adjustment_id: ((adj as { id: string } | null)?.id ?? ledgerId) as string }
    }

    if (data.ad_account_id) {
      throw new UserError('Adjustments can\u2019t be tied to an ad account yet')
    }
    const { data: id, error } = await admin.rpc('create_adjustment', {
      p_client_id: data.client_id,
      p_type: data.type,
      // Dollars in; the RPC records taka = dollars × the client's rate. The
      // taka-only path (p_amount) is left for old code during a deploy.
      p_amount: null,
      p_amount_usd: data.amount_usd,
      p_reason: data.reason,
      p_internal_note: data.internal_note ?? null,
      p_actor: actor.id,
      p_organization_id: actor.organizationId,
    })
    if (error) throw new Error(friendlyRpcError(error.message))
    return { adjustment_id: id as string }
  })

export const reverseLedgerEntryFn = createServerFn({ method: 'POST' })
  .validator(reverseSchema)
  .handler(async ({ data }): Promise<{ reversal_ledger_id: string }> => {
    const actor = await requireAdmin(PERMISSIONS.ADJUSTMENTS_CREATE)
    const admin = getSupabaseAdminClient()
    const { data: id, error } = await admin.rpc('reverse_financial_transaction', {
      p_ledger_id: data.ledger_id,
      p_reason: data.reason,
      p_actor: actor.id,
      p_organization_id: actor.organizationId,
    })
    if (error) throw new Error(friendlyRpcError(error.message))
    return { reversal_ledger_id: id as string }
  })
