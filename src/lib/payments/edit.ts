import { dec } from '@/lib/money/money'
import { convertForeignPaymentToUsdAtEntry } from '@/lib/money/currency'
import { hasPermission } from '@/lib/auth/types'
import type { SessionUser } from '@/lib/auth/types'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import type { PaymentStatus } from '@/types/domain'

/** Who may edit a payment (owner, 2026-12-26): a pending one, anyone who can
 * approve payments; an approved, rejected or cancelled one, the agency's
 * Super Admin only. The server fn and the RPC enforce the same. */
export function canEditPayment(user: Pick<SessionUser, 'role' | 'permissions'>, status: PaymentStatus): boolean {
  if (status === 'PENDING') return hasPermission(user, PERMISSIONS.PAYMENTS_APPROVE)
  return user.role === 'SUPER_ADMIN'
}

/** The payment fields the edit dialog starts from. Supabase numerics can
 * arrive as numbers — every figure is read through `String(...)`. */
export interface EditablePayment {
  status: PaymentStatus
  amount_bdt: string | number
  usd_rate: string | number | null
  amount_usd: string | number | null
  payment_method: string | null
  transaction_reference: string | null
  admin_note: string | null
}

export interface PaymentEditDraft {
  amount: string
  rate: string
  method: string
  reference: string
  note: string
  reason: string
}

export interface PaymentEditPlan {
  /** Only what changed — what editPaymentFn is sent. */
  patch: {
    amount_bdt?: number
    usd_rate?: number
    payment_method?: string
    transaction_reference?: string
    admin_note?: string
    reason?: string
  }
  changed: boolean
  /** An approved payment's amount or rate changes: the ledger is corrected. */
  moneyChanged: boolean
  /** Approved: the dollars it will count as, and the change from now. */
  newUsd: string | null
  deltaUsd: string | null
  error: string | null
}

export function draftFor(p: EditablePayment): PaymentEditDraft {
  return {
    amount: String(p.amount_bdt),
    rate: p.usd_rate == null ? '' : String(p.usd_rate),
    method: p.payment_method ?? '',
    reference: p.transaction_reference ?? '',
    note: p.admin_note ?? '',
    reason: '',
  }
}

function positive(v: string): boolean {
  if (v.trim() === '') return false
  const n = Number(v)
  return Number.isFinite(n) && n > 0
}

/** What an edit would send, and what it does to the client's dollars. A
 * pending payment's rate is chosen at approval; a settled one needs a reason. */
export function planPaymentEdit(p: EditablePayment, d: PaymentEditDraft): PaymentEditPlan {
  const approved = p.status === 'APPROVED'
  const patch: PaymentEditPlan['patch'] = {}
  let error: string | null = null

  if (!positive(d.amount)) error = 'Enter an amount greater than zero.'
  else if (!dec(d.amount).eq(dec(String(p.amount_bdt)))) patch.amount_bdt = Number(d.amount)

  if (approved) {
    if (!positive(d.rate)) error = error ?? 'Enter a USD rate greater than zero.'
    else if (p.usd_rate == null || !dec(d.rate).eq(dec(String(p.usd_rate)))) patch.usd_rate = Number(d.rate)
  }

  if (d.method && d.method !== (p.payment_method ?? '')) patch.payment_method = d.method
  if (d.reference.trim() !== (p.transaction_reference ?? '').trim()) patch.transaction_reference = d.reference.trim()
  if (d.note.trim() !== (p.admin_note ?? '').trim()) patch.admin_note = d.note.trim()

  const changed = Object.keys(patch).length > 0
  const moneyChanged = approved && (patch.amount_bdt !== undefined || patch.usd_rate !== undefined)

  let newUsd: string | null = null
  let deltaUsd: string | null = null
  if (approved && error == null) {
    newUsd = convertForeignPaymentToUsdAtEntry(d.amount, d.rate)
    if (newUsd != null && p.amount_usd != null) deltaUsd = dec(newUsd).minus(dec(String(p.amount_usd))).toFixed(2)
  }

  if (error == null && changed && p.status !== 'PENDING' && d.reason.trim() === '') {
    error = 'Give a reason for the change.'
  }
  if (d.reason.trim() !== '') patch.reason = d.reason.trim()

  return { patch, changed, moneyChanged, newUsd, deltaUsd, error }
}
