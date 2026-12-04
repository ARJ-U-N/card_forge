import type { Portal } from '@/lib/models/types'
import {
  createDataSubscription,
  dataApiGet,
  dataApiPost,
  notifyDataTopics,
  type Unsubscribe,
} from '@/lib/drive-store/client-api'

// ---------------------------------------------------------------------------
// Crypto helpers (isomorphic: works in browser Web Crypto & Node)
// ---------------------------------------------------------------------------

export function generatePortalToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  const base64 =
    typeof btoa === 'function'
      ? btoa(String.fromCharCode(...bytes))
      : Buffer.from(bytes).toString('base64')
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function hashPin(pin: string): Promise<string> {
  const encoder = new TextEncoder()
  const data = encoder.encode(pin)
  const hashBuffer = await crypto.subtle.digest('SHA-256', data)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')
}

// ---------------------------------------------------------------------------
// CRUD — Portal documents are keyed by folderId
// ---------------------------------------------------------------------------

export async function getOrCreatePortal(
  workspaceId: string,
  folderId: string,
  folderName: string,
): Promise<Portal> {
  const res = await dataApiPost<{ portal: Portal }>('portals/get-or-create', {
    workspaceId,
    folderId,
    folderName,
  })
  notifyDataTopics(`portal:${folderId}`, `portals-ws:${workspaceId}`)
  return res.portal
}

export function subscribePortal(
  folderId: string,
  onChange: (portal: Portal | null) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`portal:${folderId}`, 'portals-any'],
    async () => {
      const res = await dataApiGet<{ portal: Portal | null }>('portals/by-folder', {
        folderId,
      })
      return res.portal
    },
    onChange,
    onError,
  )
}

export async function updatePortalSettings(
  folderId: string,
  updates: Partial<{
    enabled: boolean
    collaboratorEmail: string
    notificationEnabled: boolean
    folderName: string
  }>,
): Promise<void> {
  await dataApiPost('portals/update-settings', {
    folderId,
    updates,
  })
  notifyDataTopics(`portal:${folderId}`, 'portals-any')
}

export async function updatePortalPin(
  folderId: string,
  newPin: string,
): Promise<void> {
  const pinH = await hashPin(newPin)
  await dataApiPost('portals/update-pin', {
    folderId,
    pinHash: pinH,
  })
  notifyDataTopics(`portal:${folderId}`, 'portals-any')
}

export async function regeneratePortalToken(
  folderId: string,
): Promise<string> {
  const res = await dataApiPost<{ token: string }>('portals/regenerate-token', {
    folderId,
  })
  notifyDataTopics(`portal:${folderId}`, 'portals-any')
  return res.token
}

export async function deletePortal(folderId: string): Promise<void> {
  await dataApiPost('portals/delete', {
    folderId,
  })
  notifyDataTopics(`portal:${folderId}`, 'portals-any')
}

// ---------------------------------------------------------------------------
// Workspace-level queries
// ---------------------------------------------------------------------------

export async function getPortalsForWorkspace(workspaceId: string): Promise<Portal[]> {
  const res = await dataApiGet<{ portals: Portal[] }>('portals', { workspaceId })
  return res.portals
}

export function subscribePortalsForWorkspace(
  workspaceId: string,
  onChange: (portals: Portal[]) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`portals-ws:${workspaceId}`, 'portals-any'],
    async () => {
      const res = await dataApiGet<{ portals: Portal[] }>('portals', { workspaceId })
      return res.portals
    },
    onChange,
    onError,
  )
}

// ---------------------------------------------------------------------------
// Public portal access (no auth required — looks up by token)
// ---------------------------------------------------------------------------

export async function getPortalByToken(token: string): Promise<Portal | null> {
  const res = await dataApiGet<{ portal: Portal | null }>(
    'public-portal',
    { token },
    false,
  )
  return res.portal
}

export async function verifyPortalPin(
  portalId: string,
  pin: string,
): Promise<boolean> {
  const res = await dataApiPost<{ valid: boolean }>(
    'public-portal/verify-pin',
    { portalId, pin },
    false,
  )
  return res.valid
}
