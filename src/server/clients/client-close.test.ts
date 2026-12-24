import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadLiveTestEnv } from '@/test/live-env'

/**
 * Pay back and Close client (migration 000074) against staging: a payback is
 * a dollar debit that can't exceed the credit; closing releases every account,
 * credits unused balances, charges spend past the limit, records the payback
 * and deactivates — all or nothing. Own throwaway org; skips without
 * credentials.
 */
const creds = loadLiveTestEnv()
const SUFFIX = `close-${Date.now()}`

describe.skipIf(!creds)('pay back and close client — database rules', () => {
  let admin: SupabaseClient
  let org = ''
  let otherOrg = ''
  const clients: Record<string, string> = {}
  const accounts: Record<string, string> = {}

  const due = async (clientId: string) => {
    const { data, error } = await admin.rpc('client_financials_usd', { p_client_id: clientId })
    expect(error).toBeNull()
    return Number((data as Array<{ current_due_usd: number }>)[0].current_due_usd)
  }
  const post = async (clientId: string, type: string, usd: number, rate = 134) => {
    const bdt = Math.round(usd * rate * 100) / 100
    const debit = type === 'LIMIT_APPROVAL' || type === 'ADJUSTMENT_DEBIT'
    const { error } = await admin.from('ledger_entries').insert({
      client_id: clientId, type, organization_id: org, description: 'test',
      usd_amount: usd, usd_rate: rate, bdt_amount: bdt,
      debit_bdt: debit ? bdt : 0, credit_bdt: debit ? 0 : bdt,
      debit_usd: debit ? usd : 0, credit_usd: debit ? 0 : usd,
    })
    if (error) throw new Error(error.message)
  }
  const account = async (key: string, clientKey: string, limit: number) => {
    const { data, error } = await admin
      .from('ad_accounts')
      .insert({ name: `ZZ Close ${key} ${SUFFIX}`, platform: 'META', current_limit_usd: limit, usd_rate: 0, status: 'ACTIVE', is_platform: false, organization_id: org })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    accounts[key] = data.id as string
    const { error: aErr } = await admin
      .from('ad_account_assignments')
      .insert({ ad_account_id: data.id, client_id: clients[clientKey], opening_limit_usd: limit, organization_id: org })
    if (aErr) throw new Error(aErr.message)
  }
  const payback = (clientId: string, amount: number, orgId = org) =>
    admin.rpc('record_client_payback', {
      p_client_id: clientId, p_organization_id: orgId, p_actor: null,
      p_amount_usd: amount, p_usd_rate: 134, p_method: 'Cash', p_reference: 'T-1', p_note: null,
    })
  const close = (clientKey: string, accs: Array<Record<string, unknown>>, opts: Partial<{ charge: boolean; payback: unknown; deactivate: boolean }> = {}) =>
    admin.rpc('close_client', {
      p_client_id: clients[clientKey], p_organization_id: org, p_actor: null, p_accounts: accs,
      p_charge_over: opts.charge ?? true, p_payback: opts.payback ?? null,
      p_deactivate: opts.deactivate ?? true, p_notes: null,
    })
  const limitOf = async (key: string) => {
    const { data } = await admin.from('ad_accounts').select('current_limit_usd').eq('id', accounts[key]).single()
    return Number((data as { current_limit_usd: number }).current_limit_usd)
  }
  const activeCount = async (clientKey: string) => {
    const { count } = await admin
      .from('ad_account_assignments')
      .select('id', { count: 'exact', head: true })
      .eq('client_id', clients[clientKey])
      .eq('status', 'ACTIVE')
    return count ?? 0
  }

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.key, { auth: { persistSession: false, autoRefreshToken: false } })
    const { data: o, error: oErr } = await admin
      .from('organizations')
      .insert([
        { name: `ZZ Close ${SUFFIX}`, subscription_status: 'active' },
        { name: `ZZ Close other ${SUFFIX}`, subscription_status: 'active' },
      ])
      .select('id, name')
    if (oErr) throw new Error(oErr.message)
    org = o!.find((r) => !r.name.includes(' other '))!.id
    otherOrg = o!.find((r) => r.name.includes(' other '))!.id

    const names = ['credit', 'owes', 'settle', 'blocked']
    const { data: c, error: cErr } = await admin
      .from('clients')
      .insert(names.map((n) => ({ name: `ZZ Close ${n} ${SUFFIX}`, organization_id: org, segment: 'postpaid', usd_rate: 134 })))
      .select('id, name')
    if (cErr) throw new Error(cErr.message)
    for (const n of names) clients[n] = c!.find((r) => r.name.startsWith(`ZZ Close ${n} `))!.id

    // credit: billed $100, credited $150 → holds a $50 credit.
    await post(clients.credit, 'LIMIT_APPROVAL', 100)
    await post(clients.credit, 'ADJUSTMENT_CREDIT', 150)
    // owes: $100 due; A has $120 unused, B is $50 past its limit, C is spent out.
    await post(clients.owes, 'LIMIT_APPROVAL', 100)
    await account('A', 'owes', 500)
    await account('B', 'owes', 200)
    await account('C', 'owes', 50)
    // settle: $50 due; D has $200 unused → pay back $150.
    await post(clients.settle, 'LIMIT_APPROVAL', 50)
    await account('D', 'settle', 300)
    // blocked: a pending limit request.
    await account('E', 'blocked', 100)
  }, 60_000)

  afterAll(async () => {
    if (!admin) return
    const ids = Object.values(clients)
    await admin.from('adjustments').delete().in('client_id', ids)
    await admin.from('ledger_entries').delete().in('client_id', ids)
    await admin.from('limit_requests').delete().eq('organization_id', org)
    await admin.from('audit_logs').delete().in('organization_id', [org, otherOrg])
    await admin.from('ad_account_assignments').delete().eq('organization_id', org)
    await admin.from('ad_accounts').delete().eq('organization_id', org)
    await admin.from('clients').delete().eq('organization_id', org)
    await admin.from('organizations').delete().in('id', [org, otherOrg])
  }, 60_000)

  describe('pay back', () => {
    it('refuses another organization’s client', async () => {
      const { error } = await payback(clients.credit, 10, otherOrg)
      expect(error?.message).toMatch(/^NOT_FOUND:/)
    })

    it('refuses more than the credit', async () => {
      const { error } = await payback(clients.credit, 50.01)
      expect(error?.message).toMatch(/^TOO_MUCH: Only \$50\.00 is owed/)
    })

    it('records a dollar debit with the taka paid, and brings the credit down', async () => {
      const { data, error } = await payback(clients.credit, 20)
      expect(error).toBeNull()
      const r = data as { ledger_id: string; amount_bdt: number; due_usd_after: number }
      expect(Number(r.amount_bdt)).toBe(2680)
      expect(Number(r.due_usd_after)).toBe(-30)
      const { data: row } = await admin
        .from('ledger_entries')
        .select('type, debit_usd, credit_usd, debit_bdt, usd_rate, description')
        .eq('id', r.ledger_id)
        .single()
      expect(row).toMatchObject({ type: 'PAYBACK', debit_usd: 20, credit_usd: 0, debit_bdt: 2680, usd_rate: 134 })
      expect((row as { description: string }).description).toContain('by Cash — ref T-1')
      expect(await due(clients.credit)).toBe(-30)
    })

    it('can be reversed like any ledger entry', async () => {
      const { data: row } = await admin
        .from('ledger_entries')
        .select('id')
        .eq('client_id', clients.credit)
        .eq('type', 'PAYBACK')
        .single()
      const { error } = await admin.rpc('reverse_financial_transaction', {
        p_ledger_id: (row as { id: string }).id, p_reason: 'test', p_actor: null, p_organization_id: org,
      })
      expect(error).toBeNull()
      expect(await due(clients.credit)).toBe(-50)
    })

    it('refuses a client with nothing owed to it', async () => {
      const { error } = await payback(clients.owes, 1)
      expect(error?.message).toMatch(/^NO_CREDIT:/)
    })
  })

  describe('close client', () => {
    const owesFigures = () => [
      { account_id: accounts.A, unused_usd: 120, over_usd: 0, usd_rate: 134 },
      { account_id: accounts.B, unused_usd: 0, over_usd: 50, usd_rate: 134 },
      { account_id: accounts.C, unused_usd: 0, over_usd: 0, usd_rate: 134 },
    ]

    it('refuses figures for the wrong set of accounts', async () => {
      const { error } = await close('owes', owesFigures().slice(0, 2))
      expect(error?.message).toMatch(/^ACCOUNTS_CHANGED:/)
      expect(await activeCount('owes')).toBe(3)
    })

    it('rolls everything back when the payback is refused', async () => {
      // $100 − $120 + $50 = $30 still owed: nothing to pay back.
      const { error } = await close('owes', owesFigures(), {
        payback: { amount_usd: 10, usd_rate: 134, method: 'Cash' },
      })
      expect(error?.message).toMatch(/^NO_CREDIT:/)
      expect(await activeCount('owes')).toBe(3)
      expect(await due(clients.owes)).toBe(100)
      expect(await limitOf('A')).toBe(500)
    })

    it('credits unused, charges spend past the limit, releases all and deactivates', async () => {
      const { data, error } = await close('owes', owesFigures())
      expect(error).toBeNull()
      const r = data as { credited_usd: number; charged_usd: number; due_usd_after: number; deactivated: boolean }
      expect(Number(r.credited_usd)).toBe(120)
      expect(Number(r.charged_usd)).toBe(50)
      expect(Number(r.due_usd_after)).toBe(30)
      expect(r.deactivated).toBe(true)
      expect(await due(clients.owes)).toBe(30)
      expect(await activeCount('owes')).toBe(0)
      // A: 500 − 120 unused; B: billed up to what was spent; C untouched.
      expect(await limitOf('A')).toBe(380)
      expect(await limitOf('B')).toBe(250)
      expect(await limitOf('C')).toBe(50)
      const { data: cl } = await admin.from('clients').select('status').eq('id', clients.owes).single()
      expect((cl as { status: string }).status).toBe('INACTIVE')
      const { data: asg } = await admin
        .from('ad_account_assignments')
        .select('closing_limit_usd')
        .eq('ad_account_id', accounts.B)
        .single()
      expect(Number((asg as { closing_limit_usd: number }).closing_limit_usd)).toBe(250)
    })

    it('settles to zero with the payback in the same step', async () => {
      // $50 due − $200 unused = −$150 → pay back $150 at ৳134.
      const { data, error } = await close(
        'settle',
        [{ account_id: accounts.D, unused_usd: 200, over_usd: 0, usd_rate: 134 }],
        { payback: { amount_usd: 150, usd_rate: 134, method: 'bKash', reference: 'X9' }, deactivate: false },
      )
      expect(error).toBeNull()
      const r = data as { payback: { amount_bdt: number }; due_usd_after: number; deactivated: boolean }
      expect(Number(r.payback.amount_bdt)).toBe(20100)
      expect(Number(r.due_usd_after)).toBe(0)
      expect(r.deactivated).toBe(false)
      expect(await due(clients.settle)).toBe(0)
      const { data: audit } = await admin
        .from('audit_logs')
        .select('action')
        .eq('entity_id', clients.settle)
        .in('action', ['CLIENT_CLOSED', 'CLIENT_PAYBACK_RECORDED'])
      expect((audit ?? []).map((a) => a.action).sort()).toEqual(['CLIENT_CLOSED', 'CLIENT_PAYBACK_RECORDED'])
    })

    it('waits for a pending limit request', async () => {
      const { data: asg } = await admin
        .from('ad_account_assignments')
        .select('id')
        .eq('ad_account_id', accounts.E)
        .single()
      const { error: insErr } = await admin.from('limit_requests').insert({
        client_id: clients.blocked, ad_account_id: accounts.E, organization_id: org,
        assignment_id: (asg as { id: string }).id,
        opening_balance_usd: 100, requested_amount_usd: 10, default_usd_rate: 134,
        expected_new_limit_usd: 110, status: 'PENDING', segment: 'postpaid',
        total_cost_bdt: 1340, amount_paid_bdt: 0, due_balance_bdt: 1340,
      })
      expect(insErr).toBeNull()
      const { error } = await close('blocked', [{ account_id: accounts.E, unused_usd: 0, over_usd: 0, usd_rate: 134 }])
      expect(error?.message).toMatch(/^PENDING_LIMIT_REQUEST:/)
      expect(await activeCount('blocked')).toBe(1)
    })
  })
})
