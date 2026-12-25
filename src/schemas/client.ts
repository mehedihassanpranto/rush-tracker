import { z } from 'zod'
import { portalAccessSchema } from '@/schemas/team'

const optionalText = z
  .string()
  .trim()
  .max(500)
  .optional()
  .transform((v) => (v === '' ? undefined : v))

export const clientStatusEnum = z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED'])
// 'partial' was dropped on 2026-12-25 (owner); old limit requests may still
// carry it as a snapshot, so the type keeps it, but no client can be set to it.
export const clientSegmentEnum = z.enum(['prepaid', 'postpaid'])

// USD→BDT rate charged per dollar for this client.
const usdRate = z.coerce
  .number({ message: 'Enter a valid rate' })
  .positive('Must be greater than zero')
  .max(100_000, 'Rate is too large')

export const clientCreateSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(200),
  company_name: optionalText,
  email: z
    .union([z.literal(''), z.email('Enter a valid email')])
    .optional()
    .transform((v) => (v ? v : undefined)),
  phone: optionalText,
  address: optionalText,
  usd_rate: usdRate,
  status: clientStatusEnum.default('ACTIVE'),
  segment: clientSegmentEnum,
})

export const clientUpdateSchema = clientCreateSchema.extend({
  id: z.uuid(),
  // Also set usd_rate on the client's active ad accounts — their own rate
  // wins over the client's, so a new client rate alone doesn't reach them.
  apply_rate_to_accounts: z.boolean().optional(),
})

export const clientStatusSchema = z.object({
  id: z.uuid(),
  status: clientStatusEnum,
})

export const clientUserCreateSchema = portalAccessSchema.extend({
  client_id: z.uuid(),
  full_name: z.string().trim().min(1, 'Name is required').max(200),
  email: z.email('Enter a valid email'),
  password: z.string().min(8, 'At least 8 characters'),
})

export const clientUserUpdateSchema = z.object({
  user_id: z.uuid(),
  client_id: z.uuid(),
  full_name: z.string().trim().min(1, 'Name is required').max(200),
  email: z.email('Enter a valid email'),
})

export const clientLoginAccessSchema = portalAccessSchema.extend({
  user_id: z.uuid(),
  client_id: z.uuid(),
})

export const clientMembershipStatusSchema = z.object({
  user_id: z.uuid(),
  client_id: z.uuid(),
  status: z.enum(['ACTIVE', 'INACTIVE']),
})

export type ClientCreateInput = z.infer<typeof clientCreateSchema>
export type ClientUpdateInput = z.infer<typeof clientUpdateSchema>
export type ClientUserCreateInput = z.infer<typeof clientUserCreateSchema>
export type ClientUserUpdateInput = z.infer<typeof clientUserUpdateSchema>
