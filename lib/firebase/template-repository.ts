import type { Template } from '@/lib/models/types'
import { OFFICIAL_TEMPLATES_LIST } from '@/lib/drive-store/official-templates'
import {
  createDataSubscription,
  dataApiGet,
  type Unsubscribe,
} from '@/lib/drive-store/client-api'

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export async function getTemplate(id: string): Promise<Template | null> {
  const official = OFFICIAL_TEMPLATES_LIST.find((t) => t.id === id)
  if (official) return official
  const res = await dataApiGet<{ template: Template | null }>('templates/single', { id })
  return res.template
}

export async function getOfficialTemplates(): Promise<Template[]> {
  return OFFICIAL_TEMPLATES_LIST
}

export async function getUserTemplates(workspaceId: string): Promise<Template[]> {
  const res = await dataApiGet<{ templates: Template[] }>('templates/user', { workspaceId })
  return res.templates
}

export function subscribeTemplates(
  onChange: (templates: Template[]) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    ['templates:all'],
    async () => {
      try {
        const res = await dataApiGet<{ templates: Template[] }>('templates')
        return res.templates
      } catch {
        return OFFICIAL_TEMPLATES_LIST
      }
    },
    onChange,
    onError,
  )
}

export async function seedOfficialTemplates(): Promise<void> {
  // Official templates live in code (`OFFICIAL_TEMPLATES_LIST`) — 0 DB writes needed!
}
