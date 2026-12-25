import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import {
  adAccountScope,
  applyAdAccountScope,
} from '@/server/ad-accounts/scope.server'
import {
  requireAdmin,
  requireAdminWithAny,
  requireClientMembership,
} from '@/server/auth/guards.server'
import { notifyClientMembers } from '@/server/notifications/notification.service'
import { loadAccessibleAdAccount } from '@/server/ad-accounts/scope.server'
import { releasePreview } from '@/server/ad-accounts/release.service'
import type { ReleasePreview } from '@/server/ad-accounts/release.service'
import {
  consumptionBuckets,
  consumptionLive,
  syncAccountBeforeHandover,
} from '@/server/finance/consumption.service'
import type { ConsumptionBucket } from '@/lib/finance/consumption'
import { syncAndPersistAdAccountSpendCap } from '@/server/meta/spend-cap-sync.server'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import { hasPermission } from '@/lib/auth/types'
import { UserError } from '@/lib/errors/user-error'
import { dec, formatBdt, formatUsd } from '@/lib/money/money'
import { assignSchema, releaseSchema, transferSchema } from '@/schemas/ad-account'
import { clientDollarDue } from '@/server/clients/dollar-dues.service'
import type {
  AdAccount,
  AdAccountClient,
  AdAccountWithClient,
  AssignmentWithRefs,
  Client,
} from '@/types/domain'

/** Active clients (code + name) — the client picker of assign/transfer,
 * adjustments, payment requests and reports, so any of those roles may read it. */
export const listActiveClientsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<Pick<Client, 'id' | 'client_code' | 'name'>>> => {
    const actor = await requireAdminWithAny(
      PERMISSIONS.CLIENTS_VIEW,
      PERMISSIONS.AD_ACCOUNTS_VIEW,
      PERMISSIONS.REPORTS_VIEW,
      PERMISSIONS.ADJUSTMENTS_CREATE,
      PERMISSIONS.PAYMENT_REQUESTS_CREATE,
    )
    const admin = getSupabaseAdminClient()
    const { data, error } = await admin
      .from('clients')
      .select('id, client_code, name')
      .eq('status', 'ACTIVE')
      .eq('organization_id', actor.organizationId)
      .order('name')
    if (error) throw new Error(error.message)
    return data as Array<Pick<Client, 'id' | 'client_code' | 'name'>>
  },
)

/** Accounts with no active assignment (AVAILABLE/INACTIVE, not suspended). */
export const listAssignableAccountsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<AdAccount>> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_ASSIGN)
    const admin = getSupabaseAdminClient()
    const scope = await adAccountScope(admin, actor.organizationId)
    const { data, error } = await applyAdAccountScope(
      admin.from('ad_accounts').select('*').eq('status', 'AVAILABLE'),
      scope,
    ).order('name')
    if (error) throw new Error(error.message)
    return data as Array<AdAccount>
  },
)

/** Active accounts assigned to a specific client (for the client detail page). */
export const listClientAccountsFn = createServerFn({ method: 'GET' })
  .validator(z.object({ client_id: z.uuid() }))
  .handler(async ({ data }): Promise<Array<AdAccountWithClient>> => {
    const actor = await requireAdmin(PERMISSIONS.CLIENTS_VIEW)
    const admin = getSupabaseAdminClient()
    const { data: rows, error } = await admin
      .from('ad_account_assignments')
      .select(
        'account:ad_accounts(*), client:clients(id, client_code, name, usd_rate)',
      )
      .eq('client_id', data.client_id)
      .eq('status', 'ACTIVE')
      .eq('organization_id', actor.organizationId)
    if (error) throw new Error(error.message)

    // The due is ledger-derived in dollars (spec §35), never a stored
    // column — one client_financials_usd() call, since every row here shares
    // the same client_id.
    const currentDueUsd = await clientDollarDue(admin, data.client_id)

    const parsed = (rows ?? []) as unknown as Array<{
      account: AdAccount | null
      client: Pick<AdAccountClient, 'id' | 'client_code' | 'name' | 'usd_rate'> | null
    }>
    return parsed.flatMap((r) =>
      r.account
        ? [
            {
              ...r.account,
              current_client: r.client
                ? { ...r.client, current_due_usd: currentDueUsd }
                : null,
            },
          ]
        : [],
    )
  })

function rpcErrorMessage(message: string): string {
  // RPC RAISE EXCEPTION messages are already user-facing; supabase prefixes
  // some with context — keep the human part.
  return message.replace(/^.*?:\s*/, '').trim() || message
}

async function accountLabel(accountId: string, organizationId: string): Promise<string> {
  const admin = getSupabaseAdminClient()
  const scope = await adAccountScope(admin, organizationId)
  const { data } = await applyAdAccountScope(
    admin.from('ad_accounts').select('name, account_code').eq('id', accountId),
    scope,
  ).maybeSingle()
  const a = data as { name: string; account_code: string } | null
  return a ? `${a.name} (${a.account_code})` : 'an ad account'
}

/** Client currently holding the account's active assignment, if any. */
async function currentAssignedClientId(
  accountId: string,
  organizationId: string,
): Promise<string | null> {
  const admin = getSupabaseAdminClient()
  const { data } = await admin
    .from('ad_account_assignments')
    .select('client_id')
    .eq('ad_account_id', accountId)
    .eq('status', 'ACTIVE')
    .eq('organization_id', organizationId)
    .maybeSingle()
  return (data as { client_id: string } | null)?.client_id ?? null
}

export const assignAccountFn = createServerFn({ method: 'POST' })
  .validator(assignSchema)
  .handler(async ({ data }): Promise<{ assignment_id: string }> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_ASSIGN)
    const admin = getSupabaseAdminClient()
    const { data: id, error } = await admin.rpc('assign_ad_account', {
      p_account_id: data.ad_account_id,
      p_client_id: data.client_id,
      p_actor: actor.id,
      p_organization_id: actor.organizationId,
      p_notes: data.notes ?? null,
    })
    if (error) throw new Error(rpcErrorMessage(error.message))

    await notifyClientMembers(data.client_id, {
      type: 'ACCOUNT_ASSIGNED',
      title: 'Ad account assigned',
      message: `${await accountLabel(data.ad_account_id, actor.organizationId)} is now assigned to you`,
      entityType: 'AD_ACCOUNT',
      entityId: data.ad_account_id,
    })
    return { assignment_id: id as string }
  })

/** What releasing would leave behind: the client's unused balance (read live
 * from Meta) and any spend past the billed limit — the release dialog's
 * figures (release.service.ts). */
export const releasePreviewFn = createServerFn({ method: 'GET' })
  .validator(z.object({ ad_account_id: z.uuid() }))
  .handler(
    async ({
      data,
    }): Promise<ReleasePreview & { canRefund: boolean; consumption: ConsumptionBucket | null; consumptionLive: boolean }> => {
      const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_ASSIGN)
      const admin = getSupabaseAdminClient()
      await loadAccessibleAdAccount(admin, data.ad_account_id, actor.organizationId)
      const preview = await releasePreview(admin, data.ad_account_id)
      // Consumption billing (000077): nothing is refunded — the client owes
      // what was spent, and unused credit simply stops being theirs.
      const live = await consumptionLive(admin, actor.organizationId)
      let consumption: ConsumptionBucket | null = null
      if (live && preview.client) {
        const buckets = await consumptionBuckets(admin, actor.organizationId, preview.client.id)
        consumption = buckets.find((b) => b.ad_account_id === data.ad_account_id) ?? null
      }
      return {
        ...preview,
        canRefund: !live && hasPermission(actor, PERMISSIONS.ADJUSTMENTS_CREATE),
        consumption,
        consumptionLive: live,
      }
    },
  )

/** The RPC's refusals are raised as "CODE: message" (000071) — the admin can
 * act on those, so they're UserErrors; anything else is a real failure. */
function releaseRpcError(message: string): Error {
  const coded = /^([A-Z_]+):\s*(.+)$/s.exec(message)
  return coded ? new UserError(coded[2].trim()) : new Error(message)
}

export const releaseAccountFn = createServerFn({ method: 'POST' })
  .validator(releaseSchema)
  .handler(async ({ data }): Promise<{ assignment_id: string; refund_bdt: string | null; meta: string | null }> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_ASSIGN)
    const admin = getSupabaseAdminClient()
    await loadAccessibleAdAccount(admin, data.ad_account_id, actor.organizationId)

    // Capture the holding client before the RPC clears the active assignment.
    const releasedClientId = await currentAssignedClientId(
      data.ad_account_id,
      actor.organizationId,
    )

    // Consumption billing (000077): post today's spend first, so the client
    // is charged for it and the credit reversal sees the real remaining.
    // There's no refund — the client keeps owing what it spent, or keeps its
    // advance for its other accounts.
    const live = await consumptionLive(admin, actor.organizationId)
    if (live) {
      if (data.balance_action === 'REFUND') {
        throw new UserError('Unused credit is no longer refunded — the client is billed on what it spends')
      }
      await syncAccountBeforeHandover(admin, actor.organizationId, data.ad_account_id)
    }

    let refundUsd: string | null = null
    let usdRate: string | null = null
    if (data.balance_action === 'REFUND') {
      // Crediting money back is an adjustment — same permission as a manual one.
      if (!hasPermission(actor, PERMISSIONS.ADJUSTMENTS_CREATE)) {
        throw new UserError("You don't have permission to credit a client's balance back")
      }
      const shown = dec(data.unused_usd ?? 0)
      if (shown.lte(0)) throw new UserError('Nothing to credit back')
      // Fresh Meta read right before writing: spend may have moved on since
      // the dialog opened, and the client can't be credited for spend it made.
      const fresh = await releasePreview(admin, data.ad_account_id)
      if (fresh.refundBlocked) throw new UserError(fresh.refundBlocked)
      if (fresh.unusedUsd == null || dec(fresh.unusedUsd).lt(shown)) {
        throw new UserError(
          `Spend on Meta moved on: ${formatUsd(fresh.unusedUsd ?? '0')} is unused now, not ${formatUsd(shown.toFixed(2))}. Close and reopen Release to see the new figure.`,
        )
      }
      refundUsd = shown.toFixed(2)
      usdRate = fresh.usdRate
    }

    const { data: result, error } = await admin.rpc('release_ad_account_with_balance', {
      p_account_id: data.ad_account_id,
      p_actor: actor.id,
      p_organization_id: actor.organizationId,
      p_notes: data.notes ?? null,
      p_balance_action: live ? 'NONE' : data.balance_action,
      p_unused_usd: data.unused_usd ?? null,
      p_refund_usd: refundUsd,
      p_usd_rate: usdRate,
    })
    if (error) throw releaseRpcError(error.message)
    const r = result as { assignment_id: string; refund_bdt: string | number; refund_usd: string | number }

    // The limit went down by the refund: lower Meta's spend cap to match, so
    // the credited headroom can't be spent. Never throws; a failure flags
    // meta_sync_pending and the daily retry picks it up.
    let meta: string | null = null
    if (refundUsd) {
      meta = await syncAndPersistAdAccountSpendCap(data.ad_account_id, {
        actorUserId: actor.id,
        source: 'release-refund',
      })
    }

    if (releasedClientId) {
      const label = await accountLabel(data.ad_account_id, actor.organizationId)
      await notifyClientMembers(releasedClientId, {
        type: 'ACCOUNT_RELEASED',
        title: 'Ad account released',
        message: refundUsd
          ? `${label} is no longer assigned to you. Its unused ${formatUsd(refundUsd)} (${formatBdt(String(r.refund_bdt))}) was credited to your balance.`
          : `${label} is no longer assigned to you`,
        entityType: 'AD_ACCOUNT',
        entityId: data.ad_account_id,
      })
    }
    return {
      assignment_id: r.assignment_id,
      refund_bdt: refundUsd ? String(r.refund_bdt) : null,
      meta,
    }
  })

export const transferAccountFn = createServerFn({ method: 'POST' })
  .validator(transferSchema)
  .handler(async ({ data }): Promise<{ assignment_id: string }> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_TRANSFER)
    const admin = getSupabaseAdminClient()

    // Capture the losing client before the RPC re-points the assignment.
    const fromClientId = await currentAssignedClientId(
      data.ad_account_id,
      actor.organizationId,
    )
    // Consumption billing: charge the losing client for today's spend so far
    // before the account changes hands (000077).
    if (await consumptionLive(admin, actor.organizationId)) {
      await loadAccessibleAdAccount(admin, data.ad_account_id, actor.organizationId)
      await syncAccountBeforeHandover(admin, actor.organizationId, data.ad_account_id)
    }

    const { data: id, error } = await admin.rpc('transfer_ad_account', {
      p_account_id: data.ad_account_id,
      p_to_client_id: data.to_client_id,
      p_actor: actor.id,
      p_organization_id: actor.organizationId,
      p_notes: data.notes ?? null,
    })
    if (error) throw new Error(rpcErrorMessage(error.message))

    const label = await accountLabel(data.ad_account_id, actor.organizationId)
    if (fromClientId && fromClientId !== data.to_client_id) {
      await notifyClientMembers(fromClientId, {
        type: 'ACCOUNT_TRANSFERRED',
        title: 'Ad account transferred',
        message: `${label} has been transferred to another organization`,
        entityType: 'AD_ACCOUNT',
        entityId: data.ad_account_id,
      })
    }
    await notifyClientMembers(data.to_client_id, {
      type: 'ACCOUNT_TRANSFERRED',
      title: 'Ad account assigned',
      message: `${label} has been transferred to you`,
      entityType: 'AD_ACCOUNT',
      entityId: data.ad_account_id,
    })
    return { assignment_id: id as string }
  })

// ----------------------------------------------------------------------------
// Client-facing (portal)
// ----------------------------------------------------------------------------

/** Ad accounts currently assigned to the signed-in client user's org. */
export const listMyAccountsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<AdAccount>> => {
    const { membership } = await requireClientMembership()
    const admin = getSupabaseAdminClient()
    const { data, error } = await admin
      .from('ad_account_assignments')
      .select('account:ad_accounts(*)')
      .eq('client_id', membership.clientId)
      .eq('status', 'ACTIVE')
    if (error) throw new Error(error.message)

    const parsed = (data ?? []) as unknown as Array<{ account: AdAccount | null }>
    return parsed.flatMap((r) => (r.account ? [r.account] : []))
  },
)

/** Full assignment history for the signed-in client user's org. */
export const listMyAssignmentHistoryFn = createServerFn({
  method: 'GET',
}).handler(async (): Promise<Array<AssignmentWithRefs>> => {
  const { membership } = await requireClientMembership()
  const admin = getSupabaseAdminClient()
  const { data, error } = await admin
    .from('ad_account_assignments')
    .select(
      'id, ad_account_id, client_id, opening_limit_usd, closing_limit_usd, assigned_at, released_at, status, notes, created_at, ad_account:ad_accounts(id, account_code, name)',
    )
    .eq('client_id', membership.clientId)
    .order('assigned_at', { ascending: false })
  if (error) throw new Error(error.message)
  return (data ?? []).map((r) => ({
    ...(r as unknown as AssignmentWithRefs),
    client: null,
  }))
})
