/**
 * POST /api/portal/provision
 *
 * Server-side endpoint that provisions a portal user in Firebase Auth
 * using Google Drive packs (`global-index.json` + workspace `index.json`)
 * — ZERO Firestore reads or writes.
 */
import { NextResponse, type NextRequest } from 'next/server'
import { getAdminApp } from '@/lib/firebase/admin'
import { getAuth } from 'firebase-admin/auth'
import {
  mutateGlobalIndex,
  readGlobalIndex,
  readWorkspaceIndex,
} from '@/lib/drive-store/pack-store'
import { getWorkspaceId, isOwnerUid } from '@/lib/auth/server-auth'

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { portalToken, email } = body as {
      portalToken?: string
      email?: string
    }

    if (!portalToken || !email) {
      return NextResponse.json(
        { error: 'portalToken and email are required.' },
        { status: 400 },
      )
    }

    const normalizedEmail = email.trim().toLowerCase()

    // 1. Look up portal by token in Drive global-index.json
    const globalIdx = await readGlobalIndex()
    const portalRef = globalIdx.portalTokens[portalToken]
    if (!portalRef) {
      return NextResponse.json({ error: 'Invalid portal link.' }, { status: 404 })
    }

    const wsIdx = await readWorkspaceIndex(portalRef.workspaceId)
    const portal = wsIdx.portals[portalRef.folderId]
    if (!portal) {
      return NextResponse.json({ error: 'Invalid portal link.' }, { status: 404 })
    }

    // 2. Check portal is enabled
    if (!portal.enabled) {
      return NextResponse.json(
        { error: 'This portal is currently disabled.' },
        { status: 403 },
      )
    }

    // 3. Verify email matches
    const registeredEmail = (portal.collaboratorEmail ?? '').trim().toLowerCase()
    if (!registeredEmail) {
      return NextResponse.json(
        { error: 'No collaborator email configured for this portal.' },
        { status: 403 },
      )
    }

    if (normalizedEmail !== registeredEmail) {
      return NextResponse.json(
        { error: 'This email is not authorized for this portal.' },
        { status: 403 },
      )
    }

    const { workspaceId, folderId, folderName } = portal

    // Portals can only be issued for the single configured workspace, and only
    // for records created by the owner via the owner-only portals API.
    if (workspaceId !== getWorkspaceId() || portalRef.workspaceId !== workspaceId) {
      return NextResponse.json({ error: 'Invalid portal link.' }, { status: 404 })
    }

    // 4. Create or retrieve Firebase Auth user (Firebase Auth only!)
    const adminAuth = getAuth(getAdminApp())
    let uid: string

    try {
      const existingUser = await adminAuth.getUserByEmail(normalizedEmail)
      uid = existingUser.uid
    } catch {
      const newUser = await adminAuth.createUser({
        email: normalizedEmail,
        displayName: `${folderName} Admin`,
      })
      uid = newUser.uid
    }

    // Never mint portal credentials for the owner account (prevents a portal
    // link configured with the owner's email from issuing owner-UID tokens).
    if (isOwnerUid(uid)) {
      return NextResponse.json(
        { error: 'This email cannot be used as a portal collaborator.' },
        { status: 403 },
      )
    }

    // 5. Record portal user in Drive global-index.json
    const now = new Date().toISOString()
    await mutateGlobalIndex((idx) => {
      const existing = idx.users[uid]
      idx.users[uid] = {
        id: uid,
        email: normalizedEmail,
        authUid: uid,
        workspaceId,
        role: 'portal',
        portalFolderId: folderId,
        profile: existing?.profile ?? {
          displayName: `${folderName} Admin`,
          photoURL: null,
          jobTitle: null,
          phone: null,
        },
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      if (idx.workspaces[workspaceId] && !idx.workspaces[workspaceId].memberIds.includes(uid)) {
        idx.workspaces[workspaceId].memberIds.push(uid)
      }
    })

    // 6. Generate custom Firebase Auth token (carries workspaceId + portalFolderId claims)
    const customToken = await adminAuth.createCustomToken(uid, {
      workspaceId,
      portalFolderId: folderId,
      role: 'portal',
    })

    return NextResponse.json({
      customToken,
      workspaceId,
      folderId,
      folderName,
    })
  } catch (error) {
    console.error('[portal/provision] Error:', error)
    return NextResponse.json(
      { error: 'Internal server error.' },
      { status: 500 },
    )
  }
}
