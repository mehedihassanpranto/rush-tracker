import type { PermissionKey } from '@/lib/permissions/permissions'

export type RoleKey = 'SUPER_ADMIN' | 'ADMIN' | 'CLIENT'

export type UserStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED'
export type ClientStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED'
export type MembershipStatus = 'ACTIVE' | 'INACTIVE'

export interface SessionMembership {
  membershipId: string
  clientId: string
  /** The client's own agency (clients.organization_id). Everything a client
   * login does is tagged with THIS — never the login's profile org (000078,
   * docs/TENANT_ISOLATION_AUDIT.md). Always equals the login's agency: a
   * membership in another agency's client isn't loaded at all. */
  organizationId: string
  clientCode: string
  clientName: string
  clientStatus: ClientStatus
  status: MembershipStatus
  /** Owner of this client's portal (000069): may do everything. */
  isOwner: boolean
  /** A Member's portal permissions (client-permissions.ts); ignored for an
   * Owner. */
  permissions: Array<string>
}

/** Cookie holding which of a CLIENT user's active memberships the portal
 * currently treats as "current" — read/written server-side only (see
 * auth.fns.ts's loadSessionUser and auth/portal-session.fns.ts). */
export const ACTIVE_CLIENT_COOKIE = 'rt_active_client'

/**
 * The authenticated user as exposed to routes/components. Built server-side
 * in auth.fns.ts — the browser never computes roles or permissions.
 */
export interface SessionUser {
  id: string
  email: string
  fullName: string
  role: RoleKey
  status: UserStatus
  permissions: Array<PermissionKey | (string & {})>
  /** An ADMIN's agency role (agency_roles, 000068) — its name is what the UI
   * calls them. null for SUPER_ADMIN, CLIENT, and an ADMIN still on the
   * pre-roles defaults. */
  agencyRoleName: string | null
  memberships: Array<SessionMembership>
  /** Which client's data the portal currently shows — one of `memberships`'
   * active entries, resolved from ACTIVE_CLIENT_COOKIE with a fallback to
   * the first active membership. Always null for non-CLIENT users or a
   * CLIENT with no active membership. */
  activeClientId: string | null
  /** The organization (customer/tenant) this user belongs to — every
   * agency-scoped query in src/server/**\/*.fns.ts filters/tags by this.
   * Never null for a real user (multi-tenant migration backfilled every
   * profile to org zero); only meaningfully absent for a hypothetical
   * platform-admin-only account with no home organization, which does not
   * exist yet. */
  organizationId: string
  /** organizationId's display name — the agency serving this user (their own
   * agency for an ADMIN/SUPER_ADMIN, or the agency that manages them for a
   * CLIENT). Shown in the header so it's always clear which agency's data is
   * on screen, same reasoning as the client-switcher's areaLabel. */
  organizationName: string
  /** Cross-organization platform access (distinct from the per-organization
   * SUPER_ADMIN role — see the multi-tenant migration's notes). A platform
   * admin bypasses organization scoping entirely; guards and server fns
   * must check this before applying the normal organization_id filter. */
  isPlatformAdmin: boolean
  /** organizationId's live subscription_status, fetched fresh on every
   * session load (never cached in a JWT claim — see guards.server.ts and
   * the agency/client route guards, both of which gate on this). A
   * platform admin bypasses this entirely regardless of its value. */
  organizationSubscriptionStatus: 'active' | 'suspended' | 'cancelled'
  /** Has a verified two-factor (TOTP) authenticator — Supabase's nextLevel
   * is aal2. */
  mfaEnrolled: boolean
  /** This session completed the two-factor step (Supabase's currentLevel is
   * aal2). An enrolled user without this is only half signed in. */
  mfaVerified: boolean
}

/**
 * Platform admins can read every agency's books (see the support-view
 * notes), so their account must have two-factor sign-in. Agency staff and
 * clients may turn it on themselves; it's not forced on them.
 */
export const MFA_REQUIRED_FOR_PLATFORM_ADMINS = true

/**
 * Where a signed-in user must go before anything else, or null when their
 * sign-in is complete:
 * - '/mfa'       — has 2FA but hasn't entered this session's code yet
 * - '/mfa/setup' — a platform admin who hasn't set 2FA up (mandatory)
 * The server guards enforce the same rule (guards.server.ts); route
 * redirects are only the UX for it.
 */
export function securityGatePath(
  user: Pick<SessionUser, 'mfaEnrolled' | 'mfaVerified' | 'isPlatformAdmin'>,
): '/mfa' | '/mfa/setup' | null {
  if (user.mfaEnrolled && !user.mfaVerified) return '/mfa'
  if (MFA_REQUIRED_FOR_PLATFORM_ADMINS && user.isPlatformAdmin && !user.mfaEnrolled) {
    return '/mfa/setup'
  }
  return null
}

/**
 * Where a signed-in user belongs. The platform panel and the agency app are
 * separate entities with separate accounts, so a platform admin goes
 * straight to /platform and never passes through the agency app — its own
 * organization_id exists only to satisfy the NOT NULL column and means
 * nothing for where they land.
 */
export function homePathForUser(
  user: Pick<SessionUser, 'role' | 'isPlatformAdmin'>,
): string {
  if (user.isPlatformAdmin) return '/platform'
  return user.role === 'CLIENT' ? '/client' : '/agency'
}

/**
 * What to CALL this account in the UI.
 *
 * `role` is the account's AGENCY role — what it may do inside one agency's
 * app. A platform account has no agency role at all, and since
 * `handle_new_user()` defaults every new signup to CLIENT, that is the value
 * sitting in the column. It is not a demotion and it grants nothing (the
 * platform account holds no client memberships either); it is simply the
 * absence of agency powers, and it is what keeps /agency closed to it.
 *
 * Printing it raw told the platform owner "Role: CLIENT", which reads as a
 * mistake and invites exactly the wrong fix — promoting the account to
 * SUPER_ADMIN, which would make it a super admin OF ORGANIZATION ZERO and hand
 * it xRush Agency's clients and ledger. That is precisely what separating the
 * platform from the agency removed. So the label is corrected here, in the UI,
 * and the column is left alone.
 */
export function displayRoleFor(
  user: Pick<SessionUser, 'role' | 'isPlatformAdmin'> &
    Partial<Pick<SessionUser, 'agencyRoleName'>>,
): string {
  if (user.isPlatformAdmin) return 'Platform Owner'
  if (user.role === 'ADMIN' && user.agencyRoleName) return user.agencyRoleName
  return user.role.replace('_', ' ')
}

export function isAdminRole(role: RoleKey): boolean {
  return role === 'ADMIN' || role === 'SUPER_ADMIN'
}

export function hasPermission(
  user: Pick<SessionUser, 'role' | 'permissions'>,
  permission: PermissionKey,
): boolean {
  if (user.role === 'SUPER_ADMIN') return true
  return user.permissions.includes(permission)
}

/** The membership the portal is showing (activeClientId), if active. */
export function currentMembership(
  user: Pick<SessionUser, 'memberships' | 'activeClientId'>,
): SessionMembership | null {
  return activeMemberships(user).find((m) => m.clientId === user.activeClientId) ?? null
}

export function activeMemberships(
  user: Pick<SessionUser, 'memberships'>,
): Array<SessionMembership> {
  return user.memberships.filter(
    (m) => m.status === 'ACTIVE' && m.clientStatus === 'ACTIVE',
  )
}

/** Pure resolution used by both session-loading (auth.fns.ts) and the
 * client-membership guard: an explicit cookie value wins if it names one of
 * the user's own active memberships, otherwise the first active one. */
export function resolveActiveClientId(
  active: Array<SessionMembership>,
  cookieClientId: string | null | undefined,
): string | null {
  if (active.length === 0) return null
  if (cookieClientId && active.some((m) => m.clientId === cookieClientId)) {
    return cookieClientId
  }
  return active[0].clientId
}
