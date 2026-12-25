/**
 * A client login belongs to exactly one agency — the one its profile is in —
 * and acts only for clients of that agency. Everything a client login writes
 * is tagged with its client's agency, so a membership in another agency's
 * client would let it file rows into that agency. provisionClientLogin()
 * refuses cross-agency reuse and 000078's triggers refuse it in the database;
 * this is the session-side wall: such a membership is simply not loaded.
 */
export function ownAgencyMemberships<T extends { organizationId: string }>(
  rows: ReadonlyArray<T>,
  profileOrganizationId: string,
): { kept: Array<T>; dropped: Array<T> } {
  const kept: Array<T> = []
  const dropped: Array<T> = []
  for (const r of rows) (r.organizationId === profileOrganizationId ? kept : dropped).push(r)
  return { kept, dropped }
}
