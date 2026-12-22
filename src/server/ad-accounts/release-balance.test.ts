import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadLiveTestEnv } from '@/test/live-env'

/**
 * Release with balance (migration 000071) against staging: crediting the
 * unused balance back is one locked step — the REDUCE_DUE adjustment, the
 * lower limit and the release all happen or none do — and the guards hold
 * (another agency can't release it, no refund past the limit or with a
 * pending credit move). Own throwaway org; skips without credentials.
 */
const creds = loadLiveTestEnv()
const SUFFIX = `reltest-${Date.now()}`

describe.skipIf(!creds)('release with balance — database rules', () => {
  let admin: SupabaseClient
  let org = ''
  let otherOrg = ''
  let client = ''
  const acc: Record<'refund' | 'keep' | 'guard' | 'pool' | 'poolPeer', string> = {
    refund: '', keep: '', guard: '', pool: '', poolPeer: '',
  }

  const release = (
    account: string,
    action: string,
    opts: { refund?: number | null; rate?: number | null; unused?: number | null; organization?: string } = {},
  ) =>
    admin.rpc('release_ad_account_with_balance', {
      p_account_id: account,
      p_actor: null,
      p_organization_id: opts.organization ?? org,
      p_notes: 'test',
      p_balance_action: action,
      p_unused_usd: opts.unused ?? null,
      p_refund_usd: opts.refund ?? null,
      p_usd_rate: opts.rate ?? null,
    })
  const accountRow = async (id: string) => {
    const { data } = await admin.from('ad_accounts').select('current_limit_usd, status').eq('id', id).single()
    return data as { current_limit_usd: number; status: string }
  }
  const assignmentStatus = async (id: string) => {
    const { data } = await admin
      .from('ad_account_assignments')
      .select('status, closing_limit_usd')
      .eq('ad_account_id', id)
      .single()
    return data as { status: string; closing_limit_usd: number | null }
  }
  const ledgerCredits = async () => {
    const { data } = await admin
      .from('ledger_entries')
      .select('type, credit_bdt')
      .eq('client_id', client)
    return (data ?? []) as Array<{ type: string; credit_bdt: number }>
  }

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.key, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { data: o, error: oErr } = await admin
      .from('organizations')
      .insert([
        { name: `ZZ REL ${SUFFIX}`, subscription_status: 'active' },
        { name: `ZZ REL Other ${SUFFIX}`, subscription_status: 'active' },
      ])
      .select('id, name')
    if (oErr) throw new Error(oErr.message)
    org = o!.find((r) => !r.name.includes('Other'))!.id
    otherOrg = o!.find((r) => r.name.includes('Other'))!.id

    const { data: c, error: cErr } = await admin
      .from('clients')
      .insert({ name: `ZZ REL Client ${SUFFIX}`, organization_id: org, segment: 'postpaid' })
      .select('id')
      .single()
    if (cErr) throw new Error(cErr.message)
    client = c.id

    const mk = (name: string, lim: number, pool = false) => ({
      name: `ZZ REL ${name} ${SUFFIX}`,
      platform: 'META',
      current_limit_usd: lim,
      usd_rate: 0,
      status: 'ACTIVE',
      is_platform: pool,
      organization_id: pool ? null : org,
    })
    const { data: a, error: aErr } = await admin
      .from('ad_accounts')
      .insert([mk('Refund', 500), mk('Keep', 200), mk('Guard', 100), mk('Pool', 300, true), mk('PoolPeer', 50)])
      .select('id, name')
    if (aErr) throw new Error(aErr.message)
    const find = (n: string) => a!.find((r) => r.name.startsWith(`ZZ REL ${n} `))!.id
    acc.refund = find('Refund')
    acc.keep = find('Keep')
    acc.guard = find('Guard')
    acc.pool = find('Pool')
    acc.poolPeer = find('PoolPeer')

    const g = await admin.from('platform_account_grants').insert({ ad_account_id: acc.pool, organization_id: org })
    if (g.error) throw new Error(g.error.message)
    const s = await admin.from('ad_account_assignments').insert(
      Object.values(acc).map((id) => ({
        ad_account_id: id, client_id: client, opening_limit_usd: 0, organization_id: org,
      })),
    )
    if (s.error) throw new Error(s.error.message)
  }, 60_000)

  afterAll(async () => {
    if (!admin) return
    const ids = Object.values(acc).filter(Boolean)
    await admin.from('adjustments').delete().eq('client_id', client)
    await admin.from('ledger_entries').delete().eq('client_id', client)
    await admin.from('credit_transfers').delete().eq('organization_id', org)
    await admin.from('audit_logs').delete().in('organization_id', [org, otherOrg])
    await admin.from('ad_account_assignments').delete().in('ad_account_id', ids)
    await admin.from('platform_account_grants').delete().eq('ad_account_id', acc.pool)
    await admin.from('ad_accounts').delete().in('id', ids)
    await admin.from('clients').delete().eq('organization_id', org)
    await admin.from('organizations').delete().in('id', [org, otherOrg])
  }, 60_000)

  it('another agency cannot release the account', async () => {
    const { error } = await release(acc.guard, 'KEEP', { organization: otherOrg })
    expect(error?.message).toMatch(/^NOT_FOUND:/)
    expect((await assignmentStatus(acc.guard)).status).toBe('ACTIVE')
  })

  it('refuses an unknown balance action', async () => {
    const { error } = await release(acc.guard, 'SPLIT')
    expect(error?.message).toMatch(/^INVALID_ACTION:/)
  })

  it('refuses a refund past the limit, or without a rate, and changes nothing', async () => {
    const tooMuch = await release(acc.guard, 'REFUND', { refund: 100.01, rate: 130 })
    expect(tooMuch.error?.message).toMatch(/^INVALID_AMOUNT:/)
    const noRate = await release(acc.guard, 'REFUND', { refund: 10, rate: 0 })
    expect(noRate.error?.message).toMatch(/^NO_RATE:/)
    expect(await accountRow(acc.guard)).toEqual({ current_limit_usd: 100, status: 'ACTIVE' })
    expect((await assignmentStatus(acc.guard)).status).toBe('ACTIVE')
    expect(await ledgerCredits()).toEqual([])
  })

  it('REFUND credits the client, lowers the limit and releases, in one step', async () => {
    const { data, error } = await release(acc.refund, 'REFUND', { refund: 120.5, rate: 130, unused: 120.5 })
    expect(error).toBeNull()
    const r = data as { refund_bdt: number; limit_after: number; adjustment_id: string }
    expect(Number(r.refund_bdt)).toBe(15665)
    expect(Number(r.limit_after)).toBe(379.5)

    expect(await accountRow(acc.refund)).toEqual({ current_limit_usd: 379.5, status: 'AVAILABLE' })
    expect(await assignmentStatus(acc.refund)).toEqual({ status: 'RELEASED', closing_limit_usd: 379.5 })
    expect(await ledgerCredits()).toEqual([{ type: 'ADJUSTMENT_CREDIT', credit_bdt: 15665 }])
    // 000072: the dollars credited are the unused balance itself, not taka ÷ rate.
    const { data: usd } = await admin
      .from('ledger_entries')
      .select('credit_usd')
      .eq('client_id', client)
      .eq('type', 'ADJUSTMENT_CREDIT')
      .single()
    expect(usd).toEqual({ credit_usd: 120.5 })

    const { data: adj } = await admin
      .from('adjustments')
      .select('type, amount_bdt, reason')
      .eq('id', r.adjustment_id)
      .single()
    expect(adj).toMatchObject({ type: 'REDUCE_DUE', amount_bdt: 15665 })
    expect((adj as { reason: string }).reason).toContain('returned when the account was released')

    const { data: audit } = await admin
      .from('audit_logs')
      .select('metadata')
      .eq('entity_id', acc.refund)
      .eq('action', 'ACCOUNT_RELEASED')
      .single()
    expect((audit as { metadata: Record<string, unknown> }).metadata).toMatchObject({
      balance_action: 'REFUND',
      refund_bdt: 15665,
      adjustment_id: r.adjustment_id,
    })
  })

  it('KEEP releases without touching the limit or the ledger, recording the balance', async () => {
    const before = (await ledgerCredits()).length
    const { error } = await release(acc.keep, 'KEEP', { unused: 42.25 })
    expect(error).toBeNull()
    expect(await accountRow(acc.keep)).toEqual({ current_limit_usd: 200, status: 'AVAILABLE' })
    expect(await assignmentStatus(acc.keep)).toEqual({ status: 'RELEASED', closing_limit_usd: 200 })
    expect((await ledgerCredits()).length).toBe(before)

    const { data: audit } = await admin
      .from('audit_logs')
      .select('metadata')
      .eq('entity_id', acc.keep)
      .eq('action', 'ACCOUNT_RELEASED')
      .single()
    expect((audit as { metadata: Record<string, unknown> }).metadata).toMatchObject({
      balance_action: 'KEEP',
      unused_usd: 42.25,
      refund_usd: null,
    })
  })

  it('refuses a refund while a credit move on the account awaits the platform', async () => {
    // Pool account → a move waits for the platform (000058).
    const { error: tErr } = await admin.rpc('create_credit_transfer', {
      p_organization_id: org,
      p_source: acc.pool,
      p_destination: acc.poolPeer,
      p_amount: 10,
      p_note: 'test',
      p_actor: null,
      p_execute: false,
    })
    expect(tErr).toBeNull()
    const { error } = await release(acc.pool, 'REFUND', { refund: 20, rate: 130 })
    expect(error?.message).toMatch(/^PENDING_TRANSFER:/)
    expect(await accountRow(acc.pool)).toEqual({ current_limit_usd: 300, status: 'ACTIVE' })

    await admin.from('credit_transfers').delete().eq('organization_id', org)
  })

  it('a granted pool account can be released with a refund by the agency holding it', async () => {
    const { error } = await release(acc.pool, 'REFUND', { refund: 20, rate: 130 })
    expect(error).toBeNull()
    expect(await accountRow(acc.pool)).toEqual({ current_limit_usd: 280, status: 'AVAILABLE' })
  })
})
