import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import {
  requireAdmin,
  requireClientPermission,
} from '@/server/auth/guards.server'
import { CLIENT_PERMISSIONS } from '@/lib/permissions/client-permissions'
import { clientDollarFinancials } from '@/server/clients/dollar-dues.service'
import { withRunningBalance } from '@/lib/ledger/running-balance'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import type {
  ClientFinancials,
  LedgerEntry,
  LedgerEntryWithBalance,
  LedgerEntryWithClient,
} from '@/types/domain'

const LEDGER_COLUMNS =
  'id, transaction_number, client_id, type, reference_type, reference_id, usd_amount, usd_rate, bdt_amount, debit_bdt, credit_bdt, debit_usd, credit_usd, description, created_at'

/** Every ledger row of one client, newest first — paged, because a read stops
 * at 1,000 rows without an error and a running balance must see them all.
 * `organizationId` narrows to the caller's agency when given. */
async function clientLedgerRows(clientId: string, organizationId?: string): Promise<Array<LedgerEntry>> {
  const admin = getSupabaseAdminClient()
  const PAGE = 1000
  const rows: Array<LedgerEntry> = []
  for (let at = 0; ; at += PAGE) {
    let q = admin.from('ledger_entries').select(LEDGER_COLUMNS).eq('client_id', clientId)
    if (organizationId) q = q.eq('organization_id', organizationId)
    const { data, error } = await q
      .order('created_at', { ascending: false })
      .order('transaction_number', { ascending: false })
      .range(at, at + PAGE - 1)
    if (error) throw new Error(error.message)
    rows.push(...((data ?? []) as unknown as Array<LedgerEntry>))
    if ((data ?? []).length < PAGE) return rows
  }
}

// ===========================================================================
// Admin
// ===========================================================================

/** Never trust that a client_id passed into an admin fn belongs to the
 * caller's own organization — client_financials() and similar per-client
 * RPCs/queries take the id as given with no org check of their own. */
async function assertClientInOrg(clientId: string, organizationId: string): Promise<void> {
  const admin = getSupabaseAdminClient()
  const { data } = await admin
    .from('clients')
    .select('id')
    .eq('id', clientId)
    .eq('organization_id', organizationId)
    .maybeSingle()
  if (!data) throw new Error('Client not found')
}

export const clientFinancialsFn = createServerFn({ method: 'GET' })
  .validator(z.object({ client_id: z.uuid() }))
  .handler(async ({ data }): Promise<ClientFinancials> => {
    const actor = await requireAdmin(PERMISSIONS.CLIENTS_VIEW)
    await assertClientInOrg(data.client_id, actor.organizationId)
    return clientDollarFinancials(getSupabaseAdminClient(), data.client_id)
  })

export const listClientLedgerFn = createServerFn({ method: 'GET' })
  .validator(z.object({ client_id: z.uuid() }))
  .handler(async ({ data }): Promise<Array<LedgerEntryWithBalance>> => {
    const actor = await requireAdmin(PERMISSIONS.LEDGER_VIEW)
    return withRunningBalance(await clientLedgerRows(data.client_id, actor.organizationId))
  })

export const listLedgerFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<LedgerEntryWithClient>> => {
    const actor = await requireAdmin(PERMISSIONS.LEDGER_VIEW)
    const admin = getSupabaseAdminClient()
    const { data, error } = await admin
      .from('ledger_entries')
      .select(`${LEDGER_COLUMNS}, client:clients(id, client_code, name)`)
      .eq('organization_id', actor.organizationId)
      .order('created_at', { ascending: false })
      .limit(200)
    if (error) throw new Error(error.message)
    return data as unknown as Array<LedgerEntryWithClient>
  },
)

// ===========================================================================
// Client (statement — spec §66 statement, §35 due)
// ===========================================================================

export interface MyStatement {
  financials: ClientFinancials
  entries: Array<LedgerEntryWithBalance>
}

export const getMyStatementFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<MyStatement> => {
    const { membership } = await requireClientPermission(CLIENT_PERMISSIONS.BILLING_VIEW)
    const [rows, financials] = await Promise.all([
      clientLedgerRows(membership.clientId),
      clientDollarFinancials(getSupabaseAdminClient(), membership.clientId),
    ])
    return { financials, entries: withRunningBalance(rows) }
  },
)
