import { describe, expect, it } from 'vitest'
import { metaDueAlertText, metaDueStep, metaDueStepChange } from './meta-due-alert'
import { META_DUE_THRESHOLD } from './thresholds'

describe('metaDueStep', () => {
  it('is 0 under $50 and counts whole $50 steps from there', () => {
    expect(metaDueStep('49.99', 'USD')).toBe(0)
    expect(metaDueStep('50', 'USD')).toBe(1)
    expect(metaDueStep(99.99, 'USD')).toBe(1)
    expect(metaDueStep('100.00', 'USD')).toBe(2)
    expect(metaDueStep('149.25', 'USD')).toBe(2)
    expect(metaDueStep('150', 'USD')).toBe(3)
    expect(metaDueStep('1000', 'USD')).toBe(20)
  })

  it('is 0 for other currencies, missing figures and credits', () => {
    expect(metaDueStep('500', 'BDT')).toBe(0)
    expect(metaDueStep('500', null)).toBe(0)
    expect(metaDueStep(null, 'USD')).toBe(0)
    expect(metaDueStep('', 'USD')).toBe(0)
    expect(metaDueStep('abc', 'USD')).toBe(0)
    expect(metaDueStep('-75', 'USD')).toBe(0)
  })

  it('starts alerting exactly where the red mark starts', () => {
    expect(metaDueStep(META_DUE_THRESHOLD, 'USD')).toBe(1)
    expect(metaDueStep(META_DUE_THRESHOLD - 0.01, 'USD')).toBe(0)
  })
})

describe('metaDueStepChange', () => {
  it('alerts on a climb, re-arms on a drop, and stays quiet otherwise', () => {
    expect(metaDueStepChange(0, 1)).toBe('raised')
    expect(metaDueStepChange(1, 3)).toBe('raised')
    expect(metaDueStepChange(3, 0)).toBe('lowered')
    expect(metaDueStepChange(2, 2)).toBeNull()
  })
})

describe('metaDueAlertText', () => {
  it('names the step reached and the current due', () => {
    const text = metaDueAlertText({ accountCode: 'ADA-0012', name: 'Shop BD', step: 3, metaDue: '152.3' })
    expect(text).toContain('ADA-0012 "Shop BD"')
    expect(text).toContain('reached $150.00')
    expect(text).toContain('$152.30 is now owed to Meta')
  })
})
