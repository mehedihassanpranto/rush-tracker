import { createServerFn } from '@tanstack/react-start'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import {
  adAccountScope,
  applyAdAccountScope,
} from '@/server/ad-accounts/scope.server'
import { requireAdmin, requireClientMembership } from '@/server/auth/guards.server'
import { clientDollarFinancials, organizationDollarDues } from '@/server/clients/dollar-dues.service'
import {
  consumptionClientOf,
  consumptionClients,
  consumptionLive,
} from '@/server/finance/consumption.service'
import { bdtAtClientRates, sumUsd } from '@/lib/money/currency'
import { dec } from '@/lib/money/money'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import { CLIENT_PERMISSIONS, clientCan } from '@/lib/permissions/client-permissions'
import type {
  AdAccount,
  LedgerEntry,
  LimitRequestWithRefs,
  Payment,
  PaymentRequest,
  PaymentWithClient,
} from '@/types/domain'

const LR_SELECT =
  '*, client:clients(id, client_code, name), ad_account:ad_accounts(id, account_code, name, is_platform)'
const PAY_SELECT =
  'id, payment_number, client_id, payment_request_id, amount_bdt, usd_rate, amount_usd, payment_method, transaction_reference, status, submitted_at, reviewed_at, admin_note, rejection_reason, created_at, client:clients(id, client_code, name)'

export interface AdminDashboardStats {
  totalClients: number
  activeAccounts: number
  availableAccounts: number
  pendingLimitRequests: number
  pendingPaymentVerifications: number
  /** Σ every client's dollar due (net of credits). */
  totalOutstandingDueUsd: string
  /** Σ each client's dollar due × its own rate (unrounded; round when shown). */
  totalOutstandingDueBdt: string
  /** Clients owing something with no usable rate — left out of the taka. */
  clientsWithoutRate: number
}

/** Live counts derivable from data available so far (spec §65). Period
 *  figures (spent / approved / paid) are dashboard-period.fns.ts. */
export const adminDashboardStatsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<AdminDashboardStats> => {
    const actor = await requireAdmin(PERMISSIONS.DASHBOARD_VIEW)
    const admin = getSupabaseAdminClient()
    const orgId = actor.organizationId
    const accountScope = await adAccountScope(admin, orgId)

    const [clients, active, available, pending, pendingPay, dues] =
      await Promise.all([
        admin
          .from('clients')
          .select('*', { count: 'exact', head: true })
          .eq('organization_id', orgId),
        applyAdAccountScope(
          admin
            .from('ad_accounts')
            .select('*', { count: 'exact', head: true })
            .eq('status', 'ACTIVE'),
          accountScope,
        ),
        applyAdAccountScope(
          admin
            .from('ad_accounts')
            .select('*', { count: 'exact', head: true })
            .eq('status', 'AVAILABLE'),
          accountScope,
        ),
        admin
          .from('limit_requests')
          .select('*', { count: 'exact', head: true })
          .eq('status', 'PENDING')
          .eq('organization_id', orgId),
        admin
          .from('payments')
          .select('*', { count: 'exact', head: true })
          .eq('status', 'PENDING')
          .eq('organization_id', orgId),
        organizationDollarDues(admin, orgId),
      ])

    // Dollars are summed; taka is each client's dollars × its own rate.
    const taka = bdtAtClientRates(dues.map((d) => ({ usd: d.current_due_usd, rate: d.usd_rate })))
    return {
      totalClients: clients.count ?? 0,
      activeAccounts: active.count ?? 0,
      availableAccounts: available.count ?? 0,
      pendingLimitRequests: pending.count ?? 0,
      pendingPaymentVerifications: pendingPay.count ?? 0,
      totalOutstandingDueUsd: sumUsd(dues.map((d) => d.current_due_usd)),
      totalOutstandingDueBdt: taka.bdt,
      clientsWithoutRate: taka.missingRate,
    }
  },
)

export interface ClientDashboardStats {
  activeAccounts: number
  pendingLimitRequests: number
  totalApprovedUsd: string
  /** The money figures, in dollars — null for a Member without billing.view
   * (000069). Taka is shown as dollars × usdRate. */
  totalBilledUsd: string | null
  totalPaidUsd: string | null
  currentDueUsd: string | null
  /** Taka per dollar, or null (no usable rate, or no billing.view). */
  usdRate: string | null
}

export const clientDashboardStatsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<ClientDashboardStats> => {
    const { membership } = await requireClientMembership()
    const seesBilling = clientCan(membership, CLIENT_PERMISSIONS.BILLING_VIEW)
    const admin = getSupabaseAdminClient()

    const [accounts, pending, fin] = await Promise.all([
      admin
        .from('ad_account_assignments')
        .select('*', { count: 'exact', head: true })
        .eq('client_id', membership.clientId)
        .eq('status', 'ACTIVE'),
      admin
        .from('limit_requests')
        .select('*', { count: 'exact', head: true })
        .eq('client_id', membership.clientId)
        .eq('status', 'PENDING'),
      clientDollarFinancials(admin, membership.clientId),
    ])

    return {
      activeAccounts: accounts.count ?? 0,
      pendingLimitRequests: pending.count ?? 0,
      totalApprovedUsd: fin.total_approved_usd,
      totalBilledUsd: seesBilling ? fin.total_billed_usd : null,
      totalPaidUsd: seesBilling ? fin.total_paid_usd : null,
      currentDueUsd: seesBilling ? fin.current_due_usd : null,
      usdRate: seesBilling ? fin.usd_rate : null,
    }
  },
)

// ===========================================================================
// Dashboard sections (spec §65, §66)
// ===========================================================================

export interface TopDueClient {
  client_id: string
  client_code: string
  name: string
  current_due_usd: string
  /** Taka per dollar, or null when it can't convert. */
  usd_rate: string | null
}

export interface ActivityItem {
  id: string
  action: string
  entity_type: string
  entity_id: string | null
  created_at: string
  actor_name: string | null
}

export interface AdminDashboardSections {
  pendingLimitRequests: Array<LimitRequestWithRefs>
  pendingPayments: Array<PaymentWithClient>
  topDueClients: Array<TopDueClient>
  recentApprovals: Array<LimitRequestWithRefs>
  recentPayments: Array<PaymentWithClient>
  recentActivity: Array<ActivityItem>
}

export const adminDashboardSectionsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<AdminDashboardSections> => {
    const actor = await requireAdmin(PERMISSIONS.DASHBOARD_VIEW)
    const admin = getSupabaseAdminClient()
    const orgId = actor.organizationId

    const [
      pendingLR,
      pendingPay,
      topDue,
      recentApprovals,
      recentPayments,
      activity,
      live,
      consumption,
    ] = await Promise.all([
      admin
        .from('limit_requests')
        .select(LR_SELECT)
        .eq('status', 'PENDING')
        .eq('organization_id', orgId)
        .order('created_at', { ascending: false })
        .limit(5),
      admin
        .from('payments')
        .select(PAY_SELECT)
        .eq('status', 'PENDING')
        .eq('organization_id', orgId)
        .order('created_at', { ascending: false })
        .limit(5),
      organizationDollarDues(admin, orgId),
      admin
        .from('limit_requests')
        .select(LR_SELECT)
        .eq('status', 'APPROVED')
        .eq('organization_id', orgId)
        .order('approved_at', { ascending: false })
        .limit(5),
      admin
        .from('payments')
        .select(PAY_SELECT)
        .eq('status', 'APPROVED')
        .eq('organization_id', orgId)
        .order('reviewed_at', { ascending: false })
        .limit(5),
      admin
        .from('audit_logs')
        .select('id, action, entity_type, entity_id, created_at, actor_user_id')
        .eq('organization_id', orgId)
        .order('created_at', { ascending: false })
        .limit(10),
      consumptionLive(admin, orgId),
      consumptionClients(admin, orgId),
    ])
    // Consumption billing (000077): once switched over, "highest due" is
    // what each client's ad accounts spent and it hasn't paid.
    const dues = live
      ? topDue.map((d) => ({
          ...d,
          current_due_usd: consumptionClientOf(consumption, d.client_id).due_usd,
        }))
      : topDue

    // Resolve actor names for the activity feed.
    const activityRows = (activity.data ?? []) as Array<{
      id: string
      action: string
      entity_type: string
      entity_id: string | null
      created_at: string
      actor_user_id: string | null
    }>
    const actorIds = [
      ...new Set(activityRows.map((a) => a.actor_user_id).filter(Boolean)),
    ] as Array<string>
    const nameById = new Map<string, string>()
    if (actorIds.length > 0) {
      const { data: profiles } = await admin
        .from('user_profiles')
        .select('user_id, full_name')
        .in('user_id', actorIds)
      for (const p of (profiles ?? []) as Array<{
        user_id: string
        full_name: string
      }>) {
        nameById.set(p.user_id, p.full_name)
      }
    }

    return {
      pendingLimitRequests: (pendingLR.data ??
        []) as unknown as Array<LimitRequestWithRefs>,
      pendingPayments: (pendingPay.data ??
        []) as unknown as Array<PaymentWithClient>,
      // The five owing the most dollars.
      topDueClients: dues
        .filter((d) => dec(d.current_due_usd).gt(0))
        .sort((a, b) => dec(b.current_due_usd).cmp(dec(a.current_due_usd)))
        .slice(0, 5)
        .map((d) => ({
          client_id: d.client_id,
          client_code: d.client_code,
          name: d.name,
          current_due_usd: d.current_due_usd,
          usd_rate: d.usd_rate,
        })),
      recentApprovals: (recentApprovals.data ??
        []) as unknown as Array<LimitRequestWithRefs>,
      recentPayments: (recentPayments.data ??
        []) as unknown as Array<PaymentWithClient>,
      recentActivity: activityRows.map((a) => ({
        id: a.id,
        action: a.action,
        entity_type: a.entity_type,
        entity_id: a.entity_id,
        created_at: a.created_at,
        actor_name: a.actor_user_id
          ? (nameById.get(a.actor_user_id) ?? null)
          : null,
      })),
    }
  },
)

/** Only what the dashboard's "My Ad Accounts" section renders — never the
 * full row. In particular usd_rate (internal per-account billing rate) and
 * external_account_id (raw Meta id) have no business reaching the client
 * bundle, rendered or not. */
export type ClientDashboardAccount = Pick<
  AdAccount,
  'id' | 'name' | 'current_limit_usd' | 'status'
>

export interface ClientDashboardSections {
  accounts: Array<ClientDashboardAccount>
  pendingLimitRequests: Array<LimitRequestWithRefs>
  paymentRequests: Array<PaymentRequest>
  recentPayments: Array<Payment>
  recentTransactions: Array<LedgerEntry>
}

const OPEN_PR_STATUSES = ['REQUESTED', 'PAYMENT_SUBMITTED', 'PARTIALLY_PAID']

export const clientDashboardSectionsFn = createServerFn({
  method: 'GET',
}).handler(async (): Promise<ClientDashboardSections> => {
  const { membership } = await requireClientMembership()
  const seesBilling = clientCan(membership, CLIENT_PERMISSIONS.BILLING_VIEW)
  const admin = getSupabaseAdminClient()
  const cid = membership.clientId

  const [assignments, pendingLR, paymentRequests, recentPayments, recentTx] =
    await Promise.all([
      admin
        .from('ad_account_assignments')
        .select('account:ad_accounts(id, name, current_limit_usd, status)')
        .eq('client_id', cid)
        .eq('status', 'ACTIVE')
        .limit(6),
      admin
        .from('limit_requests')
        .select(LR_SELECT)
        .eq('client_id', cid)
        .eq('status', 'PENDING')
        .order('created_at', { ascending: false })
        .limit(5),
      admin
        .from('payment_requests')
        .select(
          'id, request_number, client_id, requested_amount_bdt, requested_amount_usd, usd_rate, status, message, due_date, created_at',
        )
        .eq('client_id', cid)
        .in('status', OPEN_PR_STATUSES)
        .order('created_at', { ascending: false })
        .limit(5),
      admin
        .from('payments')
        .select(
          'id, payment_number, client_id, payment_request_id, amount_bdt, usd_rate, amount_usd, payment_method, transaction_reference, status, submitted_at, reviewed_at, admin_note, rejection_reason, created_at',
        )
        .eq('client_id', cid)
        .order('created_at', { ascending: false })
        .limit(5),
      admin
        .from('ledger_entries')
        .select(
          'id, transaction_number, client_id, type, reference_type, reference_id, usd_amount, usd_rate, bdt_amount, debit_bdt, credit_bdt, debit_usd, credit_usd, description, created_at',
        )
        .eq('client_id', cid)
        .order('created_at', { ascending: false })
        .limit(5),
    ])

  const accounts = ((assignments.data ?? []) as unknown as Array<{
    account: ClientDashboardAccount | null
  }>)
    .map((r) => r.account)
    .filter((a): a is ClientDashboardAccount => a !== null)

  return {
    accounts,
    pendingLimitRequests: (pendingLR.data ??
      []) as unknown as Array<LimitRequestWithRefs>,
    // A Member without billing.view gets the account sections only.
    paymentRequests: seesBilling ? ((paymentRequests.data ?? []) as Array<PaymentRequest>) : [],
    recentPayments: seesBilling ? ((recentPayments.data ?? []) as Array<Payment>) : [],
    recentTransactions: seesBilling ? ((recentTx.data ?? []) as Array<LedgerEntry>) : [],
  }
})
