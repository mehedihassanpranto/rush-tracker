import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'

export interface AuditEntry {
  // null for system-initiated events with no signed-in actor (e.g. the
  // /api/cron/meta-sync job) — audit_logs.actor_user_id is a nullable FK to
  // auth.users, never a placeholder id.
  actorUserId: string | null
  action: string
  entityType: string
  entityId?: string | null
  oldValues?: Record<string, unknown> | null
  newValues?: Record<string, unknown> | null
  metadata?: Record<string, unknown> | null
  /** The agency this entry belongs to — it shows in THAT agency's Audit Log.
   * An agency user's action: their own agency. A platform action about one
   * agency (grant, suspend, a pool account it holds): that agency. A
   * platform-level action (settings, plans, the platform account's own 2FA):
   * null — never the platform admin's profile org, which is org zero and
   * would leak the row into xRush Agency's log (000078). */
  organizationId: string | null
}

/**
 * Append an audit log entry (spec §55/§56). Best-effort for non-atomic CRUD:
 * failures are logged but never block the primary operation. Atomic RPCs write
 * their own audit rows inside the transaction instead.
 */
export async function writeAudit(entry: AuditEntry): Promise<void> {
  try {
    const admin = getSupabaseAdminClient()
    const { error } = await admin.from('audit_logs').insert({
      actor_user_id: entry.actorUserId,
      action: entry.action,
      entity_type: entry.entityType,
      entity_id: entry.entityId ?? null,
      old_values: entry.oldValues ?? null,
      new_values: entry.newValues ?? null,
      metadata: entry.metadata ?? null,
      organization_id: entry.organizationId,
    })
    if (error) console.error('[audit] failed to write entry', entry.action, error.message)
  } catch (err) {
    console.error('[audit] failed to write entry', entry.action, err)
  }
}
