import { z } from 'zod'
import {
  ALLOWED_PROOF_MIME,
} from '@/schemas/limit-request'

const bdtAmount = z.coerce
  .number({ message: 'Enter a valid amount' })
  .positive('Must be greater than zero')
  .max(1_000_000_000, 'Amount is too large')

const usdAmount = z.coerce
  .number({ message: 'Enter a valid amount' })
  .positive('Must be greater than zero')
  .max(10_000_000, 'Amount is too large')
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(String(v)), 'At most two decimals')

const usdRate = z.coerce
  .number({ message: 'Enter a valid rate' })
  .positive('Must be greater than zero')
  .max(100_000, 'Rate is too large')

export const PAYMENT_METHODS = [
  'Brac Bank',
  'DBBL',
  'IBBL',
  'UCB',
  'City Bank',
  'EBL',
  'bKash',
  'Nagad',
  'Rocket',
  'Bank Transfer',
  'Card',
  'Cash',
  'Other',
] as const

// Client submits a payment WITH proof in one shot (spec §44 — proof required).
export const paymentSubmitSchema = z.object({
  amount_bdt: bdtAmount,
  payment_method: z.enum(PAYMENT_METHODS),
  transaction_reference: z.string().trim().max(200).optional(),
  note: z.string().trim().max(1000).optional(),
  payment_request_id: z.uuid().optional(),
  // The ad account it pays (consumption billing, 000077); omit = oldest due first.
  ad_account_id: z.uuid().optional(),
  file_name: z.string().trim().min(1).max(255),
  mime_type: z.enum(ALLOWED_PROOF_MIME),
  data_base64: z.string().min(1),
})

export const paymentIdSchema = z.object({ id: z.uuid() })

// Edit any payment (000080). Omitted = unchanged; '' clears the reference or
// note. The rate only applies to an approved payment; a reason is required
// for anything but a pending one (the RPC enforces both).
export const paymentEditSchema = z.object({
  id: z.uuid(),
  amount_bdt: bdtAmount.optional(),
  usd_rate: usdRate.optional(),
  payment_method: z.enum(PAYMENT_METHODS).optional(),
  transaction_reference: z.string().trim().max(200).optional(),
  admin_note: z.string().trim().max(1000).optional(),
  reason: z.string().trim().max(500).optional(),
})

export const paymentApproveSchema = z.object({
  id: z.uuid(),
  admin_note: z.string().trim().max(1000).optional(),
  // Optional correction to the submitted amount, applied atomically inside
  // approve_payment before the ledger credit is written. Omit to approve the
  // amount as submitted.
  amount_bdt: bdtAmount.optional(),
  // Taka per dollar to convert it at (000072); omit for the client's rate.
  // The dollars credited are fixed by this, once.
  usd_rate: usdRate.optional(),
  // Set or correct the ad account it pays (consumption billing); null = none.
  ad_account_id: z.uuid().nullable().optional(),
})

export const paymentRejectSchema = z.object({
  id: z.uuid(),
  rejection_reason: z.string().trim().min(1, 'A reason is required').max(1000),
})

export const paymentListSchema = z.object({
  status: z
    .enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'ALL'])
    .default('PENDING'),
})

// Admin requests a payment from a client (spec §46).
export const paymentRequestCreateSchema = z.object({
  client_id: z.uuid('Select a client'),
  // Dollars asked for (000075); the taka shown is this × the client's rate.
  requested_amount_usd: usdAmount,
  message: z.string().trim().max(1000).optional(),
  due_date: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined)),
})

export type PaymentSubmitInput = z.infer<typeof paymentSubmitSchema>
export type PaymentRequestCreateInput = z.infer<
  typeof paymentRequestCreateSchema
>
