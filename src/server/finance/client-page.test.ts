import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadLiveTestEnv } from '@/test/live-env'
import { dec } from '@/lib/money/money'
import { accountPosition } from '@/lib/finance/consumption'
import type { ConsumptionBucket } from '@/lib/finance/consumption'

/**
 * The client detail page's figures (owner's addendum, 2026-12-26) against
 * staging, through the same server code the page calls:
 *
 *  - the identities: assigned − consumed = remaining; billable − paid =
 *    due − advance; due and advance never both > 0 on one account; BDT =
 *    USD × the account's rate to the cent; the client total is the sum of its
 *    accounts (no netting), and its headline says "owes" while any account
 *    owes, even with advance on another.
 *  - isolation: every data source the page reads, asked by another agency
 *    for this agency's client, returns nothing.
 *
 * Own throwaway organizations; skips without staging credentials.
 */
vi.mock('@/lib/supabase/admin.server', async () => {
  const { loadLiveTestEnv: load } = await import('@/test/live-env')
  const c = load()
  const client = c ? createClient(c.url, c.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }) : null
  return {
    getSupabaseAdminClient: () => {
      if (!client) throw new Error('no staging credentials')
      return client
    },
  }
})

const { assignedBreakdownFor, consumptionBuckets, consumptionClients, listTransactions, receivedBdtFor } =
  await import('./consumption.service')
const { clientPeriodTotals } = await import('@/server/dashboard/client-period.service')

const creds = loadLiveTestEnv()
const SUFFIX = `cpage-${Date.now()}`
const SINCE = '2026-11-01'
const ASSIGNED_AT = '2026-11-01T06:00:00Z'

/** Every identity the addendum lists, for one bucket — the failures, by name. */
function identityFailures(b: Pick<ConsumptionBucket,
  'assigned_usd' | 'consumed_usd' | 'remaining_usd' | 'billable_usd' | 'paid_usd' | 'due_usd' | 'advance_usd' | 'usd_rate' | 'due_bdt' | 'advance_bdt'>): Array<string> {
  const d = (v: unknown) => dec(String(v ?? 0))
  const out: Array<string> = []
  if (!d(b.assigned_usd).minus(d(b.consumed_usd)).eq(d(b.remaining_usd))) out.push('assigned − consumed ≠ remaining')
  if (!d(b.billable_usd).minus(d(b.paid_usd)).eq(d(b.due_usd).minus(d(b.advance_usd)))) out.push('billable − paid ≠ due − advance')
  if (d(b.due_usd).gt(0) && d(b.advance_usd).gt(0)) out.push('due and advance both > 0')
  if (b.usd_rate != null && Number(b.usd_rate) > 0) {
    const rate = d(b.usd_rate)
    if (b.due_bdt != null && !d(b.due_bdt).eq(d(b.due_usd).times(rate).toDecimalPlaces(2))) out.push('BDT due ≠ USD due × rate')
    if (b.advance_bdt != null && !d(b.advance_bdt).eq(d(b.advance_usd).times(rate).toDecimalPlaces(2))) out.push('BDT advance ≠ USD advance × rate')
  }
  return out
}

describe.skipIf(!creds)('client detail page — identities and isolation', () => {
  let admin: SupabaseClient
  let orgA = ''
  let orgB = ''
  const clients: Record<string, string> = {}
  const accounts: Record<string, string> = {}

  async function mkClient(key: string, orgId: string, rate: number) {
    const { data, error } = await admin
      .from('clients')
      .insert({ name: `ZZ CPage ${key} ${SUFFIX}`, organization_id: orgId, segment: 'postpaid', usd_rate: rate })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    clients[key] = data.id as string
  }

  async function mkAccount(key: string, clientKey: string, orgId: string, limit: number, rate = 0) {
    const { data, error } = await admin
      .from('ad_accounts')
      .insert({
        name: `ZZ CPage ${key} ${SUFFIX}`, platform: 'META', current_limit_usd: limit, usd_rate: rate,
        status: 'ACTIVE', is_platform: false, organization_id: orgId, meta_currency: 'USD',
      })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    accounts[key] = data.id as string
    const { error: aErr } = await admin.from('ad_account_assignments').insert({
      ad_account_id: data.id, client_id: clients[clientKey], opening_limit_usd: limit,
      organization_id: orgId, assigned_at: ASSIGNED_AT,
    })
    if (aErr) throw new Error(aErr.message)
  }

  async function spend(accountKey: string, day: string, usd: number) {
    const { error } = await admin
      .from('meta_daily_spend')
      .upsert({ ad_account_id: accounts[accountKey], spend_date: day, spend: usd, currency: 'USD' })
    if (error) throw new Error(error.message)
  }

  async function pay(clientKey: string, accountKey: string | null, usd: number, orgId: string) {
    const { error } = await admin.from('ledger_entries').insert({
      client_id: clients[clientKey], type: 'PAYMENT', organization_id: orgId, description: 'test payment',
      usd_amount: usd, usd_rate: 120, bdt_amount: usd * 120, debit_bdt: 0, credit_bdt: usd * 120,
      debit_usd: 0, credit_usd: usd, ad_account_id: accountKey ? accounts[accountKey] : null,
    })
    if (error) throw new Error(error.message)
    if (!accountKey) {
      const { error: aErr } = await admin.rpc('auto_allocate_client', { p_client_id: clients[clientKey], p_actor: null })
      if (aErr) throw new Error(aErr.message)
    }
  }

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
    const { data: o, error } = await admin
      .from('organizations')
      .insert([
        { name: `ZZ CPage A ${SUFFIX}`, subscription_status: 'active', consumption_since: SINCE },
        { name: `ZZ CPage B ${SUFFIX}`, subscription_status: 'active', consumption_since: SINCE },
      ])
      .select('id, name')
    if (error) throw new Error(error.message)
    orgA = o!.find((r) => r.name.startsWith('ZZ CPage A'))!.id
    orgB = o!.find((r) => r.name.startsWith('ZZ CPage B'))!.id

    // Agency A's client: one account paid ahead, one overspent and owing,
    // one at its own rate.
    await mkClient('a', orgA, 120)
    await mkAccount('ahead', 'a', orgA, 100)
    await mkAccount('over', 'a', orgA, 50)
    await mkAccount('ownRate', 'a', orgA, 30, 133.33)
    await spend('ahead', '2026-11-05', 40)
    await spend('over', '2026-11-05', 60.01) // past its $50 credit
    await spend('ownRate', '2026-11-06', 7.77)
    // Agency B's client, so B has data of its own.
    await mkClient('b', orgB, 130)
    await mkAccount('bAcct', 'b', orgB, 80)
    await spend('bAcct', '2026-11-05', 12)
    for (const org of [orgA, orgB]) {
      const { error: sErr } = await admin.rpc('sync_consumption', { p_organization_id: org })
      if (sErr) throw new Error(sErr.message)
    }
    await pay('a', 'ahead', 50, orgA) // $10 ahead on this account
    await pay('a', null, 30, orgA) // lump sum: applied to the oldest due first
    await pay('b', 'bAcct', 5, orgB)
  }, 90_000)

  afterAll(async () => {
    if (!admin) return
    const orgs = [orgA, orgB].filter(Boolean)
    await admin.from('ledger_entries').delete().in('organization_id', orgs).not('reverses_entry_id', 'is', null)
    await admin.from('ledger_entries').delete().in('organization_id', orgs)
    await admin.from('audit_logs').delete().in('organization_id', orgs)
    const ids = Object.values(accounts)
    if (ids.length) await admin.from('meta_daily_spend').delete().in('ad_account_id', ids)
    await admin.from('ad_account_assignments').delete().in('organization_id', orgs)
    await admin.from('ad_accounts').delete().in('organization_id', orgs)
    await admin.from('clients').delete().in('organization_id', orgs)
    await admin.from('organizations').delete().in('id', orgs)
  }, 90_000)

  describe('identities', () => {
    it('hold on every account bucket of the client', async () => {
      const buckets = await consumptionBuckets(admin, orgA, clients.a)
      expect(buckets.filter((b) => b.ad_account_id).length).toBe(3)
      for (const b of buckets) expect({ account: b.account_code, failures: identityFailures(b) }).toEqual({ account: b.account_code, failures: [] })
    })

    it('BDT is USD × the account’s own rate when it has one, else the client’s', async () => {
      const buckets = await consumptionBuckets(admin, orgA, clients.a)
      const own = buckets.find((b) => b.ad_account_id === accounts.ownRate)!
      expect(Number(own.usd_rate)).toBe(133.33)
      expect(own.due_bdt).toBe(dec(own.due_usd).times('133.33').toDecimalPlaces(2).toFixed(2))
      const inherits = buckets.find((b) => b.ad_account_id === accounts.over)!
      expect(Number(inherits.usd_rate)).toBe(120)
    })

    it('the client total is the sum of its accounts — due and advance kept apart, never netted', async () => {
      const buckets = await consumptionBuckets(admin, orgA, clients.a)
      const total = (await consumptionClients(admin, orgA, clients.a)).get(clients.a)!
      const sum = (k: keyof ConsumptionBucket) => buckets.reduce((s, b) => s.plus(dec(String(b[k] ?? 0))), dec(0)).toFixed(2)
      for (const k of ['assigned_usd', 'consumed_usd', 'remaining_usd', 'billable_usd', 'paid_usd', 'due_usd', 'advance_usd'] as const) {
        expect({ k, v: total[k] }).toEqual({ k, v: sum(k) })
      }
      expect(dec(total.billable_usd).minus(total.paid_usd).eq(dec(total.due_usd).minus(total.advance_usd))).toBe(true)

      // $10 paid ahead on one account while another still owes: the
      // headline says "owes", with the advance alongside, not netted.
      const ahead = buckets.find((b) => b.ad_account_id === accounts.ahead)!
      expect(ahead.advance_usd).toBe('10.00')
      expect(Number(total.due_usd)).toBeGreaterThan(0)
      const p = accountPosition(total)
      expect(p.kind).toBe('OWES')
      expect(p.usd).toBe(total.due_usd)
      expect(p.alsoAdvanceUsd).toBe(total.advance_usd)
    })

    it('Billable Amount in taka is USD × each account’s own rate', async () => {
      const buckets = await consumptionBuckets(admin, orgA, clients.a)
      for (const b of buckets) {
        expect(b.billable_bdt).toBe(dec(b.billable_usd).times(dec(b.usd_rate!)).toFixed(2))
      }
      const own = buckets.find((b) => b.ad_account_id === accounts.ownRate)!
      expect(own.billable_bdt).toBe(dec('7.77').times('133.33').toFixed(2))
    })

    it('the taka received is what was paid, at the rate paid — a record, not USD × rate', async () => {
      expect(await receivedBdtFor(admin, orgA, clients.a)).toBe('9600.00') // $50 + $30 at ৳120
    })

    it('Credit Assigned reconciles with the limits approved — the parts add up to it', async () => {
      const total = (await consumptionClients(admin, orgA, clients.a)).get(clients.a)!
      const b = await assignedBreakdownFor(admin, orgA, clients.a)
      expect(b.assigned_usd).toBe(dec(total.assigned_usd).toFixed(2))
      expect(b.limits_approved_usd).toBe('180.00')
      expect(b.other_usd).toBe('0.00')
    })

    it('an overspent account shows a negative remaining and is billed for all of it', async () => {
      const over = (await consumptionBuckets(admin, orgA, clients.a)).find((b) => b.ad_account_id === accounts.over)!
      expect(over.remaining_usd).toBe('-10.01')
      expect(over.billable_usd).toBe('60.01')
      expect(over.needs_review).toBe(true)
    })
  })

  describe("isolation: another agency gets nothing from this page's data sources", () => {
    it('consumption buckets and the client roll-up', async () => {
      expect((await consumptionBuckets(admin, orgA, clients.a)).length).toBeGreaterThan(0)
      expect(await consumptionBuckets(admin, orgB, clients.a)).toEqual([])
      expect((await consumptionClients(admin, orgB, clients.a)).size).toBe(0)
      expect(await consumptionBuckets(admin, orgA, clients.b)).toEqual([])
    })

    it('the Credit Assigned breakdown', async () => {
      expect((await assignedBreakdownFor(admin, orgA, clients.a)).assigned_usd).toBe('180.00')
      const leaked = await assignedBreakdownFor(admin, orgB, clients.a)
      expect(leaked.assigned_usd).toBe('0.00')
      expect(leaked.limits_approved_usd).toBe('0.00')
    })

    it('the taka received', async () => {
      expect(await receivedBdtFor(admin, orgB, clients.a)).toBe('0.00')
    })

    it('the transaction history', async () => {
      expect((await listTransactions(admin, orgA, { clientId: clients.a })).length).toBeGreaterThan(0)
      expect(await listTransactions(admin, orgB, { clientId: clients.a })).toEqual([])
      expect(await listTransactions(admin, orgB, { accountId: accounts.ahead })).toEqual([])
    })

    it('the period cards', async () => {
      const t = await clientPeriodTotals(clients.a, orgB, 'month')
      expect(t.spend.accounts).toBe(0)
      expect(Object.values(t.totals).every((v) => v === '0.00')).toBe(true)
    })
  })

  it('every switched agency on staging satisfies the identities (no bucket fails)', async () => {
    const { data: orgs, error } = await admin
      .from('organizations')
      .select('id, created_at')
      .not('consumption_since', 'is', null)
      .order('created_at', { ascending: false })
      .limit(15)
    expect(error).toBeNull()
    const failures: Array<string> = []
    for (const { id, created_at } of orgs ?? []) {
      for (const b of await consumptionBuckets(admin, id as string)) {
        for (const f of identityFailures(b)) failures.push(`${id} ${b.account_code ?? 'unallocated'}: ${f}`)
      }
      // Credit Assigned's parts add up to it, and nothing is left unexplained.
      // Two separate reads, so only on agencies no running test still writes
      // to (test files run in parallel; their orgs are minutes old).
      if (Date.now() - new Date(created_at as string).getTime() < 30 * 60_000) continue
      for (const [clientId, c] of await consumptionClients(admin, id as string)) {
        const b = await assignedBreakdownFor(admin, id as string, clientId)
        if (b.assigned_usd !== dec(c.assigned_usd).toFixed(2)) {
          failures.push(`${id} ${clientId}: assigned parts ${b.assigned_usd} ≠ ${c.assigned_usd}`)
        }
        if (b.other_usd !== '0.00') failures.push(`${id} ${clientId}: unexplained assigned ${b.other_usd}`)
      }
    }
    expect(failures).toEqual([])
  }, 120_000)
})
