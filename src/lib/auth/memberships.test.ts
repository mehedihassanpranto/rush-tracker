import { describe, expect, it } from 'vitest'
import { ownAgencyMemberships } from './memberships'

/**
 * A client login belongs to exactly one agency (provisionClientLogin refuses
 * cross-agency reuse, and 000078's trigger refuses it in the database). If a
 * membership in ANOTHER agency's client ever exists anyway, the session drops
 * it — the login must not act for a client outside its own agency, because
 * everything that login writes is tagged with that client's agency.
 */
const row = (clientId: string, organizationId: string) => ({ clientId, organizationId })

describe('ownAgencyMemberships', () => {
  it('keeps memberships in the login’s own agency', () => {
    const r = ownAgencyMemberships([row('c1', 'A'), row('c2', 'A')], 'A')
    expect(r.kept.map((m) => m.clientId)).toEqual(['c1', 'c2'])
    expect(r.dropped).toEqual([])
  })

  it('drops a membership whose client is in another agency', () => {
    const r = ownAgencyMemberships([row('c1', 'A'), row('cX', 'B')], 'A')
    expect(r.kept.map((m) => m.clientId)).toEqual(['c1'])
    expect(r.dropped.map((m) => m.clientId)).toEqual(['cX'])
  })

  it('drops everything when the login’s profile sits in the wrong agency', () => {
    // e.g. a profile left in org zero by a failed provisioning update
    const r = ownAgencyMemberships([row('c1', 'B')], '00000000-0000-0000-0000-000000000001')
    expect(r.kept).toEqual([])
  })
})
