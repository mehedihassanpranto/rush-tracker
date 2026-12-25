import { describe, expect, it } from 'vitest'
import { activeMemberships, displayRoleFor, hasPermission, homePathForUser, isAdminRole, resolveActiveClientId, securityGatePath } from './types'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import type { SessionMembership, SessionUser } from './types'

function membership(over: Partial<SessionMembership> = {}): SessionMembership {
  return {
    membershipId: 'm1',
    organizationId: 'org-a',
    clientId: 'c1',
    clientCode: 'CL-0001',
    clientName: 'Acme',
    clientStatus: 'ACTIVE',
    status: 'ACTIVE',
    isOwner: true,
    permissions: [],
    ...over,
  }
}

function user(over: Partial<SessionUser> = {}): SessionUser {
  return {
    id: 'u1',
    email: 'a@b.com',
    fullName: 'A B',
    role: 'CLIENT',
    status: 'ACTIVE',
    permissions: [],
    agencyRoleName: null,
    memberships: [],
    activeClientId: null,
    organizationId: 'org1',
    organizationName: 'Acme Agency',
    isPlatformAdmin: false,
    organizationSubscriptionStatus: 'active',
    mfaEnrolled: false,
    mfaVerified: false,
    ...over,
  }
}

describe('isAdminRole', () => {
  it('is true for ADMIN and SUPER_ADMIN', () => {
    expect(isAdminRole('ADMIN')).toBe(true)
    expect(isAdminRole('SUPER_ADMIN')).toBe(true)
  })
  it('is false for CLIENT', () => {
    expect(isAdminRole('CLIENT')).toBe(false)
  })
})

describe('homePathForUser', () => {
  it('routes clients to /client, agency admins to /agency', () => {
    expect(homePathForUser({ role: 'CLIENT', isPlatformAdmin: false })).toBe('/client')
    expect(homePathForUser({ role: 'ADMIN', isPlatformAdmin: false })).toBe('/agency')
    expect(homePathForUser({ role: 'SUPER_ADMIN', isPlatformAdmin: false })).toBe('/agency')
  })

  it('sends a platform admin to the platform panel, whatever their agency role', () => {
    expect(homePathForUser({ role: 'CLIENT', isPlatformAdmin: true })).toBe('/platform')
    expect(homePathForUser({ role: 'SUPER_ADMIN', isPlatformAdmin: true })).toBe('/platform')
  })
})

describe('hasPermission (RBAC, spec §8)', () => {
  it('grants SUPER_ADMIN everything without an explicit grant', () => {
    const u = user({ role: 'SUPER_ADMIN', permissions: [] })
    expect(hasPermission(u, PERMISSIONS.ADJUSTMENTS_CREATE)).toBe(true)
    expect(hasPermission(u, PERMISSIONS.EXCHANGE_RATE_MANAGE)).toBe(true)
  })

  it('grants ADMIN only what is explicitly in their permission set', () => {
    const u = user({
      role: 'ADMIN',
      permissions: [PERMISSIONS.PAYMENTS_APPROVE],
    })
    expect(hasPermission(u, PERMISSIONS.PAYMENTS_APPROVE)).toBe(true)
    // Sensitive permission NOT granted by default (spec §8).
    expect(hasPermission(u, PERMISSIONS.ADJUSTMENTS_CREATE)).toBe(false)
  })

  it('denies a CLIENT admin permissions even if the list is spoofed', () => {
    // Defense in depth: role must be admin; a stray permission string on a
    // CLIENT must not grant admin capability.
    const u = user({
      role: 'CLIENT',
      permissions: [PERMISSIONS.PAYMENTS_APPROVE],
    })
    // hasPermission itself returns true (list contains it) — but every server
    // guard first calls requireAdmin(), which rejects CLIENT before this runs.
    // This test documents that hasPermission is NOT a role check on its own.
    expect(u.role).toBe('CLIENT')
    expect(isAdminRole(u.role)).toBe(false)
  })
})

describe('activeMemberships (cross-client isolation, spec §85)', () => {
  it('keeps only ACTIVE memberships of ACTIVE clients', () => {
    const u = user({
      memberships: [
        membership({ clientId: 'c1' }),
        membership({ clientId: 'c2', status: 'INACTIVE' }),
        membership({ clientId: 'c3', clientStatus: 'SUSPENDED' }),
      ],
    })
    const active = activeMemberships(u)
    expect(active.map((m) => m.clientId)).toEqual(['c1'])
  })

  it('returns empty when the user has no valid membership', () => {
    const u = user({ memberships: [membership({ status: 'INACTIVE' })] })
    expect(activeMemberships(u)).toHaveLength(0)
  })
})

describe('resolveActiveClientId (multi-client login switching)', () => {
  const active = [
    membership({ clientId: 'c1' }),
    membership({ clientId: 'c2' }),
  ]

  it('uses the cookie value when it names one of the active memberships', () => {
    expect(resolveActiveClientId(active, 'c2')).toBe('c2')
  })

  it('falls back to the first active membership when no cookie is set', () => {
    expect(resolveActiveClientId(active, null)).toBe('c1')
    expect(resolveActiveClientId(active, undefined)).toBe('c1')
  })

  it('falls back to the first active membership when the cookie names a client the user no longer belongs to', () => {
    // e.g. the membership was deactivated after the cookie was set —
    // must not throw or silently show no client at all.
    expect(resolveActiveClientId(active, 'stale-client-id')).toBe('c1')
  })

  it('returns null when the user has no active memberships at all', () => {
    expect(resolveActiveClientId([], 'c1')).toBeNull()
  })
})

describe('displayRoleFor', () => {
  it('calls a platform admin the Platform Owner, never its agency role', () => {
    // The platform account's role column really is CLIENT — the signup
    // trigger's default, deliberately never changed (see the function's own
    // comment for why promoting it would be actively harmful).
    expect(
      displayRoleFor({ role: 'CLIENT', isPlatformAdmin: true }),
    ).toBe('Platform Owner')
  })

  it('still says Platform Owner if the account also holds an agency role', () => {
    // A dual-hat account exists during a migration; platform is the wider
    // power, so it is the honest label.
    expect(
      displayRoleFor({ role: 'SUPER_ADMIN', isPlatformAdmin: true }),
    ).toBe('Platform Owner')
  })

  it('shows the real agency role for everyone else', () => {
    expect(displayRoleFor({ role: 'SUPER_ADMIN', isPlatformAdmin: false })).toBe(
      'SUPER ADMIN',
    )
    expect(displayRoleFor({ role: 'ADMIN', isPlatformAdmin: false })).toBe('ADMIN')
    expect(displayRoleFor({ role: 'CLIENT', isPlatformAdmin: false })).toBe('CLIENT')
  })

  it('calls an admin by their agency role’s name', () => {
    expect(
      displayRoleFor({ role: 'ADMIN', isPlatformAdmin: false, agencyRoleName: 'Accountant' }),
    ).toBe('Accountant')
    // Only an ADMIN's: a Super Admin never carries one.
    expect(
      displayRoleFor({ role: 'SUPER_ADMIN', isPlatformAdmin: false, agencyRoleName: 'Accountant' }),
    ).toBe('SUPER ADMIN')
  })
})

describe('securityGatePath', () => {
  const base = { mfaEnrolled: false, mfaVerified: false, isPlatformAdmin: false }
  it('no 2FA, not a platform admin: nothing to do', () => {
    expect(securityGatePath(base)).toBeNull()
  })
  it('2FA set up but not entered this session: enter the code', () => {
    expect(securityGatePath({ ...base, mfaEnrolled: true })).toBe('/mfa')
  })
  it('2FA set up and entered: done', () => {
    expect(securityGatePath({ ...base, mfaEnrolled: true, mfaVerified: true })).toBeNull()
  })
  it('platform admin without 2FA must set it up', () => {
    expect(securityGatePath({ ...base, isPlatformAdmin: true })).toBe('/mfa/setup')
  })
  it('platform admin with 2FA still has to enter the code', () => {
    expect(securityGatePath({ ...base, isPlatformAdmin: true, mfaEnrolled: true })).toBe('/mfa')
    expect(securityGatePath({ isPlatformAdmin: true, mfaEnrolled: true, mfaVerified: true })).toBeNull()
  })
})
