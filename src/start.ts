import { createCsrfMiddleware, createStart } from '@tanstack/react-start'
import { isSameHostOrigin } from '@/lib/auth/csrf'
import { errorCaptureMiddleware } from '@/server/monitoring/error-capture'

/**
 * Refuses (403) a server-function call that didn't come from this site.
 * Defining a startInstance switches off Start's built-in CSRF check, so it
 * must be listed here — don't remove it. Only `/_serverFn/*` is checked;
 * pages and `src/routes/api/**` (cron, webhooks) are not.
 */
const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === 'serverFn',
  origin: (origin, ctx) => isSameHostOrigin(origin, ctx.request.url),
})

/**
 * TanStack Start instance (picked up automatically as the `start` entry).
 * requestMiddleware runs on every request; functionMiddleware runs around
 * EVERY server function.
 */
export const startInstance = createStart(() => ({
  requestMiddleware: [csrfMiddleware],
  functionMiddleware: [errorCaptureMiddleware],
}))
