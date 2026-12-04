import type { Metadata } from 'next'
import Link from 'next/link'

export const metadata: Metadata = { title: 'Sign-up disabled' }

/**
 * Public sign-up is disabled. CardForge access is granted only by the owner
 * (owner = server-configured UID; collaborators = owner-issued portal links).
 */
export default function CreateAccountPage() {
  return (
    <div className="flex flex-col gap-4 text-center">
      <h1 className="text-xl font-semibold">Public sign-up is disabled</h1>
      <p className="text-sm text-muted-foreground">
        CardForge accounts are granted by the workspace owner.
        Account not authorized — ask the owner for access.
      </p>
      <Link
        href="/sign-in"
        className="text-sm font-medium text-foreground underline underline-offset-4"
      >
        Back to sign in
      </Link>
    </div>
  )
}
