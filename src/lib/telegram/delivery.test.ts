import { describe, expect, it } from 'vitest'
import { chatIsGone, isRetryable } from './delivery'

describe('Telegram failure classification', () => {
  it('a blocked bot or a vanished chat is gone for good', () => {
    expect(chatIsGone({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' })).toBe(true)
    expect(chatIsGone({ ok: false, error_code: 403, description: 'Forbidden: bot was kicked from the group chat' })).toBe(true)
    expect(chatIsGone({ ok: false, error_code: 400, description: 'Bad Request: chat not found' })).toBe(true)
    expect(chatIsGone({ ok: false, error_code: 400, description: 'Bad Request: group chat was deactivated' })).toBe(true)
  })

  it('other 400s are not a vanished chat (a bad message must not unlink the chat)', () => {
    expect(chatIsGone({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" })).toBe(false)
    expect(chatIsGone({ ok: false, error_code: 400, description: 'Bad Request: message is too long' })).toBe(false)
    expect(chatIsGone({ ok: true })).toBe(false)
  })

  it('rate limits, Telegram outages and network errors are retried', () => {
    expect(isRetryable({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 5' })).toBe(true)
    expect(isRetryable({ ok: false, error_code: 502, description: 'Bad Gateway' })).toBe(true)
    expect(isRetryable({ ok: false, description: 'The operation was aborted due to timeout' })).toBe(true)
  })

  it('gone chats, bad requests and a missing token are not retried', () => {
    expect(isRetryable({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' })).toBe(false)
    expect(isRetryable({ ok: false, error_code: 400, description: 'Bad Request: chat not found' })).toBe(false)
    expect(isRetryable({ ok: false, description: 'TELEGRAM_BOT_TOKEN not configured' })).toBe(false)
    expect(isRetryable({ ok: true })).toBe(false)
  })
})
