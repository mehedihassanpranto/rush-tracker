import { describe, expect, it } from 'vitest'
import { canEditPayment, draftFor, planPaymentEdit } from './edit'
import type { EditablePayment } from './edit'

const approved: EditablePayment = {
  status: 'APPROVED', amount_bdt: 13400, usd_rate: 134, amount_usd: 100,
  payment_method: 'bKash', transaction_reference: 'TX1', admin_note: null,
}

describe('planPaymentEdit', () => {
  it('sends only what changed', () => {
    const plan = planPaymentEdit(approved, { ...draftFor(approved), method: 'UCB', reason: 'wrong bank' })
    expect(plan.patch).toEqual({ payment_method: 'UCB', reason: 'wrong bank' })
    expect(plan.moneyChanged).toBe(false)
    expect(plan.error).toBeNull()
  })

  it("an approved payment's amount change corrects its dollars", () => {
    const plan = planPaymentEdit(approved, { ...draftFor(approved), amount: '12060', reason: 'proof shows 12,060' })
    expect(plan.patch.amount_bdt).toBe(12060)
    expect(plan.moneyChanged).toBe(true)
    expect(plan.newUsd).toBe('90.00')
    expect(plan.deltaUsd).toBe('-10.00')
  })

  it('a rate change alone corrects the dollars too', () => {
    const plan = planPaymentEdit(approved, { ...draftFor(approved), rate: '130', reason: 'agreed rate' })
    expect(plan.patch).toEqual({ usd_rate: 130, reason: 'agreed rate' })
    expect(plan.newUsd).toBe('103.08')
    expect(plan.deltaUsd).toBe('3.08')
  })

  it('numbers that arrive as numbers are not "changes"', () => {
    expect(planPaymentEdit(approved, draftFor(approved)).changed).toBe(false)
    expect(planPaymentEdit(approved, { ...draftFor(approved), amount: '13400.00' }).changed).toBe(false)
  })

  it('a settled payment needs a reason; a pending one does not', () => {
    expect(planPaymentEdit(approved, { ...draftFor(approved), amount: '1' }).error).toBe('Give a reason for the change.')
    const rejected: EditablePayment = { ...approved, status: 'REJECTED', usd_rate: null, amount_usd: null }
    expect(planPaymentEdit(rejected, { ...draftFor(rejected), amount: '500' }).error).toBe('Give a reason for the change.')
    const pending: EditablePayment = { ...rejected, status: 'PENDING' }
    const plan = planPaymentEdit(pending, { ...draftFor(pending), amount: '500' })
    expect(plan.error).toBeNull()
    expect(plan.patch).toEqual({ amount_bdt: 500 })
    expect(plan.newUsd).toBeNull() // converted at approval
  })

  it('refuses a zero amount or rate', () => {
    expect(planPaymentEdit(approved, { ...draftFor(approved), amount: '0' }).error).toMatch(/amount/)
    expect(planPaymentEdit(approved, { ...draftFor(approved), rate: '' }).error).toMatch(/rate/)
  })

  it('clearing the reference or note sends an empty string', () => {
    const plan = planPaymentEdit(approved, { ...draftFor(approved), reference: ' ', reason: 'x' })
    expect(plan.patch.transaction_reference).toBe('')
  })
})

describe('canEditPayment', () => {
  const owner = { role: 'SUPER_ADMIN' as const, permissions: [] }
  const approver = { role: 'ADMIN' as const, permissions: ['payments.approve' as never] }
  const viewer = { role: 'ADMIN' as const, permissions: [] }
  it('pending: anyone who can approve payments', () => {
    expect(canEditPayment(owner, 'PENDING')).toBe(true)
    expect(canEditPayment(approver, 'PENDING')).toBe(true)
    expect(canEditPayment(viewer, 'PENDING')).toBe(false)
  })
  it('approved, rejected, cancelled: the Super Admin only', () => {
    for (const s of ['APPROVED', 'REJECTED', 'CANCELLED'] as const) {
      expect(canEditPayment(owner, s)).toBe(true)
      expect(canEditPayment(approver, s)).toBe(false)
    }
  })
})
