import { describe, expect, it } from 'vitest'
import {
  accountPosition,
  advanceMovePreview,
  assignedBreakdown,
  assignedBreakdownText,
  assignedPartOf,
  bdtOf,
  billableBdtOf,
  receivedBdtOf,
  remainingCreditDisplay,
} from './consumption'

const f = (due: string, advance: string, dueBdt: string | null = null, advanceBdt: string | null = null) => ({
  due_usd: due,
  advance_usd: advance,
  due_bdt: dueBdt,
  advance_bdt: advanceBdt,
})

describe('accountPosition — the headline that replaces Net Credit', () => {
  it('a due reads "owes" with its taka', () => {
    expect(accountPosition(f('52.69', '0.00', '7060.46', '0.00'))).toEqual({
      kind: 'OWES', usd: '52.69', bdt: '7060.46', alsoAdvanceUsd: null, alsoAdvanceBdt: null,
    })
  })

  it('an advance reads "prepaid" — the next $X of usage is already paid', () => {
    expect(accountPosition(f('0.00', '301.42', '0.00', '40390.28'))).toEqual({
      kind: 'PREPAID', usd: '301.42', bdt: '40390.28', alsoAdvanceUsd: null, alsoAdvanceBdt: null,
    })
  })

  it('nothing owed and nothing ahead is settled', () => {
    expect(accountPosition(f('0', '0')).kind).toBe('SETTLED')
    expect(accountPosition(f('0.00', '0.00')).usd).toBe('0.00')
  })

  it('a client with a due on one account and an advance on another still owes — never netted', () => {
    const p = accountPosition(f('20.00', '15.00', '2400.00', '1800.00'))
    expect(p.kind).toBe('OWES')
    expect(p.usd).toBe('20.00')
    expect(p.alsoAdvanceUsd).toBe('15.00')
    expect(p.alsoAdvanceBdt).toBe('1800.00')
  })

  it('accepts numbers at runtime (Supabase numerics arrive as JS numbers)', () => {
    const p = accountPosition({ due_usd: 26.36 as unknown as string, advance_usd: 0 as unknown as string, due_bdt: null, advance_bdt: null })
    expect(p).toMatchObject({ kind: 'OWES', usd: '26.36' })
  })
})

describe('remainingCreditDisplay', () => {
  it('a negative remaining is "Overspent" by the absolute amount', () => {
    expect(remainingCreditDisplay('-26.17')).toEqual({ overspent: true, usd: '26.17' })
  })
  it('zero and positive stay as they are', () => {
    expect(remainingCreditDisplay('0')).toEqual({ overspent: false, usd: '0.00' })
    expect(remainingCreditDisplay('446.14')).toEqual({ overspent: false, usd: '446.14' })
  })
})

describe('advanceMovePreview', () => {
  it('previews the source advance and target due after a move', () => {
    expect(advanceMovePreview({ advance_usd: '30', due_usd: '0' }, { advance_usd: '0', due_usd: '20' }, '20')).toEqual({
      sourceAdvanceAfter: '10.00', targetDueAfter: '0.00', valid: true,
    })
    expect(advanceMovePreview({ advance_usd: '30', due_usd: '0' }, { advance_usd: '0', due_usd: '20' }, '25').valid).toBe(false)
  })
})

describe('assignedBreakdown — Credit Assigned reconciled with the limits approved', () => {
  it('puts each entry type in one part', () => {
    expect(assignedPartOf('LIMIT_APPROVAL', 'LIMIT_REQUEST')).toBe('limits_approved_usd')
    expect(assignedPartOf('CREDIT_ASSIGNMENT', 'LIMIT_REQUEST')).toBe('limits_approved_usd')
    expect(assignedPartOf('CREDIT_ASSIGNMENT', 'CUTOVER')).toBe('opening_usd')
    expect(assignedPartOf('ASSIGNMENT_REVERSAL', 'ASSIGNMENT')).toBe('released_usd')
    expect(assignedPartOf('CREDIT_ADJUSTMENT', null)).toBe('credit_adjustments_usd')
    expect(assignedPartOf('CREDIT_TRANSFER_IN', null)).toBe('moved_usd')
    expect(assignedPartOf('CREDIT_TRANSFER_OUT', null)).toBe('moved_usd')
    expect(assignedPartOf('SOMETHING_NEW', null)).toBe('other_usd')
  })

  it('the parts always add up to Credit Assigned', () => {
    const b = assignedBreakdown([
      { part: 'limits_approved_usd', assigned: 280 },
      { part: 'limits_approved_usd', assigned: 280 },
      { part: 'limits_approved_usd', assigned: -280 }, // a reversed duplicate approval
      { part: 'opening_usd', assigned: '0.81' },
      { part: 'released_usd', assigned: '-20.76' },
      { part: 'credit_adjustments_usd', assigned: 5 },
      { part: 'moved_usd', assigned: -50 },
      { part: 'moved_usd', assigned: 50 },
    ])
    expect(b).toEqual({
      assigned_usd: '265.05',
      limits_approved_usd: '280.00',
      opening_usd: '0.81',
      released_usd: '-20.76',
      credit_adjustments_usd: '5.00',
      moved_usd: '0.00',
      other_usd: '0.00',
    })
  })

  it('names only the parts that are not zero', () => {
    const zero = {
      assigned_usd: '0.00', limits_approved_usd: '0.00', opening_usd: '0.00', released_usd: '0.00',
      credit_adjustments_usd: '0.00', moved_usd: '0.00', other_usd: '0.00',
    }
    expect(assignedBreakdownText({ ...zero, assigned_usd: '25198.83', limits_approved_usd: '25198.83' }))
      .toBe('Limits approved $25,198.83')
    expect(assignedBreakdownText({ ...zero, limits_approved_usd: '410.00', released_usd: '-20.76', opening_usd: '0.81' }))
      .toBe('Limits approved $410.00 · +$0.81 opening credit at the switch · −$20.76 returned on release')
  })
})

describe('taka figures', () => {
  it('BDT is USD × the rate, to the paisa', () => {
    expect(bdtOf('24717.31', '134')).toBe('3312119.54')
    expect(bdtOf('7.77', '133.33')).toBe('1035.97')
    expect(bdtOf('10', null)).toBeNull()
  })

  it("a client's billable taka is the sum of each account's, at its own rate", () => {
    expect(billableBdtOf([
      { billable_usd: '60.00', billable_bdt: '7200.00' },
      { billable_usd: '7.77', billable_bdt: '1035.97' },
      { billable_usd: '0.00', billable_bdt: null }, // no billing, no rate needed
    ])).toBe('8235.97')
    expect(billableBdtOf([{ billable_usd: '5.00', billable_bdt: null }])).toBeNull()
  })

  it('taka received nets refunds and reversals', () => {
    expect(receivedBdtOf([
      { credit_bdt: 9600, debit_bdt: 0 }, // payment
      { credit_bdt: '1300.50', debit_bdt: 0 }, // payment
      { credit_bdt: 0, debit_bdt: 1300.5 }, // its reversal
      { credit_bdt: 0, debit_bdt: '600' }, // a refund (pay back)
    ])).toBe('9000.00')
  })
})
