/**
 * POST /api/parent-form/submit
 *
 * Public endpoint (no auth). Validates the share token in Google Drive packs,
 * uploads student images to Google Drive, and appends the member into the
 * subfolder's Drive JSON pack (sharded, versioned, 5 retries + 503 on burst conflict).
 */
import { NextResponse, type NextRequest } from 'next/server'
import { Readable } from 'stream'
import { getTableNameColumn, type Member } from '@/lib/models/types'
import {
  getAuthenticatedDriveClient,
  getOrCreateWorkspaceFolder,
  findOrCreateFolder,
} from '@/lib/firebase/drive-credentials'
import {
  appendMembersToSubfolder,
  generatePackId,
  PackConflictError,
  readGlobalIndex,
  readWorkspaceIndex,
} from '@/lib/drive-store/pack-store'

const MAX_NAME_LENGTH = 100

function sanitizeName(raw: string): string {
  let name = raw
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, '')
    .trim()

  if (name.length > MAX_NAME_LENGTH) {
    name = name.slice(0, MAX_NAME_LENGTH).trim()
  }

  return name || 'Unnamed'
}

function buildImageFilename(
  memberName: string,
  memberId: string,
  mimeType: string,
): string {
  const sanitized = sanitizeName(memberName)
  const ext = mimeType.split('/')[1]?.replace('jpeg', 'jpg') ?? 'bin'
  return `${sanitized}__${memberId}.${ext}`
}

async function uploadBase64ToDrive(
  dataUrl: string,
  fieldName: string,
  workspaceId: string,
  memberName: string,
  memberId: string,
  collegeName?: string,
  subfolderName?: string,
): Promise<string> {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
  if (!match) return ''

  const mimeType = match[1]
  const buffer = Buffer.from(match[2], 'base64')
  const safeName = buildImageFilename(memberName, memberId, mimeType)

  const { drive } = await getAuthenticatedDriveClient()

  let parentFolderId = await getOrCreateWorkspaceFolder(workspaceId, collegeName)
  if (subfolderName) {
    parentFolderId = await findOrCreateFolder(subfolderName, parentFolderId)
  }
  parentFolderId = await findOrCreateFolder(fieldName, parentFolderId)

  const uploadRes = await drive.files.create({
    requestBody: {
      name: safeName,
      parents: [parentFolderId],
    },
    media: {
      mimeType,
      body: Readable.from(buffer),
    },
    fields: 'id',
  })

  const driveFileId = uploadRes.data.id!
  return `/api/drive/download/${driveFileId}`
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { shareToken, values, imageData } = body as {
      shareToken?: string
      values?: Record<string, string>
      imageData?: Record<string, string>
    }

    if (!shareToken) {
      return NextResponse.json({ error: 'shareToken is required.' }, { status: 400 })
    }

    const globalIdx = await readGlobalIndex()
    const shareRef = globalIdx.shareTokens[shareToken]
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

    const { workspaceId, folderId, subfolderId } = share
    const collegeName = share.folderName || undefined
    const subfolderName = share.subfolderName || undefined

    const folderData = wsIdx.folders[folderId]
    let memberName = ''
    if (folderData?.tableColumnRoles) {
      const nameColumn = getTableNameColumn(folderData.tableColumnRoles)
      if (nameColumn && values?.[nameColumn]) {
        memberName = values[nameColumn]
      }
    }

    const memberId = generatePackId()

    const imageUrls: Record<string, string> = {}
    if (imageData) {
      for (const [col, dataUrl] of Object.entries(imageData)) {
        if (dataUrl) {
          try {
            imageUrls[col] = await uploadBase64ToDrive(
              dataUrl,
              col,
              workspaceId,
              memberName,
              memberId,
              collegeName,
              subfolderName,
            )
          } catch (err) {
            console.error(`[parent-form/submit] Image upload failed for "${col}":`, err)
          }
        }
      }
    }

    const customFields: Record<string, string> = { ...(values ?? {}) }
    for (const [col, url] of Object.entries(imageUrls)) {
      customFields[col] = url
    }

    const now = new Date().toISOString()
    await appendMembersToSubfolder(workspaceId, folderId, subfolderId, (maxRow) => [
      {
        id: memberId,
        workspaceId,
        folderId,
        subfolderId,
        firstName: '',
        lastName: '',
        dateOfBirth: '',
        title: '',
        gender: '',
        employeeId: '',
        idNumber: '',
        department: '',
        hireDate: '',
        expireDate: '',
        parentPhone: '',
        branch: '',
        roomId: '',
        profileImage: imageUrls.profileImage ?? '',
        signature: imageUrls.signature ?? '',
        fingerprint: imageUrls.fingerprint ?? '',
        divisionLogo: imageUrls.divisionLogo ?? '',
        rowNumber: maxRow + 1,
        customFields,
        createdAt: now,
        updatedAt: now,
      } satisfies Member,
    ])

    return NextResponse.json({
      success: true,
      memberId,
    })
  } catch (error) {
    if (error instanceof PackConflictError) {
      return NextResponse.json(
        { error: 'High traffic — please tap Submit again in a moment.' },
        { status: 503 },
      )
    }
    console.error('[parent-form/submit] Error:', error)
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 })
  }
}
