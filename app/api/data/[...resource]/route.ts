/**
 * Unified Authenticated Data API Route (`/api/data/[...resource]`)
 *
 * Zero-Firestore architecture:
 *   - Firebase is used strictly for Authentication (`admin.auth().verifyIdToken`).
 *   - All workspace/college data lives in Google Drive JSON packs.
 *   - Enforces `requireOwner` on admin-only mutations and restricts `portal` users
 *     strictly to their `portalFolderId`.
 *   - Protects portal PIN verification with a 5-failure / 15-minute lockout (`429`).
 */
import { createHash, randomBytes } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import type { DecodedIdToken } from 'firebase-admin/auth'
import { resolveCaller } from '@/lib/auth/server-auth'
import { DriveNotConnectedError } from '@/lib/firebase/drive-credentials'
import {
  DEFAULT_CARD_CONFIG,
  type Asset,
  type CardConfiguration,
  type CardDocument,
  type ColumnRoles,
  type Design,
  type EditRequest,
  type Folder,
  type Member,
  type ParentShare,
  type Portal,
  type User,
  type Workspace,
} from '@/lib/models/types'
import type { PrintPreset } from '@/lib/firebase/preset-repository'
import { OFFICIAL_TEMPLATES_LIST } from '@/lib/drive-store/official-templates'
import {
  appendMembersToSubfolder,
  deleteFolderMemberPacks,
  deleteMembersAcrossPacks,
  generatePackId,
  getFolderMemberCountFromPacks,
  getNextDisplayOrderFromPacks,
  getNextRowNumberFromPacks,
  listMemberPackHeaders,
  listWorkspaceDesigns,
  listWorkspaceDesignSummaries,
  memberPackBaseKey,
  moveMembersAcrossPacks,
  mutateGlobalIndex,
  mutateWorkspaceIndex,
  PackConflictError,
  packKeyBelongsToFolder,
  readAllWorkspaceMembers,
  readDesignPack,
  readGlobalIndex,
  readMemberPackByKey,
  readMembersInFolder,
  readWorkspaceIndex,
  removeDesignPack,
  saveDesignPack,
  searchWorkspaceMembers,
  updateMemberAcrossPacks,
} from '@/lib/drive-store/pack-store'

// ---------------------------------------------------------------------------
// Constants & Helpers
// ---------------------------------------------------------------------------

const MAX_PIN_ATTEMPTS = 5
const PIN_LOCKOUT_MS = 15 * 60 * 1000

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

function generateUrlToken(): string {
  return randomBytes(32)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function stripPortalInternalFields(p: Portal & { pinFailures?: number; pinLockedUntil?: number | null }): Portal {
  const { pinFailures: _pf, pinLockedUntil: _pl, ...clean } = p
  return clean
}

interface AuthContext {
  decoded: DecodedIdToken
  uid: string
  user: User
}

/**
 * Resolve the signed-in caller from Firebase Auth + server env / portal claims ONLY
 * (see `lib/auth/server-auth.ts`). Role, workspace and portal scope are never read
 * from Drive, and no user is ever auto-provisioned as owner.
 *
 * Portal callers are additionally checked against the owner-managed portal record
 * in Drive (portal deleted or disabled => 403), since portal data lives in Drive.
 */
async function resolveAuthenticatedCaller(
  request: NextRequest,
): Promise<{ ctx: AuthContext; denied: null } | { ctx: null; denied: NextResponse }> {
  const res = await resolveCaller(request)
  if (!res.ok) {
    return {
      ctx: null,
      denied: NextResponse.json({ error: res.error, code: res.code }, { status: res.status }),
    }
  }
  const c = res.caller

  if (c.role === 'portal' && c.portalFolderId) {
    const gIdx = await readGlobalIndex()
    const mappedWs = gIdx.portalFolders[c.portalFolderId]
    const wsIdx = mappedWs === c.workspaceId ? await readWorkspaceIndex(c.workspaceId) : null
    const portal = wsIdx?.portals[c.portalFolderId]
    if (!portal || !portal.enabled) {
      return {
        ctx: null,
        denied: NextResponse.json(
          { error: 'This portal is no longer active.', code: 'PORTAL_INACTIVE' },
          { status: 403 },
        ),
      }
    }
  }

  const now = new Date().toISOString()
  const user: User = {
    id: c.uid,
    email: c.email,
    authUid: c.uid,
    workspaceId: c.workspaceId,
    role: c.role,
    ...(c.portalFolderId ? { portalFolderId: c.portalFolderId } : {}),
    profile: {
      displayName: c.displayName,
      photoURL: (c.decoded.picture as string | undefined) ?? null,
      jobTitle: null,
      phone: null,
    },
    createdAt: now,
    updatedAt: now,
  }
  return { ctx: { decoded: c.decoded, uid: c.uid, user }, denied: null }
}

/** Default workspace record (used when Drive has no record yet or is unreachable). */
function defaultWorkspace(ctx: AuthContext, wsId: string): Workspace {
  const now = new Date().toISOString()
  return {
    id: wsId,
    name: 'My Workspace',
    ownerId: ctx.user.role === 'owner' ? ctx.uid : '',
    memberIds: [ctx.uid],
    plan: 'free',
    createdAt: now,
    updatedAt: now,
  }
}

function assertWorkspaceAccess(ctx: AuthContext, workspaceId: string): NextResponse | null {
  if (!workspaceId) {
    return NextResponse.json({ error: 'workspaceId is required' }, { status: 400 })
  }
  if (ctx.user.workspaceId !== workspaceId) {
    return NextResponse.json({ error: 'Forbidden: workspace mismatch' }, { status: 403 })
  }
  return null
}

function requireOwner(ctx: AuthContext): NextResponse | null {
  if (ctx.user.role !== 'owner' && ctx.user.role !== 'admin') {
    return NextResponse.json({ error: 'Forbidden: owner privileges required' }, { status: 403 })
  }
  return null
}

function assertPortalFolderAllowed(
  ctx: AuthContext,
  folderId: string,
  wsFolders?: Record<string, Folder>,
): NextResponse | null {
  if (ctx.user.role !== 'portal') return null
  const allowedRoot = ctx.user.portalFolderId
  if (!allowedRoot) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  if (folderId === allowedRoot) return null
  const f = wsFolders?.[folderId]
  if (f && f.parentFolderId === allowedRoot) return null
  return NextResponse.json({ error: 'Forbidden: outside assigned portal folder' }, { status: 403 })
}

// ---------------------------------------------------------------------------
// Route Dispatcher
// ---------------------------------------------------------------------------

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ resource: string[] }> },
) {
  return handleDataRequest(request, await context.params)
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ resource: string[] }> },
) {
  return handleDataRequest(request, await context.params)
}

async function handleDataRequest(
  request: NextRequest,
  params: { resource: string[] },
): Promise<NextResponse> {
  const [resource, subAction] = params.resource ?? []
  const sp = request.nextUrl.searchParams

  try {
    // ── Public unauthenticated endpoints (Portal token lookup & rate-limited PIN check) ──
    if (resource === 'public-portal') {
      if (request.method === 'GET') {
        const token = sp.get('token') ?? ''
        if (!token) return NextResponse.json({ portal: null })
        const gIdx = await readGlobalIndex()
        const ref = gIdx.portalTokens[token]
        if (!ref) return NextResponse.json({ portal: null })
        const wsIdx = await readWorkspaceIndex(ref.workspaceId)
        const p = wsIdx.portals[ref.folderId]
        return NextResponse.json({ portal: p ? stripPortalInternalFields(p) : null })
      }

      if (request.method === 'POST' && subAction === 'verify-pin') {
        const { portalId, pin } = (await request.json()) as { portalId?: string; pin?: string }
        if (!portalId || typeof pin !== 'string') {
          return NextResponse.json({ valid: false })
        }
        const gIdx = await readGlobalIndex()
        const wsId = gIdx.portalFolders[portalId]
        if (!wsId) return NextResponse.json({ valid: false })

        const outcome = await mutateWorkspaceIndex(wsId, (idx) => {
          const p = idx.portals[portalId]
          if (!p) return { status: 'missing' as const }

          const now = Date.now()
          if (p.pinLockedUntil && now < p.pinLockedUntil) {
            return {
              status: 'locked' as const,
              retryAfterSec: Math.ceil((p.pinLockedUntil - now) / 1000),
            }
          }

          if (p.pinHash === sha256Hex(pin)) {
            p.pinFailures = 0
            p.pinLockedUntil = null
            return { status: 'ok' as const }
          }

          const fails = (p.pinFailures ?? 0) + 1
          p.pinFailures = fails
          if (fails >= MAX_PIN_ATTEMPTS) {
            p.pinLockedUntil = now + PIN_LOCKOUT_MS
            p.pinFailures = 0
            return {
              status: 'locked' as const,
              retryAfterSec: Math.ceil(PIN_LOCKOUT_MS / 1000),
            }
          }
          return { status: 'invalid' as const }
        })

        if (outcome.status === 'locked') {
          return NextResponse.json(
            {
              valid: false,
              locked: true,
              error: `Too many incorrect PIN attempts. Try again in ${Math.ceil(outcome.retryAfterSec / 60)} minutes.`,
            },
            { status: 429 },
          )
        }
        return NextResponse.json({ valid: outcome.status === 'ok' })
      }
    }

    if (resource === 'public-parent-share' && request.method === 'GET') {
      const token = sp.get('token') ?? ''
      if (!token) return NextResponse.json({ share: null })
      const gIdx = await readGlobalIndex()
      const ref = gIdx.shareTokens[token]
      if (!ref) return NextResponse.json({ share: null })
      const wsIdx = await readWorkspaceIndex(ref.workspaceId)
      return NextResponse.json({ share: wsIdx.parentShares[ref.subfolderId] ?? null })
    }

    // ── Authenticated endpoints ──
    const resolved = await resolveAuthenticatedCaller(request)
    if (resolved.denied) return resolved.denied
    const authCtx = resolved.ctx

    // -----------------------------------------------------------------------
    // USERS & WORKSPACES
    // -----------------------------------------------------------------------
    if (resource === 'users') {
      if (request.method === 'GET') {
        const targetUid = sp.get('uid') || authCtx.uid
        if (targetUid !== authCtx.uid) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        // Role/workspace/portal scope always come from the token (authoritative).
        // Profile details are Drive data: merge best-effort; Drive being down never blocks auth.
        let stored: User | undefined
        try {
          stored = (await readGlobalIndex()).users[authCtx.uid]
        } catch (err) {
          if (!(err instanceof DriveNotConnectedError)) console.warn('[api/data/users] profile read failed', err)
        }
        const merged: User = stored
          ? {
              ...authCtx.user,
              profile: { ...authCtx.user.profile, ...stored.profile },
              createdAt: stored.createdAt ?? authCtx.user.createdAt,
            }
          : authCtx.user
        return NextResponse.json({ user: merged })
      }

      const body = await request.json()
      if (subAction === 'provision') {
        // Public sign-up / self-provisioning is disabled. Owner = CARDFORGE_OWNER_UID env.
        return NextResponse.json(
          { error: 'Self-provisioning is disabled.', code: 'SIGNUP_DISABLED' },
          { status: 403 },
        )
      }

      if (subAction === 'update-profile') {
        const { uid, profile } = body as { uid: string; profile: Partial<User['profile']> }
        if (uid !== authCtx.uid) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        await mutateGlobalIndex((idx) => {
          const u = idx.users[uid]
          if (u) {
            u.profile = { ...u.profile, ...profile }
            u.updatedAt = new Date().toISOString()
          } else {
            // Profile record is plain Drive data (never used for authorization).
            idx.users[uid] = {
              ...authCtx.user,
              profile: { ...authCtx.user.profile, ...profile },
            }
          }
        })
        return NextResponse.json({ ok: true })
      }
    }

    if (resource === 'workspaces') {
      if (request.method === 'GET') {
        const wsId = sp.get('id') || authCtx.user.workspaceId
        const denied = assertWorkspaceAccess(authCtx, wsId)
        if (denied) return denied
        let ws: Workspace | undefined
        try {
          ws = (await readGlobalIndex()).workspaces[wsId]
        } catch (err) {
          if (!(err instanceof DriveNotConnectedError)) throw err
        }
        return NextResponse.json({ workspace: ws ?? defaultWorkspace(authCtx, wsId) })
      }

      const body = await request.json()
      if (subAction === 'update-name') {
        const ownerDenied = requireOwner(authCtx)
        if (ownerDenied) return ownerDenied
        const { id, name } = body as { id: string; name: string }
        const denied = assertWorkspaceAccess(authCtx, id)
        if (denied) return denied
        await mutateGlobalIndex((idx) => {
          if (!idx.workspaces[id]) idx.workspaces[id] = defaultWorkspace(authCtx, id)
          idx.workspaces[id].name = name
          idx.workspaces[id].updatedAt = new Date().toISOString()
        })
        return NextResponse.json({ ok: true })
      }
    }

    // -----------------------------------------------------------------------
    // FOLDERS
    // -----------------------------------------------------------------------
    if (resource === 'folders') {
      if (request.method === 'GET') {
        const workspaceId = sp.get('workspaceId') ?? ''
        const denied = assertWorkspaceAccess(authCtx, workspaceId)
        if (denied) return denied
        const wsIdx = await readWorkspaceIndex(workspaceId)

        if (subAction === 'single') {
          const folderId = sp.get('folderId') ?? ''
          const pDenied = assertPortalFolderAllowed(authCtx, folderId, wsIdx.folders)
          if (pDenied) return pDenied
          return NextResponse.json({ folder: wsIdx.folders[folderId] ?? null })
        }
        if (subAction === 'member-count') {
          const folderId = sp.get('folderId') ?? ''
          const pDenied = assertPortalFolderAllowed(authCtx, folderId, wsIdx.folders)
          if (pDenied) return pDenied
          const count = await getFolderMemberCountFromPacks(workspaceId, folderId)
          return NextResponse.json({ count })
        }
        if (subAction === 'subfolder-count') {
          const parentFolderId = sp.get('parentFolderId') ?? ''
          const count = Object.values(wsIdx.folders).filter(
            (f) => f.parentFolderId === parentFolderId,
          ).length
          return NextResponse.json({ count })
        }

        let list = Object.values(wsIdx.folders)
        if (authCtx.user.role === 'portal' && authCtx.user.portalFolderId) {
          const allowedRoot = authCtx.user.portalFolderId
          list = list.filter((f) => f.id === allowedRoot || f.parentFolderId === allowedRoot)
        }
        return NextResponse.json({ folders: list })
      }

      const body = await request.json()
      const workspaceId = (body.workspaceId as string) ?? ''
      const denied = assertWorkspaceAccess(authCtx, workspaceId)
      if (denied) return denied
      const wsIdxForCheck = await readWorkspaceIndex(workspaceId)

      if (subAction === 'create') {
        const { name, parentFolderId = null, folderTotalNumber = 0 } = body as {
          name: string
          parentFolderId?: string | null
          folderTotalNumber?: number
        }
        // Portal users can create class subfolders under their assigned College, but NOT new root Colleges
        if (authCtx.user.role === 'portal') {
          if (!parentFolderId || parentFolderId !== authCtx.user.portalFolderId) {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
          }
        }
        const id = generatePackId()
        const now = new Date().toISOString()
        const folder: Folder = {
          id,
          workspaceId,
          name,
          parentFolderId: parentFolderId ?? null,
          folderTotalNumber,
          submittedAt: null,
          editUnlocked: false,
          createdAt: now,
          updatedAt: now,
        }
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          idx.folders[id] = folder
        })
        return NextResponse.json({ id })
      }

      if (subAction === 'rename') {
        const { folderId, name } = body as { folderId: string; name: string }
        const pDenied = assertPortalFolderAllowed(authCtx, folderId, wsIdxForCheck.folders)
        if (pDenied) return pDenied
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          if (idx.folders[folderId]) {
            idx.folders[folderId].name = name
            idx.folders[folderId].updatedAt = new Date().toISOString()
          }
        })
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'submit') {
        const { folderId } = body as { folderId: string }
        const pDenied = assertPortalFolderAllowed(authCtx, folderId, wsIdxForCheck.folders)
        if (pDenied) return pDenied
        const now = new Date().toISOString()
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          if (idx.folders[folderId]) {
            idx.folders[folderId].submittedAt = now
            idx.folders[folderId].editUnlocked = false
            idx.folders[folderId].updatedAt = now
          }
        })
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'unlock') {
        const ownerDenied = requireOwner(authCtx)
        if (ownerDenied) return ownerDenied
        const { folderId } = body as { folderId: string }
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          if (idx.folders[folderId]) {
            idx.folders[folderId].editUnlocked = true
            idx.folders[folderId].updatedAt = new Date().toISOString()
          }
        })
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'update-columns') {
        const { folderId, columns, merge, columnTypes, columnRoles } = body as {
          folderId: string
          columns: string[]
          merge?: boolean
          columnTypes?: Record<string, 'text' | 'image'>
          columnRoles?: Record<string, ColumnRoles>
        }
        const pDenied = assertPortalFolderAllowed(authCtx, folderId, wsIdxForCheck.folders)
        if (pDenied) return pDenied
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          const f = idx.folders[folderId]
          if (!f) return
          if (merge) {
            const existing = f.tableColumns ?? []
            const existingSet = new Set(existing)
            f.tableColumns = [...existing, ...columns.filter((c) => !existingSet.has(c))]
          } else {
            f.tableColumns = columns
          }
          if (columnTypes !== undefined) f.tableColumnTypes = columnTypes
          if (columnRoles !== undefined) f.tableColumnRoles = columnRoles
          f.updatedAt = new Date().toISOString()
        })
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'delete') {
        const { folderId } = body as { folderId: string }
        const target = wsIdxForCheck.folders[folderId]
        // Deleting a root College folder is owner-only; portal users may only delete subfolders inside their College
        if (!target?.parentFolderId) {
          const ownerDenied = requireOwner(authCtx)
          if (ownerDenied) return ownerDenied
        } else {
          const pDenied = assertPortalFolderAllowed(authCtx, folderId, wsIdxForCheck.folders)
          if (pDenied) return pDenied
        }

        let targetIsSubfolder = false
        let parentId: string | null = null
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          const t = idx.folders[folderId]
          if (t?.parentFolderId) {
            targetIsSubfolder = true
            parentId = t.parentFolderId
            delete idx.folders[folderId]
          } else {
            for (const [id, f] of Object.entries(idx.folders)) {
              if (id === folderId || f.parentFolderId === folderId) {
                delete idx.folders[id]
              }
            }
          }
        })
        if (targetIsSubfolder && parentId) {
          await deleteFolderMemberPacks(workspaceId, parentId, folderId)
        } else {
          await deleteFolderMemberPacks(workspaceId, folderId)
        }
        return NextResponse.json({ ok: true })
      }
    }

    // -----------------------------------------------------------------------
    // MEMBERS (Sharded per-class JSON packs — every response < 1.5 MB on Vercel!)
    // -----------------------------------------------------------------------
    if (resource === 'members') {
      if (request.method === 'GET') {
        const workspaceId = sp.get('workspaceId') ?? ''
        const denied = assertWorkspaceAccess(authCtx, workspaceId)
        if (denied) return denied

        // Lightweight pack manifest: [{ key, folderId, subfolderId, version, count, updatedAt }]
        if (subAction === 'packs') {
          let folderId = sp.get('folderId') || null
          if (authCtx.user.role === 'portal') {
            folderId = authCtx.user.portalFolderId ?? '__none__'
          }
          // Optional server-side class filter:
          //   - param omitted -> undefined (all classes in folderId)
          //   - param === '__root__' -> null (root-only pack for schools without subfolders)
          //   - param === '<subId>' -> '<subId>' (only that class's pack shards)
          const rawSub = sp.get('subfolderId')
          const subfolderId: string | null | undefined = !sp.has('subfolderId')
            ? undefined
            : rawSub === '__root__' || rawSub === ''
              ? null
              : rawSub
          const packs = await listMemberPackHeaders(workspaceId, folderId, subfolderId)
          return NextResponse.json({ packs })
        }

        // Lightweight per-folder member counts (powered by metadata pack headers — 0 pack downloads!)
        if (subAction === 'counts') {
          const scopeFolderId =
            authCtx.user.role === 'portal' ? (authCtx.user.portalFolderId ?? '__none__') : null
          const headers = await listMemberPackHeaders(workspaceId, scopeFolderId)
          const counts: Record<string, number> = {}
          let total = 0
          for (const h of headers) {
            counts[h.folderId] = (counts[h.folderId] ?? 0) + h.count
            total += h.count
          }
          return NextResponse.json({ counts, total })
        }

        // Server-side member search (returns <= limit lightweight hits instead of all workspace rows)
        if (subAction === 'search') {
          const q = sp.get('q') ?? ''
          const limit = Math.min(50, Math.max(1, Number(sp.get('limit') ?? '15') || 15))
          const scopeFolderId =
            authCtx.user.role === 'portal' ? (authCtx.user.portalFolderId ?? '__none__') : null
          const results = await searchWorkspaceMembers(workspaceId, q, limit, scopeFolderId)
          return NextResponse.json({ results })
        }

        // Fetch a single shard pack (< 1,500 rows, < 1.5 MB)
        if (subAction === 'pack') {
          const key = sp.get('key') ?? ''
          if (!key) return NextResponse.json({ error: 'key is required' }, { status: 400 })
          if (
            authCtx.user.role === 'portal' &&
            (!authCtx.user.portalFolderId ||
              !packKeyBelongsToFolder(key, authCtx.user.portalFolderId))
          ) {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
          }
          const pack = await readMemberPackByKey(workspaceId, key)
          return NextResponse.json({
            key,
            version: pack.version,
            members: pack.members,
          })
        }

        if (subAction === 'next-row') {
          const folderId = sp.get('folderId') ?? ''
          const subfolderId = sp.get('subfolderId') || null
          const nextRowNumber = await getNextRowNumberFromPacks(workspaceId, folderId, subfolderId)
          return NextResponse.json({ nextRowNumber })
        }

        if (subAction === 'next-order') {
          const folderId = sp.get('folderId') ?? ''
          const nextDisplayOrder = await getNextDisplayOrderFromPacks(workspaceId, folderId)
          return NextResponse.json({ nextDisplayOrder })
        }

        if (subAction === 'all') {
          if (authCtx.user.role === 'portal' && authCtx.user.portalFolderId) {
            const members = await readMembersInFolder(workspaceId, authCtx.user.portalFolderId)
            return NextResponse.json({ members })
          }
          const members = await readAllWorkspaceMembers(workspaceId)
          return NextResponse.json({ members })
        }

        const folderId = sp.get('folderId') ?? ''
        if (
          authCtx.user.role === 'portal' &&
          authCtx.user.portalFolderId !== folderId
        ) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        const members = await readMembersInFolder(workspaceId, folderId)
        return NextResponse.json({ members })
      }

      const body = await request.json()
      const workspaceId = (body.workspaceId as string) ?? ''
      const denied = assertWorkspaceAccess(authCtx, workspaceId)
      if (denied) return denied

      if (subAction === 'create') {
        const data = body.data as Omit<Member, 'id' | 'workspaceId' | 'createdAt' | 'updatedAt'>
        if (
          authCtx.user.role === 'portal' &&
          data.folderId !== authCtx.user.portalFolderId
        ) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        const id = generatePackId()
        const now = new Date().toISOString()
        await appendMembersToSubfolder(
          workspaceId,
          data.folderId,
          data.subfolderId ?? null,
          (maxRow) => [
            {
              ...data,
              id,
              workspaceId,
              subfolderId: data.subfolderId ?? null,
              rowNumber: typeof data.rowNumber === 'number' ? data.rowNumber : maxRow + 1,
              customFields: data.customFields ?? {},
              createdAt: now,
              updatedAt: now,
            },
          ],
        )
        return NextResponse.json({ id })
      }

      if (subAction === 'create-many') {
        const items = (body.members ?? []) as Omit<
          Member,
          'id' | 'workspaceId' | 'createdAt' | 'updatedAt'
        >[]
        if (items.length === 0) return NextResponse.json({ created: 0 })

        if (authCtx.user.role === 'portal') {
          const invalid = items.some((m) => m.folderId !== authCtx.user.portalFolderId)
          if (invalid) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }

        const groups = new Map<
          string,
          { folderId: string; subfolderId: string | null; rows: typeof items }
        >()
        for (const item of items) {
          const sf = item.subfolderId ?? null
          const k = memberPackBaseKey(item.folderId, sf)
          let g = groups.get(k)
          if (!g) {
            g = { folderId: item.folderId, subfolderId: sf, rows: [] }
            groups.set(k, g)
          }
          g.rows.push(item)
        }

        const now = new Date().toISOString()
        let created = 0
        const nextOrderByFolder = new Map<string, number>()

        for (const g of groups.values()) {
          const needsServerOrder = g.rows.some((r) => typeof r.displayOrder !== 'number')
          if (needsServerOrder && !nextOrderByFolder.has(g.folderId)) {
            const startOrder = await getNextDisplayOrderFromPacks(workspaceId, g.folderId)
            nextOrderByFolder.set(g.folderId, startOrder - 1)
          }

          const inserted = await appendMembersToSubfolder(
            workspaceId,
            g.folderId,
            g.subfolderId,
            (currentMaxRow) => {
              let runningRow = currentMaxRow
              let runningOrder = nextOrderByFolder.get(g.folderId) ?? 0
              const built = g.rows.map((row) => {
                const assignedRow =
                  typeof row.rowNumber === 'number' ? row.rowNumber : ++runningRow
                if (assignedRow > runningRow) runningRow = assignedRow

                const assignedOrder =
                  typeof row.displayOrder === 'number' ? row.displayOrder : ++runningOrder
                if (assignedOrder > runningOrder) runningOrder = assignedOrder

                return {
                  ...row,
                  id: generatePackId(),
                  workspaceId,
                  subfolderId: g.subfolderId,
                  rowNumber: assignedRow,
                  displayOrder: assignedOrder,
                  customFields: row.customFields ?? {},
                  createdAt: now,
                  updatedAt: now,
                }
              })
              nextOrderByFolder.set(g.folderId, runningOrder)
              return built
            },
          )
          created += inserted.length
        }
        return NextResponse.json({ created })
      }

      if (subAction === 'update') {
        const { memberId, data, sourceFolderId } = body as {
          memberId: string
          data: Partial<Member>
          sourceFolderId?: string
        }
        if (
          authCtx.user.role === 'portal' &&
          data.folderId &&
          data.folderId !== authCtx.user.portalFolderId
        ) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        const hintFolderId =
          authCtx.user.role === 'portal'
            ? authCtx.user.portalFolderId
            : (sourceFolderId ?? data.folderId ?? null)
        await updateMemberAcrossPacks(workspaceId, memberId, data, hintFolderId)
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'delete') {
        const { memberId, folderId: hint } = body as { memberId: string; folderId?: string }
        const hintFolderId =
          authCtx.user.role === 'portal' ? authCtx.user.portalFolderId : (hint ?? null)
        await deleteMembersAcrossPacks(workspaceId, [memberId], hintFolderId)
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'delete-many') {
        const { memberIds, folderId: hint } = body as { memberIds: string[]; folderId?: string }
        const hintFolderId =
          authCtx.user.role === 'portal' ? authCtx.user.portalFolderId : (hint ?? null)
        await deleteMembersAcrossPacks(workspaceId, memberIds ?? [], hintFolderId)
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'move') {
        const {
          memberIds,
          targetFolderId,
          targetSubfolderId = null,
          sourceFolderId,
        } = body as {
          memberIds: string[]
          targetFolderId: string
          targetSubfolderId?: string | null
          sourceFolderId?: string
        }
        if (
          authCtx.user.role === 'portal' &&
          targetFolderId !== authCtx.user.portalFolderId
        ) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        const hintFolderId =
          authCtx.user.role === 'portal' ? authCtx.user.portalFolderId : (sourceFolderId ?? null)
        await moveMembersAcrossPacks(
          workspaceId,
          memberIds ?? [],
          targetFolderId,
          targetSubfolderId ?? null,
          hintFolderId,
        )
        return NextResponse.json({ ok: true })
      }
    }

    // -----------------------------------------------------------------------
    // DESIGNS
    // -----------------------------------------------------------------------
    if (resource === 'designs') {
      if (request.method === 'GET') {
        const workspaceId = sp.get('workspaceId') ?? ''
        const denied = assertWorkspaceAccess(authCtx, workspaceId)
        if (denied) return denied

        if (subAction === 'single') {
          const designId = sp.get('designId') ?? ''
          const design = await readDesignPack(workspaceId, designId)
          if (
            design &&
            authCtx.user.role === 'portal' &&
            design.folderId !== authCtx.user.portalFolderId
          ) {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
          }
          return NextResponse.json({ design })
        }

        let designs =
          sp.get('summary') === '1'
            ? await listWorkspaceDesignSummaries(workspaceId)
            : await listWorkspaceDesigns(workspaceId)
        if (authCtx.user.role === 'portal' && authCtx.user.portalFolderId) {
          designs = designs.filter((d) => d.folderId === authCtx.user.portalFolderId)
        }
        return NextResponse.json({ designs })
      }

      const body = await request.json()
      const workspaceId = (body.workspaceId as string) ?? ''
      const denied = assertWorkspaceAccess(authCtx, workspaceId)
      if (denied) return denied

      if (subAction === 'create') {
        const ownerDenied = requireOwner(authCtx)
        if (ownerDenied) return ownerDenied
        const {
          name,
          templateId = null,
          config = DEFAULT_CARD_CONFIG,
          frontDoc = { elements: [], background: '#ffffff' },
          backDoc = { elements: [], background: '#ffffff' },
          folderId = null,
        } = body as {
          name: string
          templateId?: string | null
          config?: CardConfiguration
          frontDoc?: CardDocument
          backDoc?: CardDocument
          folderId?: string | null
        }
        const id = generatePackId()
        const now = new Date().toISOString()
        const design: Design = {
          id,
          workspaceId,
          name,
          templateId,
          folderId,
          cardConfiguration: { ...DEFAULT_CARD_CONFIG, ...config },
          frontDocument: frontDoc,
          backDocument: backDoc,
          createdAt: now,
          updatedAt: now,
        }
        await saveDesignPack(workspaceId, design)
        return NextResponse.json({ id })
      }

      if (subAction === 'update') {
        const { designId, data } = body as {
          designId: string
          data: Partial<Pick<Design, 'name' | 'cardConfiguration' | 'frontDocument' | 'backDocument'>>
        }
        const existing = await readDesignPack(workspaceId, designId)
        if (!existing) {
          return NextResponse.json({ error: 'Design not found' }, { status: 404 })
        }
        if (
          authCtx.user.role === 'portal' &&
          existing.folderId !== authCtx.user.portalFolderId
        ) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        const updated: Design = {
          ...existing,
          ...data,
          id: designId,
          workspaceId,
          updatedAt: new Date().toISOString(),
        }
        await saveDesignPack(workspaceId, updated)
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'delete') {
        const ownerDenied = requireOwner(authCtx)
        if (ownerDenied) return ownerDenied
        const { designId } = body as { designId: string }
        await removeDesignPack(workspaceId, designId)
        return NextResponse.json({ ok: true })
      }
    }

    // -----------------------------------------------------------------------
    // PORTALS (Owner-Only Management)
    // -----------------------------------------------------------------------
    if (resource === 'portals') {
      const ownerDenied = requireOwner(authCtx)
      if (ownerDenied) return ownerDenied

      if (request.method === 'GET') {
        if (subAction === 'by-folder') {
          const folderId = sp.get('folderId') ?? ''
          const gIdx = await readGlobalIndex()
          const wsId = gIdx.portalFolders[folderId] || authCtx.user.workspaceId
          const denied = assertWorkspaceAccess(authCtx, wsId)
          if (denied) return denied
          const wsIdx = await readWorkspaceIndex(wsId)
          const p = wsIdx.portals[folderId]
          return NextResponse.json({ portal: p ? stripPortalInternalFields(p) : null })
        }

        const workspaceId = sp.get('workspaceId') ?? ''
        const denied = assertWorkspaceAccess(authCtx, workspaceId)
        if (denied) return denied
        const wsIdx = await readWorkspaceIndex(workspaceId)
        return NextResponse.json({
          portals: Object.values(wsIdx.portals).map(stripPortalInternalFields),
        })
      }

      const body = await request.json()

      if (subAction === 'get-or-create') {
        const { workspaceId, folderId, folderName } = body as {
          workspaceId: string
          folderId: string
          folderName: string
        }
        const denied = assertWorkspaceAccess(authCtx, workspaceId)
        if (denied) return denied

        const portal = await mutateWorkspaceIndex(workspaceId, (idx) => {
          if (idx.portals[folderId]) return idx.portals[folderId]
          const now = new Date().toISOString()
          const created: Portal = {
            id: folderId,
            workspaceId,
            folderId,
            folderName,
            enabled: false,
            portalToken: generateUrlToken(),
            pinHash: sha256Hex('0000'),
            collaboratorEmail: '',
            notificationEnabled: false,
            createdAt: now,
            updatedAt: now,
          }
          idx.portals[folderId] = created
          return created
        })

        await mutateGlobalIndex((gIdx) => {
          gIdx.portalFolders[folderId] = workspaceId
          gIdx.portalTokens[portal.portalToken] = { workspaceId, folderId }
        })
        return NextResponse.json({ portal: stripPortalInternalFields(portal) })
      }

      const folderId = (body.folderId as string) ?? ''
      const gIdx = await readGlobalIndex()
      const wsId = gIdx.portalFolders[folderId] || authCtx.user.workspaceId
      const denied = assertWorkspaceAccess(authCtx, wsId)
      if (denied) return denied

      if (subAction === 'update-settings') {
        const { updates } = body as { updates: Partial<Portal> }
        await mutateWorkspaceIndex(wsId, (idx) => {
          if (idx.portals[folderId]) {
            Object.assign(idx.portals[folderId], updates, {
              id: folderId,
              folderId,
              workspaceId: wsId,
              updatedAt: new Date().toISOString(),
            })
          }
        })
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'update-pin') {
        const { pinHash } = body as { pinHash: string }
        await mutateWorkspaceIndex(wsId, (idx) => {
          if (idx.portals[folderId]) {
            idx.portals[folderId].pinHash = pinHash
            idx.portals[folderId].pinFailures = 0
            idx.portals[folderId].pinLockedUntil = null
            idx.portals[folderId].updatedAt = new Date().toISOString()
          }
        })
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'regenerate-token') {
        const newToken = generateUrlToken()
        let oldToken = ''
        await mutateWorkspaceIndex(wsId, (idx) => {
          if (idx.portals[folderId]) {
            oldToken = idx.portals[folderId].portalToken
            idx.portals[folderId].portalToken = newToken
            idx.portals[folderId].updatedAt = new Date().toISOString()
          }
        })
        await mutateGlobalIndex((gi) => {
          if (oldToken) delete gi.portalTokens[oldToken]
          gi.portalFolders[folderId] = wsId
          gi.portalTokens[newToken] = { workspaceId: wsId, folderId }
        })
        return NextResponse.json({ token: newToken })
      }

      if (subAction === 'delete') {
        let oldToken = ''
        await mutateWorkspaceIndex(wsId, (idx) => {
          oldToken = idx.portals[folderId]?.portalToken ?? ''
          delete idx.portals[folderId]
        })
        await mutateGlobalIndex((gi) => {
          if (oldToken) delete gi.portalTokens[oldToken]
          delete gi.portalFolders[folderId]
        })
        return NextResponse.json({ ok: true })
      }
    }

    // -----------------------------------------------------------------------
    // EDIT REQUESTS
    // -----------------------------------------------------------------------
    if (resource === 'edit-requests') {
      if (request.method === 'GET') {
        const workspaceId = sp.get('workspaceId') ?? ''
        const denied = assertWorkspaceAccess(authCtx, workspaceId)
        if (denied) return denied
        const wsIdx = await readWorkspaceIndex(workspaceId)
        const all = Object.values(wsIdx.editRequests)

        if (subAction === 'pending') {
          const folderId = sp.get('folderId') ?? ''
          const pending =
            all.find((r) => r.folderId === folderId && r.status === 'pending') ?? null
          return NextResponse.json({ request: pending })
        }

        const ownerDenied = requireOwner(authCtx)
        if (ownerDenied) return ownerDenied

        all.sort((a, b) => {
          if (a.status === 'pending' && b.status !== 'pending') return -1
          if (b.status === 'pending' && a.status !== 'pending') return 1
          return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        })
        return NextResponse.json({ requests: all })
      }

      const body = await request.json()
      const workspaceId = (body.workspaceId as string) ?? ''
      const denied = assertWorkspaceAccess(authCtx, workspaceId)
      if (denied) return denied

      if (subAction === 'create') {
        const { folderId, folderName, requesterUserId, requesterEmail } = body as {
          folderId: string
          folderName: string
          requesterUserId: string
          requesterEmail: string
        }
        if (
          authCtx.user.role === 'portal' &&
          folderId !== authCtx.user.portalFolderId
        ) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        const id = generatePackId()
        const now = new Date().toISOString()
        const reqObj: EditRequest = {
          id,
          workspaceId,
          folderId,
          folderName,
          requesterUserId,
          requesterEmail,
          status: 'pending',
          createdAt: now,
          reviewedAt: null,
          reviewedBy: null,
        }
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          idx.editRequests[id] = reqObj
        })
        return NextResponse.json({ id })
      }

      if (subAction === 'review') {
        const ownerDenied = requireOwner(authCtx)
        if (ownerDenied) return ownerDenied
        const { requestId, status, reviewerUserId } = body as {
          requestId: string
          status: 'approved' | 'rejected'
          reviewerUserId: string
        }
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          const r = idx.editRequests[requestId]
          if (r) {
            r.status = status
            r.reviewedAt = new Date().toISOString()
            r.reviewedBy = reviewerUserId
          }
        })
        return NextResponse.json({ ok: true })
      }
    }

    // -----------------------------------------------------------------------
    // PRINT PRESETS (Reads allowed for workspace; Writes owner-only)
    // -----------------------------------------------------------------------
    if (resource === 'presets') {
      if (request.method === 'GET') {
        const workspaceId = sp.get('workspaceId') ?? ''
        const denied = assertWorkspaceAccess(authCtx, workspaceId)
        if (denied) return denied
        const wsIdx = await readWorkspaceIndex(workspaceId)
        const presets = Object.values(wsIdx.presets).sort((a, b) =>
          a.name.localeCompare(b.name),
        )
        return NextResponse.json({ presets })
      }

      const ownerDenied = requireOwner(authCtx)
      if (ownerDenied) return ownerDenied

      const body = await request.json()
      const workspaceId = (body.workspaceId as string) ?? ''
      const denied = assertWorkspaceAccess(authCtx, workspaceId)
      if (denied) return denied

      if (subAction === 'create') {
        const { name, config } = body as { name: string; config: PrintPreset['config'] }
        const id = generatePackId()
        const now = new Date().toISOString()
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          idx.presets[id] = { id, workspaceId, name, config, createdAt: now, updatedAt: now }
        })
        return NextResponse.json({ id })
      }

      if (subAction === 'update') {
        const { presetId, data } = body as {
          presetId: string
          data: Partial<Pick<PrintPreset, 'name' | 'config'>>
        }
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          if (idx.presets[presetId]) {
            Object.assign(idx.presets[presetId], data, {
              updatedAt: new Date().toISOString(),
            })
          }
        })
        return NextResponse.json({ ok: true })
      }

      if (subAction === 'delete') {
        const { presetId } = body as { presetId: string }
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          delete idx.presets[presetId]
        })
        return NextResponse.json({ ok: true })
      }
    }

    // -----------------------------------------------------------------------
    // ASSETS
    // -----------------------------------------------------------------------
    if (resource === 'assets') {
      if (request.method === 'GET') {
        const workspaceId = sp.get('workspaceId') ?? ''
        const denied = assertWorkspaceAccess(authCtx, workspaceId)
        if (denied) return denied
        const wsIdx = await readWorkspaceIndex(workspaceId)
        const assets = Object.values(wsIdx.assets).sort((a, b) =>
          b.createdAt.localeCompare(a.createdAt),
        )
        return NextResponse.json({ assets })
      }

      const body = await request.json()
      const workspaceId = (body.workspaceId as string) ?? ''
      const denied = assertWorkspaceAccess(authCtx, workspaceId)
      if (denied) return denied

      if (subAction === 'save') {
        const { asset } = body as { asset: Asset }
        const id = asset.id || generatePackId()
        const now = new Date().toISOString()
        const saved: Asset = {
          ...asset,
          id,
          workspaceId,
          updatedAt: now,
          createdAt: asset.createdAt || now,
        }
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          idx.assets[id] = saved
        })
        return NextResponse.json({ asset: saved })
      }

      if (subAction === 'delete') {
        const ownerDenied = requireOwner(authCtx)
        if (ownerDenied) return ownerDenied
        const { assetId } = body as { assetId: string }
        await mutateWorkspaceIndex(workspaceId, (idx) => {
          delete idx.assets[assetId]
        })
        return NextResponse.json({ ok: true })
      }
    }

    // -----------------------------------------------------------------------
    // TEMPLATES
    // -----------------------------------------------------------------------
    if (resource === 'templates') {
      if (request.method === 'GET') {
        const gIdx = await readGlobalIndex()
        const userTemplates = Object.values(gIdx.templates)
        const all = [...OFFICIAL_TEMPLATES_LIST, ...userTemplates]

        if (subAction === 'single') {
          const id = sp.get('id') ?? ''
          return NextResponse.json({ template: all.find((t) => t.id === id) ?? null })
        }
        if (subAction === 'official') {
          return NextResponse.json({ templates: OFFICIAL_TEMPLATES_LIST })
        }
        if (subAction === 'user') {
          const wsId = sp.get('workspaceId') ?? ''
          const denied = assertWorkspaceAccess(authCtx, wsId)
          if (denied) return denied
          return NextResponse.json({
            templates: userTemplates.filter((t) => t.workspaceId === wsId),
          })
        }
        return NextResponse.json({
          templates: all.filter(
            (t) => t.status === 'official' || t.workspaceId === authCtx.user.workspaceId,
          ),
        })
      }
      if (subAction === 'seed') {
        return NextResponse.json({ ok: true })
      }
    }

    // -----------------------------------------------------------------------
    // PARENT SHARES
    // -----------------------------------------------------------------------
    if (resource === 'parent-shares' && request.method === 'POST') {
      const body = await request.json()
      if (subAction === 'get-or-create') {
        const { workspaceId, folderId, subfolderId, folderName, subfolderName } = body as {
          workspaceId: string
          folderId: string
          subfolderId: string
          folderName: string
          subfolderName: string
        }
        const denied = assertWorkspaceAccess(authCtx, workspaceId)
        if (denied) return denied
        if (
          authCtx.user.role === 'portal' &&
          folderId !== authCtx.user.portalFolderId
        ) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }

        const share = await mutateWorkspaceIndex(workspaceId, (idx) => {
          if (idx.parentShares[subfolderId]) return idx.parentShares[subfolderId]
          const now = new Date().toISOString()
          const created: ParentShare = {
            id: subfolderId,
            workspaceId,
            folderId,
            subfolderId,
            folderName,
            subfolderName,
            shareToken: generateUrlToken(),
            enabled: true,
            createdAt: now,
            updatedAt: now,
          }
          idx.parentShares[subfolderId] = created
          return created
        })

        await mutateGlobalIndex((gi) => {
          gi.shareSubfolders[subfolderId] = workspaceId
          gi.shareTokens[share.shareToken] = { workspaceId, folderId, subfolderId }
        })
        return NextResponse.json({ share })
      }

      if (subAction === 'update') {
        const { subfolderId, updates } = body as {
          subfolderId: string
          updates: Partial<{ enabled: boolean }>
        }
        const gIdx = await readGlobalIndex()
        const wsId = gIdx.shareSubfolders[subfolderId] || authCtx.user.workspaceId
        const denied = assertWorkspaceAccess(authCtx, wsId)
        if (denied) return denied
        const wsIdx = await readWorkspaceIndex(wsId)
        const shareObj = wsIdx.parentShares[subfolderId]
        if (
          shareObj &&
          authCtx.user.role === 'portal' &&
          shareObj.folderId !== authCtx.user.portalFolderId
        ) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        await mutateWorkspaceIndex(wsId, (idx) => {
          if (idx.parentShares[subfolderId]) {
            Object.assign(idx.parentShares[subfolderId], updates, {
              updatedAt: new Date().toISOString(),
            })
          }
        })
        return NextResponse.json({ ok: true })
      }
    }

    return NextResponse.json({ error: `Unknown data route: ${resource}/${subAction ?? ''}` }, { status: 404 })
  } catch (error) {
    if (error instanceof DriveNotConnectedError) {
      return NextResponse.json(
        { error: error.message, code: 'DRIVE_AUTH_REQUIRED' },
        { status: 401 },
      )
    }
    if (error instanceof PackConflictError) {
      return NextResponse.json({ error: error.message }, { status: 503 })
    }
    console.error(`[api/data/${resource}]`, error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 },
    )
  }
}
