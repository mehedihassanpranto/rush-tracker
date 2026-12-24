import { expect, test } from '@playwright/test'
import { auth, fixtures } from './support/fixtures'
import { loadE2EEnv } from './support/env'
import { adminClient } from './support/seed'
import type { Page } from '@playwright/test'

/**
 * Payments list and detail show the USD rate and the dollars credited
 * (owner, 2026-12-24) — set when a payment is approved (000072); a pending
 * payment has neither yet.
 */

let clientId = ''
let approvedNumber = ''
let approvedId = ''
let pendingNumber = ''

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

test.beforeAll(async () => {
  const admin = adminClient(loadE2EEnv())
  const f = fixtures()
  const { data: client, error } = await admin
    .from('clients')
    .insert({ name: `ZZ E2E payments usd ${f.run}`, organization_id: f.orgA, usd_rate: 134, segment: 'postpaid', status: 'ACTIVE' })
    .select('id')
    .single()
  if (error) throw new Error(error.message)
  clientId = client.id as string

  const { data: rows, error: payErr } = await admin
    .from('payments')
    .insert([
      {
        client_id: client.id, organization_id: f.orgA, amount_bdt: 13_350, usd_rate: 133.5, amount_usd: 100,
        payment_method: 'bKash', status: 'APPROVED', reviewed_at: new Date().toISOString(),
      },
      { client_id: client.id, organization_id: f.orgA, amount_bdt: 5_000, payment_method: 'UCB', status: 'PENDING' },
    ])
    .select('id, payment_number, status')
  if (payErr) throw new Error(payErr.message)
  const approved = rows.find((r) => r.status === 'APPROVED')!
  approvedNumber = approved.payment_number as string
  approvedId = approved.id as string
  pendingNumber = rows.find((r) => r.status === 'PENDING')!.payment_number as string
})

// An extra active client in agency A changes the plan usage that
// subscription.spec.ts checks ("1 / 5") — remove it.
test.afterAll(async () => {
  if (!clientId) return
  const admin = adminClient(loadE2EEnv())
  await admin.from('payments').delete().eq('client_id', clientId)
  await admin.from('notifications').delete().eq('client_id', clientId)
  await admin.from('audit_logs').delete().eq('entity_id', clientId)
  await admin.from('clients').delete().eq('id', clientId)
})

test.describe('payments in dollars', () => {
  test.use(auth('agencyA'))

  test('the list shows the USD rate and dollars after the amount', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto('/agency/payments')
    // Click only once hydrated — an earlier click is lost and the list stays
    // on its default Pending tab.
    await page.waitForLoadState('networkidle')
    const all = page.getByRole('button', { name: 'All', exact: true })
    await all.click()
    await expect(page.getByRole('row').filter({ hasText: approvedNumber })).toBeVisible()

    const headers = page.getByRole('columnheader')
    await expect(headers.nth(2)).toHaveText('Amount')
    await expect(headers.nth(3)).toHaveText('USD rate')
    await expect(headers.nth(4)).toHaveText('USD')

    const approved = page.getByRole('row').filter({ hasText: approvedNumber })
    await expect(approved.getByRole('cell').nth(2)).toHaveText('৳13,350')
    await expect(approved.getByRole('cell').nth(3)).toHaveText('৳133.5')
    await expect(approved.getByRole('cell').nth(4)).toHaveText('$100.00')

    const pending = page.getByRole('row').filter({ hasText: pendingNumber })
    await expect(pending.getByRole('cell').nth(3)).toHaveText('—')
    await expect(pending.getByRole('cell').nth(4)).toHaveText('—')

    await page.screenshot({ path: 'test-results/payments-usd-light.png' })
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
    await page.waitForTimeout(300)
    await page.screenshot({ path: 'test-results/payments-usd-dark.png' })
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
    expect(errors).toEqual([])
  })

  test('the detail page shows the rate and dollars credited', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto(`/agency/payments/${approvedId}`)
    await expect(page.getByText('USD rate')).toBeVisible()
    await expect(page.getByText('৳133.5', { exact: true })).toBeVisible()
    await expect(page.getByText('USD credited')).toBeVisible()
    await expect(page.getByText('$100.00', { exact: true })).toBeVisible()
    expect(errors).toEqual([])
  })

  test('the Payment Collection report has the rate and dollars too', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto('/agency/reports')
    await page.waitForLoadState('networkidle')
    await page.getByRole('combobox').first().click()
    await page.getByRole('option', { name: 'Payment Collection Report' }).click()
    const row = page.getByRole('row').filter({ hasText: approvedNumber })
    await expect(row).toBeVisible()
    await expect(page.getByRole('columnheader', { name: 'USD rate' })).toBeVisible()
    await expect(row.getByText('৳133.5', { exact: true })).toBeVisible()
    await expect(row.getByText('$100.00', { exact: true })).toBeVisible()
    expect(errors).toEqual([])
  })

  test('phone width: the list scrolls inside its card, not the page', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/agency/payments')
    await page.waitForLoadState('networkidle')
    await page.getByRole('button', { name: 'All', exact: true }).click()
    await expect(page.getByRole('row').filter({ hasText: approvedNumber })).toBeVisible()
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow).toBeLessThanOrEqual(0)
    await page.screenshot({ path: 'test-results/payments-usd-phone.png' })
  })
})
