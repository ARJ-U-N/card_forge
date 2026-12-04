/**
 * GET /api/drive/auth/callback
 *
 * Google redirects here after the owner grants consent.
 * Validates the signed HTTP-only OAuth state cookie, exchanges the
 * authorization code for tokens, stores them locally/in-memory, and sets
 * a short-lived encrypted HTTP-only cookie so the owner can copy
 * `GOOGLE_REFRESH_TOKEN` into Vercel Environment Variables if needed.
 */
import { NextRequest, NextResponse } from 'next/server'
import {
  createOAuth2Client,
  DRIVE_OAUTH_COOKIE,
  DRIVE_SETUP_TOKEN_COOKIE,
  encryptSetupRefreshToken,
  saveDriveCredentials,
  verifySignedOAuthState,
} from '@/lib/firebase/drive-credentials'
import { isOwnerUid } from '@/lib/auth/server-auth'

export async function GET(request: NextRequest) {
  const code = request.nextUrl.searchParams.get('code')
  const error = request.nextUrl.searchParams.get('error')
  const state = request.nextUrl.searchParams.get('state')

  if (error) {
    return NextResponse.redirect(
      new URL(`/workspace?drive_error=${encodeURIComponent(error)}`, request.url),
    )
  }

  if (!code) {
    return NextResponse.redirect(
      new URL('/workspace?drive_error=no_code', request.url),
    )
  }

  if (!state) {
    return NextResponse.redirect(
      new URL('/workspace?drive_error=missing_state', request.url),
    )
  }

  const cookieVal = request.cookies.get(DRIVE_OAUTH_COOKIE)?.value
    const verified = verifySignedOAuthState(cookieVal)
    if (!verified || verified.nonce !== state) {
      return NextResponse.redirect(
        new URL('/workspace?drive_error=invalid_state', request.url),
      )
    }

    // Owner binding: the flow must have been started by the configured owner,
    // and that UID must still be the owner now.
    if (!isOwnerUid(verified.ownerUid)) {
      const res = NextResponse.redirect(
        new URL('/workspace?drive_error=not_owner', request.url),
      )
      res.cookies.delete(DRIVE_OAUTH_COOKIE)
      return res
    }

    try {
      const oauth2 = createOAuth2Client()
      const { tokens } = await oauth2.getToken(code)

      if (!tokens.refresh_token) {
        return NextResponse.redirect(
          new URL('/workspace?drive_error=no_refresh_token', request.url),
        )
      }

      await saveDriveCredentials({
        accessToken: tokens.access_token ?? '',
        refreshToken: tokens.refresh_token,
        expiresAt: tokens.expiry_date ?? Date.now() + 3600_000,
        rootFolderId: null,
        updatedAt: new Date().toISOString(),
      })

      const res = NextResponse.redirect(
        new URL('/workspace?drive_connected=true', request.url),
      )
      res.cookies.delete(DRIVE_OAUTH_COOKIE)

      // Store encrypted setup token for 15 minutes so owner UI can display it once for Vercel env setup
      res.cookies.set(DRIVE_SETUP_TOKEN_COOKIE, encryptSetupRefreshToken(tokens.refresh_token), {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        path: '/',
        maxAge: 15 * 60,
      })

      return res
    } catch (err) {
      console.error('[drive/auth/callback]', err)
      return NextResponse.redirect(
        new URL(`/workspace?drive_error=${encodeURIComponent(String(err))}`, request.url),
      )
    }
  }
