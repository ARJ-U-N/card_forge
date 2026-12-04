import type { PrintConfig } from '@/lib/print-layout'
import {
  createDataSubscription,
  dataApiGet,
  dataApiPost,
  notifyDataTopics,
  type Unsubscribe,
} from '@/lib/drive-store/client-api'

export interface PrintPreset {
  id: string
  workspaceId: string
  name: string
  config: PrintConfig
  createdAt: string
  updatedAt: string
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export async function createPrintPreset(
  workspaceId: string,
  name: string,
  config: PrintConfig,
): Promise<string> {
  const res = await dataApiPost<{ id: string }>('presets/create', {
    workspaceId,
    name,
    config,
  })
  notifyDataTopics(`presets:${workspaceId}`)
  return res.id
}

export async function updatePrintPreset(
  workspaceId: string,
  presetId: string,
  data: Partial<Pick<PrintPreset, 'name' | 'config'>>,
): Promise<void> {
  await dataApiPost('presets/update', {
    workspaceId,
    presetId,
    data,
  })
  notifyDataTopics(`presets:${workspaceId}`)
}

export async function deletePrintPreset(
  workspaceId: string,
  presetId: string,
): Promise<void> {
  await dataApiPost('presets/delete', {
    workspaceId,
    presetId,
  })
  notifyDataTopics(`presets:${workspaceId}`)
}

export function subscribePrintPresets(
  workspaceId: string,
  onChange: (presets: PrintPreset[]) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`presets:${workspaceId}`],
    async () => {
      const res = await dataApiGet<{ presets: PrintPreset[] }>('presets', {
        workspaceId,
      })
      return res.presets
    },
    onChange,
    onError,
    `presets:${workspaceId}`,
  )
}
