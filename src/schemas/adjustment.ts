import { z } from 'zod'

// Adjustments are in DOLLARS (docs/USD_SWITCH.md, decision G): the taka
// recorded with one is dollars × the client's rate, worked out in the RPC.
const usdAmount = z.coerce
  .number({ message: 'Enter a valid amount' })
  .positive('Must be greater than zero')
  .max(10_000_000, 'Amount is too large')
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(String(v)), 'At most two decimals')

export const adjustmentCreateSchema = z.object({
  client_id: z.uuid('Select a client'),
  type: z.enum(['ADD_DUE', 'REDUCE_DUE']),
  amount_usd: usdAmount,
  reason: z.string().trim().min(1, 'A reason is required').max(1000),
  internal_note: z.string().trim().max(1000).optional(),
  // Consumption billing (000077): the ad account it applies to; omit = client-level.
  ad_account_id: z.uuid().optional(),
})

export const reverseSchema = z.object({
  ledger_id: z.uuid(),
  reason: z.string().trim().min(1, 'A reason is required').max(1000),
})

export type AdjustmentCreateInput = z.infer<typeof adjustmentCreateSchema>
