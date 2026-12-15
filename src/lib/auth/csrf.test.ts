import { describe, expect, it } from 'vitest'
import { isSameHostOrigin } from './csrf'

const live = 'https://panel.xrush.online/_serverFn/abc?payload=1'

describe('isSameHostOrigin', () => {
  it('accepts the same origin', () => {
    expect(isSameHostOrigin('https://panel.xrush.online', live)).toBe(true)
    expect(isSameHostOrigin('http://localhost:3000', 'http://localhost:3000/_serverFn/x')).toBe(true)
  })

  it('accepts https in the browser while the proxy hands the app http', () => {
    expect(isSameHostOrigin('https://panel.xrush.online', 'http://panel.xrush.online/_serverFn/abc')).toBe(true)
  })

  it('accepts a full Referer URL from the same host', () => {
    expect(isSameHostOrigin('https://panel.xrush.online/agency/clients?x=1', live)).toBe(true)
  })

  it('refuses another site, a subdomain or a look-alike', () => {
    expect(isSameHostOrigin('https://evil.example', live)).toBe(false)
    expect(isSameHostOrigin('https://xrush.online', live)).toBe(false)
    expect(isSameHostOrigin('https://other.xrush.online', live)).toBe(false)
    expect(isSameHostOrigin('https://panel.xrush.online.evil.example', live)).toBe(false)
  })

  it('refuses another port on the same host', () => {
    expect(isSameHostOrigin('http://localhost:3100', 'http://localhost:3000/_serverFn/x')).toBe(false)
  })

  it('refuses null and malformed origins', () => {
    expect(isSameHostOrigin('null', live)).toBe(false)
    expect(isSameHostOrigin('', live)).toBe(false)
    expect(isSameHostOrigin('panel.xrush.online', live)).toBe(false)
  })
})
