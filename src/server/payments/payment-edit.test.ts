import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadLiveTestEnv } from '@/test/live-env'

/**
 * Editing a payment in any status (migration 000080) against staging.
 * Owner's rules (2026-12-26): an approved payment's amount / rate edit
 * corrects the ledger (reverse + corrected entry, nothing rewritten);
 * approved / rejected / cancelled payments are the Super Admin's to edit,
 * with a reason. Own throwaway organizations; skips without staging.
 */
const creds = loadLiveTestEnv()
const SUFFIX = `payedit-${Date.now()}`
const SINCE = '2026-11-01'
const RATE = 120

describe.skipIf(!creds)('payment edit — database rules', () => {
  let admin: SupabaseClient
  let org = '' // not switched to consumption billing
  let liveOrg = '' // switched
  let otherOrg = ''
  let owner = ''
  let staff = ''
  let liveOwner = ''
  const clients: Record<string, string> = {}
  const accounts: Record<string, string> = {}
  const n = (v: unknown) => Number(v ?? 0)

  async function mkUser(key: string, roleKey: 'SUPER_ADMIN' | 'ADMIN', orgId: string) {
    const { data: created, error } = await admin.auth.admin.createUser({
      email: `zz-${key}-${SUFFIX}@example.test`,
      password: 'PayEdit-Pass-123!',
      email_confirm: true,
    })
    if (error) throw new Error(error.message)
    const { data: role } = await admin.from('roles').select('id').eq('key', roleKey).single()
    const { error: pErr } = await admin
      .from('user_profiles')
      .update({ organization_id: orgId, role_id: role!.id })
      .eq('user_id', created.user.id)
    if (pErr) throw new Error(pErr.message)
    return created.user.id
  }

  async function mkClient(key: string, orgId: string) {
    const { data, error } = await admin
      .from('clients')
      .insert({ name: `ZZ PayEdit ${key} ${SUFFIX}`, organization_id: orgId, segment: 'postpaid', usd_rate: RATE })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    clients[key] = data.id as string
  }

  async function mkPayment(clientKey: string, orgId: string, bdt: number, status = 'PENDING') {
    const { data, error } = await admin
      .from('payments')
      .insert({
        client_id: clients[clientKey], organization_id: orgId, amount_bdt: bdt,
        payment_method: 'bKash', transaction_reference: 'TX-1', status,
      })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    return data.id as string
  }

  async function approve(paymentId: string, orgId: string, actor: string) {
    const { error } = await admin.rpc('approve_payment', {
      p_payment_id: paymentId, p_actor: actor, p_organization_id: orgId,
    })
    if (error) throw new Error(error.message)
  }

  function edit(
    paymentId: string,
    actor: string,
    patch: { amount?: number; rate?: number; method?: string; ref?: string; note?: string; reason?: string },
    orgId = org,
  ) {
    return admin.rpc('edit_payment', {
      p_payment_id: paymentId,
      p_organization_id: orgId,
      p_actor: actor,
      p_amount_bdt: patch.amount ?? null,
      p_usd_rate: patch.rate ?? null,
      p_payment_method: patch.method ?? null,
      p_transaction_reference: patch.ref ?? null,
      p_admin_note: patch.note ?? null,
      p_reason: patch.reason ?? null,
    })
  }

  async function paymentEntries(paymentId: string) {
    const { data, error } = await admin
      .from('ledger_entries')
      .select('id, type, credit_usd, credit_bdt, debit_usd, usd_rate, reverses_entry_id, reference_id')
      .or(`reference_id.eq.${paymentId}`)
      .order('created_at')
    if (error) throw new Error(error.message)
    const ids = new Set((data ?? []).map((r) => r.id as string))
    const { data: rev } = await admin
      .from('ledger_entries')
      .select('id, type, credit_usd, debit_usd, debit_bdt, reverses_entry_id')
      .eq('type', 'REVERSAL')
      .in('reverses_entry_id', [...ids])
    return { payments: (data ?? []).filter((r) => r.type === 'PAYMENT'), reversals: rev ?? [] }
  }

  /** The client's dollar balance on the old model: Σ debit − Σ credit. */
  async function dollarDue(clientKey: string) {
    const { data } = await admin.from('ledger_entries').select('debit_usd, credit_usd').eq('client_id', clients[clientKey])
    return (data ?? []).reduce((s, r) => s + n(r.debit_usd) - n(r.credit_usd), 0)
  }

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.key, { auth: { persistSession: false, autoRefreshToken: false } })
    const { data: o, error } = await admin
      .from('organizations')
      .insert([
        { name: `ZZ PayEdit ${SUFFIX}`, subscription_status: 'active' },
        { name: `ZZ PayEdit live ${SUFFIX}`, subscription_status: 'active', consumption_since: SINCE },
        { name: `ZZ PayEdit other ${SUFFIX}`, subscription_status: 'active' },
      ])
      .select('id, name')
    if (error) throw new Error(error.message)
    org = o!.find((r) => r.name === `ZZ PayEdit ${SUFFIX}`)!.id
    liveOrg = o!.find((r) => r.name.includes(' live '))!.id
    otherOrg = o!.find((r) => r.name.includes(' other '))!.id
    owner = await mkUser('owner', 'SUPER_ADMIN', org)
    staff = await mkUser('staff', 'ADMIN', org)
    liveOwner = await mkUser('liveowner', 'SUPER_ADMIN', liveOrg)
    await mkClient('a', org)
    await mkClient('live', liveOrg)
    await mkClient('other', otherOrg)
  }, 60_000)

  afterAll(async () => {
    if (!admin) return
    const orgs = [org, liveOrg, otherOrg].filter(Boolean)
    await admin.from('adjustments').delete().in('organization_id', orgs)
    await admin.from('ledger_entries').delete().in('organization_id', orgs).not('reverses_entry_id', 'is', null)
    await admin.from('ledger_entries').delete().in('organization_id', orgs)
    await admin.from('payments').delete().in('organization_id', orgs)
    await admin.from('audit_logs').delete().in('organization_id', orgs)
    const accIds = Object.values(accounts)
    if (accIds.length) await admin.from('meta_daily_spend').delete().in('ad_account_id', accIds)
    await admin.from('ad_account_assignments').delete().in('organization_id', orgs)
    await admin.from('ad_accounts').delete().in('organization_id', orgs)
    await admin.from('clients').delete().in('organization_id', orgs)
    for (const u of [owner, staff, liveOwner].filter(Boolean)) {
      await admin.from('user_profiles').delete().eq('user_id', u)
      await admin.auth.admin.deleteUser(u)
    }
    await admin.from('organizations').delete().in('id', orgs)
  }, 90_000)

  describe('a pending payment', () => {
    it('anyone who approves can fix its details; nothing reaches the ledger', async () => {
      const id = await mkPayment('a', org, 5000)
      const { data, error } = await edit(id, staff, { amount: 5500, method: 'UCB', ref: '', note: 'proof says 5,500' })
      expect(error).toBeNull()
      expect(data.money_changed).toBe(false)
      const { data: p } = await admin.from('payments').select('*').eq('id', id).single()
      expect([n(p!.amount_bdt), p!.payment_method, p!.transaction_reference, p!.admin_note])
        .toEqual([5500, 'UCB', null, 'proof says 5,500'])
      expect((await paymentEntries(id)).payments).toEqual([])
    })

    it('the rate is chosen at approval, not here', async () => {
      const id = await mkPayment('a', org, 1000)
      expect((await edit(id, staff, { rate: 130 })).error?.message).toMatch(/^RATE_AT_APPROVAL:/)
    })

    it('an edit that changes nothing is refused', async () => {
      const id = await mkPayment('a', org, 1000)
      expect((await edit(id, staff, { amount: 1000, method: 'bKash' })).error?.message).toMatch(/^NO_CHANGE:/)
    })
  })

  describe('an approved payment — the ledger is corrected, never rewritten', () => {
    let id = ''
    let dueBefore = 0
    beforeAll(async () => {
      id = await mkPayment('a', org, 12000)
      await approve(id, org, owner) // $100 at ৳120
      dueBefore = await dollarDue('a')
    })

    it('only the Super Admin, and only with a reason', async () => {
      expect((await edit(id, staff, { amount: 13200, reason: 'x' })).error?.message).toMatch(/^OWNER_ONLY:/)
      expect((await edit(id, owner, { amount: 13200 })).error?.message).toMatch(/^REASON_REQUIRED:/)
      expect((await edit(id, owner, { amount: 13200, reason: '   ' })).error?.message).toMatch(/^REASON_REQUIRED:/)
    })

    it('an amount correction reverses the credit and posts the corrected one', async () => {
      const original = (await paymentEntries(id)).payments[0]
      const { data, error } = await edit(id, owner, { amount: 13200, reason: 'proof shows 13,200' })
      expect(error).toBeNull()
      expect(data.money_changed).toBe(true)

      const { payments, reversals } = await paymentEntries(id)
      expect(payments.map((r) => n(r.credit_usd))).toEqual([100, 110])
      expect(payments[0].id).toBe(original.id) // the original stays, untouched
      expect(n(payments[0].credit_bdt)).toBe(12000)
      expect(reversals).toHaveLength(1)
      expect(reversals[0].reverses_entry_id).toBe(original.id)
      expect(n(reversals[0].debit_usd)).toBe(100)

      const { data: p } = await admin.from('payments').select('amount_bdt, usd_rate, amount_usd, status').eq('id', id).single()
      expect([n(p!.amount_bdt), n(p!.usd_rate), n(p!.amount_usd), p!.status]).toEqual([13200, RATE, 110, 'APPROVED'])
      expect(await dollarDue('a')).toBeCloseTo(dueBefore - 10, 2)
    })

    it('a second correction reverses the corrected entry, not the original again', async () => {
      const { error } = await edit(id, owner, { rate: 132, reason: 'agreed rate was 132' })
      expect(error).toBeNull()
      const { payments, reversals } = await paymentEntries(id)
      expect(payments.map((r) => n(r.credit_usd))).toEqual([100, 110, 100]) // 13,200 / 132
      expect(reversals).toHaveLength(2)
      expect(new Set(reversals.map((r) => r.reverses_entry_id)).size).toBe(2)
      expect(await dollarDue('a')).toBeCloseTo(dueBefore, 2)
    })

    it('Send to, reference and note change without touching the ledger', async () => {
      const before = (await paymentEntries(id)).payments.length
      const { data, error } = await edit(id, owner, { method: 'DBBL', note: 'bank, not bKash', reason: 'wrong bank' })
      expect(error).toBeNull()
      expect(data.money_changed).toBe(false)
      expect((await paymentEntries(id)).payments).toHaveLength(before)
    })

    it('every edit is in the audit log with the before, after and reason', async () => {
      const { data } = await admin
        .from('audit_logs')
        .select('action, old_values, new_values, actor_user_id')
        .eq('entity_id', id)
        .eq('action', 'PAYMENT_EDITED')
        .order('created_at')
      expect(data).toHaveLength(3)
      expect(data![0].old_values).toMatchObject({ amount_bdt: 12000, amount_usd: 100 })
      expect(data![0].new_values).toMatchObject({ amount_bdt: 13200, amount_usd: 110, reason: 'proof shows 13,200' })
      expect(data![0].actor_user_id).toBe(owner)
    })
  })

  describe('rejected and cancelled payments', () => {
    it('the Super Admin can fix them; nothing reaches the ledger', async () => {
      for (const status of ['REJECTED', 'CANCELLED']) {
        const id = await mkPayment('a', org, 2000, status)
        expect((await edit(id, staff, { amount: 2100, reason: 'x' })).error?.message).toMatch(/^OWNER_ONLY:/)
        expect((await edit(id, owner, { amount: 2100 })).error?.message).toMatch(/^REASON_REQUIRED:/)
        const { error } = await edit(id, owner, { amount: 2100, reason: 'typo' })
        expect(error).toBeNull()
        const { data: p } = await admin.from('payments').select('amount_bdt, status').eq('id', id).single()
        expect([n(p!.amount_bdt), p!.status]).toEqual([2100, status])
        expect((await paymentEntries(id)).payments).toEqual([])
        expect((await edit(id, owner, { rate: 120, reason: 'x' })).error?.message).toMatch(/^RATE_AT_APPROVAL:/)
      }
    })
  })

  describe('consumption billing', () => {
    it("a correction moves the client's Payment Received by exactly the difference", async () => {
      const { data: acc, error: aErr } = await admin
        .from('ad_accounts')
        .insert({
          name: `ZZ PayEdit acct ${SUFFIX}`, platform: 'META', current_limit_usd: 200, usd_rate: 0,
          status: 'ACTIVE', is_platform: false, organization_id: liveOrg, meta_currency: 'USD',
        })
        .select('id')
        .single()
      if (aErr) throw new Error(aErr.message)
      accounts.live = acc.id as string
      const { error: asErr } = await admin.from('ad_account_assignments').insert({
        ad_account_id: acc.id, client_id: clients.live, opening_limit_usd: 200,
        organization_id: liveOrg, assigned_at: '2026-11-01T06:00:00Z',
      })
      if (asErr) throw new Error(asErr.message)
      await admin.from('meta_daily_spend').insert({ ad_account_id: acc.id, spend_date: '2026-11-05', spend: 150, currency: 'USD' })
      const { error: sErr } = await admin.rpc('sync_consumption', { p_organization_id: liveOrg })
      if (sErr) throw new Error(sErr.message)

      const paid = async () => {
        const { data } = await admin.rpc('consumption_client_balances', {
          p_organization_id: liveOrg, p_client_id: clients.live,
        })
        const row = (data as Array<Record<string, unknown>>)[0]
        return { paid: n(row.paid_usd), due: n(row.due_usd), advance: n(row.advance_usd) }
      }

      const id = await mkPayment('live', liveOrg, 12000)
      await approve(id, liveOrg, liveOwner) // $100 → applied to the account's due
      expect(await paid()).toEqual({ paid: 100, due: 50, advance: 0 })

      expect((await edit(id, liveOwner, { amount: 19200, reason: 'proof shows 19,200' }, liveOrg)).error).toBeNull()
      expect(await paid()).toEqual({ paid: 160, due: 0, advance: 10 }) // $160: $10 paid ahead

      expect((await edit(id, liveOwner, { amount: 6000, reason: 'it was 6,000' }, liveOrg)).error).toBeNull()
      expect(await paid()).toEqual({ paid: 50, due: 100, advance: 0 })
    })
  })

  describe('isolation', () => {
    it("another agency's payment is not found", async () => {
      const id = await mkPayment('other', otherOrg, 1000)
      expect((await edit(id, owner, { amount: 1100, reason: 'x' }, org)).error?.message).toMatch(/Payment not found/)
      const { data: p } = await admin.from('payments').select('amount_bdt').eq('id', id).single()
      expect(n(p!.amount_bdt)).toBe(1000)
    })

    it("an owner of one agency can't edit another's settled payment by naming that agency", async () => {
      const id = await mkPayment('other', otherOrg, 1000, 'REJECTED')
      expect((await edit(id, owner, { amount: 1100, reason: 'x' }, otherOrg)).error?.message).toMatch(/^OWNER_ONLY:/)
    })

    it('the browser roles cannot call it', async () => {
      const anon = createClient(creds!.url, creds!.anonKey, { auth: { persistSession: false } })
      const { error } = await anon.rpc('edit_payment', {
        p_payment_id: '00000000-0000-0000-0000-000000000000', p_organization_id: org, p_actor: owner,
        p_amount_bdt: 1, p_usd_rate: null, p_payment_method: null, p_transaction_reference: null,
        p_admin_note: null, p_reason: 'x',
      })
      expect(error?.message).toMatch(/permission denied/)
    })
  })
})
