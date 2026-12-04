/**
 * POST /api/drive/auth/connect
 *
 * Owner-only. Requires `Authorization: Bearer <Firebase ID token>` for the UID
 * configured in `CARDFORGE_OWNER_UID` (no Drive data is read, so this works
 * even when Drive is disconnected).
 *
 * Returns `{ authUrl }` and sets a signed, short-lived HTTP-only state cookie
 * bound to the owner UID (zero Firestore reads/writes). The client then
 * navigates to `authUrl`.
 */
import { NextResponse, type NextRequest } from 'next/server'
import { randomBytes } from 'crypto'
import {
  createOAuth2Client,
  DRIVE_OAUTH_COOKIE,
  signOAuthState,
} from '@/lib/firebase/drive-credentials'
import { requireOwnerCaller } from '@/lib/auth/server-auth'

  export const dynamic = 'force-dynamic'

  export async function POST(request: NextRequest) {
    const { caller, denied } = await requireOwnerCaller(request)
    if (denied) return denied

    try {
      const oauth2 = createOAuth2Client()

      const state = randomBytes(32).toString('hex')
      const expiresAt = Date.now() + 10 * 60 * 1000
      const signedCookieValue = signOAuthState(state, expiresAt, caller.uid)

      const authUrl = oauth2.generateAuthUrl({
        access_type: 'offline',
        prompt: 'select_account consent',
        scope: ['https://www.googleapis.com/auth/drive.file'],
        state,
      })

      const response = NextResponse.json({ authUrl })
      response.cookies.set(DRIVE_OAUTH_COOKIE, signedCookieValue, {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        path: '/',
        maxAge: 10 * 60,
      })
      return response
    } catch (error) {
      console.error('[drive/auth/connect]', error)
      return NextResponse.json({ error: 'Failed to initiate Google Drive authorization.' }, { status: 500 })
    }
  }

  /** Unauthenticated browser navigation is no longer allowed to start the OAuth flow. */
  export async function GET() {
    return NextResponse.json(
      { error: 'Use the "Connect Google Drive" button in Workspace settings (owner only).' },
      { status: 405 },
    )
  }
