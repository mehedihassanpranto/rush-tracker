import type { SupabaseClient } from '@supabase/supabase-js'
import { metaDueAlertText, metaDueStep, metaDueStepChange } from '@/lib/meta/meta-due-alert'
import { META_DUE_ALERT_STEP } from '@/lib/meta/thresholds'
import { notifyTelegram } from '@/server/telegram/telegram.service'

/**
 * Meta Due alerts (000070) — run by refreshMetaSnapshots() right after it
 * saves an account's figures, so every refresh (the hourly check, the nightly
 * sync, a list opened in the app) can raise one. See src/lib/meta/meta-due-alert.ts.
 */

/**
 * Moves the account's alerted step from `previous` to `next` only if nobody
 * moved it first — true when this call made the change. Two refreshes at once
 * both see the old step; only one wins, so only one alert goes out.
 */
export async function claimMetaDueStep(
  admin: SupabaseClient,
  accountId: string,
  previous: number,
  next: number,
): Promise<boolean> {
  const { data, error } = await admin
    .from('ad_accounts')
    .update({ meta_due_alerted_step: next })
    .eq('id', accountId)
    .eq('meta_due_alerted_step', previous)
    .select('id')
  if (error) throw new Error(error.message)
  return (data ?? []).length > 0
}

export interface MetaDueAccount {
  id: string
  account_code: string
  name: string
  is_platform: boolean
  organization_id: string | null
  meta_due_alerted_step: number
}

/**
 * Checks one freshly refreshed account and alerts when its Meta Due climbed
 * to a new step. Whoever pays Meta's bill is told: the platform for a pool
 * account (whichever agency holds it), the owning agency for its own.
 * Never throws — an alert must not break a refresh. Returns true when it sent.
 */
export async function checkMetaDueAlert(
  admin: SupabaseClient,
  account: MetaDueAccount,
  metaDue: string | null,
  currency: string | null,
): Promise<boolean> {
  try {
    const previous = Number(account.meta_due_alerted_step) || 0
    const next = metaDueStep(metaDue, currency)
    const change = metaDueStepChange(previous, next)
    if (!change) return false
    const won = await claimMetaDueStep(admin, account.id, previous, next)
    if (!won || change !== 'raised' || metaDue == null) return false
    if (!account.is_platform && !account.organization_id) return false

    await notifyTelegram({
      eventType: 'meta.due_high',
      recipient: account.is_platform
        ? { type: 'platform_admin' }
        : { type: 'agency', organizationId: account.organization_id! },
      text: metaDueAlertText({
        accountCode: account.account_code,
        name: account.name,
        step: next,
        metaDue,
      }),
      payload: {
        ad_account_id: account.id,
        meta_due: metaDue,
        reached_usd: next * META_DUE_ALERT_STEP,
      },
    })
    return true
  } catch (err) {
    console.error('[meta-due] alert check failed', account.id, err)
    return false
  }
}
