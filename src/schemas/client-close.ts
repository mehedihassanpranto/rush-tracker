import { z } from 'zod'
import { PAYMENT_METHODS } from '@/schemas/payment'

const usdAmount = z.coerce
  .number({ message: 'Enter a valid amount' })
  .positive('Must be greater than zero')
  .max(10_000_000, 'Amount is too large')

const usdRate = z.coerce
  .number({ message: 'Enter a valid rate' })
  .positive('The rate must be greater than zero')
  .max(100_000, 'The rate is too large')

/** Money the agency hands back to a client holding a credit (000074). */
export const paybackDetailsSchema = z.object({
  amount_usd: usdAmount,
  usd_rate: usdRate,
  payment_method: z.enum(PAYMENT_METHODS),
  reference: z.string().trim().max(200).optional(),
  note: z.string().trim().max(1000).optional(),
})

export const paybackSchema = paybackDetailsSchema.extend({
  client_id: z.uuid(),
})

/** The figures the admin saw for one account, from a fresh Meta read. */
const closeAccountSchema = z.object({
  account_id: z.uuid(),
  unused_usd: z.coerce.number().min(0),
  over_usd: z.coerce.number().min(0),
})

export const closeClientSchema = z.object({
  client_id: z.uuid(),
  accounts: z.array(closeAccountSchema).max(500),
  charge_over: z.boolean(),
  payback: paybackDetailsSchema.optional(),
  deactivate: z.boolean(),
})

export type PaybackInput = z.infer<typeof paybackSchema>
export type CloseClientInput = z.infer<typeof closeClientSchema>
