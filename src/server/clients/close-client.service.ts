import type { SupabaseClient } from '@supabase/supabase-js'
import { dec } from '@/lib/money/money'
import { UserError } from '@/lib/errors/user-error'
import { releasePreview } from '@/server/ad-accounts/release.service'
import {
  consumptionBuckets,
  consumptionClientOf,
  consumptionClients,
  consumptionLive,
} from '@/server/finance/consumption.service'

/**
 * Close client and Pay back (owner, 2026-12-22; migration 000074). Shared by
 * client-close.fns.ts. Figures are in dollars — the client ledger is in
 * dollars since 000072. The CALLER authorizes; these scope every read to the
 * caller's organization.
 */

export interface ClientDollarBalance {
  client: { id: string; code: string; name: string; usdRate: string; status: string }
  /** Dollar due (client_financials_usd); below zero = the client holds a
   * credit. On consumption billing: spend not yet paid (≥ 0). */
  dueUsd: string
  /** What the agency owes the client (≥ 0). On consumption billing: the
   * advance (paid ahead of spend), which can be due at the same time. */
  creditUsd: string
  /** Ledger rows without dollars (none after the 000072 cutover). */
  unconvertedRows: number
}

export async function clientDollarBalance(
  admin: SupabaseClient,
  clientId: string,
  organizationId: string,
): Promise<ClientDollarBalance> {
  const { data: client, error } = await admin
    .from('clients')
    .select('id, client_code, name, usd_rate, status')
    .eq('id', clientId)
    .eq('organization_id', organizationId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!client) throw new UserError('Client not found')

  const c0 = client as { id: string; client_code: string; name: string; usd_rate: string | number; status: string }
  // Consumption billing (000077): what's owed is spend not yet paid, and what
  // can be paid back is the advance — never unused ad credit.
  if (await consumptionLive(admin, organizationId)) {
    const cons = consumptionClientOf(await consumptionClients(admin, organizationId, clientId), clientId)
    return {
      client: { id: c0.id, code: c0.client_code, name: c0.name, usdRate: String(c0.usd_rate), status: c0.status },
      dueUsd: cons.due_usd,
      creditUsd: cons.advance_usd,
      unconvertedRows: 0,
    }
  }

  const { data: fin, error: finError } = await admin.rpc('client_financials_usd', {
    p_client_id: clientId,
  })
  if (finError) throw new Error(finError.message)
  const row = (Array.isArray(fin) ? fin[0] : fin) as
    | { current_due_usd: string | number; unconverted_rows: string | number }
    | undefined
  const due = dec(String(row?.current_due_usd ?? 0))

  const c = client as { id: string; client_code: string; name: string; usd_rate: string | number; status: string }
  return {
    client: { id: c.id, code: c.client_code, name: c.name, usdRate: String(c.usd_rate), status: c.status },
    dueUsd: due.toFixed(2),
    creditUsd: due.lt(0) ? due.neg().toFixed(2) : '0.00',
    unconvertedRows: Number(row?.unconverted_rows ?? 0),
  }
}

export interface CloseClientAccount {
  id: string
  code: string
  name: string
  isPlatform: boolean
  limitUsd: string
  /** Live from Meta, or null when it couldn't be read. */
  spentUsd: string | null
  capUsd: string | null
  unusedUsd: string | null
  overUsd: string | null
  /** BDT per USD for this account's credit/charge: its own rate, else the client's. */
  usdRate: string
  /** Why this account stops the close, if it does. */
  problem: string | null
}

export interface CloseClientPreview extends ClientDollarBalance {
  accounts: Array<CloseClientAccount>
  /** Reasons the close can't go ahead right now (the server refuses them too). */
  blockers: Array<string>
  /** Consumption billing (000077): nothing is settled per account — spend is
   * already billed and unused credit was never charged. `spentUsd` is the
   * credit consumed; unused/over are zero. */
  consumptionLive: boolean
}

export async function closeClientPreview(
  admin: SupabaseClient,
  clientId: string,
  organizationId: string,
): Promise<CloseClientPreview> {
  const balance = await clientDollarBalance(admin, clientId, organizationId)

  const { data: assignments, error } = await admin
    .from('ad_account_assignments')
    .select('ad_account_id, account:ad_accounts(id, account_code, name)')
    .eq('client_id', clientId)
    .eq('status', 'ACTIVE')
  if (error) throw new Error(error.message)
  const rows = (assignments ?? []) as unknown as Array<{
    ad_account_id: string
    account: { id: string; account_code: string; name: string } | null
  }>

  const live = await consumptionLive(admin, organizationId)
  const buckets = live
    ? new Map(
        (await consumptionBuckets(admin, organizationId, clientId))
          .filter((b) => b.ad_account_id)
          .map((b) => [b.ad_account_id as string, b]),
      )
    : null

  // Every account read live from Meta at once: it's money, a snapshot won't do.
  // Not on consumption billing — there's nothing to settle per account.
  const accounts = await Promise.all(
    rows.map(async (r): Promise<CloseClientAccount> => {
      if (buckets) {
        const b = buckets.get(r.ad_account_id)
        return {
          id: r.ad_account_id,
          code: r.account?.account_code ?? '',
          name: r.account?.name ?? '',
          isPlatform: false,
          limitUsd: b?.assigned_usd ?? '0.00',
          spentUsd: b?.consumed_usd ?? '0.00',
          capUsd: null,
          unusedUsd: '0.00',
          overUsd: '0.00',
          usdRate: b?.usd_rate ?? balance.client.usdRate,
          problem: null,
        }
      }
      const p = await releasePreview(admin, r.ad_account_id)
      const unused = p.unusedUsd
      const over = p.overLimitUsd
      let problem: string | null = null
      if (!p.meta.ok || unused == null || over == null) {
        problem = p.refundBlocked ?? "Couldn't read this account from Meta"
      } else if (dec(unused).gt(0) && p.refundBlocked) {
        problem = p.refundBlocked
      } else if (dec(over).gt(0) && dec(p.usdRate).lte(0)) {
        problem = 'Set a USD rate for this client first'
      }
      return {
        id: r.ad_account_id,
        code: r.account?.account_code ?? '',
        name: r.account?.name ?? '',
        isPlatform: p.isPlatform,
        limitUsd: p.limitUsd,
        spentUsd: p.meta.ok ? (p.meta.amountSpent ?? null) : null,
        capUsd: p.meta.ok ? (p.meta.spendCap ?? null) : null,
        unusedUsd: unused,
        overUsd: over,
        usdRate: p.usdRate,
        problem,
      }
    }),
  )
  accounts.sort((a, b) => a.code.localeCompare(b.code))

  const [{ count: pendingRequests }, { count: pendingPayments }] = await Promise.all([
    admin
      .from('limit_requests')
      .select('id', { count: 'exact', head: true })
      .eq('client_id', clientId)
      .in('status', ['PENDING', 'PENDING_PLATFORM_REVIEW']),
    admin
      .from('payments')
      .select('id', { count: 'exact', head: true })
      .eq('client_id', clientId)
      .eq('status', 'PENDING'),
  ])

  const blockers: Array<string> = []
  if (balance.unconvertedRows > 0) blockers.push("This client's ledger isn't fully in dollars yet")
  if ((pendingRequests ?? 0) > 0) blockers.push(`Approve or reject ${balance.client.name}'s pending limit requests first`)
  if ((pendingPayments ?? 0) > 0) blockers.push(`Approve or reject ${balance.client.name}'s pending payment first`)
  for (const a of accounts) {
    if (a.problem) blockers.push(`${a.code}: ${a.problem}`)
  }

  return { ...balance, accounts, blockers, consumptionLive: live }
}
