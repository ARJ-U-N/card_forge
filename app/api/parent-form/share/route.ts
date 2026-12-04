/**
 * POST / PATCH /api/parent-form/share
 *
 * Creates, retrieves, or updates a parent share link for a subfolder
 * using Google Drive packs — ZERO Firestore usage.
 */
import { NextResponse, type NextRequest } from 'next/server'
import { generatePortalToken } from '@/lib/firebase/portal-repository'
import type { ParentShare } from '@/lib/models/types'
import {
  listWorkspaceDesigns,
  mutateGlobalIndex,
  mutateWorkspaceIndex,
  readGlobalIndex,
  readWorkspaceIndex,
} from '@/lib/drive-store/pack-store'
import { resolveCaller } from '@/lib/auth/server-auth'

export async function POST(request: NextRequest) {
  // In-app only (owner, or portal collaborator for their own college folder).
  const auth = await resolveCaller(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status })
  }
  try {
    const body = await request.json()
    const { workspaceId, folderId, subfolderId, folderName, subfolderName } = body as {
      workspaceId?: string
      folderId?: string
      subfolderId?: string
      folderName?: string
      subfolderName?: string
    }

    if (!workspaceId || !folderId || !subfolderId) {
      return NextResponse.json(
        { error: 'workspaceId, folderId, and subfolderId are required.' },
        { status: 400 },
      )
    }

    const [wsIdx, designs] = await Promise.all([
      readWorkspaceIndex(workspaceId),
      listWorkspaceDesigns(workspaceId),
    ])

    if (
      workspaceId !== auth.caller.workspaceId ||
      (auth.caller.role === 'portal' && folderId !== auth.caller.portalFolderId) ||
      (auth.caller.role === 'portal' && !wsIdx.portals[folderId]?.enabled) ||
      wsIdx.folders[subfolderId]?.parentFolderId !== folderId
    ) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const hasDesign = designs.some((d) => d.folderId === folderId)
    const folderData = wsIdx.folders[folderId]
    const hasTable =
      Array.isArray(folderData?.tableColumns) && folderData.tableColumns.length > 0

    if (wsIdx.parentShares[subfolderId]) {
      const data = wsIdx.parentShares[subfolderId]
      return NextResponse.json({
        ...data,
        hasDesign,
        hasTable,
      })
    }

    const token = generatePortalToken()
    const now = new Date().toISOString()
    const created: ParentShare = {
      id: subfolderId,
      workspaceId,
      folderId,
      subfolderId,
      folderName: folderName ?? '',
      subfolderName: subfolderName ?? '',
      shareToken: token,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }

    const saved = await mutateWorkspaceIndex(workspaceId, (idx) => {
      if (idx.parentShares[subfolderId]) return idx.parentShares[subfolderId]
      idx.parentShares[subfolderId] = created
      return created
    })

    await mutateGlobalIndex((gi) => {
      gi.shareSubfolders[subfolderId] = workspaceId
      gi.shareTokens[saved.shareToken] = { workspaceId, folderId, subfolderId }
    })

    return NextResponse.json({
      ...saved,
      hasDesign,
      hasTable,
    })
  } catch (error) {
    console.error('[parent-form/share] Error:', error)
    return NextResponse.json({ error: 'Failed to create share link.' }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await resolveCaller(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status })
  }
  try {
    const body = await request.json()
    const { subfolderId, enabled } = body as {
      subfolderId?: string
      enabled?: boolean
    }

    if (!subfolderId || typeof enabled !== 'boolean') {
      return NextResponse.json(
        { error: 'subfolderId and enabled are required.' },
        { status: 400 },
      )
    }

    const gIdx = await readGlobalIndex()
    const wsId = gIdx.shareSubfolders[subfolderId]
    if (!wsId) {
      return NextResponse.json({ error: 'Share not found.' }, { status: 404 })
    }
    if (wsId !== auth.caller.workspaceId) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    if (auth.caller.role === 'portal') {
      const portalWs = await readWorkspaceIndex(wsId)
      const share = portalWs.parentShares[subfolderId]
      if (
        !share ||
        share.folderId !== auth.caller.portalFolderId ||
        !portalWs.portals[share.folderId]?.enabled
      ) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
      }
    }

    await mutateWorkspaceIndex(wsId, (idx) => {
      if (idx.parentShares[subfolderId]) {
        idx.parentShares[subfolderId].enabled = enabled
        idx.parentShares[subfolderId].updatedAt = new Date().toISOString()
      }
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('[parent-form/share] PATCH Error:', error)
    return NextResponse.json({ error: 'Failed to update share.' }, { status: 500 })
  }
}
