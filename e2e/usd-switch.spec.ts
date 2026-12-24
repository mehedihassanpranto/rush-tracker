import { expect, test } from '@playwright/test'
import { auth, fixtures } from './support/fixtures'
import { loadE2EEnv } from './support/env'
import { adminClient } from './support/seed'
import type { Page } from '@playwright/test'

/**
 * The dollar ledger on screen (docs/USD_SWITCH.md, Phase 4): every client
 * outstanding is "Owes (USD)" and "Owes (BDT)" = dollars × the client's rate,
 * with the rate beside it; adjustments and payment requests are entered in
 * dollars. The money rules themselves are covered by client-usd-ledger.test.ts.
 */

const RATE = 134
let usdClient = ''
let clientAOriginalRate = '0'
const requestIds: Array<string> = []

/** formatBdt / formatUsd, as the app renders them. */
const bdt = (v: number) =>
  `৳${new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(Math.round(v * 100) / 100)}`
const usd = (v: number) =>
  `$${new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v)}`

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

async function dollarDue(clientId: string): Promise<number> {
  const { data, error } = await adminClient(loadE2EEnv()).rpc('client_financials_usd', { p_client_id: clientId })
  if (error) throw new Error(error.message)
  return Number((data as Array<{ current_due_usd: number }>)[0].current_due_usd)
}

/** A StatStrip figure: the cell holding the label. */
function figure(page: Page, label: string) {
  return page.getByText(label, { exact: true }).locator('xpath=..')
}

test.beforeAll(async () => {
  const admin = adminClient(loadE2EEnv())
  const f = fixtures()
  const { data, error } = await admin
    .from('clients')
    .insert({ name: `ZZ E2E usd ${f.run}`, organization_id: f.orgA, usd_rate: RATE, segment: 'postpaid', status: 'ACTIVE' })
    .select('id')
    .single()
  if (error) throw new Error(error.message)
  usdClient = data.id as string
  // Billed $100 (৳13,400); paid ৳2,700 = $20.15 at approval → owes $79.85.
  const { error: ledErr } = await admin.from('ledger_entries').insert([
    {
      client_id: usdClient, organization_id: f.orgA, type: 'LIMIT_APPROVAL', description: 'e2e top-up',
      usd_amount: 100, usd_rate: RATE, bdt_amount: 13_400, debit_bdt: 13_400, credit_bdt: 0, debit_usd: 100, credit_usd: 0,
    },
    {
      client_id: usdClient, organization_id: f.orgA, type: 'PAYMENT', description: 'e2e payment',
      usd_amount: 20.15, usd_rate: RATE, bdt_amount: 2_700, debit_bdt: 0, credit_bdt: 2_700, debit_usd: 0, credit_usd: 20.15,
    },
  ])
  if (ledErr) throw new Error(ledErr.message)

  // The portal login belongs to client A; give it a rate for these checks
  // and put the old one back afterwards.
  const { data: a } = await admin.from('clients').select('usd_rate').eq('id', f.clientA).single()
  clientAOriginalRate = String(a?.usd_rate ?? 0)
  await admin.from('clients').update({ usd_rate: RATE }).eq('id', f.clientA)
})

test.afterAll(async () => {
  const admin = adminClient(loadE2EEnv())
  const f = fixtures()
  await admin.from('clients').update({ usd_rate: clientAOriginalRate }).eq('id', f.clientA)
  if (requestIds.length > 0) {
    await admin.from('notifications').delete().in('entity_id', requestIds)
    await admin.from('audit_logs').delete().in('entity_id', requestIds)
    await admin.from('payment_requests').delete().in('id', requestIds)
  }
  if (usdClient) {
    await admin.from('notifications').delete().eq('client_id', usdClient)
    await admin.from('payment_requests').delete().eq('client_id', usdClient)
    await admin.from('adjustments').delete().eq('client_id', usdClient)
    await admin.from('ledger_entries').delete().eq('client_id', usdClient)
    await admin.from('audit_logs').delete().eq('entity_id', usdClient)
    await admin.from('clients').delete().eq('id', usdClient)
  }
})

test.describe.serial('agency: dues in dollars', () => {
  test.use(auth('agencyA'))

  test('client list: Owes (USD) and Owes (BDT) = dollars × rate', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto('/agency/clients')
    await expect(page.getByRole('columnheader', { name: 'Owes (USD)', exact: true })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: 'Owes (BDT)', exact: true })).toBeVisible()
    const row = page.getByRole('row').filter({ hasText: `ZZ E2E usd ${fixtures().run}` })
    await expect(row).toContainText('$79.85')
    await expect(row).toContainText(bdt(79.85 * RATE)) // ৳10,699.9
    expect(errors).toEqual([])
  })

  test('client page: summary, ledger in dollars', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto(`/agency/clients/${usdClient}`)
    await expect(figure(page, 'Owes (USD)')).toContainText('$79.85')
    await expect(figure(page, 'Owes (BDT)')).toContainText(bdt(79.85 * RATE))
    await expect(figure(page, 'Owes (BDT)')).toContainText(`Rate: 1 USD = ৳${RATE}`)
    await expect(figure(page, 'Total billed (USD)')).toContainText('$100.00')
    await expect(figure(page, 'Total paid (USD)')).toContainText('$20.15')

    await page.getByRole('tab', { name: 'Ledger' }).click()
    await expect(page.getByRole('columnheader', { name: 'Balance (USD)' })).toBeVisible()
    const topUp = page.getByRole('row').filter({ hasText: 'e2e top-up' })
    await expect(topUp).toContainText('$100.00')
    await expect(topUp).toContainText('৳13,400') // the taka recorded on the row
    const payment = page.getByRole('row').filter({ hasText: 'e2e payment' })
    await expect(payment).toContainText('$20.15')
    await expect(payment).toContainText('$79.85') // running balance after it
    await shoot(page, 'usd-client-page')
    expect(errors).toEqual([])
  })

  test('an adjustment is entered in dollars, with the taka shown', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto(`/agency/clients/${usdClient}`)
    await page.getByRole('button', { name: 'Adjustment' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Amount (USD)').fill('10.15')
    const preview = dialog.getByTestId('adjust-preview')
    await expect(preview).toContainText(`= ${bdt(10.15 * RATE)} at ৳${RATE} per $1`) // ৳1,360.1
    await expect(preview).toContainText('Owes $79.85 now → $90.00 after')
    await expect(preview).toContainText(bdt(90 * RATE)) // ৳12,060
    await dialog.getByLabel('Amount (USD)').fill('10.155')
    await expect(dialog.getByText('Use dollars and cents')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Create adjustment' })).toBeDisabled()
    await dialog.getByLabel('Amount (USD)').fill('10.15')
    await dialog.getByLabel('Reason (visible on statement)').fill('e2e dollar adjustment')
    await dialog.getByRole('button', { name: 'Create adjustment' }).click()
    await expect(page.getByText('Adjustment created')).toBeVisible()
    await expect(figure(page, 'Owes (USD)')).toContainText('$90.00')
    await expect(figure(page, 'Owes (BDT)')).toContainText(bdt(90 * RATE))
    expect(await dollarDue(usdClient)).toBe(90)

    const { data: adj } = await adminClient(loadE2EEnv())
      .from('adjustments')
      .select('amount_usd, amount_bdt')
      .eq('client_id', usdClient)
      .single()
    expect(Number(adj!.amount_usd)).toBe(10.15)
    expect(Number(adj!.amount_bdt)).toBe(1360.1) // dollars × rate, recorded

    await page.getByRole('tab', { name: 'Adjustments' }).click()
    const row = page.getByRole('row').filter({ hasText: 'e2e dollar adjustment' })
    await expect(row).toContainText('$10.15')
    await expect(row).toContainText('৳1,360.1')
    expect(errors).toEqual([])
  })

  test('a payment request is in dollars; the taka is dollars × rate', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto(`/agency/clients/${usdClient}`)
    await page.getByRole('button', { name: 'Request payment' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: /Full due \(\$90\.00\)/ }).click()
    await expect(dialog.getByLabel('Amount (USD)')).toHaveValue('90.00')
    await expect(dialog.getByTestId('request-taka')).toHaveText(`They pay ${bdt(90 * RATE)} at ৳${RATE} per $1`)
    await dialog.getByRole('button', { name: 'Send request' }).click()
    await expect(page.getByText('Payment request sent')).toBeVisible()

    const { data: pr } = await adminClient(loadE2EEnv())
      .from('payment_requests')
      .select('id, requested_amount_usd, usd_rate, requested_amount_bdt')
      .eq('client_id', usdClient)
      .single()
    requestIds.push(pr!.id as string)
    expect(Number(pr!.requested_amount_usd)).toBe(90)
    expect(Number(pr!.usd_rate)).toBe(RATE)
    expect(Number(pr!.requested_amount_bdt)).toBe(12_060)
    expect(await dollarDue(usdClient)).toBe(90) // a request changes nothing on its own

    await page.goto('/agency/payment-requests')
    const row = page.getByRole('row').filter({ hasText: `ZZ E2E usd ${fixtures().run}` })
    await expect(row).toContainText('$90.00')
    await expect(row).toContainText('৳12,060')
    expect(errors).toEqual([])
  })
})

test.describe.serial('client portal: dues in dollars', () => {
  test.use(auth('client'))

  test('Due page: Owes (USD), Owes (BDT) and the rate; the pay cap is dollars × rate', async ({ page }) => {
    const errors = watchErrors(page)
    const owed = await dollarDue(fixtures().clientA)
    await page.goto('/client/due')
    await expect(page.getByTestId('owes-usd')).toHaveText(usd(owed))
    await expect(page.getByTestId('owes-bdt')).toHaveText(bdt(owed * RATE))
    await expect(page.getByText(`Rate: 1 USD = ৳${RATE}`)).toBeVisible()
    await shoot(page, 'usd-client-due')
    expect(errors).toEqual([])
  })

  test('dashboard: the strip ends in Owes (USD) / Owes (BDT)', async ({ page }) => {
    const errors = watchErrors(page)
    const owed = await dollarDue(fixtures().clientA)
    await page.goto('/client')
    await expect(figure(page, 'Owes (USD)')).toContainText(usd(owed))
    await expect(figure(page, 'Owes (BDT)')).toContainText(bdt(owed * RATE))
    await expect(page.getByText('Current due', { exact: true })).toHaveCount(0)
    expect(errors).toEqual([])
  })
})
