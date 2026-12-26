import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import {
  requireAdmin,
  requireClientPermission,
  requireSuperAdmin,
} from '@/server/auth/guards.server'
import { CLIENT_PERMISSIONS } from '@/lib/permissions/client-permissions'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import { loadAccessibleAdAccount } from '@/server/ad-accounts/scope.server'
import { writeAudit } from '@/server/audit/audit.service'
import { notifyAdmins, notifyClientMembers } from '@/server/notifications/notification.service'
import { UserError } from '@/lib/errors/user-error'
import {
  assignedBreakdownFor,
  consumptionBuckets,
  consumptionClientOf,
  consumptionClients,
  consumptionLive,
  consumptionTotals,
  listTransactions,
  receivedBdtFor,
} from '@/server/finance/consumption.service'
import { billableBdtOf } from '@/lib/finance/consumption'
import type {
  AssignedBreakdown,
  ConsumptionBucket,
  ConsumptionClient,
  ConsumptionTotals,
  TransactionRow,
} from '@/lib/finance/consumption'

/**
 * Consumption-based accounting (migration 000077): reads, advance moves
 * between one client's accounts, allocating unallocated money, and the
 * owner-only credit / billing adjustments. Every write is a SECURITY DEFINER
 * RPC that re-checks its own caps under row locks; these fns authorise and
 * scope by the caller's organization first.
 */

const usd = z
  .string()
  .trim()
  .regex(/^\d+(\.\d{1,2})?$/, 'Enter dollars with at most 2 decimals')
const signedUsd = z
  .string()
  .trim()
  .regex(/^-?\d+(\.\d{1,2})?$/, 'Enter dollars with at most 2 decimals')

/** RPC errors raised as `CODE: message` are the user's to fix — show the
 * message, don't log it as a server error. */
function rpcError(message: string): Error {
  const m = /^([A-Z_]+):\s*(.+)$/s.exec(message)
  return m ? new UserError(m[2]) : new Error(message)
}

async function ownedClient(organizationId: string, clientId: string): Promise<{ id: string; name: string }> {
  const admin = getSupabaseAdminClient()
  const { data, error } = await admin
    .from('clients')
    .select('id, name')
    .eq('id', clientId)
    .eq('organization_id', organizationId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) throw new Error('Client not found')
  return data as { id: string; name: string }
}

export interface ClientConsumption {
  /** false until the agency switches to consumption billing. */
  live: boolean
  client: ConsumptionClient
  buckets: Array<ConsumptionBucket>
}

async function clientConsumption(organizationId: string, clientId: string): Promise<ClientConsumption> {
  const admin = getSupabaseAdminClient()
  const [live, clients, buckets, receivedBdt] = await Promise.all([
    consumptionLive(admin, organizationId),
    consumptionClients(admin, organizationId, clientId),
    consumptionBuckets(admin, organizationId, clientId),
    receivedBdtFor(admin, organizationId, clientId),
  ])
  return {
    live,
    client: {
      ...consumptionClientOf(clients, clientId),
      billable_bdt: billableBdtOf(buckets),
      received_bdt: receivedBdt,
    },
    buckets,
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** One client's figures for the agency's client page. */
export const clientConsumptionFn = createServerFn({ method: 'GET' })
  .validator(z.object({ client_id: z.uuid() }))
  .handler(async ({ data }): Promise<ClientConsumption> => {
    const actor = await requireAdmin(PERMISSIONS.CLIENTS_VIEW)
    await ownedClient(actor.organizationId, data.client_id)
    return clientConsumption(actor.organizationId, data.client_id)
  })

/** Agency only: the client's Credit Assigned reconciled with the limits
 * approved (the old "Total approved"). */
export const clientAssignedBreakdownFn = createServerFn({ method: 'GET' })
  .validator(z.object({ client_id: z.uuid() }))
  .handler(async ({ data }): Promise<AssignedBreakdown> => {
    const actor = await requireAdmin(PERMISSIONS.CLIENTS_VIEW)
    await ownedClient(actor.organizationId, data.client_id)
    return assignedBreakdownFor(getSupabaseAdminClient(), actor.organizationId, data.client_id)
  })

/** The signed-in client's own figures. */
export const myConsumptionFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<ClientConsumption> => {
    const { membership } = await requireClientPermission(CLIENT_PERMISSIONS.BILLING_VIEW)
    const admin = getSupabaseAdminClient()
    const { data, error } = await admin
      .from('clients')
      .select('organization_id')
      .eq('id', membership.clientId)
      .single()
    if (error) throw new Error(error.message)
    return clientConsumption((data as { organization_id: string }).organization_id, membership.clientId)
  },
)

/** Whether the caller's agency bills on consumption yet — for pages that
 * only need to know which model to show. */
export const agencyConsumptionModeFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<{ live: boolean }> => {
    const actor = await requireAdmin()
    return { live: await consumptionLive(getSupabaseAdminClient(), actor.organizationId) }
  },
)

const AGENCY_VIEW_PERMISSION = {
  dashboard: PERMISSIONS.DASHBOARD_VIEW,
  clients: PERMISSIONS.CLIENTS_VIEW,
  reports: PERMISSIONS.REPORTS_VIEW,
  accounts: PERMISSIONS.AD_ACCOUNTS_VIEW,
} as const

export interface AgencyConsumption {
  live: boolean
  totals: ConsumptionTotals
  byClient: Record<string, ConsumptionClient>
  /** `view: 'accounts'` only: each ad account's bucket for the client
   * holding it now. */
  byAccount?: Record<string, ConsumptionBucket>
}

/** Agency totals plus every client's roll-up. `view` picks the permission of
 * the page asking. */
export const agencyConsumptionFn = createServerFn({ method: 'GET' })
  .validator(z.object({ view: z.enum(['dashboard', 'clients', 'reports', 'accounts']) }))
  .handler(async ({ data }): Promise<AgencyConsumption> => {
    const actor = await requireAdmin(AGENCY_VIEW_PERMISSION[data.view])
    const admin = getSupabaseAdminClient()
    const [live, totals, clients, buckets] = await Promise.all([
      consumptionLive(admin, actor.organizationId),
      consumptionTotals(admin, actor.organizationId),
      consumptionClients(admin, actor.organizationId),
      data.view === 'accounts' ? consumptionBuckets(admin, actor.organizationId) : null,
    ])
    return {
      live,
      totals,
      byClient: Object.fromEntries(clients),
      ...(buckets && {
        byAccount: Object.fromEntries(
          buckets.filter((b) => b.active && b.ad_account_id).map((b) => [b.ad_account_id as string, b]),
        ),
      }),
    }
  })

/** One ad account's buckets — one per client that ever held it. */
export const accountConsumptionFn = createServerFn({ method: 'GET' })
  .validator(z.object({ account_id: z.uuid() }))
  .handler(async ({ data }): Promise<{ live: boolean; buckets: Array<ConsumptionBucket> }> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_VIEW)
    const admin = getSupabaseAdminClient()
    await loadAccessibleAdAccount(admin, data.account_id, actor.organizationId)
    const [live, buckets] = await Promise.all([
      consumptionLive(admin, actor.organizationId),
      consumptionBuckets(admin, actor.organizationId),
    ])
    return { live, buckets: buckets.filter((b) => b.ad_account_id === data.account_id) }
  })

// ---------------------------------------------------------------------------
// Advance adjustments (same client only)
// ---------------------------------------------------------------------------

export interface AdvanceAdjustment {
  id: string
  request_number: string
  client_id: string
  source_account_id: string
  source_code: string | null
  target_account_id: string
  target_code: string | null
  amount_usd: string
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED'
  note: string | null
  requested_by_name: string | null
  requested_at: string
  reviewed_by_name: string | null
  reviewed_at: string | null
  rejection_reason: string | null
}

async function listAdvanceAdjustments(
  organizationId: string,
  filter: { clientId?: string; status?: string },
): Promise<Array<AdvanceAdjustment>> {
  const admin = getSupabaseAdminClient()
  let q = admin
    .from('advance_adjustment_requests')
    .select(
      'id, request_number, client_id, source_account_id, target_account_id, amount_usd, status, note, requested_by, requested_at, reviewed_by, reviewed_at, rejection_reason',
    )
    .eq('organization_id', organizationId)
    .order('requested_at', { ascending: false })
    .limit(200)
  if (filter.clientId) q = q.eq('client_id', filter.clientId)
  if (filter.status) q = q.eq('status', filter.status)
  const { data, error } = await q
  if (error) throw new Error(error.message)
  const rows = (data ?? []) as Array<Record<string, string | number | null>>
  const accIds = [...new Set(rows.flatMap((r) => [r.source_account_id, r.target_account_id]))] as Array<string>
  const userIds = [...new Set(rows.flatMap((r) => [r.requested_by, r.reviewed_by]).filter(Boolean))] as Array<string>
  const [acc, users] = await Promise.all([
    accIds.length
      ? admin.from('ad_accounts').select('id, account_code').in('id', accIds)
      : Promise.resolve({ data: [], error: null }),
    userIds.length
      ? admin.from('user_profiles').select('user_id, full_name').in('user_id', userIds)
      : Promise.resolve({ data: [], error: null }),
  ])
  const code = new Map(((acc.data ?? []) as Array<{ id: string; account_code: string }>).map((a) => [a.id, a.account_code]))
  const name = new Map(((users.data ?? []) as Array<{ user_id: string; full_name: string }>).map((u) => [u.user_id, u.full_name]))
  return rows.map((r) => ({
    id: String(r.id),
    request_number: String(r.request_number),
    client_id: String(r.client_id),
    source_account_id: String(r.source_account_id),
    source_code: code.get(String(r.source_account_id)) ?? null,
    target_account_id: String(r.target_account_id),
    target_code: code.get(String(r.target_account_id)) ?? null,
    amount_usd: Number(r.amount_usd).toFixed(2),
    status: r.status as AdvanceAdjustment['status'],
    note: (r.note as string | null) ?? null,
    requested_by_name: r.requested_by ? (name.get(String(r.requested_by)) ?? null) : null,
    requested_at: String(r.requested_at),
    reviewed_by_name: r.reviewed_by ? (name.get(String(r.reviewed_by)) ?? null) : null,
    reviewed_at: (r.reviewed_at as string | null) ?? null,
    rejection_reason: (r.rejection_reason as string | null) ?? null,
  }))
}

const advanceMoveInput = z.object({
  source_account_id: z.uuid(),
  target_account_id: z.uuid(),
  amount_usd: usd,
  note: z.string().trim().max(500).optional(),
  idempotency_key: z.string().trim().min(8).max(100),
})

/** The client asks to move advance from one of their accounts to another. */
export const requestMyAdvanceAdjustmentFn = createServerFn({ method: 'POST' })
  .validator(advanceMoveInput)
  .handler(async ({ data }): Promise<{ id: string }> => {
    const { user, membership } = await requireClientPermission(CLIENT_PERMISSIONS.PAYMENTS_CREATE)
    const admin = getSupabaseAdminClient()
    const { data: client, error: cErr } = await admin
      .from('clients')
      .select('organization_id, name')
      .eq('id', membership.clientId)
      .single()
    if (cErr) throw new Error(cErr.message)
    const c = client as { organization_id: string; name: string }
    const { data: id, error } = await admin.rpc('request_advance_adjustment', {
      p_organization_id: c.organization_id,
      p_client_id: membership.clientId,
      p_source: data.source_account_id,
      p_target: data.target_account_id,
      p_amount_usd: data.amount_usd,
      p_actor: user.id,
      p_note: data.note ?? null,
      p_idempotency_key: data.idempotency_key,
    })
    if (error) throw rpcError(error.message)
    await notifyAdmins({
      organizationId: c.organization_id,
      type: 'ADVANCE_ADJUSTMENT_REQUESTED',
      title: `${c.name} asked to move $${data.amount_usd} of advance between their ad accounts`,
      entityType: 'CLIENT',
      entityId: membership.clientId,
    })
    return { id: String(id) }
  })

export const myAdvanceAdjustmentsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<AdvanceAdjustment>> => {
    const { membership } = await requireClientPermission(CLIENT_PERMISSIONS.BILLING_VIEW)
    const admin = getSupabaseAdminClient()
    const { data, error } = await admin
      .from('clients')
      .select('organization_id')
      .eq('id', membership.clientId)
      .single()
    if (error) throw new Error(error.message)
    return listAdvanceAdjustments((data as { organization_id: string }).organization_id, {
      clientId: membership.clientId,
    })
  },
)

/** The client withdraws their own pending request. */
export const cancelMyAdvanceAdjustmentFn = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.uuid() }))
  .handler(async ({ data }): Promise<void> => {
    const { user, membership } = await requireClientPermission(CLIENT_PERMISSIONS.PAYMENTS_CREATE)
    const admin = getSupabaseAdminClient()
    const { data: req, error: rErr } = await admin
      .from('advance_adjustment_requests')
      .select('organization_id, client_id')
      .eq('id', data.id)
      .maybeSingle()
    if (rErr) throw new Error(rErr.message)
    const r = req as { organization_id: string; client_id: string } | null
    if (!r || r.client_id !== membership.clientId) throw new Error('Request not found')
    const { error } = await admin.rpc('close_advance_adjustment', {
      p_request_id: data.id,
      p_organization_id: r.organization_id,
      p_actor: user.id,
      p_status: 'CANCELLED',
      p_reason: null,
    })
    if (error) throw rpcError(error.message)
  })

export const advanceAdjustmentsFn = createServerFn({ method: 'GET' })
  .validator(z.object({ client_id: z.uuid().optional(), status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']).optional() }))
  .handler(async ({ data }): Promise<Array<AdvanceAdjustment>> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_VIEW)
    if (data.client_id) await ownedClient(actor.organizationId, data.client_id)
    return listAdvanceAdjustments(actor.organizationId, { clientId: data.client_id, status: data.status })
  })

async function approveAdvance(organizationId: string, actorId: string, requestId: string) {
  const admin = getSupabaseAdminClient()
  const { data, error } = await admin.rpc('approve_advance_adjustment', {
    p_request_id: requestId,
    p_organization_id: organizationId,
    p_actor: actorId,
  })
  if (error) throw rpcError(error.message)
  return data as { id: string; request_number: string }
}

/** An agency owner/admin approves a client's request. */
export const approveAdvanceAdjustmentFn = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.uuid() }))
  .handler(async ({ data }): Promise<void> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_APPROVE)
    const res = await approveAdvance(actor.organizationId, actor.id, data.id)
    const admin = getSupabaseAdminClient()
    const { data: req } = await admin
      .from('advance_adjustment_requests')
      .select('client_id, amount_usd')
      .eq('id', data.id)
      .single()
    const r = req as { client_id: string; amount_usd: number }
    await notifyClientMembers(r.client_id, {
      type: 'ADVANCE_ADJUSTMENT_APPROVED',
      title: `Your advance move ${res.request_number} ($${Number(r.amount_usd).toFixed(2)}) was approved`,
      entityType: 'ADVANCE_ADJUSTMENT',
      entityId: data.id,
    })
  })

export const rejectAdvanceAdjustmentFn = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.uuid(), reason: z.string().trim().min(1).max(500) }))
  .handler(async ({ data }): Promise<void> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_APPROVE)
    const admin = getSupabaseAdminClient()
    const { error } = await admin.rpc('close_advance_adjustment', {
      p_request_id: data.id,
      p_organization_id: actor.organizationId,
      p_actor: actor.id,
      p_status: 'REJECTED',
      p_reason: data.reason,
    })
    if (error) throw rpcError(error.message)
    const { data: req } = await admin
      .from('advance_adjustment_requests')
      .select('client_id, request_number')
      .eq('id', data.id)
      .single()
    const r = req as { client_id: string; request_number: string }
    await notifyClientMembers(r.client_id, {
      type: 'ADVANCE_ADJUSTMENT_REJECTED',
      title: `Your advance move ${r.request_number} was rejected`,
      message: data.reason,
      entityType: 'ADVANCE_ADJUSTMENT',
      entityId: data.id,
    })
  })

/** The agency moves advance on the client's behalf (recorded as requested and
 * approved by the same admin). */
export const postAdvanceAdjustmentFn = createServerFn({ method: 'POST' })
  .validator(advanceMoveInput.extend({ client_id: z.uuid() }))
  .handler(async ({ data }): Promise<void> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_APPROVE)
    await ownedClient(actor.organizationId, data.client_id)
    const admin = getSupabaseAdminClient()
    const { data: id, error } = await admin.rpc('request_advance_adjustment', {
      p_organization_id: actor.organizationId,
      p_client_id: data.client_id,
      p_source: data.source_account_id,
      p_target: data.target_account_id,
      p_amount_usd: data.amount_usd,
      p_actor: actor.id,
      p_note: data.note ?? null,
      p_idempotency_key: data.idempotency_key,
    })
    if (error) throw rpcError(error.message)
    await approveAdvance(actor.organizationId, actor.id, String(id))
  })

// ---------------------------------------------------------------------------
// Unallocated money → an account
// ---------------------------------------------------------------------------

export const allocatePaymentFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      client_id: z.uuid(),
      ad_account_id: z.uuid(),
      amount_usd: usd,
      note: z.string().trim().max(300).optional(),
    }),
  )
  .handler(async ({ data }): Promise<void> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_APPROVE)
    await ownedClient(actor.organizationId, data.client_id)
    const admin = getSupabaseAdminClient()
    const { data: id, error } = await admin.rpc('allocate_unallocated_payment', {
      p_organization_id: actor.organizationId,
      p_client_id: data.client_id,
      p_ad_account_id: data.ad_account_id,
      p_amount_usd: data.amount_usd,
      p_actor: actor.id,
      p_note: data.note ?? null,
    })
    if (error) throw rpcError(error.message)
    await writeAudit({
      actorUserId: actor.id,
      action: 'PAYMENT_ALLOCATED',
      entityType: 'CLIENT',
      entityId: data.client_id,
      newValues: { ledger_id: id, ad_account_id: data.ad_account_id, amount_usd: data.amount_usd },
      organizationId: actor.organizationId,
    })
  })

// ---------------------------------------------------------------------------
// Owner-only adjustments
// ---------------------------------------------------------------------------

/** Changes assigned credit only (never what is billed). */
export const creditAdjustmentFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      client_id: z.uuid(),
      ad_account_id: z.uuid(),
      amount_usd: signedUsd.refine((v) => Number(v) !== 0, 'Enter an amount other than $0'),
      reason: z.string().trim().min(1, 'A reason is required').max(500),
    }),
  )
  .handler(async ({ data }): Promise<void> => {
    const actor = await requireSuperAdmin()
    await ownedClient(actor.organizationId, data.client_id)
    const admin = getSupabaseAdminClient()
    const { data: id, error } = await admin.rpc('post_credit_adjustment', {
      p_organization_id: actor.organizationId,
      p_client_id: data.client_id,
      p_ad_account_id: data.ad_account_id,
      p_amount_usd: data.amount_usd,
      p_reason: data.reason,
      p_actor: actor.id,
    })
    if (error) throw rpcError(error.message)
    await writeAudit({
      actorUserId: actor.id,
      action: 'CREDIT_ADJUSTMENT_POSTED',
      entityType: 'CLIENT',
      entityId: data.client_id,
      newValues: { ledger_id: id, ad_account_id: data.ad_account_id, amount_usd: data.amount_usd, reason: data.reason },
      organizationId: actor.organizationId,
    })
  })

/** Changes what is billed: a charge, or a discount / write-off. */
export const billingAdjustmentFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      client_id: z.uuid(),
      ad_account_id: z.uuid().nullable(),
      direction: z.enum(['CHARGE', 'DISCOUNT']),
      amount_usd: usd.refine((v) => Number(v) > 0, 'Enter an amount above $0'),
      reason: z.string().trim().min(1, 'A reason is required').max(500),
      internal_note: z.string().trim().max(1000).optional(),
    }),
  )
  .handler(async ({ data }): Promise<void> => {
    const actor = await requireSuperAdmin()
    await ownedClient(actor.organizationId, data.client_id)
    const admin = getSupabaseAdminClient()
    const { data: id, error } = await admin.rpc('create_billing_adjustment', {
      p_organization_id: actor.organizationId,
      p_client_id: data.client_id,
      p_ad_account_id: data.ad_account_id,
      p_direction: data.direction,
      p_amount_usd: data.amount_usd,
      p_reason: data.reason,
      p_internal_note: data.internal_note ?? null,
      p_actor: actor.id,
    })
    if (error) throw rpcError(error.message)
    await writeAudit({
      actorUserId: actor.id,
      action: 'BILLING_ADJUSTMENT_POSTED',
      entityType: 'CLIENT',
      entityId: data.client_id,
      newValues: { ledger_id: id, ...data },
      organizationId: actor.organizationId,
    })
  })

// ---------------------------------------------------------------------------
// Transaction history
// ---------------------------------------------------------------------------

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const historyFilter = z.object({
  account_id: z.uuid().optional(),
  type: z.string().regex(/^[A-Z_]+$/).optional(),
  from: day.optional(),
  to: day.optional(),
})

/** The agency's transaction history, filterable by client, account, type
 * and date range. */
export const transactionsFn = createServerFn({ method: 'GET' })
  .validator(historyFilter.extend({ client_id: z.uuid().optional() }))
  .handler(async ({ data }): Promise<Array<TransactionRow>> => {
    const actor = await requireAdmin(PERMISSIONS.LEDGER_VIEW)
    if (data.client_id) await ownedClient(actor.organizationId, data.client_id)
    return listTransactions(getSupabaseAdminClient(), actor.organizationId, {
      clientId: data.client_id,
      accountId: data.account_id,
      type: data.type,
      from: data.from,
      to: data.to,
    })
  })

/** The signed-in client's own transaction history. */
export const myTransactionsFn = createServerFn({ method: 'GET' })
  .validator(historyFilter)
  .handler(async ({ data }): Promise<Array<TransactionRow>> => {
    const { membership } = await requireClientPermission(CLIENT_PERMISSIONS.BILLING_VIEW)
    const admin = getSupabaseAdminClient()
    const { data: c, error } = await admin
      .from('clients')
      .select('organization_id')
      .eq('id', membership.clientId)
      .single()
    if (error) throw new Error(error.message)
    const rows = await listTransactions(admin, (c as { organization_id: string }).organization_id, {
      clientId: membership.clientId,
      accountId: data.account_id,
      type: data.type,
      from: data.from,
      to: data.to,
    })
    // A client sees that the agency posted a row, not which staff member.
    return rows.map((r) => ({ ...r, created_by_name: r.created_by_name ? 'Agency' : null }))
  })
