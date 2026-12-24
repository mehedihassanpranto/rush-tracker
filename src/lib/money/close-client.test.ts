import { describe, expect, it } from 'vitest'
import { closeClientSummary, usdToBdt } from './close-client'

describe('closeClientSummary', () => {
  const accounts = [
    { unusedUsd: '120.00', overUsd: '0.00' },
    { unusedUsd: '0.00', overUsd: '50.00' },
    { unusedUsd: '30.50', overUsd: '0.00' },
  ]

  it('credits the unused balance and charges spend past the limit', () => {
    const s = closeClientSummary({ dueUsd: '100.00', accounts, chargeOver: true })
    expect(s).toEqual({
      dueUsd: '100.00',
      creditedUsd: '150.50',
      overUsd: '50.00',
      chargedUsd: '50.00',
      balanceUsd: '-0.50',
      paybackUsd: '0.50',
      owedByClientUsd: '0.00',
    })
  })

  it('leaves spend past the limit unbilled when told not to charge it', () => {
    const s = closeClientSummary({ dueUsd: '100.00', accounts, chargeOver: false })
    expect(s.chargedUsd).toBe('0.00')
    expect(s.overUsd).toBe('50.00')
    expect(s.balanceUsd).toBe('-50.50')
    expect(s.paybackUsd).toBe('50.50')
  })

  it('reports what the client still owes when the due outweighs the credit', () => {
    const s = closeClientSummary({
      dueUsd: '400.00',
      accounts: [{ unusedUsd: '25.00', overUsd: '0.00' }],
      chargeOver: true,
    })
    expect(s.balanceUsd).toBe('375.00')
    expect(s.owedByClientUsd).toBe('375.00')
    expect(s.paybackUsd).toBe('0.00')
  })

  it('pays back a credit the client already holds, with no accounts left', () => {
    const s = closeClientSummary({ dueUsd: '-42.10', accounts: [], chargeOver: true })
    expect(s.paybackUsd).toBe('42.10')
    expect(s.creditedUsd).toBe('0.00')
  })

  it('settles exactly to zero', () => {
    const s = closeClientSummary({
      dueUsd: '10.00',
      accounts: [{ unusedUsd: '10.00', overUsd: '0.00' }],
      chargeOver: true,
    })
    expect(s.balanceUsd).toBe('0.00')
    expect(s.paybackUsd).toBe('0.00')
    expect(s.owedByClientUsd).toBe('0.00')
  })
})

describe('usdToBdt', () => {
  it('converts to the paisa', () => {
    expect(usdToBdt('317.47', '134')).toBe('42540.98')
    expect(usdToBdt('0.01', '133.3333')).toBe('1.33')
  })
})
