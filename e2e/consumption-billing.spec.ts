import { expect, test } from '@playwright/test'
import { loadE2EEnv } from './support/env'
import { fixtures } from './support/fixtures'
import { PASSWORD, adminClient } from './support/seed'
import { signIn } from './support/sign-in'
import type { Locator, Page } from '@playwright/test'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Consumption billing UI (2026-12-25, migration 000077): an agency switched
 * over (consumption_since set) bills each client on what its ad accounts
 * spend. Seeds its OWN agency — the shared agency A stays on the old model,
 * which the other specs rely on.
 *
 * The book, at ৳120 per $1:
 *   A1: $100 credit, $60 spent, $80 paid on it → $20 advance (ADVANCE)
 *   A2: $50 credit,  $10 spent, nothing paid   → $10 due     (UNPAID)
 *   client: assigned $150, consumed $70, remaining $80, billable $70,
 *           paid $80, due $10 (৳1,200), advance $20 (৳2,400)
 */

const RATE = 120
const SINCE = '2026-11-01'
const ASSIGNED_AT = '2026-11-01T06:00:00Z'
const SPEND_DAY = '2026-11-02'

let admin: SupabaseClient
let run = ''
let org = ''
let clientId = ''
let clientName = ''
const accounts: Record<'A1' | 'A2', { id: string; name: string }> = {
  A1: { id: '', name: '' },
  A2: { id: '', name: '' },
}
const users: Record<'owner' | 'client', { id: string; email: string }> = {
  owner: { id: '', email: '' },
  client: { id: '', email: '' },
}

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

async function must<T>(p: PromiseLike<{ data: T; error: { message: string } | null }>, what: string): Promise<NonNullable<T>> {
  const { data, error } = await p
  if (error || data == null) throw new Error(`${what}: ${error?.message ?? 'no data'}`)
  return data
}

/** The breakdown has the figures down the side and one column per ad
 * account (owner's addendum, 2026-12-26): the cell where `figure`'s row
 * meets the column headed by `account`. */
async function breakdownCell(table: Locator, account: string, figure: string): Promise<Locator> {
  // allInnerTexts() doesn't wait: let the table render first.
  await expect(table.getByRole('columnheader').filter({ hasText: account }).first()).toBeVisible()
  const headers = await table.getByRole('columnheader').allInnerTexts()
  const col = headers.findIndex((h) => h.includes(account))
  expect(col, `column for ${account}`).toBeGreaterThan(0)
  const row = table.getByRole('row').filter({ has: table.page().getByRole('cell', { name: figure, exact: true }) })
  return row.getByRole('cell').nth(col)
}

async function shoot(page: Page, name: string) {
  await page.screenshot({ path: `test-results/consumption-${name}-light.png`, fullPage: true })
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  await page.waitForTimeout(400) // buttons transition their colours
  await page.screenshot({ path: `test-results/consumption-${name}-dark.png`, fullPage: true })
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
}

test.beforeAll(async () => {
  admin = adminClient(loadE2EEnv())
  run = fixtures().run
  const roles = await must(admin.from('roles').select('id, key'), 'roles')
  const roleId = (k: string) => roles.find((r) => r.key === k)!.id

  const o = await must(
    admin
      .from('organizations')
      .insert({ name: `ZZ E2E Consumption ${run}`, subscription_status: 'active', consumption_since: SINCE })
      .select('id')
      .single(),
    'org',
  )
  org = o.id as string

  for (const key of ['owner', 'client'] as const) {
    const email = `e2e-cons-${key}-${run}@example.test`
    const { data, error } = await admin.auth.admin.createUser({
      email, password: PASSWORD, email_confirm: true, user_metadata: { full_name: `E2E Cons ${key}` },
    })
    if (error || !data.user) throw new Error(`createUser ${email}: ${error?.message}`)
    users[key] = { id: data.user.id, email }
  }
  await must(
    admin.from('user_profiles').update({ organization_id: org, role_id: roleId('SUPER_ADMIN') }).eq('user_id', users.owner.id).select('user_id'),
    'owner profile',
  )
  await must(
    admin.from('user_profiles').update({ organization_id: org }).eq('user_id', users.client.id).select('user_id'),
    'client profile',
  )

  clientName = `ZZ E2E Cons Client ${run}`
  const c = await must(
    admin
      .from('clients')
      .insert({ name: clientName, organization_id: org, segment: 'postpaid', usd_rate: RATE, status: 'ACTIVE' })
      .select('id')
      .single(),
    'client',
  )
  clientId = c.id as string
  await must(
    admin.from('client_memberships').insert({ user_id: users.client.id, client_id: clientId, organization_id: org }).select('id'),
    'membership',
  )

  // A fresh assignment credits the account with its Meta headroom (spend cap
  // − spent), so the snapshot sets each account's credit.
  for (const [key, cap] of [['A1', 100], ['A2', 50]] as const) {
    const name = `ZZ E2E Cons ${key} ${run}`
    const a = await must(
      admin
        .from('ad_accounts')
        .insert({
          name, platform: 'META', status: 'ACTIVE', is_platform: false, organization_id: org,
          usd_rate: 0, current_limit_usd: cap, meta_currency: 'USD', meta_spend_cap: cap, meta_amount_spent: 0,
        })
        .select('id')
        .single(),
      `account ${key}`,
    )
    accounts[key] = { id: a.id as string, name }
    await must(
      admin
        .from('ad_account_assignments')
        .insert({ ad_account_id: a.id, client_id: clientId, opening_limit_usd: cap, organization_id: org, assigned_at: ASSIGNED_AT })
        .select('id'),
      `assignment ${key}`,
    )
  }

  await must(
    admin.from('meta_daily_spend').insert([
      { ad_account_id: accounts.A1.id, spend_date: SPEND_DAY, spend: 60, currency: 'USD' },
      { ad_account_id: accounts.A2.id, spend_date: SPEND_DAY, spend: 10, currency: 'USD' },
    ]).select('ad_account_id'),
    'spend',
  )
  await must(admin.rpc('sync_consumption', { p_organization_id: org }), 'sync')

  // $80 paid onto A1 (৳9,600 at ৳120).
  await must(
    admin.from('ledger_entries').insert({
      client_id: clientId, type: 'PAYMENT', organization_id: org, description: 'e2e payment',
      usd_amount: 80, usd_rate: RATE, bdt_amount: 80 * RATE, debit_bdt: 0, credit_bdt: 80 * RATE,
      debit_usd: 0, credit_usd: 80, ad_account_id: accounts.A1.id,
    }).select('id'),
    'payment',
  )
})

test.afterAll(async () => {
  if (!admin || !org) return
  const accIds = Object.values(accounts).map((a) => a.id).filter(Boolean)
  await admin.from('advance_adjustment_requests').delete().eq('organization_id', org)
  await admin.from('adjustments').delete().eq('organization_id', org)
  await admin.from('ledger_entries').delete().eq('organization_id', org).not('reverses_entry_id', 'is', null)
  await admin.from('ledger_entries').delete().eq('organization_id', org)
  await admin.from('notifications').delete().eq('organization_id', org)
  await admin.from('audit_logs').delete().eq('organization_id', org)
  if (accIds.length) await admin.from('meta_daily_spend').delete().in('ad_account_id', accIds)
  await admin.from('ad_account_assignments').delete().eq('organization_id', org)
  await admin.from('ad_accounts').delete().eq('organization_id', org)
  await admin.from('client_memberships').delete().eq('organization_id', org)
  await admin.from('clients').delete().eq('organization_id', org)
  for (const u of Object.values(users).filter((x) => x.id)) {
    await admin.from('user_profiles').delete().eq('user_id', u.id)
    await admin.auth.admin.deleteUser(u.id)
  }
  await admin.from('organizations').delete().eq('id', org)
})

test.describe.configure({ mode: 'serial' })

test('agency client page: credit and billing summaries, per-account table, transactions', async ({ page }) => {
  const errors = watchErrors(page)
  await signIn(page, users.owner.email)
  await page.waitForURL(/\/agency/)
  await page.goto(`/agency/clients/${clientId}`)

  // The headline: A2 owes $10 while A1 holds $20 ahead — not netted.
  const position = page.getByRole('region', { name: 'Account position' })
  await expect(position).toContainText('Owes $10.00')
  await expect(position).toContainText('৳1,200')
  await expect(position).toContainText('Also $20.00')
  await expect(position).toContainText('not netted')

  const credit = page.getByRole('region', { name: 'Ad credit summary' })
  await expect(credit).toContainText('Credit Assigned$150.00')
  // Reconciled with the limits approved (the old "Total approved").
  await expect(credit).toContainText('Limits approved $150.00')
  await expect(credit).toContainText('Credit Consumed')
  await expect(credit).toContainText('$70.00')
  await expect(credit).toContainText('Remaining Credit')
  await expect(credit).toContainText('$80.00')
  const money = page.getByRole('region', { name: 'Financial summary' })
  // The owner's row order: Payment Received before Billable Amount.
  await expect(money).toHaveText(/Payment Received.*Billable Amount.*Outstanding Due.*Advance Payment.*Payment Status/)
  await expect(money).toContainText('$10.00')
  await expect(money).toContainText('৳1,200')
  await expect(money).toContainText('$20.00')
  await expect(money).toContainText('৳2,400')
  await expect(money).toContainText('Partially paid')
  // Billable in taka (USD × rate) and the taka actually received, as a record.
  await expect(money).toContainText('৳8,400')
  await expect(money).toContainText('৳9,600 received')

  const table = page.getByRole('region', { name: 'Ad accounts — credit and billing' })
  await expect(table.getByRole('columnheader', { name: 'Client total' })).toBeVisible()
  await expect(await breakdownCell(table, accounts.A1.name, 'Payment Status')).toHaveText('Advance')
  await expect(await breakdownCell(table, accounts.A2.name, 'Payment Status')).toHaveText('Unpaid')
  await expect(await breakdownCell(table, accounts.A1.name, 'Account Position')).toHaveText('Prepaid $20.00')
  await expect(await breakdownCell(table, accounts.A2.name, 'Account Position')).toHaveText('Owes $10.00')
  await expect(await breakdownCell(table, 'Client total', 'Credit Assigned')).toHaveText('$150.00')

  // Period cards: switched over, the spend is the credit consumed.
  await expect(page.getByText('Credit consumed', { exact: true }).first()).toBeVisible()
  await shoot(page, 'agency-client')

  // Meta's own figures, agency only, named apart from the client's figures.
  await page.getByRole('tab', { name: /Ad Accounts/ }).click()
  await expect(page.getByRole('columnheader', { name: 'Payable to Meta' })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: 'Spendable on Meta' })).toBeVisible()

  await page.getByRole('tab', { name: /Ledger/ }).click()
  await expect(page.getByText(`Meta spend ${SPEND_DAY}`).first()).toBeVisible()
  await expect(page.getByRole('cell', { name: 'Payment received', exact: true }).first()).toBeVisible()
  await page.getByLabel('Type').click()
  await page.getByRole('option', { name: 'Payment received', exact: true }).click()
  await expect(page.getByText(`Meta spend ${SPEND_DAY}`)).toHaveCount(0)

  // Phone width: the page scrolls its tables, not itself.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('tab', { name: /Overview/ }).click()
  await page.screenshot({ path: 'test-results/consumption-agency-client-phone.png', fullPage: true })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)
  expect(errors).toEqual([])
})

test('client portal: dashboard, due page, pay dialog and transactions', async ({ page }) => {
  const errors = watchErrors(page)
  await signIn(page, users.client.email)
  await page.waitForURL(/\/client/)

  await expect(page.getByRole('region', { name: 'Account position' })).toContainText('Owes $10.00')
  await expect(page.getByRole('region', { name: 'Ad credit summary' })).toContainText('$150.00')
  // The reconciliation is the agency's: clients see only the client-safe list.
  await expect(page.getByRole('region', { name: 'Ad credit summary' })).not.toContainText('Limits approved')
  const clientMoney = page.getByRole('region', { name: 'Financial summary' })
  await expect(clientMoney).toContainText('$10.00')
  await expect(clientMoney).toContainText('Applied automatically to future usage')
  await expect(clientMoney).toContainText('৳9,600 paid')
  // Client-safe: none of the agency's Meta figures.
  await expect(page.getByText(/Meta Due|Payable to Meta/)).toHaveCount(0)
  await shoot(page, 'client-dashboard')

  await page.goto('/client/due')
  const table = page.getByRole('region', { name: 'Ad accounts — credit and billing' })
  await expect(await breakdownCell(table, accounts.A2.name, 'Payment Status')).toHaveText('Unpaid')
  await expect(page.getByText(/Meta Due|Payable to Meta/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Adjust advance' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Transactions' })).toContainText(`Meta spend ${SPEND_DAY}`)
  await shoot(page, 'client-due')

  await page.getByRole('button', { name: 'Make a payment' }).click()
  const pay = page.getByRole('dialog')
  await expect(pay.getByText('Pay for (optional)')).toBeVisible()
  await pay.getByRole('button', { name: 'Cancel' }).click()

  // The client asks to move advance; the agency approves it below.
  await page.getByRole('button', { name: 'Adjust advance' }).click()
  const dlg = page.getByRole('dialog')
  await expect(dlg).toBeVisible()
  await page.screenshot({ path: 'test-results/consumption-client-adjust-advance.png' })
  await dlg.getByRole('button', { name: 'Cancel' }).click()
  expect(errors).toEqual([])
})

test('agency moves advance from A1 to A2 and the due clears', async ({ page }) => {
  const errors = watchErrors(page)
  await signIn(page, users.owner.email)
  await page.waitForURL(/\/agency/)
  await page.goto(`/agency/clients/${clientId}`)
  await expect(page.getByRole('region', { name: 'Financial summary' })).toContainText('$10.00')

  await page.getByRole('button', { name: /Billing/ }).click()
  await page.getByRole('menuitem', { name: 'Adjust advance' }).click()
  const dlg = page.getByRole('dialog')
  await dlg.getByLabel(/^From \(/).click()
  await page.getByRole('option', { name: new RegExp(accounts.A1.name) }).click()
  await dlg.getByLabel(/^To \(/).click()
  await page.getByRole('option', { name: new RegExp(accounts.A2.name) }).click()
  await dlg.getByLabel(/Amount/).fill('10')
  await page.screenshot({ path: 'test-results/consumption-agency-adjust-advance.png' })
  await dlg.getByRole('button', { name: 'Move advance' }).click()
  await expect(dlg).toBeHidden()

  // Due cleared; $10 advance left on A1 (৳1,200).
  const money = page.getByRole('region', { name: 'Financial summary' })
  await expect(money).toContainText('Outstanding Due$0.00')
  await expect(money).toContainText('$10.00৳1,200')
  await expect(money).toContainText('Payment StatusAdvance')
  const position = page.getByRole('region', { name: 'Account position' })
  await expect(position).toContainText('Prepaid $10.00')
  await expect(position).toContainText('The next $10.00 of usage is already paid.')
  const table = page.getByRole('region', { name: 'Ad accounts — credit and billing' })
  await expect(await breakdownCell(table, accounts.A2.name, 'Payment Status')).toHaveText('Paid')

  const { data } = await admin.rpc('consumption_client_balances', { p_organization_id: org, p_client_id: clientId })
  const row = (data as Array<{ due_usd: number; advance_usd: number }>)[0]
  expect(Number(row.due_usd)).toBe(0)
  expect(Number(row.advance_usd)).toBe(10)
  expect(errors).toEqual([])
})

test('agency lists, dashboard, ledger and report switch to consumption figures', async ({ page }) => {
  const errors = watchErrors(page)
  await signIn(page, users.owner.email)
  await page.waitForURL(/\/agency/)

  await expect(page.getByRole('region', { name: 'Ad credit summary' })).toContainText('$150.00')
  await shoot(page, 'agency-dashboard')

  await page.goto('/agency/clients')
  await expect(page.getByRole('columnheader', { name: 'Outstanding due (USD)' })).toBeVisible()
  // After the move: nothing due, $10 advance left → ADVANCE.
  const row = page.getByRole('row').filter({ hasText: clientName })
  await expect(row).toContainText('$10.00')
  await expect(row).toContainText('Advance')

  await page.goto('/agency/ad-accounts')
  await expect(page.getByRole('columnheader', { name: 'Due (USD / BDT)' })).toBeVisible()

  await page.goto(`/agency/ad-accounts/${accounts.A1.id}`)
  await expect(page.getByRole('region', { name: 'Ad credit summary' })).toContainText('$100.00')
  await expect(page.getByRole('region', { name: 'Financial summary' })).toContainText('$60.00')
  await shoot(page, 'agency-account')

  await page.goto('/agency/ledger')
  await expect(page.getByLabel('Client')).toBeVisible()
  await expect(page.getByText(`Meta spend ${SPEND_DAY}`).first()).toBeVisible()
  await shoot(page, 'agency-ledger')

  expect(errors).toEqual([])
})

test('client due report switches to consumption columns', async ({ page }) => {
  const errors = watchErrors(page)
  await signIn(page, users.owner.email)
  await page.waitForURL(/\/agency/)
  // The Client Due Report is the default report.
  await page.goto('/agency/reports')
  await expect(page.getByRole('columnheader', { name: 'Outstanding due (USD)' })).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: clientName })).toContainText('$70.00')
  await shoot(page, 'agency-report')
  expect(errors).toEqual([])
})
