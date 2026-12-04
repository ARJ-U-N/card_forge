/**
 * GET /api/parent-form/lookup?token=...
 *
 * Public endpoint (no auth). Looks up a parent share by token in Google Drive
 * packs, loads the table definition from the MAIN College folder, and returns
 * everything the parent form needs to render — ZERO Firestore usage.
 */
import { NextResponse, type NextRequest } from 'next/server'
import {
  listWorkspaceDesigns,
  readGlobalIndex,
  readWorkspaceIndex,
} from '@/lib/drive-store/pack-store'

export async function GET(request: NextRequest) {
  try {
    const token = request.nextUrl.searchParams.get('token')
    if (!token) {
      return NextResponse.json({ error: 'Token is required.' }, { status: 400 })
    }

    const globalIdx = await readGlobalIndex()
    const shareRef = globalIdx.shareTokens[token]
    if (!shareRef) {
      return NextResponse.json({ error: 'Invalid share link.' }, { status: 404 })
    }

    const wsIdx = await readWorkspaceIndex(shareRef.workspaceId)
    const share = wsIdx.parentShares[shareRef.subfolderId]
    if (!share) {
      return NextResponse.json({ error: 'Invalid share link.' }, { status: 404 })
    }

    if (!share.enabled) {
      return NextResponse.json({ error: 'This share link has been disabled.' }, { status: 403 })
    }

    const folder = wsIdx.folders[share.folderId]
    if (!folder) {
      return NextResponse.json({ error: 'College folder not found.' }, { status: 404 })
    }

    const tableColumns: string[] = Array.isArray(folder.tableColumns) ? folder.tableColumns : []
    const tableColumnTypes: Record<string, string> = folder.tableColumnTypes ?? {}

    if (tableColumns.length === 0) {
      return NextResponse.json(
        { error: 'No table defined for this College yet.' },
        { status: 404 },
      )
    }

    const allDesigns = await listWorkspaceDesigns(share.workspaceId)
    const matchingDesigns = allDesigns
      .filter((d) => d.folderId === share.folderId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

    let design: Record<string, unknown> | null = null
    if (matchingDesigns.length > 0) {
      const d = matchingDesigns[0]
      design = {
        id: d.id,
        cardConfiguration: d.cardConfiguration ?? null,
        frontDocument: d.frontDocument ?? null,
        backDocument: d.backDocument ?? null,
      }
    }

    return NextResponse.json({
      folderName: share.folderName ?? '',
      subfolderName: share.subfolderName ?? '',
      folderId: share.folderId,
      subfolderId: share.subfolderId,
      workspaceId: share.workspaceId,
      tableColumns,
      tableColumnTypes,
      design,
    })
  } catch (error) {
    console.error('[parent-form/lookup] Error:', error)
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 })
  }
}
