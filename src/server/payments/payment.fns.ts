import { createServerFn } from '@tanstack/react-start'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import {
  requireAdmin,
  requireClientPermission,
} from '@/server/auth/guards.server'
import { CLIENT_PERMISSIONS } from '@/lib/permissions/client-permissions'
import { writeAudit } from '@/server/audit/audit.service'
import {
  notifyAdmins,
  notifyClientMembers,
} from '@/server/notifications/notification.service'
import { notifyTelegram } from '@/server/telegram/telegram.service'
import { signProofUrl, uploadProof } from '@/server/storage/storage.service'
import { dec, formatBdt, formatUsd } from '@/lib/money/money'
import { formatRate, usableRate, usdToBdt } from '@/lib/money/currency'
import { clientDollarDue } from '@/server/clients/dollar-dues.service'
import {
  consumptionClientOf,
  consumptionClients,
  consumptionLive,
} from '@/server/finance/consumption.service'
import { UserError } from '@/lib/errors/user-error'
import type { SupabaseClient } from '@supabase/supabase-js'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import {
  paymentApproveSchema,
  paymentEditSchema,
  paymentIdSchema,
  paymentListSchema,
  paymentRejectSchema,
  paymentSubmitSchema,
} from '@/schemas/payment'
import type {
  DueSummary,
  Payment,
  PaymentWithClient,
} from '@/types/domain'

const PROOF_ENTITY = 'PAYMENT_PROOF'

function friendlyRpcError(message: string): string {
  return message.replace(/^.*?:\s*/, '').trim() || message
}

/** Taka of a client's payments awaiting approval — not dollars yet. */
async function pendingPayments(clientId: string): Promise<{ bdt: string; count: number }> {
  const admin = getSupabaseAdminClient()
  const { data } = await admin
    .from('payments')
    .select('amount_bdt')
    .eq('client_id', clientId)
    .eq('status', 'PENDING')
  let total = dec(0)
  for (const p of (data ?? []) as Array<{ amount_bdt: string | number }>) {
    total = total.plus(dec(String(p.amount_bdt)))
  }
  return { bdt: total.toFixed(2), count: (data ?? []).length }
}

/** A payment can only name an ad account the client holds or once held. */
async function assertClientAccount(admin: SupabaseClient, clientId: string, accountId: string) {
  const { count, error } = await admin
    .from('ad_account_assignments')
    .select('id', { count: 'exact', head: true })
    .eq('client_id', clientId)
    .eq('ad_account_id', accountId)
  if (error) throw new Error(error.message)
  if (!count) throw new UserError('That ad account isn’t one of this client’s')
}

async function proofPathForPayment(paymentId: string): Promise<string | null> {
  const admin = getSupabaseAdminClient()
  const { data } = await admin
    .from('attachments')
    .select('storage_path')
    .eq('entity_type', PROOF_ENTITY)
    .eq('entity_id', paymentId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return (data as { storage_path: string } | null)?.storage_path ?? null
}

// ===========================================================================
// Client
// ===========================================================================

export const getMyDueFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<DueSummary> => {
    const { membership } = await requireClientPermission(CLIENT_PERMISSIONS.BILLING_VIEW)
    const admin = getSupabaseAdminClient()
    const [live, pending, client] = await Promise.all([
      consumptionLive(admin, membership.organizationId),
      pendingPayments(membership.clientId),
      admin.from('clients').select('usd_rate').eq('id', membership.clientId).maybeSingle(),
    ])
    const rate = usableRate((client.data as { usd_rate: string | number } | null)?.usd_rate ?? null)
    if (live) {
      // Consumption billing: what's owed is spend not yet paid; paying more
      // simply becomes an advance, so there's no cap.
      const c = consumptionClientOf(
        await consumptionClients(admin, membership.organizationId, membership.clientId),
        membership.clientId,
      )
      return {
        current_due_usd: c.due_usd,
        usd_rate: rate,
        pending_bdt: pending.bdt,
        pending_count: pending.count,
        max_submit_bdt: null,
        consumption_live: true,
        advance_usd: c.advance_usd,
      }
    }
    const dueUsd = await clientDollarDue(admin, membership.clientId)
    // submit_payment's guard (000075): dollars owed × rate, less pending taka.
    const owedBdt = dec(dueUsd).gt(0) ? usdToBdt(dueUsd, rate) : '0'
    const max = owedBdt == null ? null : dec(owedBdt).toDecimalPlaces(2).minus(pending.bdt)
    return {
      current_due_usd: dueUsd,
      usd_rate: rate,
      pending_bdt: pending.bdt,
      pending_count: pending.count,
      max_submit_bdt: max == null ? null : (max.isNegative() ? dec(0) : max).toFixed(2),
    }
  },
)

export const listMyPaymentsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<Payment>> => {
    const { membership } = await requireClientPermission(CLIENT_PERMISSIONS.BILLING_VIEW)
    const admin = getSupabaseAdminClient()
    const { data, error } = await admin
      .from('payments')
      .select(
        'id, payment_number, client_id, payment_request_id, amount_bdt, usd_rate, amount_usd, payment_method, transaction_reference, status, submitted_at, reviewed_at, admin_note, rejection_reason, created_at, ad_account_id',
      )
      .eq('client_id', membership.clientId)
      .order('created_at', { ascending: false })
    if (error) throw new Error(error.message)
    return data as Array<Payment>
  },
)

/**
 * Submit a payment WITH its proof (spec §42, §44). Creates a PENDING payment —
 * due does not change until an admin approves it. Blocks accidental
 * overpayment beyond the outstanding amount (spec §49).
 *
 * The overpayment check + insert happen inside the submit_payment RPC (one
 * locked transaction on the client row), not as separate SELECTs here —
 * two concurrent submissions from the same client can no longer both read
 * the same pre-insert snapshot and each pass the guard independently.
 */
export const submitPaymentFn = createServerFn({ method: 'POST' })
  .validator(paymentSubmitSchema)
  .handler(async ({ data }): Promise<Payment> => {
    const { user, membership } = await requireClientPermission(CLIENT_PERMISSIONS.PAYMENTS_CREATE)
    const admin = getSupabaseAdminClient()

    // Paying one ad account is a consumption-billing choice (000077).
    let accountId: string | null = null
    if (data.ad_account_id) {
      if (!(await consumptionLive(admin, membership.organizationId))) {
        throw new UserError('Payments can’t be tied to an ad account yet')
      }
      await assertClientAccount(admin, membership.clientId, data.ad_account_id)
      accountId = data.ad_account_id
    }

    const { data: paymentId, error: rpcError } = await admin.rpc(
      'submit_payment',
      {
        p_client_id: membership.clientId,
        p_amount_bdt: data.amount_bdt,
        p_payment_method: data.payment_method,
        p_transaction_reference: data.transaction_reference ?? null,
        p_payment_request_id: data.payment_request_id ?? null,
        p_actor: user.id,
        p_organization_id: membership.organizationId,
      },
    )
    if (rpcError) throw new Error(friendlyRpcError(rpcError.message))

    if (accountId) {
      const { error: accErr } = await admin
        .from('payments')
        .update({ ad_account_id: accountId })
        .eq('id', paymentId as string)
        .eq('status', 'PENDING')
      if (accErr) throw new Error(accErr.message)
    }

    const { data: payment, error } = await admin
      .from('payments')
      .select('*')
      .eq('id', paymentId as string)
      .single()
    if (error) throw new Error(error.message)

    // Attach proof; roll back the payment if storage/attachment fails so we
    // never leave a proofless payment.
    try {
      const stored = await uploadProof({
        folder: `payments/${payment.id}`,
        mimeType: data.mime_type,
        dataBase64: data.data_base64,
      })
      const { error: attErr } = await admin.from('attachments').insert({
        entity_type: PROOF_ENTITY,
        entity_id: payment.id,
        storage_bucket: 'proofs',
        storage_path: stored.storage_path,
        original_file_name: data.file_name,
        mime_type: data.mime_type,
        file_size: stored.file_size,
        uploaded_by: user.id,
        organization_id: membership.organizationId,
      })
      if (attErr) throw new Error(attErr.message)
    } catch (err) {
      await admin.from('payments').delete().eq('id', payment.id)
      throw err instanceof Error ? err : new Error('Failed to attach proof')
    }

    // Mark the linked request as submitted (spec §47).
    if (data.payment_request_id) {
      await admin
        .from('payment_requests')
        .update({ status: 'PAYMENT_SUBMITTED' })
        .eq('id', data.payment_request_id)
        .in('status', ['REQUESTED', 'PARTIALLY_PAID'])
    }

    await writeAudit({
      actorUserId: user.id,
      organizationId: membership.organizationId,
      action: 'PAYMENT_SUBMITTED',
      entityType: 'PAYMENT',
      entityId: payment.id,
      newValues: { amount_bdt: data.amount_bdt, method: data.payment_method },
    })

    await notifyAdmins({
      type: 'PAYMENT_SUBMITTED',
      title: 'Payment submitted',
      message: `${payment.payment_number}: ${formatBdt(
        data.amount_bdt,
      )} awaiting verification`,
      entityType: 'PAYMENT',
      entityId: payment.id,
      organizationId: membership.organizationId,
    })
    await notifyTelegram({
      eventType: 'payment.submitted',
      recipient: { type: 'agency', organizationId: membership.organizationId },
      text: `💰 ${membership.clientName} submitted payment ${payment.payment_number}: ${formatBdt(data.amount_bdt)} via ${data.payment_method}, awaiting verification.`,
      payload: { payment_id: payment.id, payment_number: payment.payment_number },
    })
    return payment as Payment
  })

export const cancelMyPaymentFn = createServerFn({ method: 'POST' })
  .validator(paymentIdSchema)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const { user, membership } = await requireClientPermission(CLIENT_PERMISSIONS.PAYMENTS_CREATE)
    const admin = getSupabaseAdminClient()
    const { data: updated, error } = await admin
      .from('payments')
      .update({ status: 'CANCELLED' })
      .eq('id', data.id)
      .eq('client_id', membership.clientId)
      .eq('status', 'PENDING')
      .select('id')
    if (error) throw new Error(error.message)
    if (!updated || updated.length === 0) {
      throw new Error('Payment can no longer be cancelled')
    }
    await writeAudit({
      actorUserId: user.id,
      organizationId: membership.organizationId,
      action: 'PAYMENT_CANCELLED',
      entityType: 'PAYMENT',
      entityId: data.id,
    })
    return { ok: true }
  })

export const getMyPaymentProofUrlFn = createServerFn({ method: 'POST' })
  .validator(paymentIdSchema)
  .handler(async ({ data }): Promise<{ url: string | null }> => {
    const { membership } = await requireClientPermission(CLIENT_PERMISSIONS.BILLING_VIEW)
    const admin = getSupabaseAdminClient()
    const { data: pay } = await admin
      .from('payments')
      .select('id')
      .eq('id', data.id)
      .eq('client_id', membership.clientId)
      .maybeSingle()
    if (!pay) throw new Error('Payment not found')
    const path = await proofPathForPayment(data.id)
    if (!path) return { url: null }
    return { url: await signProofUrl(path) }
  })

// ===========================================================================
// Admin
// ===========================================================================

export const listPaymentsFn = createServerFn({ method: 'GET' })
  .validator(paymentListSchema)
  .handler(async ({ data }): Promise<Array<PaymentWithClient>> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_VIEW)
    const admin = getSupabaseAdminClient()
    let query = admin
      .from('payments')
      .select(
        'id, payment_number, client_id, payment_request_id, amount_bdt, usd_rate, amount_usd, payment_method, transaction_reference, status, submitted_at, reviewed_at, admin_note, rejection_reason, created_at, client:clients(id, client_code, name, segment, usd_rate)',
      )
      .eq('organization_id', actor.organizationId)
      .order('created_at', { ascending: false })
    if (data.status !== 'ALL') query = query.eq('status', data.status)
    const { data: rows, error } = await query
    if (error) throw new Error(error.message)
    return rows as unknown as Array<PaymentWithClient>
  })

export interface PaymentDetail extends PaymentWithClient {
  has_proof: boolean
}

export const getPaymentDetailFn = createServerFn({ method: 'GET' })
  .validator(paymentIdSchema)
  .handler(async ({ data }): Promise<PaymentDetail> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_VIEW)
    const admin = getSupabaseAdminClient()
    const { data: pay, error } = await admin
      .from('payments')
      .select(
        'id, payment_number, client_id, payment_request_id, amount_bdt, usd_rate, amount_usd, payment_method, transaction_reference, status, submitted_at, reviewed_at, admin_note, rejection_reason, created_at, ad_account_id, client:clients(id, client_code, name, segment, usd_rate)',
      )
      .eq('id', data.id)
      .eq('organization_id', actor.organizationId)
      .single()
    if (error) throw new Error(error.message)
    const path = await proofPathForPayment(data.id)
    return { ...(pay as unknown as PaymentWithClient), has_proof: path !== null }
  })

export const getPaymentProofUrlFn = createServerFn({ method: 'POST' })
  .validator(paymentIdSchema)
  .handler(async ({ data }): Promise<{ url: string | null }> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_VIEW)
    const admin = getSupabaseAdminClient()
    const { data: pay } = await admin
      .from('payments')
      .select('id')
      .eq('id', data.id)
      .eq('organization_id', actor.organizationId)
      .maybeSingle()
    if (!pay) throw new Error('Payment not found')
    const path = await proofPathForPayment(data.id)
    if (!path) return { url: null }
    return { url: await signProofUrl(path) }
  })

export const approvePaymentFn = createServerFn({ method: 'POST' })
  .validator(paymentApproveSchema)
  .handler(async ({ data }): Promise<{ ledger_id: string }> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_APPROVE)
    const admin = getSupabaseAdminClient()

    if (data.admin_note) {
      await admin
        .from('payments')
        .update({ admin_note: data.admin_note })
        .eq('id', data.id)
        .eq('status', 'PENDING')
        .eq('organization_id', actor.organizationId)
    }

    // Consumption billing (000077): the approver can set or correct which ad
    // account the payment pays before it's credited.
    if (data.ad_account_id !== undefined) {
      if (!(await consumptionLive(admin, actor.organizationId))) {
        throw new UserError('Payments can’t be tied to an ad account yet')
      }
      const { data: pending, error: pErr } = await admin
        .from('payments')
        .select('client_id')
        .eq('id', data.id)
        .eq('organization_id', actor.organizationId)
        .eq('status', 'PENDING')
        .maybeSingle()
      if (pErr) throw new Error(pErr.message)
      if (!pending) throw new UserError('This payment is no longer pending')
      const clientId = (pending as { client_id: string }).client_id
      if (data.ad_account_id) await assertClientAccount(admin, clientId, data.ad_account_id)
      const { error: uErr } = await admin
        .from('payments')
        .update({ ad_account_id: data.ad_account_id })
        .eq('id', data.id)
        .eq('status', 'PENDING')
      if (uErr) throw new Error(uErr.message)
    }

    // p_amount_bdt is only included when actually overriding the amount —
    // it's an optional parameter on approve_payment with a DEFAULT null, so
    // omitting it entirely (rather than sending null) keeps a plain approval
    // working the same way whether or not an admin edited the amount.
    // NOTE: this call now requires the multi-tenant RPC-scoping migration
    // (20260723000032, which also folds in the amount-override signature)
    // to be applied — p_organization_id has no default.
    const { data: ledgerId, error } = await admin.rpc('approve_payment', {
      p_payment_id: data.id,
      p_actor: actor.id,
      p_organization_id: actor.organizationId,
      ...(data.amount_bdt != null ? { p_amount_bdt: data.amount_bdt } : {}),
      // The rate it converts at, once (000072); omitted = the client's rate.
      ...(data.usd_rate != null ? { p_usd_rate: data.usd_rate } : {}),
    })
    if (error) throw new Error(friendlyRpcError(error.message))

    const { data: pay } = await admin
      .from('payments')
      .select('client_id, payment_number, amount_bdt, usd_rate, amount_usd')
      .eq('id', data.id)
      .maybeSingle()
    if (pay) {
      const p = pay as {
        client_id: string
        payment_number: string
        amount_bdt: string | number
        usd_rate: string | number
        amount_usd: string | number
      }
      const credited = `${formatUsd(String(p.amount_usd))} (${formatBdt(String(p.amount_bdt))} at ${formatRate(String(p.usd_rate))})`
      await notifyClientMembers(p.client_id, {
        type: 'PAYMENT_APPROVED',
        title: 'Payment approved',
        message: `${p.payment_number}: ${credited} credited`,
        entityType: 'PAYMENT',
        entityId: data.id,
      })
      await notifyTelegram({
        eventType: 'payment.approved',
        recipient: { type: 'client', clientId: p.client_id },
        text: `✅ Payment ${p.payment_number} received — ${credited} has been credited to your account.`,
        payload: { payment_id: data.id, payment_number: p.payment_number },
      })
    }
    return { ledger_id: ledgerId as string }
  })

export interface PaymentEditResult {
  status: Payment['status']
  /** An approved payment's amount or rate changed: the ledger was corrected. */
  money_changed: boolean
  /** What changed, before and after (the audit row has the same). */
  old: Record<string, string | number | null>
  new: Record<string, string | number | null>
}

/**
 * Edit a payment in any status (000080). Pending: anyone who can approve
 * payments. Approved / rejected / cancelled: the agency's Super Admin only,
 * with a reason. An approved payment's amount or rate correction reverses its
 * ledger credit and posts the corrected one — inside the RPC, row-locked.
 */
export const editPaymentFn = createServerFn({ method: 'POST' })
  .validator(paymentEditSchema)
  .handler(async ({ data }): Promise<PaymentEditResult> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_APPROVE)
    const admin = getSupabaseAdminClient()
    const { data: pay, error: pErr } = await admin
      .from('payments')
      .select('id, status, client_id, payment_number')
      .eq('id', data.id)
      .eq('organization_id', actor.organizationId)
      .maybeSingle()
    if (pErr) throw new Error(pErr.message)
    if (!pay) throw new UserError('Payment not found')
    const p = pay as { id: string; status: Payment['status']; client_id: string; payment_number: string }
    if (p.status !== 'PENDING' && actor.role !== 'SUPER_ADMIN') {
      throw new UserError(`Only the agency owner can edit a payment that is already ${p.status.toLowerCase()}`)
    }

    const { data: result, error } = await admin.rpc('edit_payment', {
      p_payment_id: data.id,
      p_organization_id: actor.organizationId,
      p_actor: actor.id,
      p_amount_bdt: data.amount_bdt ?? null,
      p_usd_rate: data.usd_rate ?? null,
      p_payment_method: data.payment_method ?? null,
      p_transaction_reference: data.transaction_reference ?? null,
      p_admin_note: data.admin_note ?? null,
      p_reason: data.reason ?? null,
    })
    if (error) {
      // `CODE: message` is the user's to fix (no change, no reason, …).
      const m = /^([A-Z_]+):\s*(.+)$/s.exec(error.message)
      if (m) throw new UserError(m[2])
      throw new Error(error.message)
    }
    const r = result as PaymentEditResult

    if (r.money_changed) {
      const { data: now } = await admin
        .from('payments')
        .select('amount_bdt, usd_rate, amount_usd')
        .eq('id', data.id)
        .maybeSingle()
      if (now) {
        const n = now as { amount_bdt: number; usd_rate: number; amount_usd: number }
        await notifyClientMembers(p.client_id, {
          type: 'PAYMENT_CORRECTED',
          title: 'Payment corrected',
          message: `${p.payment_number} now counts as ${formatUsd(String(n.amount_usd))} (${formatBdt(String(n.amount_bdt))} at ${formatRate(String(n.usd_rate))})`,
          entityType: 'PAYMENT',
          entityId: data.id,
        })
      }
    }
    return r
  })

export const rejectPaymentFn = createServerFn({ method: 'POST' })
  .validator(paymentRejectSchema)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_APPROVE)
    const admin = getSupabaseAdminClient()
    const { data: updated, error } = await admin
      .from('payments')
      .update({
        status: 'REJECTED',
        rejection_reason: data.rejection_reason,
        reviewed_by: actor.id,
        reviewed_at: new Date().toISOString(),
      })
      .eq('id', data.id)
      .eq('status', 'PENDING')
      .eq('organization_id', actor.organizationId)
      .select('id, client_id, payment_number')
    if (error) throw new Error(error.message)
    if (!updated || updated.length === 0) {
      throw new Error('Payment is no longer pending')
    }
    await writeAudit({
      actorUserId: actor.id,
      organizationId: actor.organizationId,
      action: 'PAYMENT_REJECTED',
      entityType: 'PAYMENT',
      entityId: data.id,
      newValues: { rejection_reason: data.rejection_reason },
    })

    const rejected = updated[0] as {
      client_id: string
      payment_number: string
    }
    await notifyClientMembers(rejected.client_id, {
      type: 'PAYMENT_REJECTED',
      title: 'Payment rejected',
      message: `${rejected.payment_number}: ${data.rejection_reason}`,
      entityType: 'PAYMENT',
      entityId: data.id,
    })
    await notifyTelegram({
      eventType: 'payment.rejected',
      recipient: { type: 'client', clientId: rejected.client_id },
      text: `❌ Payment ${rejected.payment_number} could not be verified: ${data.rejection_reason}`,
      payload: { payment_id: data.id, payment_number: rejected.payment_number },
    })
    return { ok: true }
  })
