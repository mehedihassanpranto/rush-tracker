import { dec } from '@/lib/money/money'
import {
  assignedBreakdown,
  assignedPartOf,
  bdtOf,
  emptyConsumptionClient,
  receivedBdtOf,
} from '@/lib/finance/consumption'
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDays, dhakaDate } from '@/lib/dashboard/periods'
import { refreshDailySpend } from '@/server/meta/meta-daily-spend.service'
import type { SpendAccountRow } from '@/server/meta/meta-daily-spend.service'
import type {
  AssignedBreakdown,
  ConsumptionBucket,
  ConsumptionClient,
  ConsumptionStatus,
  ConsumptionTotals,
  TransactionRow,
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

/** A Supabase read stops at 1,000 rows with no error (max_rows) — set-
 * returning RPCs included. Reads every page of an ordered RPC. */
const PAGE = 1000
async function pagedRpc<T>(
  read: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<Array<T>> {
  const out: Array<T> = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await read(from, from + PAGE - 1)
    if (error) throw new Error(error.message)
    const page = (data ?? []) as Array<T>
    out.push(...page)
    if (page.length < PAGE) return out
  }
}

/** Per-account buckets (plus each client's unallocated bucket), with the
 * account code and whether the client holds the account now. */
export async function consumptionBuckets(
  admin: SupabaseClient,
  organizationId: string,
  clientId?: string,
): Promise<Array<ConsumptionBucket>> {
  const rows = await pagedRpc<BucketRow>((from, to) =>
    admin
      .rpc('consumption_balances', {
        p_organization_id: organizationId,
        p_client_id: clientId ?? null,
      })
      .order('client_id')
      .order('ad_account_id', { nullsFirst: true })
      .range(from, to),
  )
  const accountIds = [...new Set(rows.map((r) => r.ad_account_id).filter((x): x is string => !!x))]
  const accounts = new Map<string, { account_code: string; name: string }>()
  const active = new Set<string>()
  if (accountIds.length) {
    const [acc, asg] = await Promise.all([
      inChunks(accountIds, async (chunk) => {
        const r = await admin.from('ad_accounts').select('id, account_code, name').in('id', chunk)
        if (r.error) throw new Error(r.error.message)
        return (r.data ?? []) as Array<{ id: string; account_code: string; name: string }>
      }),
      inChunks(accountIds, async (chunk) => {
        const r = await admin
          .from('ad_account_assignments')
          .select('client_id, ad_account_id')
          .eq('status', 'ACTIVE')
          .in('ad_account_id', chunk)
        if (r.error) throw new Error(r.error.message)
        return (r.data ?? []) as Array<{ client_id: string; ad_account_id: string }>
      }),
    ])
    for (const a of acc) accounts.set(a.id, a)
    for (const x of asg) active.add(`${x.client_id}:${x.ad_account_id}`)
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
      // USD × the account's rate — the same rate the SQL uses for due_bdt.
      billable_bdt: bdtOf(money(r.billable_usd), r.usd_rate == null ? null : String(r.usd_rate)),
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
  const rows = await pagedRpc<ClientRow>((from, to) =>
    admin
      .rpc('consumption_client_balances', {
        p_organization_id: organizationId,
        p_client_id: clientId ?? null,
      })
      .order('client_id')
      .range(from, to),
  )
  return new Map(rows.map((r) => [r.client_id, toClient(r)]))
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
  return syncAccountsBeforeHandover(admin, organizationId, [accountId])
}

/** Several accounts at once (Close client): one Meta read, one sync. */
export async function syncAccountsBeforeHandover(
  admin: SupabaseClient,
  organizationId: string,
  accountIds: Array<string>,
): Promise<boolean> {
  if (accountIds.length === 0) return false
  const { data } = await admin
    .from('ad_accounts')
    .select('id, external_account_id, is_platform, organization_id, meta_currency')
    .in('id', accountIds)
  const rows = ((data ?? []) as Array<SpendAccountRow>).filter((r) => r.external_account_id)
  let fresh = false
  if (rows.length > 0) {
    const today = dhakaDate(new Date())
    try {
      const r = await refreshDailySpend(rows, addDays(today, -1), today)
      fresh = r.refreshed > 0
    } catch {
      // Best-effort: Meta down → the day's spend lands later, with whoever
      // holds the account then (known limitation, docs/CONSUMPTION_ACCOUNTING.md).
      fresh = false
    }
  }
  await syncConsumption(admin, organizationId)
  return fresh
}

// ---------------------------------------------------------------------------
// Transaction history
// ---------------------------------------------------------------------------

export interface TransactionFilter {
  clientId?: string
  accountId?: string
  type?: string
  /** Asia/Dhaka days, inclusive. */
  from?: string
  to?: string
}

const TX_CHUNK = 150

async function inChunks<T>(ids: Array<string>, read: (chunk: Array<string>) => Promise<Array<T>>): Promise<Array<T>> {
  const out: Array<T> = []
  for (let i = 0; i < ids.length; i += TX_CHUNK) out.push(...(await read(ids.slice(i, i + TX_CHUNK))))
  return out
}

/**
 * One client's Credit Assigned split into where it came from (limits
 * approved, opening credit, released, credit adjustments, moves). It sums
 * the same consumption_effects() rows consumption_balances() does — only the
 * ones that move `assigned` — so the parts add up to Credit Assigned. A
 * reversal joins the part of the entry it reverses.
 */
export async function assignedBreakdownFor(
  admin: SupabaseClient,
  organizationId: string,
  clientId: string,
): Promise<AssignedBreakdown> {
  const effects = await pagedRpc<{ entry_id: string; entry_type: string; assigned: Num }>((from, to) =>
    admin
      .rpc('consumption_effects', { p_organization_id: organizationId, p_client_id: clientId })
      .neq('assigned', 0)
      .order('entry_id')
      .order('ad_account_id', { nullsFirst: true })
      .range(from, to),
  )

  type Entry = {
    id: string
    type: string
    reference_type: string | null
    reference_id: string | null
    reverses_entry_id: string | null
  }
  const readEntries = (ids: Array<string>) =>
    inChunks(ids, async (chunk) => {
      const r = await admin
        .from('ledger_entries')
        .select('id, type, reference_type, reference_id, reverses_entry_id')
        .eq('organization_id', organizationId)
        .in('id', chunk)
      if (r.error) throw new Error(r.error.message)
      return (r.data ?? []) as Array<Entry>
    })

  // Only an assignment's reference type and a reversal's original matter.
  const lookup = [
    ...new Set(
      effects
        .filter((e) => e.entry_type === 'CREDIT_ASSIGNMENT' || e.entry_type === 'REVERSAL')
        .map((e) => e.entry_id),
    ),
  ]
  const entries = new Map((await readEntries(lookup)).map((e) => [e.id, e]))
  const originalOf = (e: Entry | undefined): string | null =>
    e?.reverses_entry_id ?? (e?.reference_type === 'LEDGER_ENTRY' ? e.reference_id : null)
  const originalIds = [
    ...new Set(
      effects
        .filter((e) => e.entry_type === 'REVERSAL')
        .map((e) => originalOf(entries.get(e.entry_id)))
        .filter((x): x is string => !!x),
    ),
  ]
  const originals = new Map((await readEntries(originalIds)).map((e) => [e.id, e]))

  return assignedBreakdown(
    effects.map((e) => {
      let entry = entries.get(e.entry_id)
      let type = e.entry_type
      if (type === 'REVERSAL') {
        const id = originalOf(entry)
        entry = id ? originals.get(id) : undefined
        type = entry?.type ?? 'REVERSAL'
      }
      return { part: assignedPartOf(type, entry?.reference_type ?? null), assigned: String(e.assigned ?? 0) }
    }),
  )
}

/**
 * The taka a client actually paid: payments less refunds (PAYBACK), and the
 * reversals of either, at the rates they were paid at — kept as a record
 * beside Payment Received (which is in USD). Advance moves and allocations
 * shift dollars between accounts and carry no new taka.
 */
export async function receivedBdtFor(
  admin: SupabaseClient,
  organizationId: string,
  clientId: string,
): Promise<string> {
  type Row = { id: string; credit_bdt: Num; debit_bdt: Num }
  const read = (types: Array<string>, columns: string) =>
    pagedRpc<Row & { reverses_entry_id?: string | null; reference_type?: string | null; reference_id?: string | null }>(
      (from, to) =>
        admin
          .from('ledger_entries')
          .select(columns)
          .eq('organization_id', organizationId)
          .eq('client_id', clientId)
          .in('type', types)
          .order('id')
          .range(from, to),
    )
  const [money_, reversals] = await Promise.all([
    read(['PAYMENT', 'PAYBACK'], 'id, credit_bdt, debit_bdt'),
    read(['REVERSAL'], 'id, credit_bdt, debit_bdt, reverses_entry_id, reference_type, reference_id'),
  ])
  const ids = new Set(money_.map((r) => r.id))
  const reversed = reversals.filter((r) => {
    const original = r.reverses_entry_id ?? (r.reference_type === 'LEDGER_ENTRY' ? r.reference_id : null)
    return !!original && ids.has(original)
  })
  return receivedBdtOf([...money_, ...reversed].map((r) => ({ credit_bdt: r.credit_bdt ?? 0, debit_bdt: r.debit_bdt ?? 0 })))
}

/** The newest 500 ledger rows matching the filter, scoped to the agency. */
export async function listTransactions(
  admin: SupabaseClient,
  organizationId: string,
  filter: TransactionFilter,
): Promise<Array<TransactionRow>> {
  let q = admin
    .from('ledger_entries')
    .select(
      'id, transaction_number, created_at, type, client_id, ad_account_id, usd_amount, debit_usd, credit_usd, reference_type, reference_id, description, created_by, client:clients(client_code, name)',
    )
    .eq('organization_id', organizationId)
    .order('created_at', { ascending: false })
    .order('transaction_number', { ascending: false })
    .limit(500)
  if (filter.clientId) q = q.eq('client_id', filter.clientId)
  if (filter.accountId) q = q.eq('ad_account_id', filter.accountId)
  if (filter.type) q = q.eq('type', filter.type)
  if (filter.from) q = q.gte('created_at', `${filter.from}T00:00:00+06:00`)
  if (filter.to) q = q.lte('created_at', `${filter.to}T23:59:59.999+06:00`)
  const { data, error } = await q
  if (error) throw new Error(error.message)
  type Raw = {
    id: string
    transaction_number: string
    created_at: string
    type: string
    client_id: string
    ad_account_id: string | null
    usd_amount: Num
    debit_usd: Num
    credit_usd: Num
    reference_type: string | null
    reference_id: string | null
    description: string | null
    created_by: string | null
    client: { client_code: string; name: string } | null
  }
  const rows = (data ?? []) as unknown as Array<Raw>
  if (rows.length === 0) return []
  const ids = rows.map((r) => r.id)

  const refsOf = (type: string) => [
    ...new Set(rows.filter((r) => r.reference_type === type && r.reference_id).map((r) => r.reference_id as string)),
  ]
  const lookup = async (table: string, col: string, keys: Array<string>) => {
    const m = new Map<string, string>()
    const found = await inChunks(keys, async (chunk) => {
      const { data: d } = await admin.from(table).select(`id, ${col}`).in('id', chunk)
      return (d ?? []) as unknown as Array<Record<string, string>>
    })
    for (const x of found) m.set(x.id, x[col])
    return m
  }
  const accountIds = [...new Set(rows.map((r) => r.ad_account_id).filter((x): x is string => !!x))]
  const userIds = [...new Set(rows.map((r) => r.created_by).filter((x): x is string => !!x))]
  const [payments, requests, advances, transfers, reversedOf, accounts, users, reversers] = await Promise.all([
    lookup('payments', 'payment_number', refsOf('PAYMENT')),
    lookup('limit_requests', 'request_number', refsOf('LIMIT_REQUEST')),
    lookup('advance_adjustment_requests', 'request_number', refsOf('ADVANCE_ADJUSTMENT')),
    lookup('credit_transfers', 'transfer_number', refsOf('CREDIT_TRANSFER')),
    lookup('ledger_entries', 'transaction_number', refsOf('LEDGER_ENTRY')),
    lookup('ad_accounts', 'account_code', accountIds),
    inChunks(userIds, async (chunk) => {
      const { data: d } = await admin.from('user_profiles').select('user_id, full_name').in('user_id', chunk)
      return (d ?? []) as Array<{ user_id: string; full_name: string | null }>
    }),
    inChunks(ids, async (chunk) => {
      const [a, b] = await Promise.all([
        admin.from('ledger_entries').select('reverses_entry_id').in('reverses_entry_id', chunk),
        admin
          .from('ledger_entries')
          .select('reference_id')
          .eq('type', 'REVERSAL')
          .eq('reference_type', 'LEDGER_ENTRY')
          .in('reference_id', chunk),
      ])
      return [
        ...((a.data ?? []) as Array<{ reverses_entry_id: string }>).map((x) => x.reverses_entry_id),
        ...((b.data ?? []) as Array<{ reference_id: string }>).map((x) => x.reference_id),
      ]
    }),
  ])
  const names = new Map(users.map((u) => [u.user_id, u.full_name]))
  const reversed = new Set(reversers)

  return rows.map((r) => {
    const ref = r.reference_id
    let reference: string | null = null
    switch (r.reference_type) {
      case 'PAYMENT': reference = (ref && payments.get(ref)) ?? null; break
      case 'LIMIT_REQUEST': reference = (ref && requests.get(ref)) ?? null; break
      case 'ADVANCE_ADJUSTMENT': reference = (ref && advances.get(ref)) ?? null; break
      case 'CREDIT_TRANSFER': reference = (ref && transfers.get(ref)) ?? null; break
      case 'LEDGER_ENTRY': reference = (ref && reversedOf.get(ref)) ?? null; break
      case 'META_DAILY_SPEND': reference = ref ? `Meta spend ${ref.split(':')[1] ?? ''}`.trim() : null; break
      case 'CUTOVER': reference = 'Switch-over'; break
    }
    const amount = dec(String(r.debit_usd ?? 0)).gt(0)
      ? r.debit_usd
      : dec(String(r.credit_usd ?? 0)).gt(0)
        ? r.credit_usd
        : dec(String(r.usd_amount ?? 0)).abs().toFixed(2)
    return {
      id: r.id,
      transaction_number: r.transaction_number,
      created_at: r.created_at,
      type: r.type,
      client_id: r.client_id,
      client_code: r.client?.client_code ?? null,
      client_name: r.client?.name ?? null,
      ad_account_id: r.ad_account_id,
      account_code: r.ad_account_id ? (accounts.get(r.ad_account_id) ?? null) : null,
      amount_usd: money(amount),
      reference,
      description: r.description,
      created_by_name: r.created_by ? (names.get(r.created_by) ?? null) : null,
      reversed: reversed.has(r.id),
    }
  })
}
