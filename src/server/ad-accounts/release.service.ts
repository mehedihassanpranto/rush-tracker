import type { SupabaseClient } from '@supabase/supabase-js'
import { dec } from '@/lib/money/money'
import { accountAdCreditUsd, accountOverLimitUsd } from '@/lib/money/net-due'
import { metaCredentialScopeFor } from '@/lib/meta/credential-scope'
import { fetchMetaAdAccount } from '@/server/meta/meta.server'
import { resolveAccountUsdRate } from '@/server/exchange-rates/rate.service'

/**
 * What releasing an ad account would leave behind (migration 000071): the
 * client's unused balance — min(limit, Meta cap) − Meta spent, the same
 * measure as Net Receivable's ad credit (net-due.ts) and Move credit — and any
 * spend past the billed limit. Read live from Meta: it's money, so a saved
 * snapshot isn't good enough. The CALLER authorizes the account.
 */
export interface ReleasePreview {
  client: { id: string; name: string } | null
  limitUsd: string
  /** Live Meta figures, or why they couldn't be read. */
  meta:
    | { ok: true; spendCap: string | null; amountSpent: string | null; currency: string | null }
    | { ok: false; reason: string }
  /** Unused, billed balance in USD; null when Meta couldn't be read. */
  unusedUsd: string | null
  /** Spend past the billed limit in USD; null when Meta couldn't be read. */
  overLimitUsd: string | null
  /** BDT per USD the refund would use: the account's rate, else the client's. */
  usdRate: string
  unusedBdt: string | null
  isPlatform: boolean
  /** Why "credit it back" can't be offered right now, if it can't. */
  refundBlocked: string | null
  /** Other active accounts of the same client (Move credit destinations). */
  otherAccounts: number
}

interface AccountRow {
  id: string
  account_code: string
  current_limit_usd: string | number
  external_account_id: string | null
  is_platform: boolean
  organization_id: string | null
  meta_sync_pending: boolean
  usd_rate: string | number
}

export async function releasePreview(
  admin: SupabaseClient,
  accountId: string,
): Promise<ReleasePreview> {
  const { data: accountData, error } = await admin
    .from('ad_accounts')
    .select(
      'id, account_code, current_limit_usd, external_account_id, is_platform, organization_id, meta_sync_pending, usd_rate',
    )
    .eq('id', accountId)
    .single()
  if (error) throw new Error(error.message)
  const account = accountData as AccountRow

  const { data: assignment } = await admin
    .from('ad_account_assignments')
    .select('client_id, client:clients(id, name, usd_rate)')
    .eq('ad_account_id', accountId)
    .eq('status', 'ACTIVE')
    .maybeSingle()
  const a = assignment as unknown as {
    client_id: string
    client: { id: string; name: string; usd_rate: string | number } | null
  } | null

  const usdRate = resolveAccountUsdRate(account.usd_rate, a?.client?.usd_rate ?? 0)
  const limitUsd = dec(String(account.current_limit_usd)).toFixed(2)

  let otherAccounts = 0
  if (a) {
    const { count } = await admin
      .from('ad_account_assignments')
      .select('id', { count: 'exact', head: true })
      .eq('client_id', a.client_id)
      .eq('status', 'ACTIVE')
      .neq('ad_account_id', accountId)
    otherAccounts = count ?? 0
  }

  const base = {
    client: a?.client ? { id: a.client.id, name: a.client.name } : null,
    limitUsd,
    usdRate,
    isPlatform: account.is_platform,
    otherAccounts,
  }

  const unreadable = (reason: string): ReleasePreview => ({
    ...base,
    meta: { ok: false, reason },
    unusedUsd: null,
    overLimitUsd: null,
    unusedBdt: null,
    refundBlocked: reason,
  })

  if (!account.external_account_id) {
    return unreadable("This account isn't linked to a Meta ad account")
  }
  let m: Awaited<ReturnType<typeof fetchMetaAdAccount>>
  try {
    m = await fetchMetaAdAccount(account.external_account_id, metaCredentialScopeFor(account))
  } catch {
    return unreadable("Couldn't read this account from Meta")
  }
  const input = {
    currency: m.currency,
    spend_cap: m.spend_cap,
    amount_spent: m.amount_spent,
    limit_usd: limitUsd,
  }
  const unused = accountAdCreditUsd(input)
  const over = accountOverLimitUsd(input)
  const meta = { ok: true as const, spendCap: m.spend_cap, amountSpent: m.amount_spent, currency: m.currency }
  if (unused == null || over == null) {
    return {
      ...unreadable(
        m.currency !== 'USD'
          ? `This is a ${m.currency ?? 'non'}-USD account on Meta`
          : 'This account has no spend cap on Meta',
      ),
      meta,
    }
  }

  let refundBlocked: string | null = null
  if (account.meta_sync_pending) {
    refundBlocked = "The account's spend cap is out of sync with Meta — resolve that first"
  } else if (dec(usdRate).lte(0)) {
    refundBlocked = 'Set a USD rate for this client first'
  } else {
    const { count: pending } = await admin
      .from('limit_requests')
      .select('id', { count: 'exact', head: true })
      .eq('ad_account_id', accountId)
      .in('status', ['PENDING', 'PENDING_PLATFORM_REVIEW'])
    if ((pending ?? 0) > 0) refundBlocked = 'Resolve the pending limit request on this account first'
  }

  return {
    ...base,
    meta,
    unusedUsd: unused,
    overLimitUsd: over,
    unusedBdt: dec(unused).times(dec(usdRate)).toDecimalPlaces(2).toFixed(2),
    refundBlocked,
  }
}
