import { describe, expect, it } from 'vitest'
import { accountPosition, advanceMovePreview, remainingCreditDisplay } from './consumption'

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
