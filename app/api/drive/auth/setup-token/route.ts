/**
 * GET / DELETE /api/drive/auth/setup-token
 *
 * Owner-only endpoint that reveals a newly issued Google Drive refresh token
 * from the encrypted 15-minute setup cookie so the owner can paste
 * `GOOGLE_REFRESH_TOKEN` into Vercel Environment Variables.
 */
import { NextRequest, NextResponse } from 'next/server'
import {
  decryptSetupRefreshToken,
  DRIVE_SETUP_TOKEN_COOKIE,
  isEnvRefreshTokenConfigured,
} from '@/lib/firebase/drive-credentials'
import { requireOwnerCaller } from '@/lib/auth/server-auth'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const { denied } = await requireOwnerCaller(request)
  if (denied) return denied

  const rawCookie = request.cookies.get(DRIVE_SETUP_TOKEN_COOKIE)?.value
  const pendingToken = decryptSetupRefreshToken(rawCookie)
  const envConfigured = isEnvRefreshTokenConfigured()

  // Only surface the setup prompt if a new OAuth callback token is present AND differs from GOOGLE_REFRESH_TOKEN
  const needsEnvUpdate =
    !!pendingToken && pendingToken !== (process.env.GOOGLE_REFRESH_TOKEN?.trim() ?? '')

  return NextResponse.json({
    envConfigured,
    refreshToken: needsEnvUpdate ? pendingToken : null,
  })
}

export async function DELETE(request: NextRequest) {
  const { denied } = await requireOwnerCaller(request)
  if (denied) return denied
  const res = NextResponse.json({ ok: true })
  res.cookies.delete(DRIVE_SETUP_TOKEN_COOKIE)
  return res
}
