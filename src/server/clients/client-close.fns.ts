import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import { requireAdmin } from '@/server/auth/guards.server'
import { notifyClientMembers } from '@/server/notifications/notification.service'
import { syncAndPersistAdAccountSpendCap } from '@/server/meta/spend-cap-sync.server'
import { syncAccountsBeforeHandover } from '@/server/finance/consumption.service'
import {
  clientDollarBalance,
  closeClientPreview,
} from '@/server/clients/close-client.service'
import type {
  ClientDollarBalance,
  CloseClientPreview,
} from '@/server/clients/close-client.service'
import { PERMISSIONS } from '@/lib/permissions/permissions'
import { hasPermission } from '@/lib/auth/types'
import { UserError } from '@/lib/errors/user-error'
import { dec, formatBdt, formatUsd } from '@/lib/money/money'
import { closeClientSchema, paybackSchema } from '@/schemas/client-close'

/**
 * Pay back and Close client (owner, 2026-12-22; migration 000074).
 *
 * Pay back records money the agency hands back to a client that holds a
 * credit — it's money leaving the business, so it takes Approve payments.
 * Close client releases every account (crediting unused balances back,
 * optionally charging spend past the billed limit), optionally records the
 * payback and marks the client inactive — all in one transaction.
 */

/** The RPCs refuse with "CODE: message" — the admin can act on those, so
 * they're UserErrors; anything else is a real failure. */
function rpcError(message: string): Error {
  const coded = /^([A-Z_]+):\s*(.+)$/s.exec(message)
  return coded ? new UserError(coded[2].trim()) : new Error(message)
}

/** The client's dollar balance — shows Pay back only when it holds a credit. */
export const clientDollarBalanceFn = createServerFn({ method: 'GET' })
  .validator(z.object({ client_id: z.uuid() }))
  .handler(async ({ data }): Promise<ClientDollarBalance> => {
    const actor = await requireAdmin(PERMISSIONS.CLIENTS_VIEW)
    return clientDollarBalance(getSupabaseAdminClient(), data.client_id, actor.organizationId)
  })

export const recordPaybackFn = createServerFn({ method: 'POST' })
  .validator(paybackSchema)
  .handler(async ({ data }): Promise<{ transaction_number: string; amount_usd: string; amount_bdt: string }> => {
    const actor = await requireAdmin(PERMISSIONS.PAYMENTS_APPROVE)
    const admin = getSupabaseAdminClient()
    // Ownership check (the RPC checks too).
    const balance = await clientDollarBalance(admin, data.client_id, actor.organizationId)

    const { data: result, error } = await admin.rpc('record_client_payback', {
      p_client_id: data.client_id,
      p_organization_id: actor.organizationId,
      p_actor: actor.id,
      p_amount_usd: data.amount_usd,
      p_usd_rate: data.usd_rate,
      p_method: data.payment_method,
      p_reference: data.reference ?? null,
      p_note: data.note ?? null,
    })
    if (error) throw rpcError(error.message)
    const r = result as { transaction_number: string; amount_usd: string | number; amount_bdt: string | number }

    await notifyClientMembers(balance.client.id, {
      type: 'PAYBACK_RECORDED',
      title: 'Money paid back to you',
      message: `${formatUsd(String(r.amount_usd))} (${formatBdt(String(r.amount_bdt))}) was paid back to you by ${data.payment_method}.`,
      entityType: 'CLIENT',
      entityId: balance.client.id,
    })
    return {
      transaction_number: r.transaction_number,
      amount_usd: dec(String(r.amount_usd)).toFixed(2),
      amount_bdt: dec(String(r.amount_bdt)).toFixed(2),
    }
  })

interface ClosePermissions {
  /** Releasing accounts and crediting/charging balances. */
  canClose: boolean
  /** Recording the payback in the same step. */
  canPayback: boolean
}

function closePermissions(actor: Parameters<typeof hasPermission>[0]): ClosePermissions {
  return {
    canClose:
      hasPermission(actor, PERMISSIONS.AD_ACCOUNTS_ASSIGN) &&
      hasPermission(actor, PERMISSIONS.ADJUSTMENTS_CREATE),
    canPayback: hasPermission(actor, PERMISSIONS.PAYMENTS_APPROVE),
  }
}

export const closeClientPreviewFn = createServerFn({ method: 'GET' })
  .validator(z.object({ client_id: z.uuid() }))
  .handler(async ({ data }): Promise<CloseClientPreview & ClosePermissions> => {
    const actor = await requireAdmin(PERMISSIONS.CLIENTS_MANAGE)
    const preview = await closeClientPreview(getSupabaseAdminClient(), data.client_id, actor.organizationId)
    return { ...preview, ...closePermissions(actor) }
  })

export const closeClientFn = createServerFn({ method: 'POST' })
  .validator(closeClientSchema)
  .handler(
    async ({
      data,
    }): Promise<{
      released: number
      credited_usd: string
      charged_usd: string
      payback_usd: string | null
      payback_bdt: string | null
      due_usd_after: string
      meta_failed: Array<string>
    }> => {
      const actor = await requireAdmin(PERMISSIONS.CLIENTS_MANAGE)
      const perms = closePermissions(actor)
      if (!perms.canClose) {
        throw new UserError("Closing a client takes Assign ad accounts and Create adjustments — your role doesn't have both")
      }
      if (data.payback && !perms.canPayback) {
        throw new UserError("Recording a payback takes Approve payments — your role doesn't have it")
      }
      const admin = getSupabaseAdminClient()

      // Fresh Meta read right before writing: spend may have moved on since
      // the dialog opened, and the client can't be credited for spend it made.
      const fresh = await closeClientPreview(admin, data.client_id, actor.organizationId)
      if (fresh.blockers.length > 0) throw new UserError(fresh.blockers[0])

      const shown = new Map(data.accounts.map((a) => [a.account_id, a]))
      if (shown.size !== fresh.accounts.length || fresh.accounts.some((a) => !shown.has(a.id))) {
        throw new UserError(`${fresh.client.name}'s ad accounts changed since you opened this — close it and open it again`)
      }
      const moved: Array<string> = []
      const accounts = fresh.accounts.map((a) => {
        const s = shown.get(a.id)!
        const unused = dec(s.unused_usd).toDecimalPlaces(2)
        const over = dec(s.over_usd).toDecimalPlaces(2)
        // Less unused now, or more spend past the limit, means Meta moved on.
        if (dec(a.unusedUsd ?? 0).lt(unused) || dec(a.overUsd ?? 0).gt(over)) moved.push(a.code)
        return { account_id: a.id, unused_usd: unused.toFixed(2), over_usd: over.toFixed(2), usd_rate: a.usdRate }
      })
      if (moved.length > 0) {
        throw new UserError(
          `Spend on Meta moved on for ${moved.join(', ')} — close this and open it again to see the new figures. Pause the client's ads first.`,
        )
      }

      // Consumption billing: bill each account's spend up to now before it's
      // released (the release takes back only the credit left after that).
      if (fresh.consumptionLive) {
        await syncAccountsBeforeHandover(
          admin,
          actor.organizationId,
          fresh.accounts.map((a) => a.id),
        )
      }

      const { data: result, error } = await admin.rpc('close_client', {
        p_client_id: data.client_id,
        p_organization_id: actor.organizationId,
        p_actor: actor.id,
        p_accounts: accounts,
        p_charge_over: data.charge_over,
        p_payback: data.payback
          ? {
              amount_usd: data.payback.amount_usd,
              usd_rate: data.payback.usd_rate,
              method: data.payback.payment_method,
              reference: data.payback.reference ?? null,
              note: data.payback.note ?? null,
            }
          : null,
        p_deactivate: data.deactivate,
        p_notes: 'Client closed',
      })
      if (error) throw rpcError(error.message)
      const r = result as {
        accounts: Array<{ account_id: string; account_code: string; refund_usd: number; charged_usd: number }>
        credited_usd: string | number
        charged_usd: string | number
        payback: { amount_usd: string | number; amount_bdt: string | number } | null
        due_usd_after: string | number
      }

      // A credited account's limit went down, a charged one's went up: bring
      // Meta's spend cap to match. Never throws; a failure flags
      // meta_sync_pending and the daily retry picks it up.
      const metaFailed: Array<string> = []
      for (const a of r.accounts) {
        if (Number(a.refund_usd) > 0 || Number(a.charged_usd) > 0) {
          const outcome = await syncAndPersistAdAccountSpendCap(a.account_id, {
            actorUserId: actor.id,
            source: 'close-client',
          })
          if (outcome === 'failed') metaFailed.push(a.account_code)
        }
      }

      const credited = dec(String(r.credited_usd))
      const parts: Array<string> = []
      if (r.accounts.length > 0) parts.push(`${r.accounts.length} ad account${r.accounts.length === 1 ? ' was' : 's were'} released`)
      if (credited.gt(0)) parts.push(`${formatUsd(credited.toFixed(2))} unused was credited to your balance`)
      if (r.payback) parts.push(`${formatUsd(String(r.payback.amount_usd))} (${formatBdt(String(r.payback.amount_bdt))}) was paid back to you`)
      if (parts.length > 0) {
        await notifyClientMembers(data.client_id, {
          type: 'CLIENT_CLOSED',
          title: 'Your account was settled',
          message: `${parts.join('; ')}.`,
          entityType: 'CLIENT',
          entityId: data.client_id,
        })
      }

      return {
        released: r.accounts.length,
        credited_usd: credited.toFixed(2),
        charged_usd: dec(String(r.charged_usd)).toFixed(2),
        payback_usd: r.payback ? dec(String(r.payback.amount_usd)).toFixed(2) : null,
        payback_bdt: r.payback ? dec(String(r.payback.amount_bdt)).toFixed(2) : null,
        due_usd_after: dec(String(r.due_usd_after)).toFixed(2),
        meta_failed: metaFailed,
      }
    },
  )
