import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadLiveTestEnv } from '@/test/live-env'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Write-time tenant integrity (000078), against staging.
 *
 * The owner's report (2026-12-25): a client of one agency filed a limit
 * request that showed up in ANOTHER agency's portal. Reads were scoped; the
 * gap was on writes — a row could be saved with an agency that isn't its
 * client's (the app took the agency from the login's profile, and 17 tables
 * defaulted organization_id to org zero, xRush Agency). The database now
 * refuses that outright, whoever writes:
 *  - a client-scoped row tagged with another agency than its client's;
 *  - a client login linked to a client in another agency than the login's;
 *  - a login moved to another agency while it still belongs to a client;
 *  - an agency row with no agency at all (the org-zero defaults are gone).
 * Plus the one RLS gap the audit found: user_permissions wasn't agency-scoped.
 */
const creds = loadLiveTestEnv()
const noSession = { auth: { persistSession: false, autoRefreshToken: false } }
const RUN = `ti${Date.now().toString(36)}`
const PASSWORD = 'Tenant-Int-Pass-123!'

describe.skipIf(!creds)('tenant integrity on write (000078)', () => {
  let admin: SupabaseClient
  const orgIds: string[] = []
  const userIds: string[] = []
  let orgA = ''
  let orgB = ''
  let clientA = ''
  let clientB = ''
  let accountA = ''
  let assignmentA = ''
  let clientLoginA = ''
  let adminA = ''
  let adminAEmail = ''
  let adminB = ''

  async function must<T>(p: PromiseLike<{ data: T; error: { message: string } | null }>, what: string) {
    const { data, error } = await p
    if (error || data == null) throw new Error(`${what}: ${error?.message ?? 'no data'}`)
    return data as NonNullable<T>
  }

  async function user(tag: string, org: string, role?: string) {
    const email = `ti-${tag}-${RUN}@example.test`
    const { data, error } = await admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
    if (error || !data.user) throw new Error(`createUser: ${error?.message}`)
    userIds.push(data.user.id)
    const patch: Record<string, unknown> = { organization_id: org }
    if (role) {
      const r = await must(admin.from('roles').select('id').eq('key', role).single(), 'role')
      patch.role_id = (r as { id: string }).id
    }
    await must(admin.from('user_profiles').update(patch).eq('user_id', data.user.id).select('user_id'), 'profile')
    return { id: data.user.id, email }
  }

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.serviceKey, noSession)
    const orgs = await must(
      admin
        .from('organizations')
        .insert([
          { name: `ZZ TI A ${RUN}`, subscription_status: 'active' },
          { name: `ZZ TI B ${RUN}`, subscription_status: 'active' },
        ])
        .select('id, name'),
      'orgs',
    )
    orgA = orgs.find((o) => o.name.includes(' A '))!.id
    orgB = orgs.find((o) => o.name.includes(' B '))!.id
    orgIds.push(orgA, orgB)
    const clients = await must(
      admin
        .from('clients')
        .insert([
          { name: `ZZ TI Client A ${RUN}`, organization_id: orgA, segment: 'postpaid', usd_rate: 120 },
          { name: `ZZ TI Client B ${RUN}`, organization_id: orgB, segment: 'postpaid', usd_rate: 120 },
        ])
        .select('id, organization_id'),
      'clients',
    )
    clientA = clients.find((c) => c.organization_id === orgA)!.id
    clientB = clients.find((c) => c.organization_id === orgB)!.id
    accountA = (await must(
      admin
        .from('ad_accounts')
        .insert({ name: `ZZ TI Acc A ${RUN}`, platform: 'META', is_platform: false, organization_id: orgA, usd_rate: 0, current_limit_usd: 0 })
        .select('id')
        .single(),
      'account',
    )).id
    assignmentA = (await must(
      admin
        .from('ad_account_assignments')
        .insert({ ad_account_id: accountA, client_id: clientA, organization_id: orgA, opening_limit_usd: 0 })
        .select('id')
        .single(),
      'assignment',
    )).id
    const login = await user('client-a', orgA)
    clientLoginA = login.id
    await must(
      admin.from('client_memberships').insert({ user_id: clientLoginA, client_id: clientA, organization_id: orgA }).select('id'),
      'membership',
    )
    const a = await user('admin-a', orgA, 'ADMIN')
    adminA = a.id
    adminAEmail = a.email
    adminB = (await user('admin-b', orgB, 'ADMIN')).id
    // A per-user permission row for B's admin — A's admin must not see it.
    const perm = await must(admin.from('permissions').select('id').limit(1).single(), 'permission')
    await must(
      admin.from('user_permissions').insert({ user_id: adminB, permission_id: (perm as { id: string }).id }).select('user_id'),
      'user permission',
    )
  }, 90_000)

  afterAll(async () => {
    if (!admin) return
    await admin.from('user_permissions').delete().in('user_id', userIds)
    for (const t of ['limit_requests', 'payments', 'payment_requests', 'ledger_entries', 'adjustments', 'notifications', 'audit_logs', 'client_memberships', 'ad_account_assignments', 'ad_accounts', 'clients']) {
      await admin.from(t).delete().in('organization_id', orgIds)
    }
    // A row that slipped into org zero on the OLD schema (the bug) — clean it.
    await admin.from('payments').delete().in('client_id', [clientA, clientB])
    await admin.from('user_profiles').delete().in('user_id', userIds)
    for (const id of userIds) await admin.auth.admin.deleteUser(id)
    await admin.from('organizations').delete().in('id', orgIds)
  }, 60_000)

  const wrongAgency = (error: { message: string } | null) =>
    expect(error?.message ?? '(no error — the row was saved)').toMatch(/WRONG_AGENCY/)

  it('refuses a limit request for agency A’s client filed under agency B', async () => {
    const { error } = await admin.from('limit_requests').insert({
      client_id: clientA,
      organization_id: orgB,
      ad_account_id: accountA,
      assignment_id: assignmentA,
      opening_balance_usd: 0,
      requested_amount_usd: 10,
      default_usd_rate: 120,
      expected_new_limit_usd: 10,
      segment: 'postpaid',
      total_cost_bdt: 1200,
    })
    wrongAgency(error)
  })

  it('refuses money rows (payment, payment request, ledger, adjustment) under the wrong agency', async () => {
    const rows: Array<[string, Record<string, unknown>]> = [
      ['payments', { amount_bdt: 100 }],
      ['payment_requests', { requested_amount_bdt: 100 }],
      ['ledger_entries', { type: 'ADJUSTMENT_DEBIT', debit_bdt: 100, debit_usd: 1, credit_usd: 0 }],
      ['adjustments', { type: 'ADD_DUE', amount_bdt: 100, reason: 'tenant test' }],
    ]
    for (const [table, row] of rows) {
      const { error } = await admin.from(table).insert({ ...row, client_id: clientA, organization_id: orgB })
      expect(error?.message ?? `${table}: saved`, table).toMatch(/WRONG_AGENCY/)
    }
  })

  it('refuses a client-scoped notification tagged with another agency', async () => {
    const { error } = await admin
      .from('notifications')
      .insert({ user_id: clientLoginA, type: 'TEST', title: 'x', client_id: clientA, organization_id: orgB })
    wrongAgency(error)
  })

  it('no longer files a row with no agency under xRush Agency (org-zero defaults dropped)', async () => {
    // Old schema: organization_id defaulted to org zero, so this payment for
    // agency B's client silently landed in xRush Agency's books.
    const { data, error } = await admin
      .from('payments')
      .insert({ client_id: clientB, amount_bdt: 100 })
      .select('organization_id')
      .maybeSingle()
    // Either the trigger fills in the client's own agency…
    if (!error) expect((data as { organization_id: string }).organization_id).toBe(orgB)
    // …but it is never org zero.
    expect((data as { organization_id?: string } | null)?.organization_id).not.toBe('00000000-0000-0000-0000-000000000001')
  })

  it('refuses linking agency A’s login to agency B’s client', async () => {
    const { error } = await admin
      .from('client_memberships')
      .insert({ user_id: clientLoginA, client_id: clientB, organization_id: orgB })
    wrongAgency(error)
  })

  it('refuses moving a client login to another agency while it belongs to a client', async () => {
    const { error } = await admin.from('user_profiles').update({ organization_id: orgB }).eq('user_id', clientLoginA)
    wrongAgency(error)
    const { data } = await admin.from('user_profiles').select('organization_id').eq('user_id', clientLoginA).single()
    expect((data as { organization_id: string }).organization_id).toBe(orgA)
  })

  it('still accepts a correctly tagged row', async () => {
    const { error } = await admin
      .from('payments')
      .insert({ client_id: clientA, organization_id: orgA, amount_bdt: 100 })
    expect(error).toBeNull()
  })

  it('RLS: agency A’s admin cannot read agency B’s user_permissions', async () => {
    const asA = createClient(creds!.url, creds!.anonKey, noSession)
    const { error: signInErr } = await asA.auth.signInWithPassword({ email: adminAEmail, password: PASSWORD })
    expect(signInErr).toBeNull()
    const { data, error } = await asA.from('user_permissions').select('user_id')
    expect(error).toBeNull()
    const users = ((data ?? []) as Array<{ user_id: string }>).map((r) => r.user_id)
    expect(users, 'agency B’s permission rows leaked to agency A').not.toContain(adminB)
    void adminA
  })
})
