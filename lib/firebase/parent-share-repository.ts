import type { ParentShare } from '@/lib/models/types'
import { dataApiGet, dataApiPost } from '@/lib/drive-store/client-api'

// ---------------------------------------------------------------------------
// CRUD — keyed by subfolderId (one share per subfolder)
// ---------------------------------------------------------------------------

export async function getOrCreateParentShare(
  workspaceId: string,
  folderId: string,
  subfolderId: string,
  folderName: string,
  subfolderName: string,
): Promise<ParentShare> {
  const res = await dataApiPost<{ share: ParentShare }>('parent-shares/get-or-create', {
    workspaceId,
    folderId,
    subfolderId,
    folderName,
    subfolderName,
  })
  return res.share
}

export async function updateParentShare(
  subfolderId: string,
  updates: Partial<{ enabled: boolean }>,
): Promise<void> {
  await dataApiPost('parent-shares/update', {
    subfolderId,
    updates,
  })
}

export async function getParentShareByToken(token: string): Promise<ParentShare | null> {
  const res = await dataApiGet<{ share: ParentShare | null }>(
    'public-parent-share',
    { token },
    false,
  )
  return res.share
}
