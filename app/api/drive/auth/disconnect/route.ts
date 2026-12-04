/**
 * POST /api/drive/auth/disconnect
 *
 * Disconnects Google Drive by clearing stored credentials and
 * optionally revoking the Google OAuth token.
 *
 * Requires a valid Firebase ID token for the owner configured in
 * `CARDFORGE_OWNER_UID` (server env). No Drive data is consulted for
 * authorization, so a disconnected/unreadable Drive never opens this route.
 *
 * Never deletes files or folders from Google Drive.
 */
import { NextRequest, NextResponse } from 'next/server'
import { clearDriveCredentials, getDriveCredentials } from '@/lib/firebase/drive-credentials'
import { requireOwnerCaller } from '@/lib/auth/server-auth'

export async function POST(request: NextRequest) {
  // 1-2. Verify Firebase ID token and require the configured owner
  const { denied } = await requireOwnerCaller(request)
  if (denied) return denied

  // 3. Read current credentials for token revocation
  let tokenRevoked = false
  let revocationError: string | undefined

  try {
    const creds = await getDriveCredentials()

    if (creds?.accessToken) {
      // Attempt to revoke the token at Google's endpoint.
      // This is best-effort — the credential is cleared regardless.
      try {
        const revokeRes = await fetch(
          `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(creds.accessToken)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          },
        )
        tokenRevoked = revokeRes.ok
        if (!revokeRes.ok) {
          revocationError = `Google returned ${revokeRes.status}`
        }
      } catch (err) {
        revocationError = err instanceof Error ? err.message : 'Network error during revocation'
      }
    }
  } catch {
    // If we can't read credentials, we still proceed with deletion
  }

  // 4. Clear stored credentials (memory, local file, and Firestore)
  await clearDriveCredentials()

  return NextResponse.json({
    success: true,
    tokenRevoked,
    revocationError,
  })
}

