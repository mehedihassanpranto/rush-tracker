import { describe, expect, it } from 'vitest'
import { actorAuditOrganizationId } from './actor-org'

/**
 * Whose audit log a signed-in user's OWN action (2FA, password, Telegram link)
 * belongs in. The platform account is role CLIENT + is_platform_admin with its
 * profile in org zero only because the column is NOT NULL — it is nobody's
 * agency staff, so its personal events must not land in xRush Agency's log.
 */
describe('actorAuditOrganizationId', () => {
  it('agency staff and client logins: their own agency', () => {
    expect(actorAuditOrganizationId({ role: 'ADMIN', isPlatformAdmin: false, organizationId: 'A' })).toBe('A')
    expect(actorAuditOrganizationId({ role: 'SUPER_ADMIN', isPlatformAdmin: false, organizationId: 'A' })).toBe('A')
    expect(actorAuditOrganizationId({ role: 'CLIENT', isPlatformAdmin: false, organizationId: 'A' })).toBe('A')
  })

  it('the platform account: no agency (platform-level row)', () => {
    expect(actorAuditOrganizationId({ role: 'CLIENT', isPlatformAdmin: true, organizationId: 'ORG0' })).toBeNull()
  })

  it('a platform admin who is also an agency’s staff keeps that agency', () => {
    expect(actorAuditOrganizationId({ role: 'SUPER_ADMIN', isPlatformAdmin: true, organizationId: 'A' })).toBe('A')
  })
})
