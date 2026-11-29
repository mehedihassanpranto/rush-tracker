import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { auth, fixtures } from './support/fixtures'
import { loadE2EEnv } from './support/env'
import { adminClient } from './support/seed'

/**
 * Meta Due alerts (2026-11-29, migration 000070): Meta Due is marked red from
 * $50, and the hourly check (/api/cron/meta-due) is guarded, recorded, and
 * shown on System health. Two throwaway linked accounts are added to agency A
 * with saved Meta figures ($75 and $40 due) and removed in afterAll.
 */
const CRON_SECRET = 'e2e-disabled'
const ids: Array<string> = []
let names: Array<string> = []

function watchErrors(page: Page) {
  const errors: Array<string> = []
  const THIRD_PARTY = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('requestfailed', (r) => {
    if (!THIRD_PARTY.test(r.url())) errors.push(`requestfailed: ${r.url()}`)
  })
  page.on('console', (m) => {
    if (m.type() === 'error' && !/^Failed to load resource: net::/.test(m.text())) errors.push(`console: ${m.text()}`)
  })
  return errors
}

async function shoot(page: Page, name: string) {
  await page.screenshot({ path: `test-results/${name}-light.png`, fullPage: true })
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  await page.waitForTimeout(300)
  await page.screenshot({ path: `test-results/${name}-dark.png`, fullPage: true })
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(300)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow, 'horizontal page scroll at 390px').toBeLessThanOrEqual(0)
  await page.screenshot({ path: `test-results/${name}-phone.png`, fullPage: true })
  await page.setViewportSize({ width: 1280, height: 720 })
}

test.beforeAll(async () => {
  const f = fixtures()
  const admin = adminClient(loadE2EEnv())
  names = [`ZZ E2E Due High ${f.run}`, `ZZ E2E Due Low ${f.run}`]
  const now = new Date().toISOString()
  const { data, error } = await admin
    .from('ad_accounts')
    .insert(
      [75, 40].map((due, i) => ({
        name: names[i],
        platform: 'META',
        is_platform: false,
        organization_id: f.orgA,
        usd_rate: 0,
        external_account_id: `act_e2e_due_${i}_${f.run}`,
        meta_balance: due,
        meta_amount_spent: 100,
        meta_spend_cap: 500,
        meta_currency: 'USD',
        meta_refreshed_at: now,
      })),
    )
    .select('id')
  if (error) throw new Error(error.message)
  ids.push(...(data ?? []).map((r) => r.id as string))
})

test.afterAll(async () => {
  if (ids.length === 0) return
  const admin = adminClient(loadE2EEnv())
  await admin.from('ad_accounts').delete().in('id', ids)
})

test.describe('the agency', () => {
  test.use(auth('agencyA'))

  test('sees Meta Due in red from $50', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto('/agency/ad-accounts')
    await page.waitForLoadState('networkidle')
    const high = page.getByRole('row').filter({ hasText: names[0] })
    const low = page.getByRole('row').filter({ hasText: names[1] })
    await expect(high.getByRole('cell', { name: '$75.00' })).toHaveClass(/text-danger/)
    await expect(low.getByRole('cell', { name: '$40.00' })).not.toHaveClass(/text-danger/)
    await shoot(page, 'meta-due-agency-list')
    expect(errors).toEqual([])
  })
})

test('the hourly check refuses a missing secret, and records its run', async ({ request }) => {
  expect((await request.get('/api/cron/meta-due')).status()).toBe(401)

  const since = new Date().toISOString()
  const res = await request.get('/api/cron/meta-due', {
    headers: { authorization: `Bearer ${CRON_SECRET}` },
    timeout: 120_000,
  })
  expect([200, 502]).toContain(res.status())

  const admin = adminClient(loadE2EEnv())
  const { data } = await admin
    .from('cron_runs')
    .select('status, finished_at, summary')
    .eq('job', 'meta-due')
    .gte('started_at', since)
  expect(data?.length).toBe(1)
  expect(data![0].finished_at).not.toBeNull()
  // Agency A has no Meta credentials, so its throwaway accounts can't be read
  // and keep their saved figures — no alert from a figure Meta never gave.
  const summary = data![0].summary as { checked: number; due_alerts: number }
  expect(summary.checked).toBeGreaterThanOrEqual(2)
  expect(summary.due_alerts).toBe(0)
  const { data: kept } = await admin.from('ad_accounts').select('meta_due_alerted_step').in('id', ids)
  expect(kept?.map((k) => k.meta_due_alerted_step)).toEqual([0, 0])
})

test.describe('System health', () => {
  test.use(auth('platform'))

  test('shows the hourly Meta Due check next to the daily sync', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto('/platform/health')
    await expect(page.getByText('Daily Meta sync')).toBeVisible()
    const card = page.locator('[data-slot="card"]').filter({ hasText: 'Hourly Meta Due check' })
    await expect(card).toBeVisible()
    await expect(card.getByText('Last success')).toBeVisible()
    await shoot(page, 'meta-due-health')
    expect(errors).toEqual([])
  })
})
