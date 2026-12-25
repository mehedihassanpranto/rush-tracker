import { createServerFn } from '@tanstack/react-start'
import { transferNetOutByAssignment } from '@/server/credit-transfers/credit-transfer.service'
import { z } from 'zod'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import {
  adAccountScope,
  applyAdAccountScope,
  loadAccessibleAdAccount,
} from '@/server/ad-accounts/scope.server'
import { requireAdmin } from '@/server/auth/guards.server'
import { writeAudit } from '@/server/audit/audit.service'
import { assertPlanAllows } from '@/server/subscription/plan-limits.service'
import { clientDollarDue, organizationDollarDues } from '@/server/clients/dollar-dues.service'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import {
  adAccountCreateSchema,
  adAccountRenameSchema,
  adAccountStatusSchema,
  adAccountUpdateSchema,
} from '@/schemas/ad-account'
import type {
  AdAccount,
  AdAccountClient,
  AdAccountWithClient,
  AssignmentWithRefs,
} from '@/types/domain'

type ActiveAssignmentRow = {
  ad_account_id: string
  client: Pick<AdAccountClient, 'id' | 'client_code' | 'name' | 'usd_rate'> | null
}

async function currentClientMap(
  accountIds: Array<string>,
  organizationId: string,
): Promise<Map<string, AdAccountClient>> {
  const map = new Map<string, AdAccountClient>()
  if (accountIds.length === 0) return map
  const admin = getSupabaseAdminClient()
  const { data } = await admin
    .from('ad_account_assignments')
    .select('ad_account_id, client:clients(id, client_code, name, usd_rate)')
    .eq('status', 'ACTIVE')
    .eq('organization_id', organizationId)
    .in('ad_account_id', accountIds)

  const rows = (data ?? []) as unknown as Array<ActiveAssignmentRow>
  const distinctClientIds = [
    ...new Set(rows.flatMap((r) => (r.client ? [r.client.id] : []))),
  ]

  // The due is ledger-derived in DOLLARS (spec §35, 000075), never a stored
  // column. A single client (the account detail page) uses the single-client
  // client_financials_usd(); the list page's many clients use the bulk,
  // organization-scoped client_dues_usd() — one round trip either way.
  // client_financials_usd() takes a client_id already scoped to this org by
  // the ad_account_assignments filter above.
  const dueByClient = new Map<string, string>()
  if (distinctClientIds.length === 1) {
    dueByClient.set(distinctClientIds[0], await clientDollarDue(admin, distinctClientIds[0]))
  } else if (distinctClientIds.length > 1) {
    for (const r of await organizationDollarDues(admin, organizationId)) {
      dueByClient.set(r.client_id, r.current_due_usd)
    }
  }

  for (const row of rows) {
    if (row.client) {
      map.set(row.ad_account_id, {
        ...row.client,
        current_due_usd: dueByClient.get(row.client.id) ?? '0.00',
      })
    }
  }
  return map
}

export const listAdAccountsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<AdAccountWithClient>> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_VIEW)
    const admin = getSupabaseAdminClient()
    // Owned accounts plus platform-pool accounts granted to this agency.
    const scope = await adAccountScope(admin, actor.organizationId)
    const { data, error } = await applyAdAccountScope(
      admin.from('ad_accounts').select('*'),
      scope,
    ).order('created_at', { ascending: false })
    if (error) throw new Error(error.message)

    const accounts = data as Array<AdAccount>
    const clients = await currentClientMap(
      accounts.map((a) => a.id),
      actor.organizationId,
    )
    return accounts.map((a) => ({
      ...a,
      current_client: clients.get(a.id) ?? null,
    }))
  },
)

export const getAdAccountFn = createServerFn({ method: 'GET' })
  .validator(z.object({ id: z.uuid() }))
  .handler(async ({ data }): Promise<AdAccountWithClient> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_VIEW)
    const admin = getSupabaseAdminClient()
    const account = await loadAccessibleAdAccount(
      admin,
      data.id,
      actor.organizationId,
      '*',
    )
    const clients = await currentClientMap([data.id], actor.organizationId)
    return { ...(account as unknown as AdAccount), current_client: clients.get(data.id) ?? null }
  })

export const listAssignmentHistoryFn = createServerFn({ method: 'GET' })
  .validator(z.object({ ad_account_id: z.uuid() }))
  .handler(async ({ data }): Promise<Array<AssignmentWithRefs>> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_VIEW)
    const admin = getSupabaseAdminClient()
    const { data: rows, error } = await admin
      .from('ad_account_assignments')
      .select(
        'id, ad_account_id, client_id, opening_limit_usd, closing_limit_usd, assigned_at, released_at, status, notes, created_at, client:clients(id, client_code, name)',
      )
      .eq('ad_account_id', data.ad_account_id)
      .eq('organization_id', actor.organizationId)
      .order('assigned_at', { ascending: false })
    if (error) throw new Error(error.message)
    const netOut = await transferNetOutByAssignment(
      admin,
      (rows ?? []).map((r) => (r as { id: string }).id),
    )
    return (rows ?? []).map((r) => ({
      ...(r as unknown as AssignmentWithRefs),
      ad_account: null,
      transfer_net_out_usd: netOut.get((r as { id: string }).id) ?? '0.00',
    }))
  })

export const createAdAccountFn = createServerFn({ method: 'POST' })
  .validator(adAccountCreateSchema)
  .handler(async ({ data }): Promise<AdAccount> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_MANAGE)
    const admin = getSupabaseAdminClient()
    await assertPlanAllows(admin, actor.organizationId, 'adAccounts')
    const { data: account, error } = await admin
      .from('ad_accounts')
      .insert({
        name: data.name,
        external_account_id: data.external_account_id ?? null,
        platform: data.platform,
        current_limit_usd: data.current_limit_usd,
        usd_rate: data.usd_rate,
        threshold_usd: data.threshold_usd,
        status: data.status,
        organization_id: actor.organizationId,
      })
      .select('*')
      .single()
    if (error) throw new Error(error.message)

    await writeAudit({
      actorUserId: actor.id,
      organizationId: actor.organizationId,
      action: 'AD_ACCOUNT_CREATED',
      entityType: 'AD_ACCOUNT',
      entityId: account.id,
      newValues: account,
    })
    return account as AdAccount
  })

export const updateAdAccountFn = createServerFn({ method: 'POST' })
  .validator(adAccountUpdateSchema)
  .handler(async ({ data }): Promise<AdAccount> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_MANAGE)
    const admin = getSupabaseAdminClient()

    // Authorize once (owned or granted), then act by id — a granted
    // account's organization_id is NULL, so the old double-.eq() would
    // silently match nothing.
    const before = await loadAccessibleAdAccount(
      admin,
      data.id,
      actor.organizationId,
      '*',
    )

    const { data: account, error } = await admin
      .from('ad_accounts')
      .update({
        external_account_id: data.external_account_id ?? null,
        platform: data.platform,
        current_limit_usd: data.current_limit_usd,
        usd_rate: data.usd_rate,
        threshold_usd: data.threshold_usd,
      })
      .eq('id', data.id)
      .select('*')
      .single()
    if (error) throw new Error(error.message)

    await writeAudit({
      actorUserId: actor.id,
      organizationId: actor.organizationId,
      action: 'AD_ACCOUNT_UPDATED',
      entityType: 'AD_ACCOUNT',
      entityId: data.id,
      oldValues: before ?? null,
      newValues: account,
    })
    return account as AdAccount
  })

export const renameAdAccountFn = createServerFn({ method: 'POST' })
  .validator(adAccountRenameSchema)
  .handler(async ({ data }): Promise<AdAccount> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_MANAGE)
    const admin = getSupabaseAdminClient()

    const before = await loadAccessibleAdAccount(
      admin,
      data.id,
      actor.organizationId,
      'id, is_platform, organization_id, name',
    )

    // Only `name` changes — id and account_code stay stable so all historical
    // references remain intact (spec §18, Rule 25).
    const { data: account, error } = await admin
      .from('ad_accounts')
      .update({ name: data.name })
      .eq('id', data.id)
      .select('*')
      .single()
    if (error) throw new Error(error.message)

    await writeAudit({
      actorUserId: actor.id,
      organizationId: actor.organizationId,
      action: 'AD_ACCOUNT_RENAMED',
      entityType: 'AD_ACCOUNT',
      entityId: data.id,
      oldValues: { name: (before as unknown as { name: string }).name },
      newValues: { name: data.name },
    })
    return account as AdAccount
  })

export const setAdAccountStatusFn = createServerFn({ method: 'POST' })
  .validator(adAccountStatusSchema)
  .handler(async ({ data }): Promise<AdAccount> => {
    const actor = await requireAdmin(PERMISSIONS.AD_ACCOUNTS_MANAGE)
    const admin = getSupabaseAdminClient()

    await loadAccessibleAdAccount(admin, data.id, actor.organizationId)
    const { data: account, error } = await admin
      .from('ad_accounts')
      .update({ status: data.status })
      .eq('id', data.id)
      .select('*')
      .single()
    if (error) throw new Error(error.message)

    await writeAudit({
      actorUserId: actor.id,
      organizationId: actor.organizationId,
      action: 'AD_ACCOUNT_STATUS_CHANGED',
      entityType: 'AD_ACCOUNT',
      entityId: data.id,
      newValues: { status: data.status },
    })
    return account as AdAccount
  })
