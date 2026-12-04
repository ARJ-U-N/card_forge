import type { Asset, AssetCategory } from '@/lib/models/types'
import { storage } from '@/lib/storage'
import {
  createDataSubscription,
  dataApiGet,
  dataApiPost,
  notifyDataTopics,
  type Unsubscribe,
} from '@/lib/drive-store/client-api'

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

export async function uploadAsset(
  workspaceId: string,
  file: File,
  category: AssetCategory = 'image',
): Promise<Asset> {
  const { validateAssetFile } = await import('@/lib/validation')
  const validation = validateAssetFile(file)
  if (!validation.valid) {
    throw new Error(validation.error)
  }

  // Upload binary directly to Google Drive
  const result = await storage.upload(workspaceId, file, 'assets')
  const now = new Date().toISOString()

  // Record metadata in workspace index.json on Drive
  const res = await dataApiPost<{ asset: Asset }>('assets/save', {
    workspaceId,
    asset: {
      id: '',
      workspaceId,
      name: file.name,
      category,
      url: result.url,
      driveFileId: result.fileId,
      uploadStatus: 'uploaded',
      mimeType: file.type,
      sizeBytes: file.size,
      createdAt: now,
      updatedAt: now,
    } satisfies Asset,
  })

  notifyDataTopics(`assets:${workspaceId}`)
  return res.asset
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

export async function deleteAsset(
  workspaceId: string,
  assetId: string,
  driveFileId?: string,
): Promise<void> {
  if (driveFileId) {
    try {
      await storage.delete(driveFileId)
    } catch (error) {
      console.warn('[deleteAsset] Drive delete failed, continuing with metadata delete:', error)
    }
  }

  await dataApiPost('assets/delete', {
    workspaceId,
    assetId,
  })
  notifyDataTopics(`assets:${workspaceId}`)
}

// ---------------------------------------------------------------------------
// Subscribe
// ---------------------------------------------------------------------------

export function subscribeAssets(
  workspaceId: string,
  onChange: (assets: Asset[]) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`assets:${workspaceId}`],
    async () => {
      const res = await dataApiGet<{ assets: Asset[] }>('assets', {
        workspaceId,
      })
      return res.assets
    },
    onChange,
    onError,
  )
}
