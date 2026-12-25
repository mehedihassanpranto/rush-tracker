import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The dollar-ledger rule (docs/USD_SWITCH.md): client money is calculated in
 * USD and taka is only ever dollars × rate. Dividing taka by a rate to get
 * dollars happens in exactly one place — recording a taka payment
 * (convertForeignPaymentToUsdAtEntry, and approve_payment in SQL). This test
 * fails when a division turns up anywhere else in src/, so a new one has to
 * be argued for here, in the open.
 */

const ROOT = join(__dirname, '..', '..', '..')
const SRC = join(ROOT, 'src')

/** Files that may divide, and why. Anything not here may not. */
const DIVISION_ALLOWED: Record<string, string> = {
  'src/lib/money/currency.ts': 'convertForeignPaymentToUsdAtEntry — the one entry-time conversion',
  'src/server/finance/net-due.service.ts':
    'legacyBdtToUsdForNetCredit — deferred to the Net Credit task',
  // Platform Finance & Accounts and the agency↔platform books: out of scope
  // for the client dollar ledger (docs/USD_SWITCH.md, "Out of scope").
  'src/lib/finance/fifo.ts': 'platform inventory unit cost (taka per dollar of stock)',
  'src/lib/finance/usd-batch.ts': 'platform purchase effective rate',
  'src/lib/finance/fees.ts': 'percent fees (÷ 100)',
  'src/server/platform/finance-close.fns.ts': 'platform cost per dollar',
  'src/server/platform/usd-inventory.fns.ts': 'platform average cost left',
  'src/server/agency-billing/agency-finance.fns.ts': 'agency↔platform average rates',
  'src/routes/agency/finance/index.tsx': 'agency↔platform margin per dollar',
  // Not money conversion at all.
  'src/lib/meta/meta-due-alert.ts': 'which $50 Meta Due step a balance is on',
  'src/server/meta/meta.server.ts': "Meta's minor units ÷ 100",
  'src/components/reports/due-breakdown-donut.tsx': 'chart fractions (paid ÷ whole)',
}

function sourceFiles(dir: string): Array<string> {
  const out: Array<string> = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path))
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('routeTree.gen.ts'))
      out.push(path)
  }
  return out
}

/** Code lines only, with string literals blanked — comments, imports and
 * paths ('@/server/auth/rate-limit') can mention a rate freely. */
function codeLines(text: string): Array<{ n: number; line: string }> {
  return text
    .split('\n')
    .map((line, i) => ({ n: i + 1, line: line.replace(/(['"])(?:\\.|(?!\1).)*\1/g, "''") }))
    .filter(({ line }) => {
      const t = line.trim()
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('import '))
    })
}

const DECIMAL_DIVISION = /\.div\(/
/** A plain `x / rate` (or `/ Number(usd_rate)`, `/ client.usdRate` …). */
const PLAIN_RATE_DIVISION = /[^/*\s]\s*\/\s*\(?\s*(?:Number|dec|parseFloat)?\(?\s*[\w.?]*rate\b/i
const TAKA_TO_DOLLAR_HELPER = /\b(bdtToUsd|takaToUsd|toUsdFromBdt)\s*\(/

describe('dollar-ledger guard: no taka ÷ rate outside the entry-time conversion', () => {
  const files = sourceFiles(SRC).map((path) => ({
    rel: relative(ROOT, path).split('\\').join('/'),
    text: readFileSync(path, 'utf8'),
  }))

  it('finds the source tree', () => {
    expect(files.length).toBeGreaterThan(100)
  })

  it('divides only in the allowed files', () => {
    const offenders = files.flatMap(({ rel, text }) =>
      rel in DIVISION_ALLOWED
        ? []
        : codeLines(text)
            .filter(({ line }) => DECIMAL_DIVISION.test(line) || PLAIN_RATE_DIVISION.test(line))
            .map(({ n, line }) => `${rel}:${n}  ${line.trim()}`),
    )
    expect(offenders, 'Taka ÷ rate breaks the dollar ledger: use usdToBdt (dollars × rate), or argue for the file in DIVISION_ALLOWED').toEqual([])
  })

  it('has no taka-to-dollar helper', () => {
    const offenders = files.flatMap(({ rel, text }) =>
      codeLines(text)
        .filter(({ line }) => TAKA_TO_DOLLAR_HELPER.test(line))
        .map(({ n, line }) => `${rel}:${n}  ${line.trim()}`),
    )
    expect(offenders).toEqual([])
  })

  it('currency.ts divides once, inside convertForeignPaymentToUsdAtEntry', () => {
    const text = files.find((f) => f.rel === 'src/lib/money/currency.ts')!.text
    expect(text.match(/\.div\(/g)).toHaveLength(1)
    const fn = text.slice(text.indexOf('export function convertForeignPaymentToUsdAtEntry'))
    const body = fn.slice(0, fn.indexOf('\n}\n'))
    expect(body).toContain('.div(')
  })

  it('the legacy Net Credit division stays private to net-due.service.ts', () => {
    const users = files.filter(({ text }) => text.includes('legacyBdtToUsdForNetCredit')).map((f) => f.rel)
    expect(users).toEqual(['src/server/finance/net-due.service.ts'])
    const text = files.find((f) => f.rel === 'src/server/finance/net-due.service.ts')!.text
    expect(text).not.toMatch(/export\s+function\s+legacyBdtToUsdForNetCredit/)
  })

  it('every allowed file still exists (keep the list honest)', () => {
    const present = new Set(files.map((f) => f.rel))
    expect(Object.keys(DIVISION_ALLOWED).filter((rel) => !present.has(rel))).toEqual([])
  })
})
