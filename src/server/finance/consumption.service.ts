import { dec } from '@/lib/money/money'
import { emptyConsumptionClient } from '@/lib/finance/consumption'
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDays, dhakaDate } from '@/lib/dashboard/periods'
import { refreshDailySpend } from '@/server/meta/meta-daily-spend.service'
import type { SpendAccountRow } from '@/server/meta/meta-daily-spend.service'
import type {
  ConsumptionBucket,
  ConsumptionClient,
  ConsumptionStatus,
  ConsumptionTotals,
} from '@/lib/finance/consumption'

/**
 * Thin wrapper over the consumption SQL (migration 000077). Every figure comes
 * from consumption_balances() and its roll-ups — nothing is recomputed here.
 * Callers pass an organization they've already authorised.
 */

type Num = string | number | null | undefined

/** Supabase numerics arrive as JS numbers; keep money as 2-decimal strings. */
function money(v: Num): string {
  return dec(String(v ?? 0)).toFixed(2)
}
function moneyOrNull(v: Num): string | null {
  return v == null ? null : dec(String(v)).toFixed(2)
}

export async function consumptionLive(admin: SupabaseClient, organizationId: string): Promise<boolean> {
  const { data, error } = await admin
    .from('organizations')
    .select('consumption_since')
    .eq('id', organizationId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return (data as { consumption_since: string | null } | null)?.consumption_since != null
}

interface BucketRow {
  client_id: string
  ad_account_id: string | null
  assigned_usd: Num
  consumed_usd: Num
  remaining_usd: Num
  billable_usd: Num
  paid_usd: Num
  due_usd: Num
  advance_usd: Num
  status: ConsumptionStatus
  usd_rate: Num
  due_bdt: Num
  advance_bdt: Num
  needs_review: boolean
}

/** Per-account buckets (plus each client's unallocated bucket), with the
 * account code and whether the client holds the account now. */
export async function consumptionBuckets(
  admin: SupabaseClient,
  organizationId: string,
  clientId?: string,
): Promise<Array<ConsumptionBucket>> {
  const { data, error } = await admin.rpc('consumption_balances', {
    p_organization_id: organizationId,
    p_client_id: clientId ?? null,
  })
  if (error) throw new Error(error.message)
  const rows = (data ?? []) as Array<BucketRow>
  const accountIds = [...new Set(rows.map((r) => r.ad_account_id).filter((x): x is string => !!x))]
  const accounts = new Map<string, { account_code: string; name: string }>()
  const active = new Set<string>()
  if (accountIds.length) {
    const [acc, asg] = await Promise.all([
      admin.from('ad_accounts').select('id, account_code, name').in('id', accountIds),
      admin
        .from('ad_account_assignments')
        .select('client_id, ad_account_id')
        .eq('status', 'ACTIVE')
        .in('ad_account_id', accountIds),
    ])
    if (acc.error) throw new Error(acc.error.message)
    if (asg.error) throw new Error(asg.error.message)
    for (const a of (acc.data ?? []) as Array<{ id: string; account_code: string; name: string }>) {
      accounts.set(a.id, a)
    }
    for (const x of (asg.data ?? []) as Array<{ client_id: string; ad_account_id: string }>) {
      active.add(`${x.client_id}:${x.ad_account_id}`)
    }
  }
  return rows
    .map((r) => ({
      client_id: r.client_id,
      ad_account_id: r.ad_account_id,
      account_code: r.ad_account_id ? (accounts.get(r.ad_account_id)?.account_code ?? null) : null,
      account_name: r.ad_account_id ? (accounts.get(r.ad_account_id)?.name ?? null) : null,
      active: r.ad_account_id ? active.has(`${r.client_id}:${r.ad_account_id}`) : false,
      assigned_usd: money(r.assigned_usd),
      consumed_usd: money(r.consumed_usd),
      remaining_usd: money(r.remaining_usd),
      billable_usd: money(r.billable_usd),
      paid_usd: money(r.paid_usd),
      due_usd: money(r.due_usd),
      advance_usd: money(r.advance_usd),
      status: r.status,
      usd_rate: moneyOrNull(r.usd_rate),
      due_bdt: moneyOrNull(r.due_bdt),
      advance_bdt: moneyOrNull(r.advance_bdt),
      needs_review: !!r.needs_review,
    }))
    .sort(
      (a, b) =>
        Number(b.active) - Number(a.active) ||
        (a.account_code ?? '').localeCompare(b.account_code ?? ''),
    )
}

interface ClientRow {
  client_id: string
  assigned_usd: Num
  consumed_usd: Num
  remaining_usd: Num
  billable_usd: Num
  paid_usd: Num
  due_usd: Num
  advance_usd: Num
  unallocated_usd: Num
  due_bdt: Num
  advance_bdt: Num
  status: ConsumptionStatus
  review_accounts: number
}

function toClient(r: ClientRow): ConsumptionClient {
  return {
    client_id: r.client_id,
    assigned_usd: money(r.assigned_usd),
    consumed_usd: money(r.consumed_usd),
    remaining_usd: money(r.remaining_usd),
    billable_usd: money(r.billable_usd),
    paid_usd: money(r.paid_usd),
    due_usd: money(r.due_usd),
    advance_usd: money(r.advance_usd),
    unallocated_usd: money(r.unallocated_usd),
    due_bdt: moneyOrNull(r.due_bdt),
    advance_bdt: moneyOrNull(r.advance_bdt),
    status: r.status,
    review_accounts: r.review_accounts ?? 0,
  }
}

/** Client roll-ups keyed by client id (clients with no rows are absent — use
 * consumptionClientOf()). */
export async function consumptionClients(
  admin: SupabaseClient,
  organizationId: string,
  clientId?: string,
): Promise<Map<string, ConsumptionClient>> {
  const { data, error } = await admin.rpc('consumption_client_balances', {
    p_organization_id: organizationId,
    p_client_id: clientId ?? null,
  })
  if (error) throw new Error(error.message)
  return new Map(((data ?? []) as Array<ClientRow>).map((r) => [r.client_id, toClient(r)]))
}

export function consumptionClientOf(
  map: Map<string, ConsumptionClient>,
  clientId: string,
): ConsumptionClient {
  return map.get(clientId) ?? emptyConsumptionClient(clientId)
}

export async function consumptionTotals(
  admin: SupabaseClient,
  organizationId: string,
): Promise<ConsumptionTotals> {
  const { data, error } = await admin.rpc('consumption_org_totals', {
    p_organization_id: organizationId,
  })
  if (error) throw new Error(error.message)
  const r = ((data ?? []) as Array<Record<string, Num>>)[0] ?? {}
  return {
    assigned_usd: money(r.assigned_usd),
    consumed_usd: money(r.consumed_usd),
    remaining_usd: money(r.remaining_usd),
    billable_usd: money(r.billable_usd),
    paid_usd: money(r.paid_usd),
    due_usd: money(r.due_usd),
    advance_usd: money(r.advance_usd),
    due_bdt: money(r.due_bdt),
    advance_bdt: money(r.advance_bdt),
    clients_owing: Number(r.clients_owing ?? 0),
    review_accounts: Number(r.review_accounts ?? 0),
  }
}

/** Post the change in Meta's daily spend for an agency (or all switched
 * agencies). Safe to call any time — it only posts differences. */
export async function syncConsumption(
  admin: SupabaseClient,
  organizationId: string | null,
): Promise<{ consumption_rows: number; reversal_rows: number; clients: number; skipped_non_usd: number }> {
  const { data, error } = await admin.rpc('sync_consumption', {
    p_organization_id: organizationId,
  })
  if (error) throw new Error(error.message)
  return data as { consumption_rows: number; reversal_rows: number; clients: number; skipped_non_usd: number }
}

/**
 * Before an account changes hands (release, transfer), read today's and
 * yesterday's spend from Meta and post it, so the client giving the account up
 * is charged for what it spent and the release's credit reversal sees the
 * real remaining. Best-effort: Meta being down must not block a release — the
 * nightly sync posts the day later (on a transfer day, to the new holder).
 * Returns whether fresh spend was read.
 */
export async function syncAccountBeforeHandover(
  admin: SupabaseClient,
  organizationId: string,
  accountId: string,
): Promise<boolean> {
  const { data } = await admin
    .from('ad_accounts')
    .select('id, external_account_id, is_platform, organization_id, meta_currency')
    .eq('id', accountId)
    .maybeSingle()
  const row = data as SpendAccountRow | null
  let fresh = false
  if (row?.external_account_id) {
    const now = new Date()
    const today = dhakaDate(now)
    try {
      const r = await refreshDailySpend([row], addDays(today, -1), today)
      fresh = r.refreshed > 0
    } catch {
      fresh = false
    }
  }
  await syncConsumption(admin, organizationId)
  return fresh
}
