import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadLiveTestEnv } from '@/test/live-env'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * The 000079 repair, against staging: rows the platform account filed under
 * its own profile org (org zero = xRush Agency) are re-tagged to the agency
 * they're about, or to no agency — and nothing else moves.
 *
 * A pool account's history is replayed with explicit timestamps:
 *   t1 update (ungranted)  -> no agency
 *   t2 granted to B        -> B
 *   t3 update while B held -> B
 *   t4 revoked from B      -> B
 *   t5 system update       -> no agency (ungranted again)
 *   t6 granted to org zero -> stays (xRush's own)
 *   t7 update, org zero    -> stays
 */
const creds = loadLiveTestEnv()
const noSession = { auth: { persistSession: false, autoRefreshToken: false } }
const RUN = `tr${Date.now().toString(36)}`
const ORG_ZERO = '00000000-0000-0000-0000-000000000001'
const at = (minute: number) => `2020-01-01T00:0${minute}:00Z`

describe.skipIf(!creds)('tenant repair (000079)', () => {
  let admin: SupabaseClient
  let orgB = ''
  let platformUser = ''
  let pool = ''
  let accountRequest = ''
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.serviceKey, noSession)

    const { data: o, error: oErr } = await admin
      .from('organizations')
      .insert({ name: `ZZ TR ${RUN}`, subscription_status: 'active' })
      .select('id')
      .single()
    if (oErr) throw new Error(oErr.message)
    orgB = o.id

    // As in production: role CLIENT, profile in org zero, platform flag on.
    const { data: u, error: uErr } = await admin.auth.admin.createUser({
      email: `tr-${RUN}@example.test`,
      password: 'Tenant-Repair-123!',
      email_confirm: true,
    })
    if (uErr) throw new Error(uErr.message)
    platformUser = u.user.id
    await admin.from('user_profiles').update({ is_platform_admin: true }).eq('user_id', platformUser)

    const { data: acc, error: accErr } = await admin
      .from('ad_accounts')
      .insert({ name: `ZZ TR Pool ${RUN}`, platform: 'META', is_platform: true, organization_id: null, usd_rate: 0 })
      .select('id')
      .single()
    if (accErr) throw new Error(accErr.message)
    pool = acc.id

    const { data: req, error: reqErr } = await admin
      .from('platform_account_requests')
      .insert({ organization_id: orgB, notes: `tr ${RUN}` })
      .select('id')
      .single()
    if (reqErr) throw new Error(reqErr.message)
    accountRequest = req.id

    const audit = async (key: string, row: Record<string, unknown>) => {
      const { data, error } = await admin
        .from('audit_logs')
        .insert({ organization_id: ORG_ZERO, actor_user_id: platformUser, ...row })
        .select('id')
        .single()
      if (error) throw new Error(`${key}: ${error.message}`)
      ids[key] = data.id
    }
    const onPool = { entity_type: 'AD_ACCOUNT', entity_id: pool }
    await audit('t1', { ...onPool, action: 'AD_ACCOUNT_UPDATED', created_at: at(1) })
    await audit('t2', { ...onPool, action: 'PLATFORM_ACCOUNT_GRANTED', created_at: at(2), new_values: { organization_id: orgB } })
    await audit('t3', { ...onPool, action: 'AD_ACCOUNT_UPDATED', created_at: at(3) })
    await audit('t4', { ...onPool, action: 'PLATFORM_ACCOUNT_REVOKED', created_at: at(4), old_values: { organization_id: orgB } })
    await audit('t5', { ...onPool, action: 'AD_ACCOUNT_UPDATED', created_at: at(5), actor_user_id: null })
    await audit('t6', { ...onPool, action: 'PLATFORM_ACCOUNT_GRANTED', created_at: at(6), new_values: { organization_id: ORG_ZERO } })
    await audit('t7', { ...onPool, action: 'AD_ACCOUNT_UPDATED', created_at: at(7) })
    await audit('mfa', { action: 'MFA_ENABLED', entity_type: 'USER', entity_id: platformUser })
    await audit('orgAdmin', { action: 'ORGANIZATION_ADMIN_CREATED', entity_type: 'ORGANIZATION', entity_id: orgB })
    await audit('viewed', { action: 'PLATFORM_AGENCY_DATA_VIEWED', entity_type: 'ORGANIZATION', entity_id: orgB })
    await audit('settings', { action: 'PLATFORM_INTEGRATION_SETTINGS_UPDATED', entity_type: 'PLATFORM_SETTINGS' })

    const notif = async (key: string, row: Record<string, unknown>) => {
      const { data, error } = await admin
        .from('notifications')
        .insert({ organization_id: ORG_ZERO, user_id: platformUser, title: `tr ${RUN}`, ...row })
        .select('id')
        .single()
      if (error) throw new Error(`${key}: ${error.message}`)
      ids[key] = data.id
    }
    await notif('nRequest', { type: 'AD_ACCOUNT_REQUESTED', entity_type: 'PLATFORM_ACCOUNT_REQUEST', entity_id: accountRequest })
    await notif('nSystem', { type: 'SYSTEM_ERRORS' })
  }, 90_000)

  afterAll(async () => {
    if (!admin) return
    const all = Object.values(ids)
    await admin.from('tenant_repair_log').delete().in('row_id', all)
    await admin.from('notifications').delete().in('id', all)
    await admin.from('audit_logs').delete().in('id', all)
    await admin.from('audit_logs').delete().eq('actor_user_id', platformUser)
    await admin.from('platform_account_requests').delete().eq('id', accountRequest)
    await admin.from('ad_accounts').delete().eq('id', pool)
    await admin.from('user_profiles').delete().eq('user_id', platformUser)
    await admin.auth.admin.deleteUser(platformUser)
    await admin.from('organizations').delete().eq('id', orgB)
  }, 60_000)

  const orgOf = async (table: 'audit_logs' | 'notifications', key: string) => {
    const { data, error } = await admin.from(table).select('organization_id').eq('id', ids[key]).single()
    if (error) throw new Error(error.message)
    return (data as { organization_id: string | null }).organization_id
  }

  it('lists exactly the misfiled rows, each with the agency it belongs to', async () => {
    const { data, error } = await admin.rpc('tenant_repair_audit_candidates').in('row_id', Object.values(ids))
    expect(error).toBeNull()
    const got = new Map(
      (data as Array<{ row_id: string; rule: string; new_organization_id: string | null }>).map((r) => [
        r.row_id,
        { rule: r.rule, to: r.new_organization_id },
      ]),
    )
    expect(got.get(ids.t1)).toEqual({ rule: 'pool_account_holder_then', to: null })
    expect(got.get(ids.t2)).toEqual({ rule: 'grant_to_agency', to: orgB })
    expect(got.get(ids.t3)).toEqual({ rule: 'pool_account_holder_then', to: orgB })
    expect(got.get(ids.t4)).toEqual({ rule: 'revoke_from_agency', to: orgB })
    expect(got.get(ids.t5)).toEqual({ rule: 'pool_account_holder_then', to: null })
    expect(got.get(ids.mfa)).toEqual({ rule: 'platform_account_own', to: null })
    expect(got.get(ids.orgAdmin)).toEqual({ rule: 'organization_event', to: orgB })
    expect(got.get(ids.settings)).toEqual({ rule: 'platform_level', to: null })
    expect(got.get(ids.nRequest)).toEqual({ rule: 'account_request_agency', to: orgB })
    expect(got.get(ids.nSystem)).toEqual({ rule: 'platform_level', to: null })
    // xRush's own rows, and the support-view row written to the viewed agency on purpose
    expect(got.has(ids.t6)).toBe(false)
    expect(got.has(ids.t7)).toBe(false)
    expect(got.has(ids.viewed)).toBe(false)
  })

  it('the dry run changes nothing', async () => {
    const { data, error } = await admin.rpc('tenant_repair_apply')
    expect(error).toBeNull()
    expect((data as Array<unknown>).length).toBeGreaterThan(0)
    expect(await orgOf('audit_logs', 't2')).toBe(ORG_ZERO)
    expect(await orgOf('notifications', 'nRequest')).toBe(ORG_ZERO)
    const { count } = await admin
      .from('tenant_repair_log')
      .select('*', { count: 'exact', head: true })
      .in('row_id', Object.values(ids))
    expect(count).toBe(0)
  })

  it('applying needs an actor', async () => {
    const { error } = await admin.rpc('tenant_repair_apply', { p_dry_run: false })
    expect(error?.message).toMatch(/ACTOR_REQUIRED/)
  })

  it('applying re-tags the rows, logs the old value, and is idempotent', async () => {
    const { error } = await admin.rpc('tenant_repair_apply', { p_dry_run: false, p_actor: platformUser })
    expect(error).toBeNull()

    expect(await orgOf('audit_logs', 't1')).toBeNull()
    expect(await orgOf('audit_logs', 't2')).toBe(orgB)
    expect(await orgOf('audit_logs', 't3')).toBe(orgB)
    expect(await orgOf('audit_logs', 't4')).toBe(orgB)
    expect(await orgOf('audit_logs', 't5')).toBeNull()
    expect(await orgOf('audit_logs', 't6')).toBe(ORG_ZERO)
    expect(await orgOf('audit_logs', 't7')).toBe(ORG_ZERO)
    expect(await orgOf('audit_logs', 'mfa')).toBeNull()
    expect(await orgOf('audit_logs', 'viewed')).toBe(ORG_ZERO)
    expect(await orgOf('notifications', 'nRequest')).toBe(orgB)
    expect(await orgOf('notifications', 'nSystem')).toBeNull()

    const { data: log } = await admin
      .from('tenant_repair_log')
      .select('row_id, old_organization_id, new_organization_id, applied_by')
      .in('row_id', Object.values(ids))
    expect(log).toHaveLength(10)
    for (const row of log ?? []) {
      expect(row.old_organization_id).toBe(ORG_ZERO)
      expect(row.applied_by).toBe(platformUser)
    }

    const { data: again } = await admin.rpc('tenant_repair_audit_candidates').in('row_id', Object.values(ids))
    expect(again).toHaveLength(0)
  })

  it('is service-role only', async () => {
    const anon = createClient(creds!.url, creds!.anonKey, noSession)
    const { error: e1 } = await anon.rpc('tenant_repair_audit_candidates')
    const { error: e2 } = await anon.rpc('tenant_repair_apply')
    expect(e1).not.toBeNull()
    expect(e2).not.toBeNull()
    const { data, error } = await anon.from('tenant_repair_log').select('id').limit(1)
    expect(error !== null || (data ?? []).length === 0).toBe(true)
  })
})
