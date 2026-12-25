/**
 * What a failed Bot API send means for the chat it was sent to.
 *
 *  - The chat is gone for good: the bot was blocked or removed (403), or the
 *    chat no longer exists / was deactivated (400 with one of Telegram's
 *    "gone" descriptions). Retrying can never succeed, so the subscription
 *    is deactivated and the portal shows "Not connected" instead of a chat
 *    that silently receives nothing.
 *  - A passing problem: rate limit (429), Telegram's own 5xx, or a network
 *    error / timeout (no error_code). Worth retrying later.
 *  - Anything else (a malformed request, a missing token): neither — it
 *    needs a person, and retrying would only repeat it.
 */
export interface TelegramFailure {
  ok: boolean
  error_code?: number
  description?: string
}

const CHAT_GONE =
  /chat not found|bot was kicked|bot was blocked|group chat was deactivated|user is deactivated|bot is not a member|have no rights to send|chat_write_forbidden|peer_id_invalid/i

export function chatIsGone(res: TelegramFailure): boolean {
  if (res.ok) return false
  if (res.error_code === 403) return true
  return res.error_code === 400 && CHAT_GONE.test(res.description ?? '')
}

export function isRetryable(res: TelegramFailure): boolean {
  if (res.ok) return false
  if (res.error_code == null) {
    // A missing token is configuration, not a passing failure.
    return !/not configured/i.test(res.description ?? '')
  }
  return res.error_code === 429 || res.error_code >= 500
}

/** A failed send is retried at most this many times, within this window. */
export const TELEGRAM_MAX_RETRIES = 3
export const TELEGRAM_RETRY_WINDOW_HOURS = 24
