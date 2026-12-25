import { describe, expect, it } from 'vitest'
import { limitRequestCreateSchema } from './limit-request'
import { paymentSubmitSchema } from './payment'

/**
 * A client can't choose the agency its request is filed under: the input
 * schemas have no organization field, and Zod drops unknown keys, so a
 * payload that tries to supply one never reaches the handler (which takes the
 * agency from the client record, server-side).
 */
const OTHER = '7dac9d93-74a6-49f5-af62-3c0b70d3f7d5'

describe('client input never carries an agency', () => {
  it('limit request', () => {
    const shape = limitRequestCreateSchema.shape as Record<string, unknown>
    expect(Object.keys(shape)).not.toContain('organization_id')
    expect(Object.keys(shape)).not.toContain('organizationId')
  })

  it('payment', () => {
    const shape = paymentSubmitSchema.shape as Record<string, unknown>
    expect(Object.keys(shape)).not.toContain('organization_id')
    const parsed = paymentSubmitSchema.safeParse({ organization_id: OTHER })
    if (parsed.success) expect(parsed.data).not.toHaveProperty('organization_id')
  })
})
