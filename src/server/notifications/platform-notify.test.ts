import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadLiveTestEnv } from '@/test/live-env'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Platform-owner notifications are filed under the agency the event is about
 * — or under no agency for a platform-level event — never under the platform
 * account's own profile org (org zero, xRush Agency). The audit (2026-12-25)
 * found 229 of them tagged xRush, including Arrow's limit requests.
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

const { notifyPlatformAdmins } = await import('./notification.service')

const creds = loadLiveTestEnv()
const RUN = `pn${Date.now().toString(36)}`
const TYPE = `TEST_PLATFORM_NOTIFY_${RUN}`

describe.skipIf(!creds)('notifyPlatformAdmins tagging', () => {
  let admin: SupabaseClient
  let org = ''
  let platformUser = ''

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
    const { data: o, error } = await admin
      .from('organizations')
      .insert({ name: `ZZ PN ${RUN}`, subscription_status: 'active' })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    org = (o as { id: string }).id
    const { data: u, error: uErr } = await admin.auth.admin.createUser({
      email: `pn-${RUN}@example.test`,
      password: 'Pn-Pass-123456!',
      email_confirm: true,
    })
    if (uErr) throw new Error(uErr.message)
    platformUser = u.user.id
    // As in production: role CLIENT, profile in org zero, platform flag on.
    await admin.from('user_profiles').update({ is_platform_admin: true }).eq('user_id', platformUser)
  }, 60_000)

  afterAll(async () => {
    if (!admin) return
    await admin.from('notifications').delete().like('type', `TEST_PLATFORM_NOTIFY_${RUN}%`)
    await admin.from('user_profiles').delete().eq('user_id', platformUser)
    await admin.auth.admin.deleteUser(platformUser)
    await admin.from('organizations').delete().eq('id', org)
  }, 60_000)

  it('an event about an agency is filed under that agency', async () => {
    await notifyPlatformAdmins({ type: `${TYPE}_A`, title: 'about an agency', organizationId: org })
    const { data } = await admin.from('notifications').select('organization_id').eq('type', `${TYPE}_A`).eq('user_id', platformUser)
    expect((data ?? []).map((r: { organization_id: string | null }) => r.organization_id)).toEqual([org])
  })

  it('a platform-level event is filed under no agency — not org zero', async () => {
    await notifyPlatformAdmins({ type: `${TYPE}_P`, title: 'platform-level' })
    const { data } = await admin.from('notifications').select('organization_id').eq('type', `${TYPE}_P`).eq('user_id', platformUser)
    expect((data ?? []).map((r: { organization_id: string | null }) => r.organization_id)).toEqual([null])
  })
})
