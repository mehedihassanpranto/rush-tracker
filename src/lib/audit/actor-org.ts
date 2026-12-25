/**
 * Whose audit log a signed-in user's OWN action (2FA, password, email,
 * Telegram link) belongs in.
 *
 * The platform account is role CLIENT + is_platform_admin with its profile in
 * org zero only because `user_profiles.organization_id` is NOT NULL — it is
 * nobody's agency staff. Filing its personal events under its profile org put
 * them in xRush Agency's Audit Log (docs/TENANT_ISOLATION_AUDIT.md §2.1), so
 * they are platform-level rows (organization_id NULL) instead.
 */
export function actorAuditOrganizationId(user: {
  role: string
  isPlatformAdmin: boolean
  organizationId: string
}): string | null {
  if (user.isPlatformAdmin && user.role === 'CLIENT') return null
  return user.organizationId
}
