import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadLiveTestEnv } from '@/test/live-env'

/**
 * Dollar ledger, part 1 (migration 000072) against staging: every money
 * function writes dollars beside taka, and the cutover fills dollars into
 * history oldest-first (FIFO) — only with the signed-off figures, and never
 * touching the taka. Own throwaway org; skips without credentials.
 */
const creds = loadLiveTestEnv()
const SUFFIX = `usdl-${Date.now()}`

type Row = { debit_usd: number | null; credit_usd: number | null; debit_bdt: number; credit_bdt: number }

describe.skipIf(!creds)('client dollar ledger — database rules', () => {
  let admin: SupabaseClient
  let org = ''
  let client = '' // new writes, rate 130
  let history = '' // cutover, rate 134
  let unsupported = '' // history with a reversal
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
      .insert([
        { name: `ZZ USDL New ${SUFFIX}`, organization_id: org, segment: 'postpaid', usd_rate: 130 },
        { name: `ZZ USDL History ${SUFFIX}`, organization_id: org, segment: 'postpaid', usd_rate: 134 },
        { name: `ZZ USDL Unsupported ${SUFFIX}`, organization_id: org, segment: 'postpaid', usd_rate: 134 },
      ])
      .select('id, name')
    if (cErr) throw new Error(cErr.message)
    client = c!.find((r) => r.name.includes(' New '))!.id
    history = c!.find((r) => r.name.includes(' History '))!.id
    unsupported = c!.find((r) => r.name.includes(' Unsupported '))!.id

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
    const clients = [client, history, unsupported].filter(Boolean)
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

  describe('cutover of taka history', () => {
    const ids: Record<string, string> = {}
    const base = Date.UTC(2026, 0, 1)
    const at = (i: number) => new Date(base + i * 60_000).toISOString()

    beforeAll(async () => {
      // T1 top-up $100 @130 · T2 pay ৳6,500 · T3 top-up $50 @140 · T4 adj +৳270
      // T5 pay ৳9,000 · T6 adj −৳5,000 (৳230 beyond what's owed) · T7 top-up $10 @134
      const pays = await admin
        .from('payments')
        .insert([
          { client_id: history, amount_bdt: 6500, payment_method: 'Test', status: 'APPROVED', organization_id: org },
          { client_id: history, amount_bdt: 9000, payment_method: 'Test', status: 'APPROVED', organization_id: org },
        ])
        .select('id, amount_bdt')
      if (pays.error) throw new Error(pays.error.message)
      const pay = (bdt: number) => pays.data.find((p) => Number(p.amount_bdt) === bdt)!.id as string
      ids.p2 = pay(6500)
      ids.p5 = pay(9000)

      const row = (i: number, type: string, extra: Record<string, unknown>) => ({
        client_id: history, organization_id: org, type, created_at: at(i), description: `T${i}`,
        debit_bdt: 0, credit_bdt: 0, ...extra,
      })
      const { data, error } = await admin
        .from('ledger_entries')
        .insert([
          row(1, 'LIMIT_APPROVAL', { reference_type: 'LIMIT_REQUEST', usd_amount: 100, usd_rate: 130, bdt_amount: 13000, debit_bdt: 13000 }),
          row(2, 'PAYMENT', { reference_type: 'PAYMENT', reference_id: ids.p2, bdt_amount: 6500, credit_bdt: 6500 }),
          row(3, 'LIMIT_APPROVAL', { reference_type: 'LIMIT_REQUEST', usd_amount: 50, usd_rate: 140, bdt_amount: 7000, debit_bdt: 7000 }),
          row(4, 'ADJUSTMENT_DEBIT', { reference_type: 'ADJUSTMENT', bdt_amount: 270, debit_bdt: 270 }),
          row(5, 'PAYMENT', { reference_type: 'PAYMENT', reference_id: ids.p5, bdt_amount: 9000, credit_bdt: 9000 }),
          row(6, 'ADJUSTMENT_CREDIT', { reference_type: 'ADJUSTMENT', bdt_amount: 5000, credit_bdt: 5000 }),
          row(7, 'LIMIT_APPROVAL', { reference_type: 'LIMIT_REQUEST', usd_amount: 10, usd_rate: 134, bdt_amount: 1340, debit_bdt: 1340 }),
        ])
        .select('id, description')
      if (error) throw new Error(error.message)
      for (const r of data) ids[r.description as string] = r.id as string

      const adj = await admin.from('adjustments').insert([
        { client_id: history, type: 'ADD_DUE', amount_bdt: 270, reason: 'old', ledger_entry_id: ids.T4, organization_id: org },
        { client_id: history, type: 'REDUCE_DUE', amount_bdt: 5000, reason: 'old', ledger_entry_id: ids.T6, organization_id: org },
      ])
      if (adj.error) throw new Error(adj.error.message)

      // A history the cutover refuses to guess about: a reversal.
      const u = await admin.from('ledger_entries').insert([
        { client_id: unsupported, organization_id: org, type: 'LIMIT_APPROVAL', reference_type: 'LIMIT_REQUEST', usd_amount: 10, usd_rate: 134, bdt_amount: 1340, debit_bdt: 1340, credit_bdt: 0, description: 'U1', created_at: at(1) },
        { client_id: unsupported, organization_id: org, type: 'REVERSAL', reference_type: 'LEDGER_ENTRY', bdt_amount: 1340, debit_bdt: 0, credit_bdt: 1340, description: 'U2', created_at: at(2) },
      ]).select('id, description')
      if (u.error) throw new Error(u.error.message)
      ids.U1 = u.data.find((r) => r.description === 'U1')!.id as string
    }, 60_000)

    it('previews the dollar due, and why a history can\'t be converted', async () => {
      const { data, error } = await admin.rpc('usd_cutover_preview')
      expect(error).toBeNull()
      const rows = data as Array<{ client_id: string; due_bdt: number; due_usd: number | null; rows_to_fill: number | null; status: string }>
      expect(rows.find((r) => r.client_id === history)).toMatchObject({ due_bdt: 1110, due_usd: 8.28, rows_to_fill: 7, status: 'OK' })
      const bad = rows.find((r) => r.client_id === unsupported)!
      expect(bad.status).toMatch(/^UNSUPPORTED_HISTORY:/)
      expect(bad.due_usd).toBeNull()
    })

    it('an unconverted entry cannot be reversed yet', async () => {
      const { error } = await admin.rpc('reverse_financial_transaction', {
        p_ledger_id: ids.U1, p_reason: 'test', p_actor: null, p_organization_id: org,
      })
      expect(error?.message).toMatch(/^NOT_CONVERTED:/)
    })

    it('refuses figures that differ from the computed due, writing nothing', async () => {
      const { error } = await admin.rpc('usd_cutover_apply', { p_expected: { [history]: '8.29' } })
      expect(error?.message).toMatch(/^CUTOVER_CHANGED:.*\$8\.28, not \$8\.29/)
      expect((await ledger(ids.T1)).debit_usd).toBeNull()
    })

    it('fills dollars oldest-first, leaving the taka alone', async () => {
      const { data, error } = await admin.rpc('usd_cutover_apply', { p_expected: { [history]: '8.28' } })
      expect(error).toBeNull()
      expect(data).toEqual([expect.objectContaining({ client_id: history, due_usd: 8.28, due_bdt: 1110, rows: 7 })])

      expect(await ledger(ids.T1)).toEqual({ debit_usd: 100, credit_usd: 0, debit_bdt: 13000, credit_bdt: 0 })
      expect(await ledger(ids.T2)).toEqual({ debit_usd: 0, credit_usd: 50, debit_bdt: 0, credit_bdt: 6500 })
      expect(await ledger(ids.T3)).toEqual({ debit_usd: 50, credit_usd: 0, debit_bdt: 7000, credit_bdt: 0 })
      // ৳270 at the rate of the top-up before it (140).
      expect(await ledger(ids.T4)).toEqual({ debit_usd: 1.93, credit_usd: 0, debit_bdt: 270, credit_bdt: 0 })
      // Pays T1's other half ($50) and ৳2,500 of T3 at 140.
      expect(await ledger(ids.T5)).toEqual({ debit_usd: 0, credit_usd: 67.86, debit_bdt: 0, credit_bdt: 9000 })
      // Rest of T3, all of T4, and ৳230 ahead that pays T7 at 134.
      expect(await ledger(ids.T6)).toEqual({ debit_usd: 0, credit_usd: 35.79, debit_bdt: 0, credit_bdt: 5000 })
      expect(await ledger(ids.T7)).toEqual({ debit_usd: 10, credit_usd: 0, debit_bdt: 1340, credit_bdt: 0 })

      const { data: p } = await admin.from('payments').select('id, usd_rate, amount_usd').in('id', [ids.p2, ids.p5])
      const byId = new Map((p ?? []).map((r) => [r.id as string, r]))
      expect(byId.get(ids.p2)).toMatchObject({ usd_rate: 130, amount_usd: 50 })
      expect(byId.get(ids.p5)).toMatchObject({ amount_usd: 67.86 })
      const { data: adj } = await admin.from('adjustments').select('ledger_entry_id, amount_usd').eq('client_id', history)
      expect(new Map((adj ?? []).map((r) => [r.ledger_entry_id as string, Number(r.amount_usd)]))).toEqual(
        new Map([[ids.T4, 1.93], [ids.T6, 35.79]]),
      )

      expect(await due(history)).toEqual({ usd: 8.28, unconverted: 0 })
      const { count } = await admin
        .from('audit_logs')
        .select('id', { count: 'exact', head: true })
        .eq('action', 'LEDGER_USD_CUTOVER')
        .eq('entity_id', history)
      expect(count).toBe(1)
    })

    it('does nothing twice', async () => {
      const { error } = await admin.rpc('usd_cutover_apply', { p_expected: { [history]: '8.28' } })
      expect(error?.message).toMatch(/^CUTOVER_CHANGED:.*nothing to convert/)
    })
  })
})
