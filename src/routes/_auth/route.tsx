import { Outlet, createFileRoute, redirect } from '@tanstack/react-router'
import { homePathForUser, securityGatePath } from '@/lib/auth/types'
import { AuthShell } from '@/components/brand/auth-shell'

export const Route = createFileRoute('/_auth')({
  beforeLoad: ({ context }) => {
    if (context.user) {
      throw redirect({
        to: securityGatePath(context.user) ?? homePathForUser(context.user),
      })
    }
  },
  component: AuthLayout,
})

function AuthLayout() {
  return (
    <AuthShell subtitle="Ad account limit, billing & payment management">
      <Outlet />
    </AuthShell>
  )
}
