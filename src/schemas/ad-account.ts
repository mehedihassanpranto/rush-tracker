import { z } from 'zod'

const optionalText = z
  .string()
  .trim()
  .max(200)
  .optional()
  .transform((v) => (v === '' ? undefined : v))

export const adAccountStatusEnum = z.enum([
  'AVAILABLE',
  'ACTIVE',
  'INACTIVE',
  'SUSPENDED',
])

// USD limit: coerce from form input, decimal-safe boundaries enforced in DB.
const usdAmount = z.coerce
  .number({ message: 'Enter a valid amount' })
  .min(0, 'Cannot be negative')
  .max(1_000_000_000, 'Amount is too large')

// USD→BDT rate charged per dollar on the account. Optional override: 0
// (leave blank) means "inherit whichever client currently holds this
// account's own rate" — adAccountUsdRate() in rate.service.ts already
// implements this fallback; a positive value pins this specific account to
// its own rate regardless of which client holds it (e.g. for continuity
// across a transfer). Previously required > 0 here, which made the
// inherit-from-client state unreachable from the UI — every account ended
// up with an explicit rate typed in, permanently shadowing its client's
// own rate.
const usdRate = z.coerce
  .number({ message: 'Enter a valid rate' })
  .min(0, 'Cannot be negative')
  .max(100_000, 'Rate is too large')

export const adAccountCreateSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(200),
  // Required for new accounts from 2026-08-22 onward — existing accounts
  // created before this stay untouched (adAccountUpdateSchema below keeps
  // it optional so editing an older account is never blocked on backfilling
  // this field).
  external_account_id: z.string().trim().min(1, 'Ad account ID is required').max(200),
  platform: z.string().trim().min(1).max(50).default('META'),
  current_limit_usd: usdAmount.default(0),
  usd_rate: usdRate,
  // Meta's own "you'll pay when your balance reaches $X" auto-charge
  // threshold — not fetchable from Meta's API (confirmed), so this is a
  // plain admin-entered reference value with the same shape as an amount.
  threshold_usd: usdAmount.default(0),
  status: z.enum(['AVAILABLE', 'INACTIVE', 'SUSPENDED']).default('AVAILABLE'),
})

export const adAccountUpdateSchema = z.object({
  id: z.uuid(),
  external_account_id: optionalText,
  platform: z.string().trim().min(1).max(50),
  current_limit_usd: usdAmount,
  usd_rate: usdRate,
  threshold_usd: usdAmount,
})

export const adAccountRenameSchema = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1, 'Name is required').max(200),
})

export const adAccountStatusSchema = z.object({
  id: z.uuid(),
  status: adAccountStatusEnum,
})

export const assignSchema = z.object({
  ad_account_id: z.uuid(),
  client_id: z.uuid('Select a client'),
  notes: optionalText,
})

export const releaseSchema = z.object({
  ad_account_id: z.uuid(),
  notes: optionalText,
  /**
   * What happens to the client's unused balance (migration 000071): REFUND
   * credits it back, KEEP leaves it on the account, NONE when there's none
   * (or Meta couldn't be read). Moving it is Move credit, before releasing.
   */
  balance_action: z.enum(['NONE', 'KEEP', 'REFUND']).default('NONE'),
  /** The unused balance the dialog showed, USD — what REFUND credits back. */
  unused_usd: z.coerce.number().min(0).max(10_000_000).optional(),
})

export const transferSchema = z.object({
  ad_account_id: z.uuid(),
  to_client_id: z.uuid('Select a client'),
  notes: optionalText,
})

export type AdAccountCreateInput = z.infer<typeof adAccountCreateSchema>
export type AdAccountUpdateInput = z.infer<typeof adAccountUpdateSchema>
export type AssignInput = z.infer<typeof assignSchema>
export type TransferInput = z.infer<typeof transferSchema>
