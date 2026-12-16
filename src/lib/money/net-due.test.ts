import { describe, expect, it } from 'vitest'
import {
  accountAdCreditUsd,
  accountOverLimitUsd,
  clientPayableView,
  netDueFigures,
  receivableView,
  sumNetDueFigures,
} from './net-due'

describe('accountAdCreditUsd', () => {
  it('is spend cap minus spent when the cap matches the limit, accepting runtime numbers', () => {
    expect(accountAdCreditUsd({ currency: 'USD', spend_cap: 500, amount_spent: '121.75', limit_usd: 500 })).toBe('378.25')
  })
  it('never goes negative for an overspent account', () => {
    expect(accountAdCreditUsd({ currency: 'USD', spend_cap: '100', amount_spent: '130', limit_usd: '100' })).toBe('0.00')
  })
  it('stops at the billed limit when the cap was raised in Meta', () => {
    // Limit $473.83, cap raised to $500 directly in Meta, $496.63 spent: the
    // old formula gave the client $3.37 of credit it never paid for.
    const a = { currency: 'USD', spend_cap: '500', amount_spent: '496.63', limit_usd: '473.83' }
    expect(accountAdCreditUsd(a)).toBe('0.00')
    expect(accountOverLimitUsd(a)).toBe('22.80')
  })
  it('stops at the Meta cap when the cap is below the limit', () => {
    const a = { currency: 'USD', spend_cap: '214.32', amount_spent: '18.21', limit_usd: '264.32' }
    expect(accountAdCreditUsd(a)).toBe('196.11')
    expect(accountOverLimitUsd(a)).toBe('0.00')
  })
  it("doesn't count non-USD accounts or accounts without a spend cap", () => {
    expect(accountAdCreditUsd({ currency: 'BDT', spend_cap: '100', amount_spent: '0', limit_usd: 100 })).toBeNull()
    expect(accountAdCreditUsd({ currency: 'USD', spend_cap: null, amount_spent: '0', limit_usd: 100 })).toBeNull()
    expect(accountAdCreditUsd({ currency: null, spend_cap: null, amount_spent: null, limit_usd: 0 })).toBeNull()
    expect(accountOverLimitUsd({ currency: 'BDT', spend_cap: '100', amount_spent: '200', limit_usd: 100 })).toBeNull()
  })
})

describe('netDueFigures', () => {
  it("matches the owner's worked example (DF IT Solutions)", () => {
    const f = netDueFigures({ grossDueBdt: '154162', grossDueUsd: '1263.62', adCreditUsd: '927.94', adCreditBdt: '113208.68' })
    expect(f.netUsd).toBe('335.68')
    expect(f.netBdt).toBe('40953.32')
  })
  it('adds spend over the billed limit to what the client owes', () => {
    // Due ৳41,177.22 ($307.29 at 134), $22.80 spent over one account's
    // limit, $489.85 unused within billed limits.
    const f = netDueFigures({
      grossDueBdt: '41177.22', grossDueUsd: '307.29',
      adCreditUsd: '489.85', adCreditBdt: '65639.90',
      overLimitUsd: '22.80', overLimitBdt: '3055.20',
    })
    expect(f.netUsd).toBe('-159.76')
    expect(f.netBdt).toBe('-21407.48')
    expect(f.overLimitUsd).toBe('22.80')
  })
  it('treats a missing over-limit figure as zero', () => {
    expect(netDueFigures({ grossDueBdt: '0', grossDueUsd: '10', adCreditUsd: '4', adCreditBdt: '0' })).toMatchObject({ overLimitUsd: '0.00', netUsd: '6.00' })
  })
  it('goes negative when credit exceeds the due', () => {
    expect(netDueFigures({ grossDueBdt: '0', grossDueUsd: '0', adCreditUsd: '50', adCreditBdt: '6100' }).netUsd).toBe('-50.00')
  })
  it('sums clients', () => {
    const a = netDueFigures({ grossDueBdt: '1220', grossDueUsd: '10', adCreditUsd: '4', adCreditBdt: '488', unreadAccounts: 1 })
    const b = netDueFigures({ grossDueBdt: '0', grossDueUsd: '0', adCreditUsd: '6', adCreditBdt: '732', overLimitUsd: '2', overLimitBdt: '244' })
    expect(sumNetDueFigures([a, b])).toMatchObject({ grossDueUsd: '10.00', adCreditUsd: '10.00', overLimitUsd: '2.00', netUsd: '2.00', netBdt: '244.00', unreadAccounts: 1 })
    expect(sumNetDueFigures([]).netUsd).toBe('0.00')
  })
})

describe('views', () => {
  it('client: payable floors at 0 and shows the surplus as credit', () => {
    expect(clientPayableView('335.68')).toEqual({ payable: '335.68', creditBalance: null })
    expect(clientPayableView('-50')).toEqual({ payable: '0.00', creditBalance: '50.00' })
    expect(clientPayableView('0')).toEqual({ payable: '0.00', creditBalance: null })
  })
  it('agency: a negative net is a Net Credit with a positive amount', () => {
    expect(receivableView('335.68')).toEqual({ kind: 'receivable', amount: '335.68' })
    expect(receivableView('-50')).toEqual({ kind: 'credit', amount: '50.00' })
  })
})
