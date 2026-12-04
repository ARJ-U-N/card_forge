/**
 * GET /api/auth/me
 *
 * Returns the caller's role context derived ONLY from the verified Firebase ID
 * token + server env (`CARDFORGE_OWNER_UID`) / portal custom claims.
 * Never touches Google Drive, so it works even when Drive is disconnected.
 */
import { NextResponse, type NextRequest } from 'next/server'
import { resolveCaller } from '@/lib/auth/server-auth'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const res = await resolveCaller(request)
  if (!res.ok) {
    return NextResponse.json({ error: res.error, code: res.code }, { status: res.status })
  }
  const { uid, email, displayName, role, workspaceId, portalFolderId } = res.caller
  return NextResponse.json({ uid, email, displayName, role, workspaceId, portalFolderId })
}
