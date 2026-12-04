/**
 * Server-side Google Drive JSON Pack Store (`lib/drive-store/pack-store.ts`)
 *
 * Layout inside Google Drive:
 *   CardForge /
 *     _system /
 *       global-index.json               <- token->workspace routing, users, workspaces, user templates
 *     <workspaceId> /
 *       data /
 *         index.json                    <- folders, portals, parentShares, editRequests, presets, assets + pack fileId map
 *         designs /
 *           <designId>.json             <- full CardForge design JSON
 *         members /
 *           <folderId>__<subfolderId>.json      <- primary pack for a class / subfolder (up to 1,500 rows)
 *           <folderId>__<subfolderId>#2.json    <- automatic overflow shards (>1,500 rows, keeps every response <1.5 MB on Vercel)
 *
 * Scale & Concurrency Guarantees:
 *   1. `index.json` is ONLY written when a brand-new pack file is created (records `fileId` once),
 *      so parent submissions and row edits never contend on `index.json`.
 *   2. Optimistic concurrency (`version` check) with 5 retries + 100-800ms jittered backoff;
 *      `mutate()` is always called on a fresh clone so retries are 100% side-effect free.
 *   3. Automatic pack sharding at 1,500 rows per file so Vercel's 4.5 MB response limit is never approached.
 *   4. Per-pack manifest (`listMemberPackHeaders`) enables client-side 4-way parallel pack loading
 *      and lightweight version-diff polling.
 */
import { randomBytes } from 'crypto'
import { Readable } from 'stream'
import {
  findOrCreateFolder,
  getAuthenticatedDriveClient,
  getOrCreateRootFolder,
} from '@/lib/firebase/drive-credentials'
import type {
  Asset,
  Design,
  EditRequest,
  Folder,
  Member,
  ParentShare,
  Portal,
  Template,
  User,
  Workspace,
} from '@/lib/models/types'
import type { PrintPreset } from '@/lib/firebase/preset-repository'

// ---------------------------------------------------------------------------
// Constants & Schemas
// ---------------------------------------------------------------------------

export const MAX_ROWS_PER_PACK_SHARD = 1500

export interface PortalRecord extends Portal {
  pinFailures?: number
  pinLockedUntil?: number | null
}

export interface GlobalIndexPack {
  version: number
  updatedAt: string
  users: Record<string, User>
  workspaces: Record<string, Workspace>
  /** portalToken -> { workspaceId, folderId } */
  portalTokens: Record<string, { workspaceId: string; folderId: string }>
  /** folderId -> workspaceId */
  portalFolders: Record<string, string>
  /** shareToken -> { workspaceId, folderId, subfolderId } */
  shareTokens: Record<string, { workspaceId: string; folderId: string; subfolderId: string }>
  /** subfolderId -> workspaceId */
  shareSubfolders: Record<string, string>
  /** user-created templates */
  templates: Record<string, Template>
}

export interface MemberPackRef {
  fileId: string
}

export interface WorkspaceIndexPack {
  version: number
  workspaceId: string
  updatedAt: string
  folders: Record<string, Folder>
  portals: Record<string, PortalRecord> // keyed by folderId
  parentShares: Record<string, ParentShare> // keyed by subfolderId
  editRequests: Record<string, EditRequest>
  presets: Record<string, PrintPreset>
  assets: Record<string, Asset>
  /** designId -> Drive fileId */
  designFiles: Record<string, { fileId: string; updatedAt: string }>
  /** shardKey (`${folderId}__${subId}` or `${folderId}__${subId}#2`) -> { fileId } */
  memberPacks: Record<string, MemberPackRef>
}

export interface MemberPack {
  version: number
  workspaceId: string
  folderId: string
  subfolderId: string | null
  shardIndex?: number
  updatedAt: string
  members: Member[]
}

export interface MemberPackHeader {
  key: string
  folderId: string
  subfolderId: string | null
  version: number
  count: number
  updatedAt: string
}

export interface DesignPack {
  version: number
  updatedAt: string
  design: Design
}

// ---------------------------------------------------------------------------
// Key & ID Helpers
// ---------------------------------------------------------------------------

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

export function generatePackId(): string {
  const bytes = randomBytes(20)
  let out = ''
  for (let i = 0; i < 20; i++) {
    out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length]
  }
  return out
}

export function memberPackBaseKey(folderId: string, subfolderId: string | null | undefined): string {
  return `${folderId}__${subfolderId || 'root'}`
}

export function memberPackShardKey(baseKey: string, shardIndex: number): string {
  return shardIndex <= 1 ? baseKey : `${baseKey}#${shardIndex}`
}

export function parseMemberPackKey(key: string): {
  baseKey: string
  folderId: string
  subfolderId: string | null
  shardIndex: number
} {
  const hashIdx = key.indexOf('#')
  const baseKey = hashIdx >= 0 ? key.slice(0, hashIdx) : key
  const shardIndex = hashIdx >= 0 ? Math.max(1, parseInt(key.slice(hashIdx + 1), 10) || 1) : 1
  const sep = baseKey.indexOf('__')
  const folderId = sep >= 0 ? baseKey.slice(0, sep) : baseKey
  const subRaw = sep >= 0 ? baseKey.slice(sep + 2) : 'root'
  return {
    baseKey,
    folderId,
    subfolderId: subRaw === 'root' ? null : subRaw,
    shardIndex,
  }
}

export function packKeyBelongsToFolder(key: string, folderId: string): boolean {
  const parsed = parseMemberPackKey(key)
  return parsed.folderId === folderId || parsed.subfolderId === folderId
}

// ---------------------------------------------------------------------------
// In-Memory LRU Cache & Per-Key Write Queue
// ---------------------------------------------------------------------------

const CACHE_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 300

interface CacheEntry<T = unknown> {
  data: T
  expiresAt: number
}

const _jsonCache = new Map<string, CacheEntry>()
const _fileIdCache = new Map<string, string>()
const _writeQueues = new Map<string, Promise<unknown>>()

function getCached<T>(key: string): T | null {
  const entry = _jsonCache.get(key)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    _jsonCache.delete(key)
    return null
  }
  _jsonCache.delete(key)
  _jsonCache.set(key, entry)
  return structuredClone(entry.data) as T
}

function setCached<T>(key: string, data: T): void {
  if (_jsonCache.has(key)) _jsonCache.delete(key)
  while (_jsonCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = _jsonCache.keys().next().value
    if (oldest !== undefined) _jsonCache.delete(oldest)
    else break
  }
  _jsonCache.set(key, {
    data: structuredClone(data),
    expiresAt: Date.now() + CACHE_TTL_MS,
  })
}

function invalidateCache(key: string): void {
  _jsonCache.delete(key)
}

function enqueueWrite<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = _writeQueues.get(lockKey) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(fn)
  _writeQueues.set(
    lockKey,
    next.finally(() => {
      if (_writeQueues.get(lockKey) === next) {
        _writeQueues.delete(lockKey)
      }
    }),
  )
  return next
}

function sleepJitter(attempt: number): Promise<void> {
  const ms = 100 + Math.floor(Math.random() * 200 * (attempt + 1))
  return new Promise((r) => setTimeout(r, Math.min(800, ms)))
}

// ---------------------------------------------------------------------------
// Low-Level Drive JSON File I/O
// ---------------------------------------------------------------------------

async function getSystemFolderId(): Promise<string> {
  const rootId = await getOrCreateRootFolder()
  return findOrCreateFolder('_system', rootId)
}

async function getWorkspaceDataDirs(workspaceId: string): Promise<{
  dataDirId: string
  designsDirId: string
  membersDirId: string
}> {
  const rootId = await getOrCreateRootFolder()
  const wsDirId = await findOrCreateFolder(workspaceId, rootId)
  const dataDirId = await findOrCreateFolder('data', wsDirId)
  const [designsDirId, membersDirId] = await Promise.all([
    findOrCreateFolder('designs', dataDirId),
    findOrCreateFolder('members', dataDirId),
  ])
  return { dataDirId, designsDirId, membersDirId }
}

async function findFileIdByName(parentId: string, fileName: string): Promise<string | null> {
  const cacheKey = `${parentId}/${fileName}`
  const cached = _fileIdCache.get(cacheKey)
  if (cached) return cached

  const { drive } = await getAuthenticatedDriveClient()
  const escaped = fileName.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const res = await drive.files.list({
    q: `name='${escaped}' and '${parentId}' in parents and trashed=false`,
    fields: 'files(id,name,modifiedTime)',
    orderBy: 'modifiedTime desc',
    pageSize: 2,
    spaces: 'drive',
  })

  const id = res.data.files?.[0]?.id ?? null
  if (id) _fileIdCache.set(cacheKey, id)
  return id
}

async function readDriveJsonByFileId<T>(fileId: string): Promise<T | null> {
  const { drive } = await getAuthenticatedDriveClient()
  try {
    const res = await drive.files.get(
      { fileId, alt: 'media' },
      { responseType: 'text' },
    )
    const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
    return JSON.parse(raw) as T
  } catch (err) {
    const code = (err as { code?: number; status?: number })?.code ?? (err as { status?: number })?.status
    if (code === 404) return null
    throw err
  }
}

async function writeDriveJsonFile<T>(
  parentId: string,
  fileName: string,
  data: T,
  knownFileId?: string | null,
): Promise<string> {
  const { drive } = await getAuthenticatedDriveClient()
  const payload = JSON.stringify(data)
  const cacheKey = `${parentId}/${fileName}`
  let fileId = knownFileId || _fileIdCache.get(cacheKey) || (await findFileIdByName(parentId, fileName))

  if (fileId) {
    try {
      await drive.files.update({
        fileId,
        media: {
          mimeType: 'application/json',
          body: Readable.from(Buffer.from(payload, 'utf8')),
        },
        fields: 'id',
      })
      _fileIdCache.set(cacheKey, fileId)
      return fileId
    } catch (err) {
      const code = (err as { code?: number })?.code
      if (code !== 404) throw err
      _fileIdCache.delete(cacheKey)
      fileId = null
    }
  }

  const created = await drive.files.create({
    requestBody: {
      name: fileName,
      mimeType: 'application/json',
      parents: [parentId],
    },
    media: {
      mimeType: 'application/json',
      body: Readable.from(Buffer.from(payload, 'utf8')),
    },
    fields: 'id',
  })
  const newId = created.data.id!
  _fileIdCache.set(cacheKey, newId)
  return newId
}

async function deleteDriveFileSafe(fileId: string | undefined | null): Promise<void> {
  if (!fileId) return
  try {
    const { drive } = await getAuthenticatedDriveClient()
    await drive.files.delete({ fileId })
  } catch {
    // Ignore 404
  }
}

// ---------------------------------------------------------------------------
// Optimistic Versioned Read-Modify-Write (5 retries + jittered backoff)
// ---------------------------------------------------------------------------

export class PackConflictError extends Error {
  readonly statusCode = 503
  constructor(message = 'Busy saving concurrent changes. Please retry in a moment.') {
    super(message)
    this.name = 'PackConflictError'
  }
}

async function mutateVersionedPack<T extends { version: number; updatedAt: string }, R>(opts: {
  lockKey: string
  cacheKey: string
  loadFresh: () => Promise<{ pack: T; fileId: string | null }>
  saveFresh: (pack: T, fileId: string | null) => Promise<string>
  /** Pure transform on `draft` — may be invoked again on a fresh clone if a cross-instance race occurs. */
  mutate: (draft: T) => Promise<R> | R
}): Promise<{ result: R; fileId: string; wasCreated: boolean }> {
  return enqueueWrite(opts.lockKey, async () => {
    const MAX_ATTEMPTS = 5
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      invalidateCache(opts.cacheKey)
      const { pack: initial, fileId } = await opts.loadFresh()
      const baseVersion = initial.version
      const draft = structuredClone(initial)
      const result = await opts.mutate(draft)

      // Check whether another Vercel instance updated the file while we ran
      if (fileId) {
        const latest = await readDriveJsonByFileId<T>(fileId)
        if (latest && typeof latest.version === 'number' && latest.version > baseVersion) {
          if (attempt < MAX_ATTEMPTS - 1) {
            await sleepJitter(attempt)
            continue
          }
          throw new PackConflictError()
        }
      }

      draft.version = baseVersion + 1
      draft.updatedAt = new Date().toISOString()
      const savedFileId = await opts.saveFresh(draft, fileId)
      setCached(opts.cacheKey, draft)
      return { result, fileId: savedFileId, wasCreated: !fileId }
    }
    throw new PackConflictError()
  })
}

// ---------------------------------------------------------------------------
// 1. Global System Index (`_system/global-index.json`)
// ---------------------------------------------------------------------------

function emptyGlobalIndex(): GlobalIndexPack {
  return {
    version: 0,
    updatedAt: new Date().toISOString(),
    users: {},
    workspaces: {},
    portalTokens: {},
    portalFolders: {},
    shareTokens: {},
    shareSubfolders: {},
    templates: {},
  }
}

export async function readGlobalIndex(bypassCache = false): Promise<GlobalIndexPack> {
  const cacheKey = 'global-index'
  if (!bypassCache) {
    const cached = getCached<GlobalIndexPack>(cacheKey)
    if (cached) return cached
  }
  const sysDir = await getSystemFolderId()
  const fileId = await findFileIdByName(sysDir, 'global-index.json')
  const pack = (fileId ? await readDriveJsonByFileId<GlobalIndexPack>(fileId) : null) ?? emptyGlobalIndex()
  setCached(cacheKey, pack)
  return structuredClone(pack)
}

export async function mutateGlobalIndex<R>(
  mutate: (index: GlobalIndexPack) => Promise<R> | R,
): Promise<R> {
  const { result } = await mutateVersionedPack<GlobalIndexPack, R>({
    lockKey: 'global-index',
    cacheKey: 'global-index',
    loadFresh: async () => {
      const sysDir = await getSystemFolderId()
      const fileId = await findFileIdByName(sysDir, 'global-index.json')
      const pack = (fileId ? await readDriveJsonByFileId<GlobalIndexPack>(fileId) : null) ?? emptyGlobalIndex()
      return { pack, fileId }
    },
    saveFresh: async (pack, fileId) => {
      const sysDir = await getSystemFolderId()
      return writeDriveJsonFile(sysDir, 'global-index.json', pack, fileId)
    },
    mutate,
  })
  return result
}

// ---------------------------------------------------------------------------
// 2. Workspace Index (`<workspaceId>/data/index.json`)
// ---------------------------------------------------------------------------

function emptyWorkspaceIndex(workspaceId: string): WorkspaceIndexPack {
  return {
    version: 0,
    workspaceId,
    updatedAt: new Date().toISOString(),
    folders: {},
    portals: {},
    parentShares: {},
    editRequests: {},
    presets: {},
    assets: {},
    designFiles: {},
    memberPacks: {},
  }
}

export async function readWorkspaceIndex(
  workspaceId: string,
  bypassCache = false,
): Promise<WorkspaceIndexPack> {
  const cacheKey = `ws-index:${workspaceId}`
  if (!bypassCache) {
    const cached = getCached<WorkspaceIndexPack>(cacheKey)
    if (cached) return cached
  }
  const { dataDirId } = await getWorkspaceDataDirs(workspaceId)
  const fileId = await findFileIdByName(dataDirId, 'index.json')
  const pack =
    (fileId ? await readDriveJsonByFileId<WorkspaceIndexPack>(fileId) : null) ??
    emptyWorkspaceIndex(workspaceId)
  setCached(cacheKey, pack)
  return structuredClone(pack)
}

export async function mutateWorkspaceIndex<R>(
  workspaceId: string,
  mutate: (index: WorkspaceIndexPack) => Promise<R> | R,
): Promise<R> {
  const cacheKey = `ws-index:${workspaceId}`
  const { result } = await mutateVersionedPack<WorkspaceIndexPack, R>({
    lockKey: cacheKey,
    cacheKey,
    loadFresh: async () => {
      const { dataDirId } = await getWorkspaceDataDirs(workspaceId)
      const fileId = await findFileIdByName(dataDirId, 'index.json')
      const pack =
        (fileId ? await readDriveJsonByFileId<WorkspaceIndexPack>(fileId) : null) ??
        emptyWorkspaceIndex(workspaceId)
      return { pack, fileId }
    },
    saveFresh: async (pack, fileId) => {
      const { dataDirId } = await getWorkspaceDataDirs(workspaceId)
      return writeDriveJsonFile(dataDirId, 'index.json', pack, fileId)
    },
    mutate,
  })
  return result
}

/** Record newly created pack fileIds in `index.json` ONLY if any key is missing. */
async function registerMemberPackFileIdsIfMissing(
  workspaceId: string,
  entries: Array<{ key: string; fileId: string }>,
): Promise<void> {
  if (entries.length === 0) return
  const currentIdx = await readWorkspaceIndex(workspaceId)
  const missing = entries.filter((e) => currentIdx.memberPacks[e.key]?.fileId !== e.fileId)
  if (missing.length === 0) return

  await mutateWorkspaceIndex(workspaceId, (idx) => {
    for (const e of missing) {
      idx.memberPacks[e.key] = { fileId: e.fileId }
    }
  })
}

// ---------------------------------------------------------------------------
// 3. Designs (`<workspaceId>/data/designs/<designId>.json`)
// ---------------------------------------------------------------------------

export async function readDesignPack(
  workspaceId: string,
  designId: string,
): Promise<Design | null> {
  const cacheKey = `design:${workspaceId}:${designId}`
  const cached = getCached<DesignPack>(cacheKey)
  if (cached) return cached.design

  const wsIndex = await readWorkspaceIndex(workspaceId)
  const meta = wsIndex.designFiles[designId]
  const { designsDirId } = await getWorkspaceDataDirs(workspaceId)
  const fileId = meta?.fileId || (await findFileIdByName(designsDirId, `${designId}.json`))
  if (!fileId) return null

  const pack = await readDriveJsonByFileId<DesignPack>(fileId)
  if (!pack?.design) return null
  setCached(cacheKey, pack)
  return structuredClone(pack.design)
}

export async function listWorkspaceDesigns(workspaceId: string): Promise<Design[]> {
  const wsIndex = await readWorkspaceIndex(workspaceId)
  const ids = Object.keys(wsIndex.designFiles)
  if (ids.length === 0) return []
  const designs = await Promise.all(ids.map((id) => readDesignPack(workspaceId, id)))
  return designs.filter((d): d is Design => d !== null)
}

export async function saveDesignPack(workspaceId: string, design: Design): Promise<void> {
  const cacheKey = `design:${workspaceId}:${design.id}`
  const wsIndex = await readWorkspaceIndex(workspaceId)
  const knownFileId = wsIndex.designFiles[design.id]?.fileId ?? null

  const { fileId: savedFileId } = await mutateVersionedPack<DesignPack, void>({
    lockKey: cacheKey,
    cacheKey,
    loadFresh: async () => {
      const { designsDirId } = await getWorkspaceDataDirs(workspaceId)
      const fid = knownFileId || (await findFileIdByName(designsDirId, `${design.id}.json`))
      const existing = fid ? await readDriveJsonByFileId<DesignPack>(fid) : null
      return {
        pack: existing ?? { version: 0, updatedAt: new Date().toISOString(), design },
        fileId: fid,
      }
    },
    saveFresh: async (pack, fid) => {
      const { designsDirId } = await getWorkspaceDataDirs(workspaceId)
      return writeDriveJsonFile(designsDirId, `${design.id}.json`, pack, fid)
    },
    mutate: (draft) => {
      draft.design = design
    },
  })

  if (!knownFileId || wsIndex.designFiles[design.id]?.fileId !== savedFileId) {
    await mutateWorkspaceIndex(workspaceId, (idx) => {
      idx.designFiles[design.id] = { fileId: savedFileId, updatedAt: design.updatedAt }
    })
  }
}

export async function removeDesignPack(workspaceId: string, designId: string): Promise<void> {
  const cacheKey = `design:${workspaceId}:${designId}`
  invalidateCache(cacheKey)
  let fileIdToDelete: string | null = null
  await mutateWorkspaceIndex(workspaceId, (idx) => {
    fileIdToDelete = idx.designFiles[designId]?.fileId ?? null
    delete idx.designFiles[designId]
  })
  await deleteDriveFileSafe(fileIdToDelete)
}

// ---------------------------------------------------------------------------
// 4. Sharded Member Packs (`<folderId>__<subId>.json`, `...#2.json`, ...)
// ---------------------------------------------------------------------------

function emptyMemberPack(
  workspaceId: string,
  folderId: string,
  subfolderId: string | null,
  shardIndex = 1,
): MemberPack {
  return {
    version: 0,
    workspaceId,
    folderId,
    subfolderId: subfolderId ?? null,
    shardIndex,
    updatedAt: new Date().toISOString(),
    members: [],
  }
}

/** Read a single shard pack by exact key (`<folderId>__<subId>` or `<folderId>__<subId>#2`). */
export async function readMemberPackByKey(
  workspaceId: string,
  shardKey: string,
  knownFileId?: string | null,
): Promise<MemberPack> {
  const { folderId, subfolderId, shardIndex } = parseMemberPackKey(shardKey)
  const cacheKey = `mpack:${workspaceId}:${shardKey}`
  const cached = getCached<MemberPack>(cacheKey)
  if (cached) return cached

  let fileId = knownFileId ?? null
  if (!fileId) {
    const idx = await readWorkspaceIndex(workspaceId)
    fileId = idx.memberPacks[shardKey]?.fileId ?? null
  }
  if (!fileId) {
    const { membersDirId } = await getWorkspaceDataDirs(workspaceId)
    fileId = await findFileIdByName(membersDirId, `${shardKey}.json`)
  }
  if (!fileId) {
    const empty = emptyMemberPack(workspaceId, folderId, subfolderId, shardIndex)
    setCached(cacheKey, empty)
    return structuredClone(empty)
  }

  const pack =
    (await readDriveJsonByFileId<MemberPack>(fileId)) ??
    emptyMemberPack(workspaceId, folderId, subfolderId, shardIndex)
  setCached(cacheKey, pack)
  return structuredClone(pack)
}

/** List all shard keys recorded for a `(folderId, subfolderId)` class. */
async function getShardEntriesForSubfolder(
  workspaceId: string,
  folderId: string,
  subfolderId: string | null,
): Promise<Array<{ key: string; fileId: string; shardIndex: number }>> {
  const baseKey = memberPackBaseKey(folderId, subfolderId)
  const idx = await readWorkspaceIndex(workspaceId)
  const list: Array<{ key: string; fileId: string; shardIndex: number }> = []
  for (const [k, ref] of Object.entries(idx.memberPacks)) {
    const parsed = parseMemberPackKey(k)
    if (parsed.baseKey === baseKey) {
      list.push({ key: k, fileId: ref.fileId, shardIndex: parsed.shardIndex })
    }
  }
  list.sort((a, b) => a.shardIndex - b.shardIndex)
  return list
}

/** Read all members in a single `(folderId, subfolderId)` across all of its shards. */
export async function readSubfolderMembers(
  workspaceId: string,
  folderId: string,
  subfolderId: string | null,
): Promise<Member[]> {
  const shards = await getShardEntriesForSubfolder(workspaceId, folderId, subfolderId)
  if (shards.length === 0) {
    const single = await readMemberPackByKey(
      workspaceId,
      memberPackBaseKey(folderId, subfolderId),
    )
    return single.members
  }
  const packs = await Promise.all(
    shards.map((s) => readMemberPackByKey(workspaceId, s.key, s.fileId)),
  )
  return packs.flatMap((p) => p.members)
}

/**Mutate a single shard key directly with optimistic version retry. */
async function mutateSingleShard<R>(
  workspaceId: string,
  shardKey: string,
  knownFileId: string | null,
  mutate: (pack: MemberPack) => Promise<R> | R,
): Promise<{ result: R; fileId: string; wasCreated: boolean }> {
  const { folderId, subfolderId, shardIndex } = parseMemberPackKey(shardKey)
  const cacheKey = `mpack:${workspaceId}:${shardKey}`

  const outcome = await mutateVersionedPack<MemberPack, R>({
    lockKey: cacheKey,
    cacheKey,
    loadFresh: async () => {
      const { membersDirId } = await getWorkspaceDataDirs(workspaceId)
      const fid = knownFileId || (await findFileIdByName(membersDirId, `${shardKey}.json`))
      const existing = fid ? await readDriveJsonByFileId<MemberPack>(fid) : null
      return {
        pack: existing ?? emptyMemberPack(workspaceId, folderId, subfolderId, shardIndex),
        fileId: fid,
      }
    },
    saveFresh: async (pack, fid) => {
      const { membersDirId } = await getWorkspaceDataDirs(workspaceId)
      return writeDriveJsonFile(membersDirId, `${shardKey}.json`, pack, fid)
    },
    mutate,
  })

  // ONLY touch index.json when a brand-new shard file was created!
  if (outcome.wasCreated || !knownFileId) {
    await registerMemberPackFileIdsIfMissing(workspaceId, [
      { key: shardKey, fileId: outcome.fileId },
    ])
  }

  return outcome
}

/**
 * Append one or many members to a `(folderId, subfolderId)` class, automatically
 * spilling into `#2`, `#3`, ... shards whenever a shard reaches 1,500 rows.
 * Only writes `index.json` when a new shard file is created!
 */
export async function appendMembersToSubfolder(
  workspaceId: string,
  folderId: string,
  subfolderId: string | null,
  buildRows: (currentMaxRowNumber: number) => Member[],
): Promise<Member[]> {
  const baseKey = memberPackBaseKey(folderId, subfolderId)
  return enqueueWrite(`sub-append:${workspaceId}:${baseKey}`, async () => {
    const shards = await getShardEntriesForSubfolder(workspaceId, folderId, subfolderId)

    // Compute current max rowNumber across existing shards
    let maxRow = 0
    let lastShardIndex = 1
    let lastShardCount = 0
    let lastShardFileId: string | null = null

    if (shards.length > 0) {
      const loaded = await Promise.all(
        shards.map((s) => readMemberPackByKey(workspaceId, s.key, s.fileId)),
      )
      for (const p of loaded) {
        for (const m of p.members) {
          if (typeof m.rowNumber === 'number' && m.rowNumber > maxRow) maxRow = m.rowNumber
        }
      }
      const tail = shards[shards.length - 1]
      const tailPack = loaded[loaded.length - 1]
      lastShardIndex = tail.shardIndex
      lastShardCount = tailPack.members.length
      lastShardFileId = tail.fileId
    }

    const toInsert = buildRows(maxRow)
    if (toInsert.length === 0) return []

    let offset = 0
    let currentShardIdx = lastShardIndex
    let currentFileId: string | null = lastShardFileId
    let roomInCurrent = Math.max(0, MAX_ROWS_PER_PACK_SHARD - lastShardCount)
    if (roomInCurrent === 0 && shards.length > 0) {
      currentShardIdx = lastShardIndex + 1
      currentFileId = null
      roomInCurrent = MAX_ROWS_PER_PACK_SHARD
    }

    const createdShards: Array<{ key: string; fileId: string }> = []

    while (offset < toInsert.length) {
      const take = Math.min(roomInCurrent || MAX_ROWS_PER_PACK_SHARD, toInsert.length - offset)
      const slice = toInsert.slice(offset, offset + take)
      const shardKey = memberPackShardKey(baseKey, currentShardIdx)

      const { fileId, wasCreated } = await mutateSingleShard(
        workspaceId,
        shardKey,
        currentFileId,
        (draft) => {
          const existingIds = new Set(draft.members.map((m) => m.id))
          for (const row of slice) {
            if (!existingIds.has(row.id)) draft.members.push(row)
          }
        },
      )

      if (wasCreated || !currentFileId) {
        createdShards.push({ key: shardKey, fileId })
      }

      offset += take
      currentShardIdx++
      currentFileId = null
      roomInCurrent = MAX_ROWS_PER_PACK_SHARD
    }

    if (createdShards.length > 0) {
      await registerMemberPackFileIdsIfMissing(workspaceId, createdShards)
    }

    return toInsert
  })
}

/**
 * Return lightweight pack headers `{ key, folderId, subfolderId, version, count }`
 * for per-pack client fetching & polling.
 *
 * Server-side filtering:
 *   - `folderId` omitted/null -> all packs in workspace
 *   - `folderId` set, `subfolderId === undefined` -> all packs in that school/folder ("All Classes")
 *   - `folderId` set, `subfolderId === null` -> only root packs (`<folderId>__root[#n]`) for schools without subfolders
 *   - `folderId` set, `typeof subfolderId === 'string'` -> only that single class's packs (`<folderId>__<subfolderId>[#n]`)
 */
export async function listMemberPackHeaders(
  workspaceId: string,
  folderId?: string | null,
  subfolderId?: string | null,
): Promise<MemberPackHeader[]> {
  const idx = await readWorkspaceIndex(workspaceId)
  const entries = Object.entries(idx.memberPacks).filter(([key]) => {
    if (folderId && !packKeyBelongsToFolder(key, folderId)) return false
    if (subfolderId !== undefined) {
      const parsed = parseMemberPackKey(key)
      if (folderId && parsed.folderId !== folderId) return false
      if (parsed.subfolderId !== subfolderId) return false
    }
    return true
  })
  if (entries.length === 0) return []

  const headers = await Promise.all(
    entries.map(async ([key, ref]) => {
      const parsed = parseMemberPackKey(key)
      const pack = await readMemberPackByKey(workspaceId, key, ref.fileId)
      return {
        key,
        folderId: parsed.folderId,
        subfolderId: parsed.subfolderId,
        version: pack.version,
        count: pack.members.length,
        updatedAt: pack.updatedAt,
      } satisfies MemberPackHeader
    }),
  )
  return headers
}

export async function readMembersInFolder(
  workspaceId: string,
  folderId: string,
): Promise<Member[]> {
  const idx = await readWorkspaceIndex(workspaceId)
  const entries = Object.entries(idx.memberPacks).filter(([k]) =>
    packKeyBelongsToFolder(k, folderId),
  )
  if (entries.length === 0) return []
  const packs = await Promise.all(
    entries.map(([key, ref]) => readMemberPackByKey(workspaceId, key, ref.fileId)),
  )
  return packs.flatMap((p) => p.members)
}

export async function readAllWorkspaceMembers(workspaceId: string): Promise<Member[]> {
  const idx = await readWorkspaceIndex(workspaceId)
  const entries = Object.entries(idx.memberPacks)
  if (entries.length === 0) return []
  const packs = await Promise.all(
    entries.map(([key, ref]) => readMemberPackByKey(workspaceId, key, ref.fileId)),
  )
  return packs.flatMap((p) => p.members)
}

export async function getFolderMemberCountFromPacks(
  workspaceId: string,
  folderId: string,
): Promise<number> {
  const headers = await listMemberPackHeaders(workspaceId, folderId)
  return headers.reduce((sum, h) => sum + h.count, 0)
}

export async function getNextRowNumberFromPacks(
  workspaceId: string,
  folderId: string,
  subfolderId: string | null,
): Promise<number> {
  const members = await readSubfolderMembers(workspaceId, folderId, subfolderId)
  let maxRow = 0
  for (const m of members) {
    if (typeof m.rowNumber === 'number' && m.rowNumber > maxRow) maxRow = m.rowNumber
  }
  return maxRow + 1
}

export async function getNextDisplayOrderFromPacks(
  workspaceId: string,
  folderId: string,
): Promise<number> {
  const members = await readMembersInFolder(workspaceId, folderId)
  let maxOrder = 0
  for (const m of members) {
    if (typeof m.displayOrder === 'number' && m.displayOrder > maxOrder) maxOrder = m.displayOrder
  }
  return maxOrder + 1
}

export async function deleteFolderMemberPacks(
  workspaceId: string,
  folderId: string,
  onlySubfolderId?: string | null,
): Promise<void> {
  const fileIdsToDelete: string[] = []
  const keysToDelete: string[] = []
  const targetBase = onlySubfolderId ? memberPackBaseKey(folderId, onlySubfolderId) : null

  await mutateWorkspaceIndex(workspaceId, (idx) => {
    for (const [key, ref] of Object.entries(idx.memberPacks)) {
      const parsed = parseMemberPackKey(key)
      const matches = targetBase
        ? parsed.baseKey === targetBase
        : packKeyBelongsToFolder(key, folderId)
      if (matches) {
        fileIdsToDelete.push(ref.fileId)
        keysToDelete.push(key)
        delete idx.memberPacks[key]
      }
    }
  })

  for (const k of keysToDelete) {
    invalidateCache(`mpack:${workspaceId}:${k}`)
  }
  await Promise.all(fileIdsToDelete.map((fid) => deleteDriveFileSafe(fid)))
}

/** Two-step pure update (safe across retries). */
export async function updateMemberAcrossPacks(
  workspaceId: string,
  memberId: string,
  updates: Partial<Member>,
): Promise<{ foundFolderId: string | null }> {
  const idx = await readWorkspaceIndex(workspaceId)
  for (const [key, ref] of Object.entries(idx.memberPacks)) {
    const pack = await readMemberPackByKey(workspaceId, key, ref.fileId)
    const found = pack.members.find((m) => m.id === memberId)
    if (!found) continue

    const parsed = parseMemberPackKey(key)
    const newFolderId = updates.folderId ?? found.folderId
    const newSubfolderId =
      updates.subfolderId !== undefined ? updates.subfolderId : found.subfolderId

    if (newFolderId === parsed.folderId && newSubfolderId === parsed.subfolderId) {
      await mutateSingleShard(workspaceId, key, ref.fileId, (draft) => {
        const target = draft.members.find((m) => m.id === memberId)
        if (target) {
          Object.assign(target, updates, {
            id: memberId,
            workspaceId,
            updatedAt: new Date().toISOString(),
          })
        }
      })
    } else {
      // Step 1: Construct moved copy cleanly without side-effect accumulation
      const movedCopy: Member = {
        ...found,
        ...updates,
        id: memberId,
        workspaceId,
        folderId: newFolderId,
        subfolderId: newSubfolderId,
        updatedAt: new Date().toISOString(),
      }
      // Step 2: Pure removal from source shard, then append to destination subfolder
      await mutateSingleShard(workspaceId, key, ref.fileId, (draft) => {
        draft.members = draft.members.filter((m) => m.id !== memberId)
      })
      await appendMembersToSubfolder(workspaceId, newFolderId, newSubfolderId, () => [movedCopy])
    }
    return { foundFolderId: found.folderId }
  }
  return { foundFolderId: null }
}

export async function deleteMembersAcrossPacks(
  workspaceId: string,
  memberIds: string[],
): Promise<void> {
  const idSet = new Set(memberIds)
  if (idSet.size === 0) return
  const idx = await readWorkspaceIndex(workspaceId)

  for (const [key, ref] of Object.entries(idx.memberPacks)) {
    const pack = await readMemberPackByKey(workspaceId, key, ref.fileId)
    if (!pack.members.some((m) => idSet.has(m.id))) continue

    await mutateSingleShard(workspaceId, key, ref.fileId, (draft) => {
      draft.members = draft.members.filter((m) => !idSet.has(m.id))
    })
  }
}

/** Two-step pure move (reads matching rows first, then applies pure filter + pure append). */
export async function moveMembersAcrossPacks(
  workspaceId: string,
  memberIds: string[],
  targetFolderId: string,
  targetSubfolderId: string | null,
): Promise<void> {
  const idSet = new Set(memberIds)
  if (idSet.size === 0) return
  const targetBase = memberPackBaseKey(targetFolderId, targetSubfolderId)
  const idx = await readWorkspaceIndex(workspaceId)

  // Step 1: Read & snapshot rows to move (pure read, no outer array mutation inside retry!)
  const toMoveById = new Map<string, Member>()
  const touchedSourceShards: Array<{ key: string; fileId: string }> = []
  const now = new Date().toISOString()

  for (const [key, ref] of Object.entries(idx.memberPacks)) {
    const parsed = parseMemberPackKey(key)
    if (parsed.baseKey === targetBase) continue
    const pack = await readMemberPackByKey(workspaceId, key, ref.fileId)
    let hit = false
    for (const m of pack.members) {
      if (idSet.has(m.id)) {
        hit = true
        toMoveById.set(m.id, {
          ...m,
          folderId: targetFolderId,
          subfolderId: targetSubfolderId,
          updatedAt: now,
        })
      }
    }
    if (hit) touchedSourceShards.push({ key, fileId: ref.fileId })
  }

  if (toMoveById.size === 0) return

  // Step 2: Append to destination first (safe: no data loss if interrupted), then remove from sources
  const rowsToInsert = [...toMoveById.values()]
  await appendMembersToSubfolder(workspaceId, targetFolderId, targetSubfolderId, () => rowsToInsert)

  for (const src of touchedSourceShards) {
    await mutateSingleShard(workspaceId, src.key, src.fileId, (draft) => {
      draft.members = draft.members.filter((m) => !idSet.has(m.id))
    })
  }
}
