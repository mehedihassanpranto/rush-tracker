import { describe, expect, it } from 'vitest'
import {
  bdtAtClientRates,
  convertForeignPaymentToUsdAtEntry,
  formatBdtOf,
  rateNote,
  sumUsd,
  usableRate,
  usdToBdt,
} from './currency'
import { dec, formatBdt } from './money'

describe('usdToBdt — the one taka formula', () => {
  it('is exactly usd × rate, rounded only when shown', () => {
    expect(usdToBdt('1263.62', '134')).toBe(dec('1263.62').times('134').toString())
    expect(usdToBdt('1263.62', '134')).toBe('169325.08')
    // Not rounded here — 0.01 × 133.3333 keeps every digit …
    expect(usdToBdt('0.01', '133.3333')).toBe('1.333333')
    // … and formatBdt rounds once, at display.
    expect(formatBdt(usdToBdt('0.01', '133.3333')!)).toBe('৳1.33')
  })

  it('rounds half up at display, even where a float would not', () => {
    // 1.005 is 1.00499999… as a float; decimal rounding keeps it 1.01.
    expect(formatBdt('1.005')).toBe('৳1.01')
  })
})

describe('a missing, zero or invalid rate shows dollars only', () => {
  for (const rate of [null, undefined, '', '0', 0, '-5', 'abc']) {
    it(`rate ${JSON.stringify(rate)}`, () => {
      expect(usableRate(rate)).toBeNull()
      expect(usdToBdt('100', rate)).toBeNull()
      expect(formatBdtOf('100', rate)).toBeNull()
      expect(convertForeignPaymentToUsdAtEntry('13400', rate)).toBeNull()
      expect(rateNote(rate)).toBe('BDT rate unavailable')
    })
  }

  it('names the rate when there is one', () => {
    expect(rateNote('134.0000')).toBe('Rate: 1 USD = ৳134')
    expect(rateNote('133.25')).toBe('Rate: 1 USD = ৳133.25')
  })
})

describe('changing the rate moves taka, never dollars', () => {
  it('same dollars, two rates', () => {
    const dueUsd = '144.72'
    const at134 = usdToBdt(dueUsd, '134')
    const at140 = usdToBdt(dueUsd, '140')
    expect(at134).toBe('19392.48')
    expect(at140).toBe('20260.8')
    // The dollar figure is an input, not derived from taka — it can't move.
    expect(dueUsd).toBe('144.72')
  })

  it('a payment converted at entry keeps its dollars when the rate changes later', () => {
    const credited = convertForeignPaymentToUsdAtEntry('13400', '134')
    expect(credited).toBe('100.00')
    // Later rate changes only change what that stored $100 shows as in taka.
    expect(usdToBdt(credited!, '140')).toBe('14000')
    expect(credited).toBe('100.00')
  })

  it('converts at entry like approve_payment: round(bdt ÷ rate, 2) half up', () => {
    expect(convertForeignPaymentToUsdAtEntry('1000', '133')).toBe('7.52') // 7.5187…
    expect(convertForeignPaymentToUsdAtEntry('100.5', '100')).toBe('1.01') // 1.005
  })
})

describe('totals', () => {
  const clients = [
    { usd: '144.72', rate: '134' },
    { usd: '80.84', rate: '134' },
    { usd: '130.00', rate: '130' },
    { usd: '37.00', rate: '136' },
    { usd: '0.00', rate: '140' },
  ]

  it('the agency dollar total is the exact sum of client dollar dues', () => {
    expect(sumUsd(clients.map((c) => c.usd))).toBe('392.56')
    // Cent amounts never drift, however many are added.
    expect(sumUsd(Array.from({ length: 1000 }, () => '0.01'))).toBe('10.00')
  })

  it('agency taka = Σ (each client dollars × its own rate), rounded once', () => {
    const { bdt, missingRate } = bdtAtClientRates(clients)
    const expected = dec('144.72').times(134).plus(dec('80.84').times(134)).plus(dec('130').times(130)).plus(dec('37').times(136))
    expect(bdt).toBe(expected.toString())
    expect(missingRate).toBe(0)
  })

  it('a single client’s taka comes from its dollar total, not summed row taka', () => {
    // Three rows billed at different past rates: taka recorded per row sums
    // to 3,950 — but the due is $30 owed, shown at today's rate.
    const rows = [
      { usd: '10.00', bdtAtTheTime: '1300' },
      { usd: '10.00', bdtAtTheTime: '1320' },
      { usd: '10.00', bdtAtTheTime: '1330' },
    ]
    const totalUsd = sumUsd(rows.map((r) => r.usd))
    expect(usdToBdt(totalUsd, '134')).toBe('4020')
    expect(usdToBdt(totalUsd, '134')).not.toBe(sumUsd(rows.map((r) => r.bdtAtTheTime)))
  })

  it('a client without a usable rate is left out of the taka total and counted', () => {
    const { bdt, missingRate } = bdtAtClientRates([
      { usd: '10.00', rate: '130' },
      { usd: '5.00', rate: '0' },
      { usd: '0.00', rate: null }, // owes nothing — not "missing"
    ])
    expect(bdt).toBe('1300')
    expect(missingRate).toBe(1)
  })
})
