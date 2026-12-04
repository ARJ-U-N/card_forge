'use client'

import { useEffect } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { ShieldAlertIcon } from 'lucide-react'
import { useAuth } from '@/components/providers/auth-provider'
import { AppShellSkeleton } from '@/components/app/app-shell-skeleton'
import { Button } from '@/components/ui/button'

/**
 * Client-side gate for the authenticated area. The proxy already bounces
 * cookie-less visitors; this guard handles the real Firebase session state,
 * including expired sessions and the initial hydration window, plus the
 * server-side authorization result (owner env UID / portal claims).
 */
export function AuthGuard({ children }: { children: React.ReactNode }) {
  const { status, access, firebaseUser, signOut, retryAccess } = useAuth()
  const router = useRouter()
  const pathname = usePathname()

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.replace(`/sign-in?next=${encodeURIComponent(pathname)}`)
    }
  }, [status, router, pathname])

  if (status !== 'authenticated') {
    return <AppShellSkeleton />
  }

  if (access === 'not-authorized' || access === 'error') {
    const notAuthorized = access === 'not-authorized'
    return (
      <div className="flex min-h-svh items-center justify-center p-6">
        <div className="flex max-w-md flex-col items-center gap-4 rounded-xl border p-8 text-center">
          <ShieldAlertIcon className="size-8 text-amber-600" />
          <h1 className="text-lg font-semibold">
            {notAuthorized ? 'Account not authorized — ask the owner' : 'Could not verify your access'}
          </h1>
          <p className="text-sm text-muted-foreground">
            {notAuthorized
              ? `You are signed in as ${firebaseUser?.email ?? 'this account'}, but this account has not been granted access to CardForge. Ask the workspace owner for access.`
              : 'A network or server error occurred while checking your access. Please try again.'}
          </p>
          <div className="flex gap-2">
            {!notAuthorized && (
              <Button variant="outline" onClick={retryAccess}>
                Retry
              </Button>
            )}
            <Button
              onClick={async () => {
                await signOut()
                router.replace('/sign-in')
              }}
            >
              Sign out
            </Button>
          </div>
        </div>
      </div>
    )
  }

  if (access !== 'authorized') {
    return <AppShellSkeleton />
  }

  return <>{children}</>
}
