import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadLiveTestEnv } from '@/test/live-env'

/**
 * Dollar ledger against staging. Part 1 (000072): every money function writes
 * dollars beside taka. Part 2 (000075): dollars are required on every row, a
 * payment's dollars are fixed once approved, and the dues are listed per
 * agency in dollars. (The one-time history cutover ran on production
 * 2026-12-22 and was dropped in 000075, with its tests.) Own throwaway org;
 * skips without credentials.
 */
const creds = loadLiveTestEnv()
const SUFFIX = `usdl-${Date.now()}`

type Row = { debit_usd: number | null; credit_usd: number | null; debit_bdt: number; credit_bdt: number }

describe.skipIf(!creds)('client dollar ledger — database rules', () => {
  let admin: SupabaseClient
  let org = ''
  let client = '' // rate 130
  let account = ''
  let assignment = ''

  const ledger = async (id: string) => {
    const { data } = await admin
      .from('ledger_entries')
      .select('debit_usd, credit_usd, debit_bdt, credit_bdt')
      .eq('id', id)
      .single()
    return data as Row
  }
  const due = async (clientId: string) => {
    const { data, error } = await admin.rpc('client_financials_usd', { p_client_id: clientId })
    expect(error).toBeNull()
    const r = (data as Array<{ current_due_usd: number; unconverted_rows: number }>)[0]
    return { usd: Number(r.current_due_usd), unconverted: Number(r.unconverted_rows) }
  }
  const limitNow = async () => {
    const { data } = await admin.from('ad_accounts').select('current_limit_usd').eq('id', account).single()
    return Number((data as { current_limit_usd: number }).current_limit_usd)
  }
  const request = async (amount: number, rate: number, segment = 'postpaid', paid = 0) => {
    const opening = await limitNow()
    const { data, error } = await admin
      .from('limit_requests')
      .insert({
        client_id: client, ad_account_id: account, assignment_id: assignment, organization_id: org,
        opening_balance_usd: opening, requested_amount_usd: amount, default_usd_rate: rate,
        expected_new_limit_usd: opening + amount, status: 'PENDING', segment,
        total_cost_bdt: amount * rate, amount_paid_bdt: paid, due_balance_bdt: amount * rate - paid,
      })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    return data.id as string
  }
  const pendingPayment = async (bdt: number) => {
    const { data, error } = await admin
      .from('payments')
      .insert({ client_id: client, amount_bdt: bdt, payment_method: 'Test', status: 'PENDING', organization_id: org })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    return data.id as string
  }

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.key, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { data: o, error: oErr } = await admin
      .from('organizations')
      .insert({ name: `ZZ USDL ${SUFFIX}`, subscription_status: 'active' })
      .select('id')
      .single()
    if (oErr) throw new Error(oErr.message)
    org = o.id

    const { data: c, error: cErr } = await admin
      .from('clients')
      .insert({ name: `ZZ USDL New ${SUFFIX}`, organization_id: org, segment: 'postpaid', usd_rate: 130 })
      .select('id')
      .single()
    if (cErr) throw new Error(cErr.message)
    client = c.id

    const { data: a, error: aErr } = await admin
      .from('ad_accounts')
      .insert({ name: `ZZ USDL Account ${SUFFIX}`, platform: 'META', current_limit_usd: 0, usd_rate: 0, status: 'ACTIVE', is_platform: false, organization_id: org })
      .select('id')
      .single()
    if (aErr) throw new Error(aErr.message)
    account = a.id
    const { data: s, error: sErr } = await admin
      .from('ad_account_assignments')
      .insert({ ad_account_id: account, client_id: client, opening_limit_usd: 0, organization_id: org })
      .select('id')
      .single()
    if (sErr) throw new Error(sErr.message)
    assignment = s.id
  }, 60_000)

  afterAll(async () => {
    if (!admin) return
    const clients = [client].filter(Boolean)
    await admin.from('adjustments').delete().in('client_id', clients)
    await admin.from('ledger_entries').delete().in('client_id', clients)
    await admin.from('payments').delete().in('client_id', clients)
    await admin.from('limit_requests').delete().eq('organization_id', org)
    await admin.from('audit_logs').delete().eq('organization_id', org)
    await admin.from('ad_account_assignments').delete().eq('organization_id', org)
    await admin.from('ad_accounts').delete().eq('organization_id', org)
    await admin.from('clients').delete().eq('organization_id', org)
    await admin.from('organizations').delete().eq('id', org)
  }, 60_000)

  describe('new writes carry dollars', () => {
    it('a top-up owes exactly the approved dollars, whatever the rate', async () => {
      const id = await request(100, 130)
      const { data, error } = await admin.rpc('approve_limit_request', {
        p_request_id: id, p_approved_amount: 100, p_approved_rate: 132, p_actor: null, p_organization_id: org,
      })
      expect(error).toBeNull()
      expect(await ledger((data as { ledger_id: string }).ledger_id)).toEqual({
        debit_usd: 100, credit_usd: 0, debit_bdt: 13200, credit_bdt: 0,
      })
    })

    it('a prepayment converts at the approved rate', async () => {
      const id = await request(50, 130, 'prepaid', 6500)
      const { data, error } = await admin.rpc('approve_limit_request', {
        p_request_id: id, p_approved_amount: 50, p_approved_rate: 130, p_actor: null, p_organization_id: org,
      })
      expect(error).toBeNull()
      const r = data as { payment_id: string; payment_ledger_id: string }
      expect(await ledger(r.payment_ledger_id)).toEqual({ debit_usd: 0, credit_usd: 50, debit_bdt: 0, credit_bdt: 6500 })
      const { data: p } = await admin.from('payments').select('usd_rate, amount_usd').eq('id', r.payment_id).single()
      expect(p).toEqual({ usd_rate: 130, amount_usd: 50 })
    })

    it('a payment converts at the client rate, or the rate the admin chose', async () => {
      const a = await pendingPayment(1300)
      const r1 = await admin.rpc('approve_payment', { p_payment_id: a, p_actor: null, p_organization_id: org })
      expect(r1.error).toBeNull()
      expect(await ledger(r1.data as string)).toEqual({ debit_usd: 0, credit_usd: 10, debit_bdt: 0, credit_bdt: 1300 })
      const { data: pa } = await admin.from('payments').select('usd_rate, amount_usd').eq('id', a).single()
      expect(pa).toEqual({ usd_rate: 130, amount_usd: 10 })

      const b = await pendingPayment(1340)
      const r2 = await admin.rpc('approve_payment', { p_payment_id: b, p_actor: null, p_organization_id: org, p_usd_rate: 134 })
      expect(r2.error).toBeNull()
      expect((await ledger(r2.data as string)).credit_usd).toBe(10)

      const c = await pendingPayment(100)
      const r3 = await admin.rpc('approve_payment', { p_payment_id: c, p_actor: null, p_organization_id: org, p_usd_rate: 0 })
      expect(r3.error?.message).toMatch(/^NO_RATE:/)
      await admin.from('payments').delete().eq('id', c)
    })

    it('an adjustment can be given in taka or in dollars', async () => {
      const add = await admin.rpc('create_adjustment', {
        p_client_id: client, p_type: 'ADD_DUE', p_amount: 650, p_reason: 'test', p_internal_note: null,
        p_actor: null, p_organization_id: org,
      })
      expect(add.error).toBeNull()
      const { data: addAdj } = await admin.from('adjustments').select('ledger_entry_id, amount_usd, usd_rate').eq('id', add.data as string).single()
      expect(addAdj).toMatchObject({ amount_usd: 5, usd_rate: 130 })
      expect(await ledger((addAdj as { ledger_entry_id: string }).ledger_entry_id)).toEqual({
        debit_usd: 5, credit_usd: 0, debit_bdt: 650, credit_bdt: 0,
      })

      const reduce = await admin.rpc('create_adjustment', {
        p_client_id: client, p_type: 'REDUCE_DUE', p_amount: null, p_reason: 'test', p_internal_note: null,
        p_actor: null, p_organization_id: org, p_amount_usd: 2.5,
      })
      expect(reduce.error).toBeNull()
      const { data: redAdj } = await admin.from('adjustments').select('ledger_entry_id, amount_bdt, amount_usd').eq('id', reduce.data as string).single()
      expect(redAdj).toMatchObject({ amount_bdt: 325, amount_usd: 2.5 })

      // A reversal mirrors the dollars too.
      const rev = await admin.rpc('reverse_financial_transaction', {
        p_ledger_id: (addAdj as { ledger_entry_id: string }).ledger_entry_id, p_reason: 'test', p_actor: null, p_organization_id: org,
      })
      expect(rev.error).toBeNull()
      expect(await ledger(rev.data as string)).toEqual({ debit_usd: 0, credit_usd: 5, debit_bdt: 0, credit_bdt: 650 })
    })

    it('the dollar due adds up, with nothing left unconverted', async () => {
      // 100 + 50 − 50 − 10 − 10 + 5 − 2.50 − 5
      expect(await due(client)).toEqual({ usd: 77.5, unconverted: 0 })
    })
  })

  describe('part 2: the ledger is in dollars (000075)', () => {
    it('refuses a ledger row without dollars, or with negative dollars', async () => {
      const base = { client_id: client, organization_id: org, type: 'ADJUSTMENT_DEBIT', description: 'test', debit_bdt: 100, credit_bdt: 0 }
      const missing = await admin.from('ledger_entries').insert(base)
      expect(missing.error?.message).toMatch(/debit_usd|credit_usd|not-null/)
      const negative = await admin.from('ledger_entries').insert({ ...base, debit_usd: -1, credit_usd: 0 })
      expect(negative.error?.message).toMatch(/ledger_entries_usd_non_negative/)
    })

    it('a payment keeps its dollars when the client rate changes later', async () => {
      const p = await pendingPayment(2600)
      const r = await admin.rpc('approve_payment', { p_payment_id: p, p_actor: null, p_organization_id: org })
      expect(r.error).toBeNull()
      const before = await due(client)
      const { data: pay } = await admin.from('payments').select('amount_bdt, usd_rate, amount_usd').eq('id', p).single()
      // Taka received and the rate it was converted at are kept as recorded.
      expect(pay).toEqual({ amount_bdt: 2600, usd_rate: 130, amount_usd: 20 })

      await admin.from('clients').update({ usd_rate: 140 }).eq('id', client)
      const { data: after } = await admin.from('payments').select('amount_bdt, usd_rate, amount_usd').eq('id', p).single()
      expect(after).toEqual(pay)
      expect((await ledger(r.data as string)).credit_usd).toBe(20)
      expect(await due(client)).toEqual(before)
      await admin.from('clients').update({ usd_rate: 130 }).eq('id', client)
    })

    it('client_dues_usd lists only the caller’s agency, each client with its own rate', async () => {
      const { data: o2, error: o2Err } = await admin
        .from('organizations')
        .insert({ name: `ZZ USDL Other ${SUFFIX}`, subscription_status: 'active' })
        .select('id')
        .single()
      if (o2Err) throw new Error(o2Err.message)
      const { data: c2, error: c2Err } = await admin
        .from('clients')
        .insert({ name: `ZZ USDL Other client ${SUFFIX}`, organization_id: o2.id, segment: 'postpaid', usd_rate: 120 })
        .select('id')
        .single()
      if (c2Err) throw new Error(c2Err.message)
      try {
        const { error: lErr } = await admin.from('ledger_entries').insert({
          client_id: c2.id, organization_id: o2.id, type: 'ADJUSTMENT_DEBIT', description: 'test',
          debit_bdt: 1200, credit_bdt: 0, debit_usd: 10, credit_usd: 0,
        })
        if (lErr) throw new Error(lErr.message)

        type DueRow = { client_id: string; usd_rate: number; total_billed_usd: number; total_paid_usd: number; current_due_usd: number }
        const mine = await admin.rpc('client_dues_usd', { p_organization_id: org })
        expect(mine.error).toBeNull()
        const rows = mine.data as Array<DueRow>
        expect(rows.map((r) => r.client_id)).toEqual([client])
        const fin = (await admin.rpc('client_financials_usd', { p_client_id: client })).data as Array<{
          total_debit_usd: number; total_credit_usd: number; current_due_usd: number
        }>
        expect(rows[0]).toMatchObject({
          usd_rate: 130,
          total_billed_usd: fin[0].total_debit_usd,
          total_paid_usd: fin[0].total_credit_usd,
          current_due_usd: fin[0].current_due_usd,
        })

        const theirs = await admin.rpc('client_dues_usd', { p_organization_id: o2.id })
        expect(theirs.data).toEqual([
          expect.objectContaining({ client_id: c2.id, usd_rate: 120, current_due_usd: 10 }),
        ])
      } finally {
        await admin.from('ledger_entries').delete().eq('client_id', c2.id)
        await admin.from('clients').delete().eq('id', c2.id)
        await admin.from('organizations').delete().eq('id', o2.id)
      }
    })

    it('a client can submit at most its dollar due × its rate, less taka awaiting approval', async () => {
      const owed = (await due(client)).usd
      const cap = Math.round(owed * 130 * 100) / 100
      const submit = (bdt: number) =>
        admin.rpc('submit_payment', {
          p_client_id: client, p_amount_bdt: bdt, p_payment_method: 'Test', p_transaction_reference: null,
          p_payment_request_id: null, p_actor: null, p_organization_id: org,
        })
      const over = await submit(cap + 0.01)
      expect(over.error?.message).toMatch(new RegExp(`^OVERPAYMENT: the most you can pay now is ৳${cap.toFixed(2)} \\(\\$${owed.toFixed(2)} at ৳130 per \\$1`))
      const exact = await submit(cap)
      expect(exact.error).toBeNull()
      const again = await submit(1)
      expect(again.error?.message).toMatch(/^OVERPAYMENT: payments awaiting approval already cover what you owe/)
      // A pending payment changes nothing in dollars until it's approved.
      expect((await due(client)).usd).toBe(owed)
      await admin.from('payments').delete().eq('id', exact.data as string)
    })

    it('the one-time history conversion is gone', async () => {
      for (const fn of ['usd_cutover_preview', 'usd_cutover_apply']) {
        const { error } = await admin.rpc(fn, fn === 'usd_cutover_apply' ? { p_expected: {} } : {})
        expect(error?.message, fn).toMatch(/Could not find the function|does not exist/)
      }
    })
  })
})
