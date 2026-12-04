import type { User, Workspace } from '@/lib/models/types'
import {
  createDataSubscription,
  dataApiGet,
  dataApiPost,
  getAuthHeaders,
  notifyDataTopics,
  type Unsubscribe,
} from '@/lib/drive-store/client-api'

/** Role context resolved server-side from the Firebase ID token + server env only. */
export interface AuthMe {
    uid: string
  email: string
  displayName: string
  role: 'owner' | 'portal'
  workspaceId: string
  portalFolderId: string | null
}

export async function getAuthMe(): Promise<
  { ok: true; me: AuthMe } | { ok: false; status: number; code?: string }
> {
  const res = await fetch('/api/auth/me', { headers: await getAuthHeaders(), cache: 'no-store' })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { code?: string }
    return { ok: false, status: res.status, code: body.code }
  }
  return { ok: true, me: (await res.json()) as AuthMe }
}

export async function getUser(uid: string): Promise<User | null> {
  const res = await dataApiGet<{ user: User | null }>('users', { uid })
  return res.user
}

export async function getWorkspace(id: string): Promise<Workspace | null> {
  const res = await dataApiGet<{ workspace: Workspace | null }>('workspaces', { id })
  return res.workspace
}

export function subscribeToUser(
  uid: string,
  onChange: (user: User | null) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`user:${uid}`],
    async () => {
      const res = await dataApiGet<{ user: User | null }>('users', { uid })
      return res.user
    },
    onChange,
    onError,
    `user:${uid}`,
  )
}

export function subscribeToWorkspace(
  id: string,
  onChange: (workspace: Workspace | null) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`workspace:${id}`],
    async () => {
      const res = await dataApiGet<{ workspace: Workspace | null }>('workspaces', { id })
      return res.workspace
    },
    onChange,
    onError,
    `workspace:${id}`,
  )
}

export async function updateUserProfile(
  uid: string,
  profile: Partial<User['profile']>,
): Promise<void> {
  await dataApiPost('users/update-profile', { uid, profile })
  notifyDataTopics(`user:${uid}`)
}

export async function updateWorkspaceName(
  id: string,
  name: string,
): Promise<void> {
  await dataApiPost('workspaces/update-name', { id, name })
  notifyDataTopics(`workspace:${id}`)
}
