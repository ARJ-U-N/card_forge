import type { ColumnRoles, Folder } from '@/lib/models/types'
import {
  createDataSubscription,
  dataApiGet,
  dataApiPost,
  notifyDataTopics,
  type Unsubscribe,
} from '@/lib/drive-store/client-api'

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export async function createFolder(
  workspaceId: string,
  name: string,
  parentFolderId: string | null = null,
  folderTotalNumber: number = 0,
): Promise<string> {
  const res = await dataApiPost<{ id: string }>('folders/create', {
    workspaceId,
    name,
    parentFolderId,
    folderTotalNumber,
  })
  notifyDataTopics(`folders:${workspaceId}`)
  return res.id
}

export async function renameFolder(
  workspaceId: string,
  folderId: string,
  name: string,
): Promise<void> {
  await dataApiPost('folders/rename', {
    workspaceId,
    folderId,
    name,
  })
  notifyDataTopics(`folders:${workspaceId}`)
}

export async function submitFolder(
  workspaceId: string,
  folderId: string,
): Promise<void> {
  await dataApiPost('folders/submit', {
    workspaceId,
    folderId,
  })
  notifyDataTopics(`folders:${workspaceId}`)
}

export async function unlockFolder(
  workspaceId: string,
  folderId: string,
): Promise<void> {
  await dataApiPost('folders/unlock', {
    workspaceId,
    folderId,
  })
  notifyDataTopics(`folders:${workspaceId}`)
}

export async function updateFolderColumns(
  workspaceId: string,
  folderId: string,
  columns: string[],
  merge = false,
  columnTypes?: Record<string, 'text' | 'image'>,
  columnRoles?: Record<string, ColumnRoles>,
): Promise<void> {
  await dataApiPost('folders/update-columns', {
    workspaceId,
    folderId,
    columns,
    merge,
    columnTypes,
    columnRoles,
  })
  notifyDataTopics(`folders:${workspaceId}`)
}

export async function deleteFolder(
  workspaceId: string,
  folderId: string,
): Promise<void> {
  await dataApiPost('folders/delete', {
    workspaceId,
    folderId,
  })
  notifyDataTopics(
    `folders:${workspaceId}`,
    `members-ws:${workspaceId}`,
    `members-all:${workspaceId}`,
  )
}

export async function getFolder(
  workspaceId: string,
  folderId: string,
): Promise<Folder | null> {
  const res = await dataApiGet<{ folder: Folder | null }>('folders/single', {
    workspaceId,
    folderId,
  })
  return res.folder
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

export function subscribeFolders(
  workspaceId: string,
  onChange: (folders: Folder[]) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`folders:${workspaceId}`],
    async () => {
      const res = await dataApiGet<{ folders: Folder[] }>('folders', {
        workspaceId,
      })
      return res.folders
    },
    onChange,
    onError,
    `folders:${workspaceId}`,
  )
}

// ---------------------------------------------------------------------------
// Counts
// ---------------------------------------------------------------------------

export async function getFolderMemberCount(
  workspaceId: string,
  folderId: string,
): Promise<number> {
  const res = await dataApiGet<{ count: number }>('folders/member-count', {
    workspaceId,
    folderId,
  })
  return res.count
}

export async function getSubfolderCount(
  workspaceId: string,
  parentFolderId: string,
): Promise<number> {
  const res = await dataApiGet<{ count: number }>('folders/subfolder-count', {
    workspaceId,
    parentFolderId,
  })
  return res.count
}
