import type { Member } from '@/lib/models/types'
import {
  createDataSubscription,
  dataApiGet,
  dataApiPost,
  notifyDataTopics,
  type Unsubscribe,
} from '@/lib/drive-store/client-api'

// ---------------------------------------------------------------------------
// Per-pack client loading & version-diff caching (Vercel < 4.5 MB safe!)
//
// Instead of downloading 60,000 students in a single giant HTTP response:
//   1. Fetch lightweight pack manifest `GET /api/data/members/packs`
//   2. Fetch individual packs (<= 1,500 rows each, < 1.5 MB) with 4-way concurrency
//   3. Cache `{ version, members }` per pack in memory so 30s polls ONLY download
//      packs whose `version` actually changed!
// ---------------------------------------------------------------------------

interface PackHeaderDto {
  key: string
  folderId: string
  subfolderId: string | null
  version: number
  count: number
}

const PACK_FETCH_CONCURRENCY = 4
const _clientPackCache = new Map<string, { version: number; members: Member[] }>()

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await worker(items[idx])
    }
  })
  await Promise.all(runners)
  return results
}

async function fetchMembersPackByPack(
  workspaceId: string,
  folderId?: string | null,
  subfolderId?: string | null,
): Promise<Member[]> {
  const subfolderParam =
    subfolderId === undefined ? undefined : subfolderId === null ? '__root__' : subfolderId
  const manifest = await dataApiGet<{ packs: PackHeaderDto[] }>('members/packs', {
    workspaceId,
    folderId: folderId ?? undefined,
    subfolderId: subfolderParam,
  })
  const headers = manifest.packs ?? []
  if (headers.length === 0) return []

  const toDownload = headers.filter((h) => {
    const cached = _clientPackCache.get(`${workspaceId}::${h.key}`)
    return !cached || cached.version !== h.version
  })

  if (toDownload.length > 0) {
    await mapWithConcurrency(toDownload, PACK_FETCH_CONCURRENCY, async (h) => {
      const res = await dataApiGet<{ key: string; version: number; members: Member[] }>(
        'members/pack',
        { workspaceId, key: h.key },
      )
      _clientPackCache.set(`${workspaceId}::${h.key}`, {
        version: res.version,
        members: res.members ?? [],
      })
    })
  }

  const combined: Member[] = []
  for (const h of headers) {
    const entry = _clientPackCache.get(`${workspaceId}::${h.key}`)
    if (entry) {
      for (const m of entry.members) combined.push(m)
    }
  }
  return combined
}

// ---------------------------------------------------------------------------
// Row number & display order generation
// ---------------------------------------------------------------------------

export async function getNextRowNumber(
  workspaceId: string,
  folderId: string,
  subfolderId: string | null,
): Promise<number> {
  const res = await dataApiGet<{ nextRowNumber: number }>('members/next-row', {
    workspaceId,
    folderId,
    subfolderId: subfolderId ?? '',
  })
  return res.nextRowNumber
}

export async function getNextDisplayOrder(
  workspaceId: string,
  folderId: string,
): Promise<number> {
  const res = await dataApiGet<{ nextDisplayOrder: number }>('members/next-order', {
    workspaceId,
    folderId,
  })
  return res.nextDisplayOrder
}

// ---------------------------------------------------------------------------
// Single-member CRUD
// ---------------------------------------------------------------------------

export type MemberInput = Omit<Member, 'id' | 'createdAt' | 'updatedAt'>

export async function createMember(
  workspaceId: string,
  data: Omit<MemberInput, 'workspaceId'>,
): Promise<string> {
  const res = await dataApiPost<{ id: string }>('members/create', {
    workspaceId,
    data,
  })
  notifyDataTopics(
    `members:${workspaceId}:${data.folderId}`,
    `members-all:${workspaceId}`,
    `folders:${workspaceId}`,
  )
  return res.id
}

export async function updateMember(
  workspaceId: string,
  memberId: string,
  data: Partial<Omit<MemberInput, 'workspaceId'>>,
  sourceFolderId?: string,
): Promise<void> {
  await dataApiPost('members/update', {
    workspaceId,
    memberId,
    data,
    ...(sourceFolderId ? { sourceFolderId } : {}),
  })
  const topics = [`members-all:${workspaceId}`, `members-ws:${workspaceId}`]
  if (data.folderId) topics.push(`members:${workspaceId}:${data.folderId}`)
  if (sourceFolderId && sourceFolderId !== data.folderId) {
    topics.push(`members:${workspaceId}:${sourceFolderId}`)
  }
  notifyDataTopics(...topics)
}

export async function deleteMember(
  workspaceId: string,
  memberId: string,
  folderId?: string,
): Promise<void> {
  await dataApiPost('members/delete', {
    workspaceId,
    memberId,
    ...(folderId ? { folderId } : {}),
  })
  notifyDataTopics(
    `members-ws:${workspaceId}`,
    `members-all:${workspaceId}`,
    `folders:${workspaceId}`,
  )
}

// ---------------------------------------------------------------------------
// Batch operations (chunked <= 1,500 rows per HTTP request -> < 1.5 MB on Vercel)
// ---------------------------------------------------------------------------

export async function deleteMembers(
  workspaceId: string,
  memberIds: string[],
  folderId?: string,
): Promise<void> {
  await dataApiPost('members/delete-many', {
    workspaceId,
    memberIds,
    ...(folderId ? { folderId } : {}),
  })
  notifyDataTopics(
    `members-ws:${workspaceId}`,
    `members-all:${workspaceId}`,
    `folders:${workspaceId}`,
  )
}

export async function moveMembers(
  workspaceId: string,
  memberIds: string[],
  targetFolderId: string,
  targetSubfolderId: string | null = null,
  sourceFolderId?: string,
): Promise<void> {
  await dataApiPost('members/move', {
    workspaceId,
    memberIds,
    targetFolderId,
    targetSubfolderId,
    ...(sourceFolderId ? { sourceFolderId } : {}),
  })
  notifyDataTopics(
    `members:${workspaceId}:${targetFolderId}`,
    `members-ws:${workspaceId}`,
    `members-all:${workspaceId}`,
    `folders:${workspaceId}`,
  )
}

export async function createManyMembers(
  workspaceId: string,
  members: Omit<MemberInput, 'workspaceId'>[],
): Promise<number> {
  if (members.length === 0) return 0

  const CHUNK_SIZE = 1500
  let totalCreated = 0
  const touchedFolders = new Set<string>()

  for (let i = 0; i < members.length; i += CHUNK_SIZE) {
    const chunk = members.slice(i, i + CHUNK_SIZE)
    for (const m of chunk) touchedFolders.add(m.folderId)
    const res = await dataApiPost<{ created: number }>('members/create-many', {
      workspaceId,
      members: chunk,
    })
    totalCreated += res.created
  }

  notifyDataTopics(
    ...[...touchedFolders].map((fid) => `members:${workspaceId}:${fid}`),
    `members-ws:${workspaceId}`,
    `members-all:${workspaceId}`,
    `folders:${workspaceId}`,
  )
  return totalCreated
}

// ---------------------------------------------------------------------------
// Subscriptions & Queries (Pack-by-Pack + Version-Diff Polling)
// ---------------------------------------------------------------------------

export function subscribeMembers(
  workspaceId: string,
  folderId: string,
  onChange: (members: Member[]) => void,
  onError?: (error: Error) => void,
  subfolderId?: string | null,
): Unsubscribe {
  const subShareToken =
    subfolderId === undefined ? '*' : subfolderId === null ? '__root__' : subfolderId
  return createDataSubscription(
    [`members:${workspaceId}:${folderId}`, `members-ws:${workspaceId}`],
    () => fetchMembersPackByPack(workspaceId, folderId, subfolderId),
    onChange,
    onError,
    `members:${workspaceId}:${folderId}:${subShareToken}`,
  )
}

export function subscribeAllMembers(
  workspaceId: string,
  onChange: (members: Member[]) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`members-all:${workspaceId}`, `members-ws:${workspaceId}`],
    () => fetchMembersPackByPack(workspaceId, null),
    onChange,
    onError,
    `members-all:${workspaceId}`,
  )
}

export interface WorkspaceMemberCounts {
  counts: Record<string, number>
  total: number
}

/**
 * Subscribe to lightweight per-folder member counts (`{ counts, total }`)
 * without downloading any member rows.
 */
export function subscribeMemberCounts(
  workspaceId: string,
  onChange: (data: WorkspaceMemberCounts) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  return createDataSubscription(
    [`members-all:${workspaceId}`, `members-ws:${workspaceId}`, `folders:${workspaceId}`],
    () => dataApiGet<WorkspaceMemberCounts>('members/counts', { workspaceId }),
    onChange,
    onError,
    `member-counts:${workspaceId}`,
  )
}

export interface MemberSearchResultDto {
  id: string
  folderId: string
  title: string
  subtitle: string
}

/** Server-side member search (avoids downloading all workspace members for Global Search). */
export async function searchMembers(
  workspaceId: string,
  query: string,
  limit = 15,
): Promise<MemberSearchResultDto[]> {
  if (!query.trim()) return []
  const res = await dataApiGet<{ results: MemberSearchResultDto[] }>('members/search', {
    workspaceId,
    q: query.trim(),
    limit: String(limit),
  })
  return res.results ?? []
}

export async function getMembersInFolder(
  workspaceId: string,
  folderId: string,
  subfolderId?: string | null,
): Promise<Member[]> {
  return fetchMembersPackByPack(workspaceId, folderId, subfolderId)
}
