import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import { writeAudit } from '@/server/audit/audit.service'
import { notifyAdmins, notifyPlatformAdmins } from '@/server/notifications/notification.service'
import { decideSpendCapSync } from '@/lib/meta/spend-cap-sync-decision'
import { metaCredentialScopeFor } from '@/lib/meta/credential-scope'
import { operatingOrganizationId } from '@/server/ad-accounts/scope.server'
import { fetchMetaAdAccount, updateMetaAdAccountSpendCap } from './meta.server'
import type { AdAccount } from '@/types/domain'

/**
 * Auto-push an approved limit to the linked Meta ad account's spend_cap
 * (post-Phase-8 addition). Two layers, split for testability:
 *
 * - syncAdAccountSpendCap: the Meta-calling core. No Supabase access — takes
 *   an already-loaded account, returns an outcome. This is what's unit
 *   tested with a mocked Meta client.
 * - syncAndPersistAdAccountSpendCap: loads the account, calls the core,
 *   persists meta_sync_pending/meta_sync_error/meta_sync_attempted_at,
 *   audits on success, notifies admins + logs on failure. Best-effort, like
 *   notify()/writeAudit() — never throws, so it can never block or fail the
 *   caller's primary operation (e.g. approving a limit request).
 */

export interface SpendCapSyncOutcome {
  // 'already_synced' is distinct from 'synced' so the persistence layer
  // doesn't write a redundant audit row (and repeat the notification-free
  // no-op) when nothing actually changed — only a real write is audit-worthy.
  status: 'not_applicable' | 'synced' | 'already_synced' | 'failed'
  error?: string
}

const RETRY_ATTEMPTS = 2
const RETRY_DELAY_MS = 500

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastError = err
      if (attempt < RETRY_ATTEMPTS) await sleep(RETRY_DELAY_MS)
    }
  }
  throw lastError
}

export async function syncAdAccountSpendCap(
  // organization_id isn't on the AdAccount domain type (the multi-tenant
  // pass added the column, not the TS field), so it's required explicitly
  // here rather than widening AdAccount across the whole app.
  account: Pick<AdAccount, 'external_account_id' | 'current_limit_usd'> & {
    organization_id: string | null
    is_platform: boolean
  },
): Promise<SpendCapSyncOutcome> {
  const externalAccountId = account.external_account_id
  if (!externalAccountId) return { status: 'not_applicable' }

  // The account's OWN owner decides which Meta credentials are used — never an
  // ambient/global config, and never the operating agency's: a platform-pool
  // account lives in the platform's Business Portfolio, so an agency's own
  // token could not write to it.
  const credentials = metaCredentialScopeFor(account)

  try {
    const meta = await withRetry(() =>
      fetchMetaAdAccount(externalAccountId, credentials),
    )
    const decision = decideSpendCapSync({
      externalAccountId,
      liveCurrency: meta.currency,
      liveAmountSpentUsd: meta.amount_spent,
      liveSpendCapUsd: meta.spend_cap,
      targetLimitUsd: account.current_limit_usd,
    })

    switch (decision.action) {
      case 'not_applicable':
        return { status: 'not_applicable' }
      case 'already_synced':
        return { status: 'already_synced' }
      case 'would_pause_delivery':
        return {
          status: 'failed',
          error: `New limit ($${account.current_limit_usd}) is below the $${decision.amountSpentUsd} already spent on Meta — would pause delivery immediately. Resolve manually via "Edit spend cap".`,
        }
      case 'write':
        await withRetry(() =>
          updateMetaAdAccountSpendCap(
            externalAccountId,
            decision.targetUsd,
            credentials,
          ),
        )
        return { status: 'synced' }
    }
  } catch (err) {
    return {
      status: 'failed',
      error: err instanceof Error ? err.message : 'Meta sync failed',
    }
  }
}

export async function syncAndPersistAdAccountSpendCap(
  adAccountId: string,
  opts: { actorUserId: string | null; source: string },
): Promise<SpendCapSyncOutcome['status']> {
  try {
    const admin = getSupabaseAdminClient()
    const { data: account, error } = await admin
      .from('ad_accounts')
      .select(
        'id, name, account_code, external_account_id, current_limit_usd, organization_id, is_platform',
      )
      .eq('id', adAccountId)
      .maybeSingle()
    if (error || !account) {
      console.error('[meta-spend-cap-sync] account not found', adAccountId, error)
      return 'failed'
    }

    // Credit transfers (000058) lower the source first: while a source this
    // account received credit from is still out of sync, raising this one
    // would hand the client more Meta headroom than it paid for. Defer —
    // stays pending, no failure notification — until the source syncs.
    const blockingSource = await pendingTransferSource(admin, adAccountId)
    if (blockingSource) {
      await admin
        .from('ad_accounts')
        .update({
          meta_sync_pending: true,
          meta_sync_error: `Waiting for ${blockingSource.account_code} to lower its spend cap first (credit transfer ${blockingSource.transfer_number})`,
          meta_sync_attempted_at: new Date().toISOString(),
        })
        .eq('id', adAccountId)
      return 'failed'
    }

    const outcome = await syncAdAccountSpendCap(account)
    const now = new Date().toISOString()
    // Who this account belongs to operationally — a granted pool account's own
    // organization_id is NULL, but audit rows and admin notifications both
    // require a real organization.
    const operatingOrg = await operatingOrganizationId(admin, account)

    if (outcome.status === 'synced' || outcome.status === 'already_synced') {
      await admin
        .from('ad_accounts')
        .update({
          meta_sync_pending: false,
          meta_sync_error: null,
          meta_sync_attempted_at: now,
        })
        .eq('id', adAccountId)
      // Only a real write is audit-worthy — an already-in-sync confirmation
      // isn't a state change and shouldn't produce a duplicate-looking
      // AD_ACCOUNT_UPDATED row every time a retry or duplicate trigger fires.
      // A destination that was waiting on this account (credit transfer)
      // can go out now.
      await releaseWaitingDestinations(admin, adAccountId, opts)
      if (outcome.status === 'synced') {
        await writeAudit({
          actorUserId: opts.actorUserId,
          action: 'AD_ACCOUNT_UPDATED',
          entityType: 'AD_ACCOUNT',
          entityId: adAccountId,
          newValues: {
            current_limit_usd: account.current_limit_usd,
            meta_spend_cap: account.current_limit_usd,
          },
          metadata: { source: opts.source },
          organizationId: operatingOrg ?? null,
        })
      }
      return outcome.status
    }

    if (outcome.status === 'not_applicable') {
      // Clears a stale pending flag if the account became not_applicable
      // since the last attempt (e.g. unlinked from Meta in the meantime).
      await admin
        .from('ad_accounts')
        .update({ meta_sync_pending: false, meta_sync_error: null })
        .eq('id', adAccountId)
      return 'not_applicable'
    }

    // failed
    await admin
      .from('ad_accounts')
      .update({
        meta_sync_pending: true,
        meta_sync_error: outcome.error ?? 'Meta sync failed',
        meta_sync_attempted_at: now,
      })
      .eq('id', adAccountId)
    console.error('[meta-spend-cap-sync] failed', adAccountId, outcome.error)
    const alert = {
      type: 'META_SPEND_CAP_SYNC_FAILED',
      title: `Meta spend cap out of sync: ${account.name}`,
      message: `${account.account_code}: ${outcome.error ?? 'Meta sync failed'}`,
      entityType: 'AD_ACCOUNT',
      entityId: adAccountId,
    }
    // The agency operating the account; an ungranted pool account is the
    // platform's own — it used to fall back to org zero and alert xRush
    // Agency's admins about an account they don't hold.
    if (operatingOrg) await notifyAdmins({ ...alert, organizationId: operatingOrg })
    else await notifyPlatformAdmins(alert)
    return 'failed'
  } catch (err) {
    console.error('[meta-spend-cap-sync] unexpected failure', adAccountId, err)
    return 'failed'
  }
}

/** The source of a completed credit transfer into this account whose own
 * spend cap is still out of sync, if any. */
async function pendingTransferSource(
  admin: ReturnType<typeof getSupabaseAdminClient>,
  destinationId: string,
): Promise<{ account_code: string; transfer_number: string } | null> {
  const { data } = await admin
    .from('credit_transfers')
    .select('transfer_number, source:ad_accounts!credit_transfers_source_account_id_fkey(account_code, meta_sync_pending)')
    .eq('destination_account_id', destinationId)
    .eq('status', 'COMPLETED')
  const rows = (data ?? []) as unknown as Array<{
    transfer_number: string
    source: { account_code: string; meta_sync_pending: boolean } | null
  }>
  const blocking = rows.find((r) => r.source?.meta_sync_pending)
  return blocking ? { account_code: blocking.source!.account_code, transfer_number: blocking.transfer_number } : null
}

/** After a source syncs, push any credit-transfer destination that was
 * deferred waiting for it. */
async function releaseWaitingDestinations(
  admin: ReturnType<typeof getSupabaseAdminClient>,
  sourceId: string,
  opts: { actorUserId: string | null; source: string },
): Promise<void> {
  const { data } = await admin
    .from('credit_transfers')
    .select('destination:ad_accounts!credit_transfers_destination_account_id_fkey(id, meta_sync_pending)')
    .eq('source_account_id', sourceId)
    .eq('status', 'COMPLETED')
  const waiting = ((data ?? []) as unknown as Array<{
    destination: { id: string; meta_sync_pending: boolean } | null
  }>).flatMap((r) => (r.destination?.meta_sync_pending ? [r.destination.id] : []))
  for (const id of new Set(waiting)) {
    await syncAndPersistAdAccountSpendCap(id, opts)
  }
}

/** Retries every ad account currently flagged out-of-sync. Called from the
 * daily /api/cron/meta-sync job — no dedicated cron entry (see plan). */
export async function retryPendingMetaSpendCapSyncs(): Promise<{
  retried: number
  stillFailed: number
}> {
  const admin = getSupabaseAdminClient()

  // Only agencies with a live subscription. A suspended agency's users are
  // locked out of the app entirely, so continuing to push their limits to
  // Meta on their behalf would be acting for a customer who no longer has
  // access — and would burn Graph API calls against their token daily.
  const { data: activeOrgs, error: orgError } = await admin
    .from('organizations')
    .select('id')
    .eq('subscription_status', 'active')
  if (orgError) throw new Error(orgError.message)
  const activeOrgIds = (activeOrgs ?? []).map((o) => o.id as string)
  if (activeOrgIds.length === 0) return { retried: 0, stillFailed: 0 }

  const { data: grants } = await admin
    .from('platform_account_grants')
    .select('ad_account_id')
    .in('organization_id', activeOrgIds)
  const grantedIds = (grants ?? []).map((g) => g.ad_account_id as string)

  // Owned-by-an-active-agency OR granted-to-one. A pool account's own
  // organization_id is NULL, so the previous `.in('organization_id', …)`
  // alone would have silently skipped every granted account.
  let pendingQuery = admin
    .from('ad_accounts')
    .select('id')
    .eq('meta_sync_pending', true)
  pendingQuery =
    grantedIds.length > 0
      ? pendingQuery.or(
          `organization_id.in.(${activeOrgIds.join(',')}),id.in.(${grantedIds.join(',')})`,
        )
      : pendingQuery.in('organization_id', activeOrgIds)
  const { data: pending, error } = await pendingQuery
  if (error) throw new Error(error.message)

  let stillFailed = 0
  for (const row of pending ?? []) {
    const status = await syncAndPersistAdAccountSpendCap(row.id as string, {
      actorUserId: null,
      source: 'META_SPEND_CAP_AUTO_SYNC',
    })
    if (status === 'failed') stillFailed++
  }
  return { retried: pending?.length ?? 0, stillFailed }
}
