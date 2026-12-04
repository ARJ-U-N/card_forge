/**
 * Server-side caller resolution — Firebase Authentication ONLY.
 *
 * Authority comes exclusively from:
 *   1. A verified Firebase ID token (identity), and
 *   2. Server-only environment configuration (`CARDFORGE_OWNER_UID`) for the owner, or
 *   3. Firebase custom claims (`role: 'portal'`, `portalFolderId`, `workspaceId`)
 *      issued by the owner-authorized portal workflow.
 *
 * It NEVER reads Google Drive, Firestore, or any other data store, so the owner
 * can always be identified (e.g. to connect Google Drive) even when Drive is
 * disconnected, empty, or unreachable.
 */
import { NextResponse, type NextRequest } from 'next/server'
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth'
import { getAdminApp } from '@/lib/firebase/admin'

export type CallerRole = 'owner' | 'portal'

export interface CallerContext {
  uid: string
  email: string
  displayName: string
  role: CallerRole
  workspaceId: string
  portalFolderId: string | null
  decoded: DecodedIdToken
}

const DEFAULT_WORKSPACE_ID = 'cardforge-main'

/** The single configured owner UID (server-only env). Empty string = nobody is owner (fail-closed). */
export function getOwnerUid(): string {
  return (process.env.CARDFORGE_OWNER_UID ?? '').trim()
}

export function isOwnerUid(uid: string | null | undefined): boolean {
  const owner = getOwnerUid()
  return !!owner && !!uid && uid === owner
}

/**
 * Stable workspace ID. Independent of the owner UID so that changing the owner
 * configuration never moves the Drive data folder.
 */
export function getWorkspaceId(): string {
  return (process.env.CARDFORGE_WORKSPACE_ID ?? '').trim() || DEFAULT_WORKSPACE_ID
}

export async function verifyRequestIdToken(request: NextRequest): Promise<DecodedIdToken | null> {
  const header = request.headers.get('authorization')
  if (!header?.startsWith('Bearer ')) return null
  const token = header.slice(7).trim()
  if (!token) return null
  try {
    return await getAuth(getAdminApp()).verifyIdToken(token)
  } catch {
    return null
  }
}

export type ResolveResult =
  | { ok: true; caller: CallerContext }
  | { ok: false; status: 401 | 403; error: string; code: string }

/** Classify a verified token. Pure function of token + env (no I/O). */
export function classifyDecodedToken(decoded: DecodedIdToken): ResolveResult {
  const claims = decoded as Record<string, unknown>
  const base = {
    uid: decoded.uid,
    email: decoded.email ?? '',
    displayName:
      (decoded.name as string | undefined) ||
      (decoded.email ? decoded.email.split('@')[0] : 'User'),
    decoded,
  }

  // Owner: explicit env UID always wins; a portal claim can never downgrade/upgrade it.
  if (isOwnerUid(decoded.uid)) {
    return {
      ok: true,
      caller: { ...base, role: 'owner', workspaceId: getWorkspaceId(), portalFolderId: null },
    }
  }

  // Portal collaborator: claims minted only by /api/portal/provision.
  const portalFolderId = typeof claims.portalFolderId === 'string' ? claims.portalFolderId : ''
  const claimWs = typeof claims.workspaceId === 'string' ? claims.workspaceId : ''
  if (claims.role === 'portal' && portalFolderId && claimWs === getWorkspaceId()) {
    return {
      ok: true,
      caller: { ...base, role: 'portal', workspaceId: claimWs, portalFolderId },
    }
  }

  return {
    ok: false,
    status: 403,
    error: 'Account not authorized — ask the owner for access.',
    code: 'ACCOUNT_NOT_AUTHORIZED',
  }
}

export async function resolveCaller(request: NextRequest): Promise<ResolveResult> {
  const decoded = await verifyRequestIdToken(request)
  if (!decoded) {
    return { ok: false, status: 401, error: 'Authentication required', code: 'AUTH_REQUIRED' }
  }
  return classifyDecodedToken(decoded)
}

/** Resolve the caller and require the owner role. Returns a ready error response otherwise. */
export async function requireOwnerCaller(
  request: NextRequest,
): Promise<{ caller: CallerContext; denied: null } | { caller: null; denied: NextResponse }> {
  const res = await resolveCaller(request)
  if (!res.ok) {
    return {
      caller: null,
      denied: NextResponse.json({ error: res.error, code: res.code }, { status: res.status }),
    }
  }
  if (res.caller.role !== 'owner') {
    return {
      caller: null,
      denied: NextResponse.json(
        { error: 'Forbidden: owner privileges required', code: 'OWNER_REQUIRED' },
        { status: 403 },
      ),
    }
  }
  return { caller: res.caller, denied: null }
}
