import type { EditRequest } from '@/lib/models/types'
import {
  createDataSubscription,
  dataApiGet,
  dataApiPost,
  notifyDataTopics,
  type Unsubscribe,
} from '@/lib/drive-store/client-api'

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export async function getPendingRequest(
  workspaceId: string,
  folderId: string,
): Promise<EditRequest | null> {
  const res = await dataApiGet<{ request: EditRequest | null }>('edit-requests/pending', {
    workspaceId,
    folderId,
  })
  return res.request
}

export function subscribeEditRequests(
  workspaceId: string,
  onData: (requests: EditRequest[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`edit-requests:${workspaceId}`],
    async () => {
      const res = await dataApiGet<{ requests: EditRequest[] }>('edit-requests', {
        workspaceId,
      })
      return res.requests
    },
    onData,
    onError,
  )
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export async function createEditRequest(
  workspaceId: string,
  folderId: string,
  folderName: string,
  requesterUserId: string,
  requesterEmail: string,
): Promise<string> {
  const res = await dataApiPost<{ id: string }>('edit-requests/create', {
    workspaceId,
    folderId,
    folderName,
    requesterUserId,
    requesterEmail,
  })
  notifyDataTopics(`edit-requests:${workspaceId}`)
  return res.id
}

export async function approveEditRequest(
  workspaceId: string,
  requestId: string,
  reviewerUserId: string,
): Promise<void> {
  await dataApiPost('edit-requests/review', {
    workspaceId,
    requestId,
    status: 'approved',
    reviewerUserId,
  })
  notifyDataTopics(`edit-requests:${workspaceId}`)
}

export async function rejectEditRequest(
  workspaceId: string,
  requestId: string,
  reviewerUserId: string,
): Promise<void> {
  await dataApiPost('edit-requests/review', {
    workspaceId,
    requestId,
    status: 'rejected',
    reviewerUserId,
  })
  notifyDataTopics(`edit-requests:${workspaceId}`)
}
