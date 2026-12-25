import { expect, test } from '@playwright/test'
import { fromCrossJSON, toCrossJSON } from 'seroval'
import { auth, fixtures } from './support/fixtures'
import { loadE2EEnv } from './support/env'
import { adminClient } from './support/seed'
import type { Page } from '@playwright/test'

/**
 * Pay back and Close client (2026-12-22, migration 000074), on the agency's
 * client page.
 *
 * Meta is inert in e2e (playwright.config.ts), so a client WITH ad accounts
 * can't really be closed here — the server re-reads Meta first. That case
 * rewrites the preview in the browser to check the figures and the choices,
 * and the close itself is refused. A client with no accounts closes for real.
 * The money rules themselves are covered by client-close.test.ts.
 */

const RATE = 134
let paybackClient = ''
let emptyClient = ''
let accountsClient = ''
const accountIds: Array<string> = []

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

  async function client(label: string) {
    const { data, error } = await admin
      .from('clients')
      .insert({ name: `ZZ E2E ${label} ${f.run}`, organization_id: f.orgA, usd_rate: RATE, segment: 'postpaid', status: 'ACTIVE' })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    return data.id as string
  }
  async function post(clientId: string, type: 'LIMIT_APPROVAL' | 'ADJUSTMENT_CREDIT', usd: number) {
    const bdt = usd * RATE
    const debit = type === 'LIMIT_APPROVAL'
    const { error } = await admin.from('ledger_entries').insert({
      client_id: clientId, type, organization_id: f.orgA, description: 'e2e',
      usd_amount: usd, usd_rate: RATE, bdt_amount: bdt,
      debit_bdt: debit ? bdt : 0, credit_bdt: debit ? 0 : bdt,
      debit_usd: debit ? usd : 0, credit_usd: debit ? 0 : usd,
    })
    if (error) throw new Error(error.message)
  }
  async function account(label: string, clientId: string, limit: number) {
    const { data, error } = await admin
      .from('ad_accounts')
      .insert({
        name: `ZZ E2E close ${label} ${f.run}`, platform: 'META', status: 'ACTIVE', is_platform: false,
        organization_id: f.orgA, usd_rate: 0, current_limit_usd: limit, meta_currency: 'USD',
      })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    accountIds.push(data.id as string)
    const { error: asgErr } = await admin
      .from('ad_account_assignments')
      .insert({ ad_account_id: data.id, client_id: clientId, opening_limit_usd: limit, organization_id: f.orgA })
    if (asgErr) throw new Error(asgErr.message)
  }

  // Holds a $50 credit: billed $100, credited $150.
  paybackClient = await client('payback')
  await post(paybackClient, 'LIMIT_APPROVAL', 100)
  await post(paybackClient, 'ADJUSTMENT_CREDIT', 150)
  // Holds a $30 credit and has no ad accounts.
  emptyClient = await client('close empty')
  await post(emptyClient, 'ADJUSTMENT_CREDIT', 30)
  // Owes $100 and has two accounts.
  accountsClient = await client('close accounts')
  await post(accountsClient, 'LIMIT_APPROVAL', 100)
  await account('X', accountsClient, 500)
  await account('Y', accountsClient, 200)
})

// Extra clients and accounts in agency A change the plan usage that
// subscription.spec.ts checks — remove them here.
test.afterAll(async () => {
  const admin = adminClient(loadE2EEnv())
  const clients = [paybackClient, emptyClient, accountsClient].filter(Boolean)
  await admin.from('adjustments').delete().in('client_id', clients)
  await admin.from('ledger_entries').delete().in('client_id', clients)
  await admin.from('notifications').delete().in('client_id', clients)
  await admin.from('audit_logs').delete().in('entity_id', [...clients, ...accountIds])
  if (accountIds.length > 0) {
    await admin.from('ad_account_assignments').delete().in('ad_account_id', accountIds)
    await admin.from('ad_accounts').delete().in('id', accountIds)
  }
  await admin.from('clients').delete().in('id', clients)
})

async function dollarDue(clientId: string) {
  const admin = adminClient(loadE2EEnv())
  const { data } = await admin.rpc('client_financials_usd', { p_client_id: clientId })
  return Number((data as Array<{ current_due_usd: number }>)[0].current_due_usd)
}

/** Rewrites the close preview as if Meta had answered: X has $120 unused, Y is $50 past its limit. */
async function fakeMetaFigures(page: Page) {
  const isPreview = (url: URL) => {
    const m = /^\/_serverFn\/([^/?]+)/.exec(url.pathname)
    return m != null && Buffer.from(m[1], 'base64url').toString().includes('closeClientPreviewFn')
  }
  await page.route(isPreview, async (route) => {
    const response = await route.fetch()
    const body = await response.text()
    const decoded = fromCrossJSON(JSON.parse(body), { refs: new Map() }) as {
      result: { accounts: Array<Record<string, unknown>>; blockers: Array<string> }
    }
    decoded.result.accounts = decoded.result.accounts.map((a) =>
      a.limitUsd === '500.00'
        ? { ...a, spentUsd: '380.00', capUsd: '500.00', unusedUsd: '120.00', overUsd: '0.00', problem: null }
        : { ...a, spentUsd: '250.00', capUsd: '300.00', unusedUsd: '0.00', overUsd: '50.00', problem: null },
    )
    decoded.result.blockers = []
    return route.fulfill({ response, body: JSON.stringify(toCrossJSON(decoded, { refs: new Map() })) })
  })
}

async function chooseMethod(page: Page, scope: ReturnType<Page['getByRole']>, method: string) {
  await scope.getByLabel('Paid by').click()
  await page.getByRole('option', { name: method, exact: true }).click()
}

test.describe.serial('pay back and close client', () => {
  test.use(auth('agencyA'))
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
  })

  test('Pay back records the taka paid and clears the credit', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto(`/agency/clients/${paybackClient}`)
    await page.getByRole('button', { name: 'Pay back' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByTestId('payback-credit')).toContainText('$50.00')
    await expect(dialog.getByTestId('payback-credit')).toContainText('= ৳6,700 at ৳134')
    await expect(dialog.getByLabel('Dollars paid back')).toHaveValue('50.00')
    await expect(dialog.getByTestId('payback-taka')).toHaveText('৳6,700')
    await page.screenshot({ path: 'test-results/payback-light.png' })
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
    await page.waitForTimeout(300)
    await page.screenshot({ path: 'test-results/payback-dark.png' })
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))

    // More than the credit isn't allowed.
    await dialog.getByLabel('Dollars paid back').fill('60')
    await expect(dialog.getByText('At most $50.00')).toBeVisible()
    await dialog.getByLabel('Dollars paid back').fill('50')
    await chooseMethod(page, dialog, 'bKash')
    await dialog.getByLabel('Reference (optional)').fill('TRX123')
    await dialog.getByRole('button', { name: 'Record payback' }).click()

    await expect(page.getByText(/Recorded: \$50\.00 \(৳6,700\) paid back to/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Pay back' })).toHaveCount(0)
    expect(await dollarDue(paybackClient)).toBe(0)
    await page.getByRole('tab', { name: 'Ledger' }).click()
    await expect(page.getByText('Payback', { exact: true })).toBeVisible()
    await expect(page.getByText('by bKash — ref TRX123')).toBeVisible()
    expect(errors).toEqual([])
  })

  test('Close client with accounts: the figures and the choices', async ({ page }) => {
    const errors = watchErrors(page)
    await fakeMetaFigures(page)
    await page.goto(`/agency/clients/${accountsClient}`)
    await page.getByRole('button', { name: 'Close client' }).click()
    const dialog = page.getByRole('dialog')
    const summary = dialog.getByTestId('close-summary')
    await expect(dialog.getByTestId('close-accounts').getByRole('row')).toHaveCount(3)
    // $100 owed − $120 unused + $50 past the limit = $30 still owed.
    await expect(summary).toContainText('They owe now$100.00')
    await expect(summary).toContainText('Unused balance credited back−$120.00')
    await expect(summary).toContainText('+$50.00')
    await expect(summary).toContainText('still owes you$30.00')
    await expect(dialog.getByLabel('Dollars paid back')).toHaveCount(0)

    await page.screenshot({ path: 'test-results/close-client-light.png' })
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
    await page.waitForTimeout(300)
    await page.screenshot({ path: 'test-results/close-client-dark.png' })
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))

    // Not charging the $50 turns it into a $20 payback.
    await dialog.getByRole('checkbox', { name: 'Charge spend past the billed limit' }).click()
    await expect(summary).toContainText('back$20.00')
    await expect(dialog.getByLabel('Dollars paid back')).toHaveValue('20.00')
    await expect(dialog.getByText(/whoever gets them\s+next starts past their limit/)).toBeVisible()

    // The server re-reads Meta before writing — and can't here.
    await chooseMethod(page, dialog, 'Cash')
    await dialog.getByRole('button', { name: 'Close client' }).click()
    await expect(page.getByText(/isn't linked to a Meta ad account/).last()).toBeVisible()
    expect(await dollarDue(accountsClient)).toBe(100)
    expect(errors).toEqual([])
  })

  test('Close client with no accounts: pays back and deactivates', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto(`/agency/clients/${emptyClient}`)
    await page.getByRole('button', { name: 'Close client' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText('has no ad accounts assigned')).toBeVisible()
    await expect(dialog.getByTestId('close-summary')).toContainText('Credit they hold now$30.00')
    await expect(dialog.getByTestId('close-summary')).toContainText('= ৳4,020 at ৳134')
    await expect(dialog.getByLabel('Dollars paid back')).toHaveValue('30.00')
    await chooseMethod(page, dialog, 'Cash')
    await dialog.getByRole('button', { name: 'Close client' }).click()

    await expect(page.getByText(/closed — 0 accounts released, \$30\.00 \(৳4,020\) paid back/)).toBeVisible()
    expect(await dollarDue(emptyClient)).toBe(0)
    const admin = adminClient(loadE2EEnv())
    const { data } = await admin.from('clients').select('status').eq('id', emptyClient).single()
    expect((data as { status: string }).status).toBe('INACTIVE')
    await expect(page.getByRole('button', { name: 'Close client' })).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test('phone width', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await fakeMetaFigures(page)
    await page.goto(`/agency/clients/${accountsClient}`)
    await page.getByRole('button', { name: 'Close client' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByTestId('close-summary')).toBeVisible()
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow, 'horizontal page scroll at 390px').toBeLessThanOrEqual(0)
    // The dialog is fixed, so it never scrolls the page — check its own edges:
    // the table scrolls inside its box, everything else fits on screen.
    for (const el of [dialog, dialog.getByTestId('close-summary'), dialog.getByRole('button', { name: 'Close client' })]) {
      const box = (await el.boundingBox())!
      expect(box.x, 'left edge on screen').toBeGreaterThanOrEqual(0)
      expect(box.x + box.width, 'right edge on screen').toBeLessThanOrEqual(390)
    }
    await page.screenshot({ path: 'test-results/close-client-phone.png', fullPage: true })
  })
})
