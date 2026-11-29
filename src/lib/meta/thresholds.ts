/**
 * Low-remaining-balance alert threshold: flag accounts about to run out of
 * Meta budget, including ones already deeper into the red than this (lower
 * remaining is still low). Currency-native — Meta's spend_cap is
 * denominated in the account's own currency and this app has no FX
 * conversion path, same gate as the rest of the Meta integration.
 *
 * Shared between the ad accounts list (bell + "Current balance" column) and
 * the account detail page (Meta live data card) so the two stay in sync.
 */
export const LOW_BALANCE_THRESHOLD = 60

/**
 * Meta-due alert threshold: flag accounts whose accrued balance owed to
 * Meta ("Meta Due" — the AdAccount `balance` field, spec: what Meta will
 * charge the linked payment method) has crossed this level. Distinct from
 * LOW_BALANCE_THRESHOLD — that's spend headroom running low (bad), this is
 * the Meta bill running high (also bad, opposite direction). Currency-
 * native, same reasoning as above. Owner's call 2026-11-29: red from $50
 * (was $100).
 */
export const META_DUE_THRESHOLD = 50

/**
 * Meta Due Telegram alerts fire each time the due reaches a new multiple of
 * this: $50, $100, $150 … (meta-due-alert.ts). Same number as the red mark,
 * so the first alert and the red mark arrive together.
 */
export const META_DUE_ALERT_STEP = 50
