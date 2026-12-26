import { expect, test } from '@playwright/test'
import { auth, fixtures } from './support/fixtures'
import { loadE2EEnv } from './support/env'
import { adminClient } from './support/seed'
import type { Page } from '@playwright/test'

/**
 * Edit any payment — pending, approved, rejected, cancelled (owner,
 * 2026-12-26; migration 000080). Agency A's login is its Super Admin, so it
 * gets Edit on every row; correcting an approved payment's amount re-credits
 * the client in dollars.
 */

let clientId = ''
const num: Record<'pending' | 'approved' | 'rejected', string> = { pending: '', approved: '', rejected: '' }
let approvedId = ''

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

async function openTab(page: Page, name: string) {
  await page.goto('/agency/payments')
  // Click only once hydrated — an earlier click is lost.
  await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name, exact: true }).click()
}

test.beforeAll(async () => {
  const admin = adminClient(loadE2EEnv())
  const f = fixtures()
  const { data: client, error } = await admin
    .from('clients')
    .insert({ name: `ZZ E2E payment edit ${f.run}`, organization_id: f.orgA, usd_rate: 120, segment: 'postpaid', status: 'ACTIVE' })
    .select('id')
    .single()
  if (error) throw new Error(error.message)
  clientId = client.id as string

  const { data: rows, error: payErr } = await admin
    .from('payments')
    .insert([
      { client_id: clientId, organization_id: f.orgA, amount_bdt: 12_000, payment_method: 'bKash', status: 'PENDING' },
      { client_id: clientId, organization_id: f.orgA, amount_bdt: 5_000, payment_method: 'UCB', status: 'PENDING' },
      { client_id: clientId, organization_id: f.orgA, amount_bdt: 2_000, payment_method: 'Card', status: 'REJECTED', rejection_reason: 'blurry proof' },
    ])
    .select('id, payment_number, amount_bdt')
  if (payErr) throw new Error(payErr.message)
  const byAmount = (a: number) => rows.find((r) => Number(r.amount_bdt) === a)!
  approvedId = byAmount(12_000).id as string
  num.approved = byAmount(12_000).payment_number as string
  num.pending = byAmount(5_000).payment_number as string
  num.rejected = byAmount(2_000).payment_number as string
  // Approved through the real RPC, so it has its ledger credit ($100 at ৳120).
  const { error: aErr } = await admin.rpc('approve_payment', {
    p_payment_id: approvedId, p_actor: f.users.agencyA.id, p_organization_id: f.orgA,
  })
  if (aErr) throw new Error(aErr.message)
})

// An extra active client in agency A changes the plan usage that
// subscription.spec.ts checks — remove it and everything it made.
test.afterAll(async () => {
  if (!clientId) return
  const admin = adminClient(loadE2EEnv())
  await admin.from('adjustments').delete().eq('client_id', clientId)
  await admin.from('ledger_entries').delete().eq('client_id', clientId).not('reverses_entry_id', 'is', null)
  await admin.from('ledger_entries').delete().eq('client_id', clientId)
  const { data: pays } = await admin.from('payments').select('id').eq('client_id', clientId)
  const ids = (pays ?? []).map((p) => p.id as string)
  if (ids.length) await admin.from('audit_logs').delete().in('entity_id', ids)
  await admin.from('payments').delete().eq('client_id', clientId)
  await admin.from('notifications').delete().eq('client_id', clientId)
  await admin.from('audit_logs').delete().eq('entity_id', clientId)
  await admin.from('clients').delete().eq('id', clientId)
})

test.describe.configure({ mode: 'serial' })

test.describe('edit any payment', () => {
  test.use(auth('agencyA'))

  test('approved: correcting the amount re-credits the client in dollars', async ({ page }) => {
    const errors = watchErrors(page)
    await openTab(page, 'Approved')
    const row = page.getByRole('row').filter({ hasText: num.approved })
    await expect(row.getByRole('cell').nth(4)).toHaveText('$100.00')
    await row.getByRole('button', { name: `Edit ${num.approved}` }).click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText(`Edit ${num.approved}`)
    await expect(dialog.getByLabel('USD rate (৳ per $1)')).toHaveValue('120')
    await dialog.getByLabel('Amount (৳)').fill('13200')
    const preview = dialog.getByRole('status')
    await expect(preview).toContainText('Counts as $110.00')
    await expect(preview).toContainText('+$10.00')
    // No reason yet: refused.
    await expect(dialog.getByText('Give a reason for the change.')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Correct payment' })).toBeDisabled()
    await dialog.getByLabel('Reason for the change').fill('Proof shows 13,200')
    await page.waitForTimeout(400) // the dialog's 200 ms open animation
    await page.screenshot({ path: 'test-results/payment-edit-dialog-light.png' })
    await dialog.getByRole('button', { name: 'Correct payment' }).click()

    await expect(dialog).toBeHidden()
    await expect(row.getByRole('cell').nth(2)).toHaveText('৳13,200')
    await expect(row.getByRole('cell').nth(4)).toHaveText('$110.00')
    expect(errors).toEqual([])
  })

  test('rejected: details can be fixed — no rate, a reason required', async ({ page }) => {
    const errors = watchErrors(page)
    await openTab(page, 'Rejected')
    const row = page.getByRole('row').filter({ hasText: num.rejected })
    await row.getByRole('button', { name: `Edit ${num.rejected}` }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByLabel('USD rate (৳ per $1)')).toHaveCount(0)
    await expect(dialog).toContainText('Not converted — never approved')
    await dialog.getByRole('combobox', { name: 'Send to' }).click()
    await page.getByRole('option', { name: 'DBBL', exact: true }).click()
    await dialog.getByLabel('Reason for the change').fill('Sent to DBBL')
    await dialog.getByRole('button', { name: 'Save changes' }).click()
    await expect(dialog).toBeHidden()
    await expect(row).toContainText('DBBL')
    expect(errors).toEqual([])
  })

  test('pending: amount and details, no rate and no reason', async ({ page }) => {
    const errors = watchErrors(page)
    await openTab(page, 'Pending')
    const row = page.getByRole('row').filter({ hasText: num.pending })
    await row.getByRole('button', { name: `Edit ${num.pending}` }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Set when the payment is approved')
    await expect(dialog.getByLabel('Reason for the change')).toHaveCount(0)
    await dialog.getByLabel('Amount (৳)').fill('5500')
    await dialog.getByRole('button', { name: 'Save changes' }).click()
    await expect(dialog).toBeHidden()
    await expect(row.getByRole('cell').nth(2)).toHaveText('৳5,500')
    expect(errors).toEqual([])
  })

  test('every tab offers Edit, including All', async ({ page }) => {
    const errors = watchErrors(page)
    await openTab(page, 'All')
    for (const n of [num.approved, num.pending, num.rejected]) {
      // A labelled button, not a bare icon (owner, 2026-12-26).
      await expect(page.getByRole('button', { name: `Edit ${n}` })).toHaveText('Edit')
      await expect(page.getByRole('button', { name: `Edit ${n}` })).toBeInViewport()
    }
    await page.screenshot({ path: 'test-results/payment-edit-list-light.png' })
    expect(errors).toEqual([])
  })

  test('the detail page has Edit too, and typing is kept while the page re-renders', async ({ page }) => {
    const errors = watchErrors(page)
    await page.goto(`/agency/payments/${approvedId}`)
    await page.waitForLoadState('networkidle')
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByLabel('Amount (৳)')).toHaveValue('13200')
    await dialog.getByLabel('Note').fill('checked against the bank statement')
    await dialog.getByLabel('Reason for the change').fill('note only')
    await page.waitForTimeout(500)
    await expect(dialog.getByLabel('Note')).toHaveValue('checked against the bank statement')
    await dialog.getByRole('button', { name: 'Save changes' }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByText('checked against the bank statement')).toBeVisible()
    expect(errors).toEqual([])
  })

  test('dark theme and phone width', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await openTab(page, 'All')
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
    const edit = page.getByRole('button', { name: `Edit ${num.approved}` })
    await edit.scrollIntoViewIfNeeded()
    await expect(edit).toHaveText('Edit')
    await page.screenshot({ path: 'test-results/payment-edit-list-dark-phone.png' })
    await edit.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await page.waitForTimeout(400) // the dialog's 200 ms open animation
    const box = await dialog.boundingBox()
    expect(box!.width).toBeLessThanOrEqual(390)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow).toBeLessThanOrEqual(0)
    await page.screenshot({ path: 'test-results/payment-edit-dialog-dark-phone.png' })
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
  })
})
