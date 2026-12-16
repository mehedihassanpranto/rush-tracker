import { expect, test } from '@playwright/test'
import { fromCrossJSON, toCrossJSON } from 'seroval'
import { auth, fixtures } from './support/fixtures'
import { loadE2EEnv } from './support/env'
import { adminClient } from './support/seed'
import type { Page } from '@playwright/test'

/**
 * Release with balance (2026-12-16, migration 000071). Releasing an account
 * reads it live from Meta and, when the client has an unused balance, makes
 * the admin choose what happens to it.
 *
 * Meta is inert in e2e (playwright.config.ts), so the real preview always
 * says "couldn't read Meta" — that's the plain-release case. For the choice
 * the test rewrites the preview response in the browser with figures (the
 * release itself still goes to the real server): Leave it releases and
 * records the balance; Credit it back is refused because the server re-reads
 * Meta before crediting — and can't here. Everything is removed in afterAll.
 */

let clientId = ''
let plainAccount = ''
let choiceAccount = ''
let peerAccount = ''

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

  const name = `ZZ E2E release client ${f.run}`
  const { data: found } = await admin.from('clients').select('id').eq('name', name).maybeSingle()
  if (found) {
    clientId = found.id as string
  } else {
    const { data, error } = await admin
      .from('clients')
      .insert({ name, organization_id: f.orgA, usd_rate: 130, segment: 'postpaid', status: 'ACTIVE' })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    clientId = data.id as string
  }

  async function account(label: string, limit: number) {
    const accountName = `ZZ E2E release ${label} ${f.run}`
    let { data: row } = await admin.from('ad_accounts').select('id').eq('name', accountName).maybeSingle()
    if (!row) {
      const { data, error } = await admin
        .from('ad_accounts')
        .insert({
          name: accountName,
          platform: 'META',
          status: 'ACTIVE',
          is_platform: false,
          organization_id: f.orgA,
          usd_rate: 0,
          current_limit_usd: limit,
          external_account_id: `act_e2e_rel_${label}_${f.run}`,
          meta_currency: 'USD',
        })
        .select('id')
        .single()
      if (error) throw new Error(error.message)
      row = data
      const { error: asgErr } = await admin
        .from('ad_account_assignments')
        .insert({ ad_account_id: data.id, client_id: clientId, opening_limit_usd: limit, organization_id: f.orgA })
      if (asgErr) throw new Error(asgErr.message)
    }
    return row.id as string
  }

  plainAccount = await account('plain', 200)
  choiceAccount = await account('choice', 500)
  peerAccount = await account('peer', 50)
})

// Extra active accounts and clients in agency A change the plan usage that
// subscription.spec.ts checks — remove them here.
test.afterAll(async () => {
  const admin = adminClient(loadE2EEnv())
  const accounts = [plainAccount, choiceAccount, peerAccount].filter(Boolean)
  if (clientId) {
    await admin.from('adjustments').delete().eq('client_id', clientId)
    await admin.from('ledger_entries').delete().eq('client_id', clientId)
  }
  if (accounts.length > 0) {
    await admin.from('audit_logs').delete().in('entity_id', accounts)
    await admin.from('ad_account_assignments').delete().in('ad_account_id', accounts)
    await admin.from('ad_accounts').delete().in('id', accounts)
  }
  if (clientId) await admin.from('clients').delete().eq('id', clientId)
})

/** Rewrites the release preview as if Meta had answered: $500 limit, $379.50 spent. */
async function fakeMetaFigures(page: Page) {
  // Only the release preview: a server fn's path segment is base64 JSON
  // naming its export.
  const isPreview = (url: URL) => {
    const m = /^\/_serverFn\/([^/?]+)/.exec(url.pathname)
    return m != null && Buffer.from(m[1], 'base64url').toString().includes('releasePreviewFn')
  }
  await page.route(isPreview, async (route) => {
    const response = await route.fetch()
    const body = await response.text()
    const decoded = fromCrossJSON(JSON.parse(body), { refs: new Map() }) as {
      result: Record<string, unknown>
    }
    decoded.result = {
      ...decoded.result,
      meta: { ok: true, spendCap: '500.00', amountSpent: '379.50', currency: 'USD' },
      unusedUsd: '120.50',
      overLimitUsd: '0.00',
      unusedBdt: '15665.00',
      refundBlocked: null,
      otherAccounts: 1,
    }
    return route.fulfill({ response, body: JSON.stringify(toCrossJSON(decoded, { refs: new Map() })) })
  })
}

async function openRelease(page: Page, accountId: string) {
  await page.goto(`/agency/ad-accounts/${accountId}`)
  await page.getByRole('button', { name: 'Account actions' }).click()
  await page.getByRole('menuitem', { name: 'Release' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Release account' })).toBeVisible()
  return dialog
}

async function state(accountId: string) {
  const admin = adminClient(loadE2EEnv())
  const { data: acc } = await admin.from('ad_accounts').select('status, current_limit_usd').eq('id', accountId).single()
  const { data: asg } = await admin.from('ad_account_assignments').select('status').eq('ad_account_id', accountId).single()
  const { count } = await admin.from('ledger_entries').select('id', { count: 'exact', head: true }).eq('client_id', clientId)
  return { account: acc!.status as string, limit: Number(acc!.current_limit_usd), assignment: asg!.status as string, ledger: count ?? 0 }
}

async function releaseMetadata(accountId: string) {
  const admin = adminClient(loadE2EEnv())
  const { data } = await admin
    .from('audit_logs')
    .select('metadata')
    .eq('entity_id', accountId)
    .eq('action', 'ACCOUNT_RELEASED')
    .single()
  return (data as { metadata: Record<string, unknown> }).metadata
}

test.describe.serial('release with balance', () => {
  test.use(auth('agencyA'))
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
  })

  test('Meta unreadable: a plain release, said plainly', async ({ page }) => {
    const errors = watchErrors(page)
    const dialog = await openRelease(page, plainAccount)
    await expect(dialog.getByText("Couldn't read this account from Meta, so the unused balance can't be worked out")).toBeVisible()
    await expect(dialog.getByRole('radio')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Release', exact: true }).click()
    await expect(page.getByText('Account released')).toBeVisible()

    expect(await state(plainAccount)).toEqual({ account: 'AVAILABLE', limit: 200, assignment: 'RELEASED', ledger: 0 })
    expect(await releaseMetadata(plainAccount)).toMatchObject({ balance_action: 'NONE', refund_usd: null })
    expect(errors).toEqual([])
  })

  test('an unused balance needs a choice; Move opens Move credit', async ({ page }) => {
    const errors = watchErrors(page)
    await fakeMetaFigures(page)
    const dialog = await openRelease(page, choiceAccount)
    const figures = dialog.getByTestId('release-figures')
    await expect(figures.getByText('$120.50')).toBeVisible()
    await expect(figures.getByText('≈ ৳15,665', { exact: true })).toBeVisible()

    const release = dialog.getByRole('button', { name: 'Release', exact: true })
    await expect(release).toBeDisabled()
    await expect(dialog.getByRole('radio')).toHaveCount(3)

    await page.screenshot({ path: 'test-results/release-dialog-light.png' })
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
    await page.waitForTimeout(300)
    await page.screenshot({ path: 'test-results/release-dialog-dark.png' })
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))

    await dialog.getByRole('radio', { name: /Move it to another of/ }).check()
    await dialog.getByRole('button', { name: 'Open Move credit' }).click()
    await expect(page.getByRole('dialog').getByRole('heading', { name: 'Move credit' })).toBeVisible()
    expect((await state(choiceAccount)).assignment).toBe('ACTIVE')
    expect(errors).toEqual([])
  })

  test('Credit it back is refused when the server cannot re-read Meta', async ({ page }) => {
    await fakeMetaFigures(page)
    const dialog = await openRelease(page, choiceAccount)
    await dialog.getByRole('radio', { name: /Credit it back to/ }).check()
    await dialog.getByRole('button', { name: 'Release and credit back' }).click()
    await expect(page.getByText("Couldn't read this account from Meta").last()).toBeVisible()
    expect(await state(choiceAccount)).toEqual({ account: 'ACTIVE', limit: 500, assignment: 'ACTIVE', ledger: 0 })
  })

  test('Leave it on the account: released, balance recorded', async ({ page }) => {
    const errors = watchErrors(page)
    await fakeMetaFigures(page)
    const dialog = await openRelease(page, choiceAccount)
    await dialog.getByRole('radio', { name: /Leave it on the account/ }).check()
    await dialog.getByRole('button', { name: 'Release', exact: true }).click()
    await expect(page.getByText('Account released')).toBeVisible()

    expect(await state(choiceAccount)).toEqual({ account: 'AVAILABLE', limit: 500, assignment: 'RELEASED', ledger: 0 })
    expect(await releaseMetadata(choiceAccount)).toMatchObject({ balance_action: 'KEEP', unused_usd: 120.5 })
    expect(errors).toEqual([])
  })

  test('phone width', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await fakeMetaFigures(page)
    const dialog = await openRelease(page, peerAccount)
    await expect(dialog.getByRole('radio')).toHaveCount(3)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow, 'horizontal page scroll at 390px').toBeLessThanOrEqual(0)
    await page.screenshot({ path: 'test-results/release-dialog-phone.png', fullPage: true })
  })
})
