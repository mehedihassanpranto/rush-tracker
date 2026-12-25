import type { SupabaseClient } from '@supabase/supabase-js'
import { dec } from '@/lib/money/money'
import { usableRate } from '@/lib/money/currency'
import type { ClientDollarDue, ClientFinancials } from '@/types/domain'

/**
 * Client dues in DOLLARS (000072 / 000075; docs/USD_SWITCH.md). Every screen
 * that shows what a client owes reads it here, and shows taka only as
 * dollars × the client's rate (usdToBdt). Server-only — call inside handlers,
 * after the guard and the organization check.
 */

const usd = (v: unknown) => dec(String(v ?? 0)).toFixed(2)

/** One client's dollar figures. The caller has already checked the client
 * belongs to its organization. */
export async function clientDollarFinancials(
  admin: SupabaseClient,
  clientId: string,
): Promise<ClientFinancials> {
  const [approved, dollars, client] = await Promise.all([
    // total_approved_usd: top-ups less reversed top-ups (000046).
    admin.rpc('client_financials', { p_client_id: clientId }),
    admin.rpc('client_financials_usd', { p_client_id: clientId }),
    admin.from('clients').select('usd_rate').eq('id', clientId).maybeSingle(),
  ])
  if (approved.error) throw new Error(approved.error.message)
  if (dollars.error) throw new Error(dollars.error.message)
  if (client.error) throw new Error(client.error.message)
  const a = (approved.data as Array<{ total_approved_usd: unknown }> | null)?.[0]
  const d = (dollars.data as Array<{ total_debit_usd: unknown; total_credit_usd: unknown; current_due_usd: unknown }> | null)?.[0]
  return {
    total_approved_usd: usd(a?.total_approved_usd),
    total_billed_usd: usd(d?.total_debit_usd),
    total_paid_usd: usd(d?.total_credit_usd),
    current_due_usd: usd(d?.current_due_usd),
    usd_rate: usableRate((client.data as { usd_rate: unknown } | null)?.usd_rate as string | null),
  }
}

/** Every client of one organization with its dollar billed / paid / due and
 * rate (client_dues_usd, scoped by the organization in SQL). */
export async function organizationDollarDues(
  admin: SupabaseClient,
  organizationId: string,
): Promise<Array<ClientDollarDue>> {
  const { data, error } = await admin.rpc('client_dues_usd', { p_organization_id: organizationId })
  if (error) throw new Error(error.message)
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    client_id: r.client_id as string,
    client_code: r.client_code as string,
    name: r.name as string,
    status: r.status as ClientDollarDue['status'],
    usd_rate: usableRate(r.usd_rate as string | null),
    total_billed_usd: usd(r.total_billed_usd),
    total_paid_usd: usd(r.total_paid_usd),
    current_due_usd: usd(r.current_due_usd),
  }))
}

/** Just the dollar due of one client (client_financials_usd). */
export async function clientDollarDue(admin: SupabaseClient, clientId: string): Promise<string> {
  const { data, error } = await admin.rpc('client_financials_usd', { p_client_id: clientId })
  if (error) throw new Error(error.message)
  return usd((data as Array<{ current_due_usd: unknown }> | null)?.[0]?.current_due_usd)
}
