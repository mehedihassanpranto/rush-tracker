import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import { refreshMetaSnapshots } from '@/server/meta/meta-snapshot.server'
import type { SnapshotRow } from '@/server/meta/meta-snapshot.server'

const PAGE = 1000

export interface MetaDueCheckResult {
  checked: number
  refreshed: number
  failed: number
  due_alerts: number
}

/**
 * The hourly Meta Due check (/api/cron/meta-due, 000070): re-read every
 * linked account from its own Meta node — the agency's own accounts as well
 * as the pool — so a Meta Due reaching $50, $100, $150 … is caught within the
 * hour, not at the next nightly sync. The alerts themselves are raised by
 * refreshMetaSnapshots() (meta-due-alert.service.ts). Display figures only:
 * nothing here touches limits, the ledger or the platform's books
 * (record_meta_spend_readings keeps its own cursor and still runs nightly).
 */
export async function runMetaDueCheck(): Promise<MetaDueCheckResult> {
  const admin = getSupabaseAdminClient()
  const rows: Array<SnapshotRow> = []
  // A read stops at 1,000 rows without an error — page it.
  for (let at = 0; ; at += PAGE) {
    const { data, error } = await admin
      .from('ad_accounts')
      .select('id, name, external_account_id, is_platform, organization_id')
      .not('external_account_id', 'is', null)
      .order('id')
      .range(at, at + PAGE - 1)
    if (error) throw new Error(error.message)
    rows.push(...((data ?? []) as Array<SnapshotRow>))
    if ((data ?? []).length < PAGE) break
  }
  if (rows.length === 0) return { checked: 0, refreshed: 0, failed: 0, due_alerts: 0 }
  const snap = await refreshMetaSnapshots(rows)
  return {
    checked: rows.length,
    refreshed: snap.refreshed,
    failed: snap.failed,
    due_alerts: snap.dueAlerts,
  }
}
