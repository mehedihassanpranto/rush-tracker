import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadLiveTestEnv } from '@/test/live-env'

/**
 * Consumption billing (migration 000077) against staging: a client owes what
 * its ad accounts SPENT, per account; assigned-but-unspent credit is never
 * billed. Covers the owner's 6-row table, the sequence rules, allocation,
 * advance adjustments, refunds, reversals, owner-only adjustments, the sync,
 * hand-overs, isolation and the switch-over's reconciliation. Own throwaway
 * organizations; skips without staging credentials.
 */
const creds = loadLiveTestEnv()
const SUFFIX = `cons-${Date.now()}`
const SINCE = '2026-11-01'
const ASSIGNED_AT = '2026-11-01T06:00:00Z' // midday, Asia/Dhaka

type Bucket = {
  client_id: string
  ad_account_id: string | null
  assigned_usd: number
  consumed_usd: number
  remaining_usd: number
  billable_usd: number
  paid_usd: number
  due_usd: number
  advance_usd: number
  status: string
  usd_rate: number | null
  due_bdt: number | null
  advance_bdt: number | null
  needs_review: boolean
}

describe.skipIf(!creds)('consumption billing — database rules', () => {
  let admin: SupabaseClient
  let org = ''
  let otherOrg = ''
  let cutOrg = ''
  let owner = ''
  let staff = ''
  const clients: Record<string, string> = {}
  const accounts: Record<string, string> = {}
  const assignments: Record<string, string> = {}

  const n = (v: unknown) => Number(v ?? 0)
  const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' })

  async function mkClient(key: string, orgId = org, rate = 120) {
    const { data, error } = await admin
      .from('clients')
      .insert({ name: `ZZ Cons ${key} ${SUFFIX}`, organization_id: orgId, segment: 'postpaid', usd_rate: rate })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    clients[key] = data.id as string
  }

  async function mkAccount(
    key: string,
    clientKey: string | null,
    limit: number,
    opts: { orgId?: string; assignedAt?: string; meta?: Record<string, unknown>; released?: boolean } = {},
  ) {
    const orgId = opts.orgId ?? org
    const { data, error } = await admin
      .from('ad_accounts')
      .insert({
        name: `ZZ Cons ${key} ${SUFFIX}`, platform: 'META', current_limit_usd: limit, usd_rate: 0,
        status: 'ACTIVE', is_platform: false, organization_id: orgId, meta_currency: 'USD',
        ...(opts.meta ?? {}),
      })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    accounts[key] = data.id as string
    if (!clientKey) return
    const { data: asg, error: aErr } = await admin
      .from('ad_account_assignments')
      .insert({
        ad_account_id: data.id, client_id: clients[clientKey], opening_limit_usd: limit,
        organization_id: orgId, assigned_at: opts.assignedAt ?? ASSIGNED_AT,
        ...(opts.released ? { status: 'RELEASED', released_at: '2026-11-20T06:00:00Z' } : {}),
      })
      .select('id')
      .single()
    if (aErr) throw new Error(aErr.message)
    assignments[key] = asg.id as string
  }

  async function spend(accountKey: string, day: string, usd: number) {
    const { error } = await admin
      .from('meta_daily_spend')
      .upsert({ ad_account_id: accounts[accountKey], spend_date: day, spend: usd, currency: 'USD' })
    if (error) throw new Error(error.message)
  }

  async function sync(orgId = org) {
    const { data, error } = await admin.rpc('sync_consumption', { p_organization_id: orgId })
    if (error) throw new Error(error.message)
    return data as { consumption_rows: number; reversal_rows: number; clients: number }
  }

  /** A payment of `usd` — onto an account, or unallocated (then auto-applied). */
  async function pay(clientKey: string, accountKey: string | null, usd: number, orgId = org) {
    const { data, error } = await admin
      .from('ledger_entries')
      .insert({
        client_id: clients[clientKey], type: 'PAYMENT', organization_id: orgId, description: 'test payment',
        usd_amount: usd, usd_rate: 120, bdt_amount: usd * 120, debit_bdt: 0, credit_bdt: usd * 120,
        debit_usd: 0, credit_usd: usd, ad_account_id: accountKey ? accounts[accountKey] : null,
      })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    if (!accountKey) {
      const { error: aErr } = await admin.rpc('auto_allocate_client', { p_client_id: clients[clientKey], p_actor: null })
      if (aErr) throw new Error(aErr.message)
    }
    return data.id as string
  }

  async function buckets(clientKey: string, orgId = org): Promise<Array<Bucket>> {
    const { data, error } = await admin.rpc('consumption_balances', {
      p_organization_id: orgId, p_client_id: clients[clientKey],
    })
    if (error) throw new Error(error.message)
    return (data ?? []) as Array<Bucket>
  }
  async function bucket(clientKey: string, accountKey: string | null, orgId = org) {
    const id = accountKey ? accounts[accountKey] : null
    const b = (await buckets(clientKey, orgId)).find((x) => x.ad_account_id === id)
    return b ?? null
  }
  async function clientRow(clientKey: string, orgId = org) {
    const { data, error } = await admin.rpc('consumption_client_balances', {
      p_organization_id: orgId, p_client_id: clients[clientKey],
    })
    if (error) throw new Error(error.message)
    return ((data ?? []) as Array<Record<string, unknown>>)[0]
  }
  async function rowsOf(clientKey: string, type: string) {
    const { data } = await admin
      .from('ledger_entries')
      .select('id, type, ad_account_id, debit_usd, credit_usd, usd_amount, reference_type, reference_id, reverses_entry_id')
      .eq('client_id', clients[clientKey])
      .eq('type', type)
      .order('created_at')
    return (data ?? []) as Array<Record<string, unknown>>
  }

  async function mkUser(roleKey: 'SUPER_ADMIN' | 'ADMIN') {
    const { data: created, error } = await admin.auth.admin.createUser({
      email: `zz-${roleKey.toLowerCase()}-${SUFFIX}@example.test`,
      password: 'Cons-Pass-123!',
      email_confirm: true,
    })
    if (error) throw new Error(error.message)
    const { data: role } = await admin.from('roles').select('id').eq('key', roleKey).single()
    const { error: pErr } = await admin
      .from('user_profiles')
      .update({ organization_id: org, role_id: role!.id })
      .eq('user_id', created.user.id)
    if (pErr) throw new Error(pErr.message)
    return created.user.id
  }

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.key, { auth: { persistSession: false, autoRefreshToken: false } })
    const { data: o, error } = await admin
      .from('organizations')
      .insert([
        { name: `ZZ Cons ${SUFFIX}`, subscription_status: 'active', consumption_since: SINCE },
        { name: `ZZ Cons other ${SUFFIX}`, subscription_status: 'active', consumption_since: SINCE },
        { name: `ZZ Cons cutover ${SUFFIX}`, subscription_status: 'active' },
      ])
      .select('id, name')
    if (error) throw new Error(error.message)
    org = o!.find((r) => r.name === `ZZ Cons ${SUFFIX}`)!.id
    otherOrg = o!.find((r) => r.name.includes(' other '))!.id
    cutOrg = o!.find((r) => r.name.includes(' cutover '))!.id
    owner = await mkUser('SUPER_ADMIN')
    staff = await mkUser('ADMIN')
  }, 60_000)

  afterAll(async () => {
    if (!admin) return
    const orgs = [org, otherOrg, cutOrg].filter(Boolean)
    const accIds = Object.values(accounts)
    await admin.from('advance_adjustment_requests').delete().in('organization_id', orgs)
    await admin.from('adjustments').delete().in('organization_id', orgs)
    // Reversals point at the rows they reverse: delete them first.
    await admin.from('ledger_entries').delete().in('organization_id', orgs).not('reverses_entry_id', 'is', null)
    await admin.from('ledger_entries').delete().in('organization_id', orgs)
    await admin.from('credit_transfers').delete().in('organization_id', orgs)
    await admin.from('audit_logs').delete().in('organization_id', orgs)
    if (accIds.length) await admin.from('meta_daily_spend').delete().in('ad_account_id', accIds)
    await admin.from('ad_account_assignments').delete().in('organization_id', orgs)
    await admin.from('ad_accounts').delete().in('organization_id', orgs)
    await admin.from('clients').delete().in('organization_id', orgs)
    for (const u of [owner, staff].filter(Boolean)) {
      await admin.from('user_profiles').delete().eq('user_id', u)
      await admin.auth.admin.deleteUser(u)
    }
    await admin.from('organizations').delete().in('id', orgs)
  }, 90_000)

  // ------------------------------------------------------------------ table --
  describe("the owner's table: due and advance come from consumption, never from assigned credit", () => {
    const rows = [
      // [consumed, paid, due, advance, status]
      [20, 10, 10, 0, 'PARTIALLY_PAID'],
      [20, 40, 0, 20, 'ADVANCE'],
      [50, 100, 0, 50, 'ADVANCE'],
      [80, 80, 0, 0, 'PAID'],
      [80, 40, 40, 0, 'PARTIALLY_PAID'],
      [20, 0, 20, 0, 'UNPAID'],
    ] as const

    beforeAll(async () => {
      await mkClient('T')
      for (let i = 0; i < rows.length; i++) {
        await mkAccount(`T${i}`, 'T', 100)
        if (rows[i][0] > 0) await spend(`T${i}`, '2026-11-02', rows[i][0])
      }
      await mkAccount('T6', 'T', 100) // assigned, never used
      await sync()
      for (let i = 0; i < rows.length; i++) if (rows[i][1] > 0) await pay('T', `T${i}`, rows[i][1])
    }, 60_000)

    it.each(rows.map((r, i) => [i, ...r] as const))(
      'row %i: assigned $100, consumed $%i, paid $%i → due $%i, advance $%i (%s)',
      async (i, consumed, paid, due, advance, status) => {
        const b = (await bucket('T', `T${i}`))!
        expect(n(b.assigned_usd)).toBe(100)
        expect(n(b.consumed_usd)).toBe(consumed)
        expect(n(b.remaining_usd)).toBe(100 - consumed)
        expect(n(b.billable_usd)).toBe(consumed)
        expect(n(b.paid_usd)).toBe(paid)
        expect(n(b.due_usd)).toBe(due)
        expect(n(b.advance_usd)).toBe(advance)
        expect(b.status).toBe(status)
      },
    )

    it('an account with credit but no spend and no payment is NO_ACTIVITY, owing nothing', async () => {
      const b = (await bucket('T', 'T6'))!
      expect(n(b.assigned_usd)).toBe(100)
      expect(n(b.remaining_usd)).toBe(100)
      expect(n(b.due_usd)).toBe(0)
      expect(n(b.advance_usd)).toBe(0)
      expect(b.status).toBe('NO_ACTIVITY')
    })

    it('the client roll-up sums dues and advances separately — no silent netting', async () => {
      const c = (await clientRow('T'))!
      expect(n(c.due_usd)).toBe(70) // 10 + 40 + 20
      expect(n(c.advance_usd)).toBe(70) // 20 + 50
      expect(n(c.assigned_usd)).toBe(700)
      expect(n(c.consumed_usd)).toBe(270)
      expect(n(c.remaining_usd)).toBe(430)
    })

    it('shows BDT as USD × the rate, and a rate change never changes the USD', async () => {
      let b = (await bucket('T', 'T4'))!
      expect(n(b.due_bdt)).toBe(40 * 120)
      await admin.from('clients').update({ usd_rate: 125.5 }).eq('id', clients.T)
      b = (await bucket('T', 'T4'))!
      expect(n(b.due_usd)).toBe(40)
      expect(n(b.due_bdt)).toBe(5020)
      // The account's own rate wins over the client's.
      await admin.from('ad_accounts').update({ usd_rate: 110 }).eq('id', accounts.T4)
      b = (await bucket('T', 'T4'))!
      expect(n(b.due_bdt)).toBe(4400)
      expect(n(b.due_usd)).toBe(40)
    })
  })

  // --------------------------------------------------------------- sequence --
  describe('one account over time: advance offsets later spend; the sync posts only differences', () => {
    beforeAll(async () => {
      await mkClient('S')
      await mkAccount('S1', 'S', 200)
    }, 30_000)

    it('spend → due; payment → advance; later spend eats the advance; revision down → usage reversal', async () => {
      await spend('S1', '2026-11-02', 30)
      await sync()
      let b = (await bucket('S', 'S1'))!
      expect([n(b.due_usd), b.status]).toEqual([30, 'UNPAID'])

      await pay('S', 'S1', 50)
      b = (await bucket('S', 'S1'))!
      expect([n(b.advance_usd), b.status]).toEqual([20, 'ADVANCE'])

      await spend('S1', '2026-11-03', 15)
      await sync()
      b = (await bucket('S', 'S1'))!
      expect(n(b.advance_usd)).toBe(5)

      await spend('S1', '2026-11-04', 25)
      await sync()
      b = (await bucket('S', 'S1'))!
      expect([n(b.due_usd), b.status]).toEqual([20, 'PARTIALLY_PAID'])

      await pay('S', 'S1', 20)
      b = (await bucket('S', 'S1'))!
      expect([n(b.due_usd), n(b.advance_usd), b.status]).toEqual([0, 0, 'PAID'])

      await spend('S1', '2026-11-04', 20) // Meta revised the day down
      const r = await sync()
      expect(r.reversal_rows).toBe(1)
      b = (await bucket('S', 'S1'))!
      expect([n(b.consumed_usd), n(b.advance_usd)]).toEqual([65, 5])
      expect((await rowsOf('S', 'USAGE_REVERSAL')).length).toBe(1)
    })

    it('running the sync again posts nothing', async () => {
      const before = (await rowsOf('S', 'CREDIT_CONSUMPTION')).length
      const r = await sync()
      expect(r.consumption_rows + r.reversal_rows).toBe(0)
      expect((await rowsOf('S', 'CREDIT_CONSUMPTION')).length).toBe(before)
    })

    it('two syncs at once post a change exactly once', async () => {
      await spend('S1', '2026-11-05', 10)
      await Promise.all([sync(), sync(), sync()])
      const b = (await bucket('S', 'S1'))!
      expect(n(b.consumed_usd)).toBe(75)
    })

    it('adds cents exactly (no float drift)', async () => {
      await spend('S1', '2026-11-06', 0.1)
      await spend('S1', '2026-11-07', 0.2)
      await sync()
      const b = (await bucket('S', 'S1'))!
      // $75.30 spent, $70 paid.
      expect(n(b.consumed_usd)).toBe(75.3)
      expect(n(b.due_usd)).toBe(5.3)
      expect(n(b.advance_usd)).toBe(0)
    })

    it('a manual usage reversal lowers consumption, and the sync doesn’t post it again', async () => {
      const day = (await rowsOf('S', 'CREDIT_CONSUMPTION'))[0]
      const { error } = await admin.rpc('reverse_financial_transaction', {
        p_ledger_id: day.id, p_reason: 'Meta refunded the day', p_actor: staff, p_organization_id: org,
      })
      expect(error).toBeNull()
      const b = (await bucket('S', 'S1'))!
      expect(n(b.consumed_usd)).toBeCloseTo(45.3, 2)
      await sync()
      expect(n((await bucket('S', 'S1'))!.consumed_usd)).toBeCloseTo(45.3, 2)
      const again = await admin.rpc('reverse_financial_transaction', {
        p_ledger_id: day.id, p_reason: 'twice', p_actor: staff, p_organization_id: org,
      })
      expect(again.error?.message).toMatch(/already been reversed/)
    })

    it('records spend past the credit and flags the account for review, without blocking it', async () => {
      await spend('S1', '2026-11-08', 300)
      await sync()
      const b = (await bucket('S', 'S1'))!
      expect(n(b.remaining_usd)).toBeLessThan(0)
      expect(b.needs_review).toBe(true)
      expect(n((await clientRow('S'))!.review_accounts)).toBe(1)
    })
  })

  // ------------------------------------------------------------- allocation --
  describe('lump-sum payments: oldest due first, the rest stays as client advance', () => {
    let second = ''
    beforeAll(async () => {
      await mkClient('U')
      await mkAccount('U1', 'U', 100)
      await mkAccount('U2', 'U', 100)
      await mkAccount('U3', 'U', 100)
      await spend('U1', '2026-11-03', 40)
      await spend('U2', '2026-11-02', 30) // oldest
      await spend('U3', '2026-11-04', 20)
      await sync()
    }, 30_000)

    it('applies $60 to the oldest dues first', async () => {
      await pay('U', null, 60)
      expect(n((await bucket('U', 'U2'))!.due_usd)).toBe(0)
      expect(n((await bucket('U', 'U1'))!.due_usd)).toBe(10)
      expect(n((await bucket('U', 'U3'))!.due_usd)).toBe(20)
      expect(n((await bucket('U', null))!.advance_usd)).toBe(0)
    })

    it('keeps what is left over unallocated, shown as client advance', async () => {
      second = await pay('U', null, 50)
      const c = (await clientRow('U'))!
      expect(n(c.due_usd)).toBe(0)
      expect(n(c.unallocated_usd)).toBe(20)
      expect(n(c.advance_usd)).toBe(20)
    })

    it('applies unallocated money to new spend as it is posted', async () => {
      await spend('U3', '2026-11-05', 15)
      await sync()
      expect(n((await bucket('U', 'U3'))!.due_usd)).toBe(0)
      expect(n((await clientRow('U'))!.unallocated_usd)).toBe(5)
    })

    it('reversing a lump sum takes its allocations back — no phantom due on the unallocated bucket', async () => {
      const { error } = await admin.rpc('reverse_financial_transaction', {
        p_ledger_id: second, p_reason: 'bounced', p_actor: staff, p_organization_id: org,
      })
      expect(error).toBeNull()
      const c = (await clientRow('U'))!
      expect(n(c.due_usd)).toBe(45) // 105 spent − 60 paid
      expect(n(c.unallocated_usd)).toBe(0)
      const un = await bucket('U', null)
      expect(n(un?.due_usd)).toBe(0)
      expect(n(un?.paid_usd)).toBeGreaterThanOrEqual(0)
    })

    it('lets an admin apply unallocated money by hand, capped at what is unallocated', async () => {
      await pay('U', null, 0.01) // nothing due on U2 → oldest due gets it
      const { error } = await admin.rpc('allocate_unallocated_payment', {
        p_organization_id: org, p_client_id: clients.U, p_ad_account_id: accounts.U1,
        p_amount_usd: 5, p_actor: staff, p_note: null,
      })
      expect(error?.message).toMatch(/^TOO_MUCH:/)
    })
  })

  // ------------------------------------------------------ advance adjustments --
  describe('advance adjustments between one client’s accounts', () => {
    let pending = ''
    beforeAll(async () => {
      await mkClient('A')
      await mkClient('B')
      await mkAccount('A1', 'A', 100)
      await mkAccount('A2', 'A', 100)
      await mkAccount('B1', 'B', 100)
      await spend('A1', '2026-11-02', 10)
      await spend('A2', '2026-11-02', 30)
      await spend('B1', '2026-11-02', 20)
      await sync()
      await pay('A', 'A1', 60) // A1: $50 advance; A2: $30 due
    }, 30_000)

    const request = (source: string, target: string, amount: number, key: string | null = null, clientKey = 'A', orgId = org) =>
      admin.rpc('request_advance_adjustment', {
        p_organization_id: orgId, p_client_id: clients[clientKey], p_source: accounts[source],
        p_target: accounts[target], p_amount_usd: amount, p_actor: null, p_note: null, p_idempotency_key: key,
      })

    it('refuses more than the source’s advance or the target’s due', async () => {
      expect((await request('A1', 'A2', 50.01)).error?.message).toMatch(/^TOO_MUCH: The (source|target)/)
      expect((await request('A1', 'A2', 30.01)).error?.message).toMatch(/^TOO_MUCH: The target account owes \$30\.00/)
    })

    it('refuses another client’s account and another agency', async () => {
      expect((await request('A1', 'B1', 5)).error?.message).toMatch(/^NOT_FOUND:/)
      expect((await request('A1', 'A2', 5, null, 'A', otherOrg)).error?.message).toMatch(/^NOT_FOUND:/)
    })

    it('a pending request reserves its amount, and a repeated key returns the same request', async () => {
      const a = await request('A1', 'A2', 25, `k-${SUFFIX}`)
      expect(a.error).toBeNull()
      pending = a.data as string
      const again = await request('A1', 'A2', 25, `k-${SUFFIX}`)
      expect(again.data).toBe(pending)
      expect((await request('A1', 'A2', 10)).error?.message).toMatch(/^TOO_MUCH: The target account owes \$5\.00/)
      // Nothing has moved yet.
      expect(n((await bucket('A', 'A2'))!.due_usd)).toBe(30)
    })

    it('approval posts a paired out/in and moves the advance onto the due', async () => {
      expect(
        (await admin.rpc('approve_advance_adjustment', { p_request_id: pending, p_organization_id: otherOrg, p_actor: null })).error?.message,
      ).toMatch(/^NOT_FOUND:/)
      const { error } = await admin.rpc('approve_advance_adjustment', { p_request_id: pending, p_organization_id: org, p_actor: staff })
      expect(error).toBeNull()
      const out = await rowsOf('A', 'ADVANCE_ADJUSTMENT_OUT')
      const inn = await rowsOf('A', 'ADVANCE_ADJUSTMENT_IN')
      expect(out).toHaveLength(1)
      expect(inn).toHaveLength(1)
      expect(out[0].reference_id).toBe(inn[0].reference_id)
      expect(out[0].ad_account_id).toBe(accounts.A1)
      expect(inn[0].ad_account_id).toBe(accounts.A2)
      expect(n((await bucket('A', 'A1'))!.advance_usd)).toBe(25)
      expect(n((await bucket('A', 'A2'))!.due_usd)).toBe(5)
      const twice = await admin.rpc('approve_advance_adjustment', { p_request_id: pending, p_organization_id: org, p_actor: staff })
      expect(twice.error?.message).toMatch(/^NOT_PENDING:/)
    })

    it('reversing one side reverses the pair', async () => {
      const out = (await rowsOf('A', 'ADVANCE_ADJUSTMENT_OUT'))[0]
      const { error } = await admin.rpc('reverse_financial_transaction', {
        p_ledger_id: out.id, p_reason: 'asked by mistake', p_actor: staff, p_organization_id: org,
      })
      expect(error).toBeNull()
      expect(n((await bucket('A', 'A1'))!.advance_usd)).toBe(50)
      expect(n((await bucket('A', 'A2'))!.due_usd)).toBe(30)
      const inn = (await rowsOf('A', 'ADVANCE_ADJUSTMENT_IN'))[0]
      const again = await admin.rpc('reverse_financial_transaction', {
        p_ledger_id: inn.id, p_reason: 'twice', p_actor: staff, p_organization_id: org,
      })
      expect(again.error?.message).toMatch(/already been reversed/)
    })

    it('rejecting needs a reason', async () => {
      const r = await request('A1', 'A2', 5)
      expect(r.error).toBeNull()
      const close = (reason: string | null) =>
        admin.rpc('close_advance_adjustment', {
          p_request_id: r.data, p_organization_id: org, p_actor: staff, p_status: 'REJECTED', p_reason: reason,
        })
      expect((await close(null)).error?.message).toMatch(/^REASON_REQUIRED:/)
      expect((await close('not now')).error).toBeNull()
    })

    it('pays back no more than the advance', async () => {
      const payback = (usd: number) =>
        admin.rpc('record_client_payback', {
          p_client_id: clients.A, p_organization_id: org, p_actor: null, p_amount_usd: usd,
          p_usd_rate: 120, p_method: 'Cash', p_reference: 'PB-1', p_note: null,
        })
      expect((await payback(50.01)).error?.message).toMatch(/^TOO_MUCH:/)
      expect((await payback(20)).error).toBeNull()
      expect(n((await bucket('A', 'A1'))!.advance_usd)).toBe(30)
      expect(n((await bucket('A', 'A2'))!.due_usd)).toBe(30) // a refund never touches another account's due
    })
  })

  // --------------------------------------------- owner-only adjustments --
  describe('credit and billing adjustments', () => {
    beforeAll(async () => {
      await mkClient('O')
      await mkAccount('O1', 'O', 100)
      await spend('O1', '2026-11-02', 40)
      await sync()
    }, 30_000)

    const credit = (usd: number, actor: string, reason = 'goodwill') =>
      admin.rpc('post_credit_adjustment', {
        p_organization_id: org, p_client_id: clients.O, p_ad_account_id: accounts.O1,
        p_amount_usd: usd, p_reason: reason, p_actor: actor,
      })
    const billing = (dir: string, usd: number, actor: string, account: string | null = 'O1') =>
      admin.rpc('create_billing_adjustment', {
        p_organization_id: org, p_client_id: clients.O, p_ad_account_id: account ? accounts[account] : null,
        p_direction: dir, p_amount_usd: usd, p_reason: 'test', p_internal_note: null, p_actor: actor,
      })

    it('only the agency owner can post them', async () => {
      expect((await credit(10, staff)).error?.message).toMatch(/^OWNER_ONLY:/)
      expect((await billing('CHARGE', 10, staff)).error?.message).toMatch(/^OWNER_ONLY:/)
      expect((await credit(10, owner, '  ')).error?.message).toMatch(/^REASON_REQUIRED:/)
    })

    it('a credit adjustment changes assigned credit only — never what is billed', async () => {
      expect((await credit(25, owner)).error).toBeNull()
      let b = (await bucket('O', 'O1'))!
      expect([n(b.assigned_usd), n(b.billable_usd), n(b.due_usd)]).toEqual([125, 40, 40])
      expect((await credit(-85.01, owner)).error?.message).toMatch(/^BELOW_CONSUMED:/)
      expect((await credit(-85, owner)).error).toBeNull()
      b = (await bucket('O', 'O1'))!
      expect([n(b.assigned_usd), n(b.remaining_usd)]).toEqual([40, 0])
    })

    it('a billing adjustment changes what is billed, not the credit', async () => {
      expect((await billing('CHARGE', 10, owner)).error).toBeNull()
      let b = (await bucket('O', 'O1'))!
      expect([n(b.billable_usd), n(b.due_usd), n(b.assigned_usd)]).toEqual([50, 50, 40])
      expect((await billing('DISCOUNT', 15, owner)).error).toBeNull()
      b = (await bucket('O', 'O1'))!
      expect([n(b.billable_usd), n(b.due_usd)]).toEqual([35, 35])
    })

    it('reversing an adjustment is owner-only too', async () => {
      const charge = (await rowsOf('O', 'ADJUSTMENT_DEBIT'))[0]
      const rev = (actor: string) =>
        admin.rpc('reverse_financial_transaction', {
          p_ledger_id: charge.id, p_reason: 'posted in error', p_actor: actor, p_organization_id: org,
        })
      expect((await rev(staff)).error?.message).toMatch(/^OWNER_ONLY:/)
      expect((await rev(owner)).error).toBeNull()
      expect(n((await bucket('O', 'O1'))!.billable_usd)).toBe(25)
    })

    it('assignment and credit-move rows can’t be reversed by hand', async () => {
      const a = (await rowsOf('O', 'CREDIT_ASSIGNMENT'))[0]
      const { error } = await admin.rpc('reverse_financial_transaction', {
        p_ledger_id: a.id, p_reason: 'x', p_actor: owner, p_organization_id: org,
      })
      expect(error?.message).toMatch(/^SYSTEM_ENTRY:/)
    })

    it('one idempotency key, one row', async () => {
      const row = {
        client_id: clients.O, type: 'PAYMENT', organization_id: org, description: 'dup',
        usd_amount: 1, bdt_amount: 120, debit_bdt: 0, credit_bdt: 120, debit_usd: 0, credit_usd: 1,
        ad_account_id: accounts.O1, idempotency_key: `dup-${SUFFIX}`,
      }
      expect((await admin.from('ledger_entries').insert(row)).error).toBeNull()
      expect((await admin.from('ledger_entries').insert(row)).error?.message).toMatch(/duplicate key/)
    })
  })

  // ---------------------------------------------------- credit moves --
  describe('credit moves and hand-overs', () => {
    beforeAll(async () => {
      await mkClient('C')
      await mkAccount('C1', 'C', 100)
      await mkAccount('C2', 'C', 50)
      await spend('C1', '2026-11-02', 20)
      await sync()
    }, 30_000)

    const move = (amount: number) =>
      admin.from('credit_transfers').insert({
        organization_id: org, client_id: clients.C, source_account_id: accounts.C1,
        destination_account_id: accounts.C2, source_assignment_id: assignments.C1,
        destination_assignment_id: assignments.C2, amount_usd: amount, status: 'COMPLETED',
      })

    it('moves assigned credit and leaves the bill alone', async () => {
      expect((await move(30)).error).toBeNull()
      const c1 = (await bucket('C', 'C1'))!
      const c2 = (await bucket('C', 'C2'))!
      expect([n(c1.assigned_usd), n(c1.billable_usd), n(c1.due_usd)]).toEqual([70, 20, 20])
      expect([n(c2.assigned_usd), n(c2.billable_usd)]).toEqual([80, 0])
    })

    it('refuses to move more than the source has unused', async () => {
      expect((await move(50.01)).error?.message).toMatch(/^INSUFFICIENT_CREDIT:/)
    })

    it('releasing returns only the unused credit, never below what was spent', async () => {
      await mkAccount('R1', 'C', 100)
      await mkAccount('R2', 'C', 50)
      await spend('R1', '2026-11-03', 30)
      await spend('R2', '2026-11-03', 80) // past its credit
      await sync()
      const release = (key: string, action = 'NONE') =>
        admin.rpc('release_ad_account_with_balance', {
          p_account_id: accounts[key], p_actor: null, p_organization_id: org, p_notes: null,
          p_balance_action: action, p_unused_usd: null, p_refund_usd: null, p_usd_rate: null,
        })
      expect((await release('R1', 'REFUND')).error?.message).toMatch(/^CONSUMPTION_BILLING:/)
      expect((await release('R1')).error).toBeNull()
      expect((await release('R2')).error).toBeNull()
      const r1 = (await bucket('C', 'R1'))!
      const r2 = (await bucket('C', 'R2'))!
      expect([n(r1.assigned_usd), n(r1.remaining_usd), n(r1.due_usd)]).toEqual([30, 0, 30])
      expect([n(r2.assigned_usd), n(r2.consumed_usd)]).toEqual([50, 80]) // nothing reversed
    })

    it('a transfer hands over the unused credit exactly and splits the day without billing it twice', async () => {
      await mkClient('D1')
      await mkClient('D2')
      await mkAccount('TD', 'D1', 100)
      const day = today()
      await spend('TD', day, 50)
      await sync() // what the transfer fn does first
      const { error } = await admin.rpc('transfer_ad_account', {
        p_account_id: accounts.TD, p_to_client_id: clients.D2, p_actor: null, p_organization_id: org, p_notes: null,
      })
      expect(error).toBeNull()
      let d1 = (await bucket('D1', 'TD'))!
      let d2 = (await bucket('D2', 'TD'))!
      expect([n(d1.assigned_usd), n(d1.consumed_usd)]).toEqual([50, 50])
      expect(n(d2.assigned_usd)).toBe(50)

      await spend('TD', day, 60)
      await sync()
      d1 = (await bucket('D1', 'TD'))!
      d2 = (await bucket('D2', 'TD'))!
      expect([n(d1.consumed_usd), n(d2.consumed_usd)]).toEqual([50, 10])

      await spend('TD', day, 40) // revised down: the current holder first
      await sync()
      d1 = (await bucket('D1', 'TD'))!
      d2 = (await bucket('D2', 'TD'))!
      expect([n(d1.consumed_usd), n(d2.consumed_usd)]).toEqual([40, 0])
    })
  })

  // ---------------------------------------------------------- isolation --
  describe('two agencies stay apart', () => {
    beforeAll(async () => {
      await mkClient('X', otherOrg)
      await mkAccount('X1', 'X', 100, { orgId: otherOrg })
      await spend('X1', '2026-11-02', 70)
      await sync(otherOrg)
    }, 30_000)

    it('reads and writes are scoped by the agency', async () => {
      expect(await buckets('X', org)).toEqual([])
      expect(n((await bucket('X', 'X1', otherOrg))!.due_usd)).toBe(70)
      // A sync for one agency never posts another's spend.
      await spend('T0', '2026-11-09', 5)
      await sync(otherOrg)
      expect(n((await bucket('T', 'T0'))!.consumed_usd)).toBe(20)
      const { error } = await admin.rpc('allocate_unallocated_payment', {
        p_organization_id: org, p_client_id: clients.X, p_ad_account_id: accounts.X1,
        p_amount_usd: 1, p_actor: null, p_note: null,
      })
      expect(error?.message).toMatch(/^NOT_FOUND:/)
    })

    it('the browser roles can call none of it, and the requests table is closed', async () => {
      const anon = createClient(creds!.url, creds!.anonKey, { auth: { persistSession: false, autoRefreshToken: false } })
      const r = await anon.rpc('consumption_balances', { p_organization_id: org, p_client_id: null })
      expect(r.error).not.toBeNull()
      const s = await anon.rpc('sync_consumption', { p_organization_id: org })
      expect(s.error).not.toBeNull()
      const t = await anon.from('advance_adjustment_requests').select('id').limit(1)
      expect(t.data ?? []).toEqual([])
    })
  })

  // ---------------------------------------------------------- switch-over --
  describe('switch-over: the opening position reconciles with the old figures', () => {
    beforeAll(async () => {
      await mkClient('K', cutOrg)
      // K1: $100 limit, $70 spent → $30 unused. K2: $50 limit, $65 spent → $15 over.
      // K3: released earlier → fully consumed.
      await mkAccount('K1', 'K', 100, { orgId: cutOrg, meta: { meta_spend_cap: 100, meta_amount_spent: 70 } })
      await mkAccount('K2', 'K', 50, { orgId: cutOrg, meta: { meta_spend_cap: 50, meta_amount_spent: 65 } })
      await mkAccount('K3', 'K', 40, { orgId: cutOrg, released: true })
      const ledger = (type: string, usd: number, account: string | null) => {
        const debit = type === 'LIMIT_APPROVAL' || type === 'ADJUSTMENT_DEBIT'
        return {
          client_id: clients.K, type, organization_id: cutOrg, description: 'old', usd_amount: usd,
          usd_rate: 120, bdt_amount: usd * 120, debit_bdt: debit ? usd * 120 : 0, credit_bdt: debit ? 0 : usd * 120,
          debit_usd: debit ? usd : 0, credit_usd: debit ? 0 : usd, ad_account_id: account ? accounts[account] : null,
        }
      }
      const { error } = await admin.from('ledger_entries').insert([
        ledger('LIMIT_APPROVAL', 100, 'K1'),
        ledger('LIMIT_APPROVAL', 50, 'K2'),
        ledger('LIMIT_APPROVAL', 40, 'K3'),
        ledger('PAYMENT', 120, null),
        ledger('ADJUSTMENT_DEBIT', 5, null),
      ])
      if (error) throw new Error(error.message)
    }, 30_000)

    // Old: due 190 + 5 − 120 = 75; Net = 75 + 15 over − 30 unused = 60.
    it('a dry run reports the opening figures and changes nothing', async () => {
      const { data, error } = await admin.rpc('consumption_cutover_apply', {
        p_organization_id: cutOrg, p_actor: null, p_dry_run: true,
      })
      expect(error).toBeNull()
      const r = data as { dry_run: boolean; totals: Record<string, number>; accounts: Array<Record<string, unknown>> }
      expect(r.dry_run).toBe(true)
      expect(n(r.totals.due_usd) - n(r.totals.advance_usd)).toBe(60)
      const cons = Object.fromEntries(
        r.accounts.filter((a) => a.ad_account_id).map((a) => [a.ad_account_id as string, n(a.consumed_usd)]),
      )
      expect([cons[accounts.K1], cons[accounts.K2], cons[accounts.K3]]).toEqual([70, 65, 40])
      const { data: o } = await admin.from('organizations').select('consumption_since').eq('id', cutOrg).single()
      expect(o!.consumption_since).toBeNull()
      const { count } = await admin
        .from('ledger_entries').select('id', { count: 'exact', head: true })
        .eq('organization_id', cutOrg).eq('reference_type', 'CUTOVER')
      expect(count).toBe(0)
    })

    it('applying it keeps every old row, matches the dry run, and only runs once', async () => {
      const { count: before } = await admin
        .from('ledger_entries').select('id', { count: 'exact', head: true }).eq('organization_id', cutOrg)
      const { data, error } = await admin.rpc('consumption_cutover_apply', {
        p_organization_id: cutOrg, p_actor: null, p_dry_run: false,
      })
      expect(error).toBeNull()
      const r = data as { dry_run: boolean; totals: Record<string, number> }
      expect(r.dry_run).toBe(false)
      expect(n(r.totals.due_usd)).toBe(60)
      expect(n(r.totals.advance_usd)).toBe(0)
      const c = (await clientRow('K', cutOrg))!
      expect(n(c.due_usd)).toBe(60)
      const { count: after } = await admin
        .from('ledger_entries').select('id', { count: 'exact', head: true }).eq('organization_id', cutOrg)
      expect(after!).toBeGreaterThan(before!)
      const again = await admin.rpc('consumption_cutover_apply', { p_organization_id: cutOrg, p_actor: null, p_dry_run: false })
      expect(again.error?.message).toMatch(/^ALREADY_SWITCHED:/)
    })
  })
})
