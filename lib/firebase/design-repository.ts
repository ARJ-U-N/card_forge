import {
  DEFAULT_CARD_CONFIG,
  type CardConfiguration,
  type CardDocument,
  type Design,
} from '@/lib/models/types'
import {
  createDataSubscription,
  dataApiGet,
  dataApiPost,
  notifyDataTopics,
  type Unsubscribe,
} from '@/lib/drive-store/client-api'

const EMPTY_DOC: CardDocument = { elements: [], background: '#ffffff' }

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export async function createDesign(
  workspaceId: string,
  name: string,
  templateId: string | null = null,
  config: CardConfiguration = DEFAULT_CARD_CONFIG,
  frontDoc: CardDocument = EMPTY_DOC,
  backDoc: CardDocument = EMPTY_DOC,
  folderId: string | null = null,
): Promise<string> {
  const res = await dataApiPost<{ id: string }>('designs/create', {
    workspaceId,
    name,
    templateId,
    config,
    frontDoc,
    backDoc,
    folderId,
  })
  notifyDataTopics(`designs:${workspaceId}`)
  return res.id
}

export async function getDesign(
  workspaceId: string,
  designId: string,
): Promise<Design | null> {
  const res = await dataApiGet<{ design: Design | null }>('designs/single', {
    workspaceId,
    designId,
  })
  return res.design
}

export async function updateDesign(
  workspaceId: string,
  designId: string,
  data: Partial<Pick<Design, 'name' | 'cardConfiguration' | 'frontDocument' | 'backDocument'>>,
): Promise<void> {
  await dataApiPost('designs/update', {
    workspaceId,
    designId,
    data,
  })
  notifyDataTopics(`designs:${workspaceId}`)
}

export async function deleteDesign(
  workspaceId: string,
  designId: string,
): Promise<void> {
  await dataApiPost('designs/delete', {
    workspaceId,
    designId,
  })
  notifyDataTopics(`designs:${workspaceId}`)
}

export function subscribeDesigns(
  workspaceId: string,
  onChange: (designs: Design[]) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`designs:${workspaceId}`],
    async () => {
      const res = await dataApiGet<{ designs: Design[] }>('designs', {
        workspaceId,
      })
      return res.designs
    },
    onChange,
    onError,
    `designs:${workspaceId}`,
  )
}

/**
 * Subscribe to lightweight design summaries (no `elements` or base64 assets).
 * Ideal for pickers, search, and design gallery cards.
 */
export function subscribeDesignSummaries(
  workspaceId: string,
  onChange: (designs: Design[]) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`designs:${workspaceId}`],
    async () => {
      const res = await dataApiGet<{ designs: Design[] }>('designs', {
        workspaceId,
        summary: '1',
      })
      return res.designs
    },
    onChange,
    onError,
    `design-summaries:${workspaceId}`,
  )
}

/** Subscribe to a single full Design document on demand. */
export function subscribeDesign(
  workspaceId: string,
  designId: string,
  onChange: (design: Design | null) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`designs:${workspaceId}`],
    () => getDesign(workspaceId, designId),
    onChange,
    onError,
    `design:${workspaceId}:${designId}`,
  )
}
