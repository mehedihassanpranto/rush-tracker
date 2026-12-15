/**
 * Origin check for the CSRF middleware on server functions (`src/start.ts`).
 *
 * Only reached when the browser sent no `Sec-Fetch-Site` header (older
 * browsers, e.g. Safari before 16.4 on iOS 15 phones); modern browsers are
 * judged on that header alone. The middleware then compares the `Origin` (or,
 * failing that, the `Referer`'s origin) with the request's own URL.
 *
 * Host (name + port) is compared, not the scheme: behind Hostinger's proxy the
 * app can see its own URL as `http://` while the browser's Origin says
 * `https://`, and a scheme-strict check would refuse every call from those
 * browsers. A cross-site page can't claim our host on either scheme, so this
 * still stops CSRF. `null` and malformed origins are refused.
 */
export function isSameHostOrigin(origin: string, requestUrl: string): boolean {
  try {
    return new URL(origin).host === new URL(requestUrl).host
  } catch {
    return false
  }
}
