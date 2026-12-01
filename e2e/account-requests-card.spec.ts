import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { auth, fixtures } from './support/fixtures'
import { loadE2EEnv } from './support/env'
import { adminClient } from './support/seed'

/**
 * The agency's "Ad account requests" box on Ad Accounts (2026-12-01): one
 * line per request, collapsible, open by default only while one is pending,
 * and the open/closed choice is remembered. Seven throwaway requests for
 * agency A, removed in afterAll.
 */
const ids: Array<string> = []
let pendingId = ''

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
  const { data: acct } = await admin
    .from('ad_accounts')
    .select('id')
    .eq('name', f.accountAName)
    .single()
  const base = { organization_id: f.orgA, requested_by: f.users.agencyA.id }
  const rows = [
    ...[1, 2, 3, 4, 5].map((i) => ({
      ...base,
      notes: i === 1 ? 'A new account for the DF IT campaign — please name it after the client and set a $500 cap' : `account ${i}`,
      status: 'FULFILLED',
      fulfilled_ad_account_id: acct!.id,
      decided_at: new Date().toISOString(),
    })),
    { ...base, notes: 'one more', status: 'REJECTED', decision_reason: 'No pool accounts free this week', decided_at: new Date().toISOString() },
    { ...base, notes: 'urgent: new account for a new client', status: 'PENDING' },
  ]
  const { data, error } = await admin.from('platform_account_requests').insert(rows).select('id, status')
  if (error) throw new Error(error.message)
  ids.push(...(data ?? []).map((r) => r.id as string))
  pendingId = (data ?? []).find((r) => r.status === 'PENDING')!.id as string
})

test.afterAll(async () => {
  if (ids.length) await adminClient(loadE2EEnv()).from('platform_account_requests').delete().in('id', ids)
})

test.describe.serial('ad account requests box', () => {
  test.use(auth('agencyA'))

  test('opens while a request is pending, one line each, and remembers Hide', async ({ page }) => {
    await page.goto('/agency/ad-accounts')
    await page.waitForLoadState('networkidle')
    const toggle = page.getByRole('button', { name: /Ad account requests/ })
    await expect(toggle).toContainText('1 pending')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const rows = page.locator('#account-requests-list > li')
    // The pending one plus the 5 most recent resolved ones.
    await expect(rows).toHaveCount(6)
    await expect(rows.first()).toContainText('Withdraw')
    await shoot(page, 'account-requests-open')
    // One line on a laptop (the pending row is the Withdraw button tall).
    const heights = await rows.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)))
    for (const h of heights) expect(h, `row heights ${heights.join(', ')}`).toBeLessThan(56)

    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(rows).toHaveCount(0)
    await page.reload()
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('button', { name: /Ad account requests/ })).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByRole('button', { name: /Ad account requests/ })).toContainText('1 pending')
  })

  test('with nothing pending it starts closed and names the latest', async ({ page }) => {
    await adminClient(loadE2EEnv())
      .from('platform_account_requests')
      .update({ status: 'CANCELLED', cancelled_at: new Date().toISOString() })
      .eq('id', pendingId)
    await page.goto('/agency/ad-accounts')
    await page.evaluate(() => window.localStorage.removeItem('rt.agency.accountRequests.open'))
    await page.reload()
    await page.waitForLoadState('networkidle')
    const toggle = page.getByRole('button', { name: /Ad account requests/ })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(toggle).toContainText('Latest:')
    await shoot(page, 'account-requests-closed')
    await toggle.click()
    await expect(page.locator('#account-requests-list > li')).toHaveCount(5)
  })
})
