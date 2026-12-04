/**
 * Server-side Google Drive credential management (Zero-Firestore).
 *
 * Load priority:
 *   1. In-memory cache (`_cachedCreds`)
 *   2. Local file cache (`DRIVE_CREDENTIALS_FILE` or `.drive-credentials.json` on local dev)
 *   3. `GOOGLE_REFRESH_TOKEN` environment variable (stateless Vercel production)
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'crypto'
import { promises as fs } from 'fs'
import path from 'path'
import { google } from 'googleapis'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

function getClientId(): string {
  const v = process.env.GOOGLE_CLIENT_ID
  if (!v) throw new Error('Missing GOOGLE_CLIENT_ID environment variable')
  return v
}

function getClientSecret(): string {
  const v = process.env.GOOGLE_CLIENT_SECRET
  if (!v) throw new Error('Missing GOOGLE_CLIENT_SECRET environment variable')
  return v
}

function getRedirectUri(): string {
  return process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/api/drive/auth/callback'
}

// ---------------------------------------------------------------------------
// Signed OAuth state & encrypted one-time Vercel setup token cookies
// ---------------------------------------------------------------------------

export const DRIVE_OAUTH_COOKIE = 'cf_drive_oauth_state'
export const DRIVE_SETUP_TOKEN_COOKIE = 'cf_drive_setup_token'

  /**
   * Sign the OAuth CSRF state, binding it to the owner UID that initiated the
   * connect flow. The callback re-checks that UID against `CARDFORGE_OWNER_UID`.
   */
  export function signOAuthState(nonce: string, expiresAt: number, ownerUid: string): string {
    const uidB64 = Buffer.from(ownerUid, 'utf8').toString('base64url')
    const payload = `${nonce}.${expiresAt}.${uidB64}`
    const sig = createHmac('sha256', getClientSecret()).update(payload).digest('hex')
    return `${payload}.${sig}`
  }

    export function verifySignedOAuthState(
      token: string | undefined | null,
    ): { nonce: string; ownerUid: string } | null {
      if (!token) return null
      const parts = token.split('.')
      if (parts.length !== 4) return null
      const [nonce, expiresStr, uidB64, sig] = parts
      const expiresAt = Number(expiresStr)
      if (!nonce || !uidB64 || !Number.isFinite(expiresAt) || Date.now() > expiresAt) return null

      const expected = createHmac('sha256', getClientSecret())
        .update(`${nonce}.${expiresStr}.${uidB64}`)
        .digest('hex')

      const a = Buffer.from(sig, 'utf8')
      const b = Buffer.from(expected, 'utf8')
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null
      const ownerUid = Buffer.from(uidB64, 'base64url').toString('utf8')
      if (!ownerUid) return null
      return { nonce, ownerUid }
    }

    function deriveAesKey(): Buffer {
      return createHash('sha256').update(getClientSecret()).digest()
    }

    export function encryptSetupRefreshToken(refreshToken: string): string {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', deriveAesKey(), iv)
      const enc = Buffer.concat([cipher.update(refreshToken, 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      return `${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`
    }

    export function decryptSetupRefreshToken(payload: string | undefined | null): string | null {
      if (!payload) return null
      const parts = payload.split('.')
      if (parts.length !== 3) return null
      try {
        const iv = Buffer.from(parts[0], 'base64url')
        const tag = Buffer.from(parts[1], 'base64url')
        const data = Buffer.from(parts[2], 'base64url')
        const decipher = createDecipheriv('aes-256-gcm', deriveAesKey(), iv)
        decipher.setAuthTag(tag)
        return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
      } catch {
        return null
      }
    }

    // ---------------------------------------------------------------------------
    // OAuth2 client
    // ---------------------------------------------------------------------------

    export function createOAuth2Client() {
      return new google.auth.OAuth2(getClientId(), getClientSecret(), getRedirectUri())
    }

    // ---------------------------------------------------------------------------
    // Credentials storage (Memory + Local File + GOOGLE_REFRESH_TOKEN env)
    // ---------------------------------------------------------------------------

    export interface DriveCredentials {
      accessToken: string
      refreshToken: string
      expiresAt: number
      rootFolderId: string | null
      updatedAt: string
    }

    let _cachedCreds: DriveCredentials | null = null
    const _folderCache = new Map<string, string>()
    const _inflightFolders = new Map<string, Promise<string>>()

    function getLocalCredsPath(): string {
      return process.env.DRIVE_CREDENTIALS_FILE || path.join(process.cwd(), '.drive-credentials.json')
    }

    async function readLocalCreds(): Promise<DriveCredentials | null> {
      try {
        const raw = await fs.readFile(getLocalCredsPath(), 'utf8')
        const data = JSON.parse(raw)
        if (!data?.refreshToken) return null
        return {
          accessToken: data.accessToken ?? '',
          refreshToken: data.refreshToken,
          expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : 0,
          rootFolderId: data.rootFolderId || null,
          updatedAt: data.updatedAt ?? '',
        }
      } catch {
        return null
      }
    }

    async function writeLocalCreds(creds: DriveCredentials): Promise<boolean> {
      try {
        await fs.writeFile(getLocalCredsPath(), JSON.stringify(creds, null, 2), 'utf8')
        return true
      } catch {
        // Read-only filesystem on Vercel serverless
        return false
      }
    }

    async function deleteLocalCreds(): Promise<void> {
      try {
        await fs.unlink(getLocalCredsPath())
      } catch {
        // Ignore
      }
    }

    export function isEnvRefreshTokenConfigured(): boolean {
      return !!process.env.GOOGLE_REFRESH_TOKEN?.trim()
    }

    export async function getDriveCredentials(): Promise<DriveCredentials | null> {
      if (_cachedCreds && _cachedCreds.refreshToken) {
        return _cachedCreds
      }

      // 1. Local file cache (used on local dev machine)
      const local = await readLocalCreds()
      if (local) {
        _cachedCreds = local
        return local
      }

      // 2. Stateless Vercel environment variable (`GOOGLE_REFRESH_TOKEN`)
      const envToken = process.env.GOOGLE_REFRESH_TOKEN?.trim()
      if (envToken) {
        const envCreds: DriveCredentials = {
          accessToken: '',
          refreshToken: envToken,
          expiresAt: 0,
          rootFolderId: process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID?.trim() || null,
          updatedAt: new Date().toISOString(),
        }
        _cachedCreds = envCreds
        return envCreds
      }

      return null
    }

    export async function saveDriveCredentials(creds: DriveCredentials): Promise<void> {
      const normalized: DriveCredentials = {
        accessToken: creds.accessToken,
        refreshToken: creds.refreshToken,
        expiresAt: creds.expiresAt,
        rootFolderId: creds.rootFolderId || null,
        updatedAt: new Date().toISOString(),
      }
      _cachedCreds = normalized
      await writeLocalCreds(normalized)
    }

    export async function clearDriveCredentials(): Promise<void> {
      _cachedCreds = null
      _folderCache.clear()
      await deleteLocalCreds()
    }

    export async function updateRootFolderId(folderId: string): Promise<void> {
      if (_cachedCreds) {
        _cachedCreds = {
          ..._cachedCreds,
          rootFolderId: folderId,
          updatedAt: new Date().toISOString(),
        }
        await writeLocalCreds(_cachedCreds)
      }
    }

    // ---------------------------------------------------------------------------
    // Authenticated Drive client
    // ---------------------------------------------------------------------------

    export async function getAuthenticatedDriveClient() {
      const creds = await getDriveCredentials()
      if (!creds || !creds.refreshToken) {
        throw new DriveNotConnectedError()
      }

      const oauth2 = createOAuth2Client()
      oauth2.setCredentials({
        access_token: creds.accessToken || undefined,
        refresh_token: creds.refreshToken,
        expiry_date: creds.expiresAt || undefined,
      })

      if (!creds.accessToken || Date.now() > creds.expiresAt - 60_000) {
        try {
          const { credentials } = await oauth2.refreshAccessToken()
          oauth2.setCredentials(credentials)

          await saveDriveCredentials({
            accessToken: credentials.access_token ?? creds.accessToken,
            refreshToken: credentials.refresh_token ?? creds.refreshToken,
            expiresAt: credentials.expiry_date ?? Date.now() + 3600_000,
            rootFolderId: creds.rootFolderId,
            updatedAt: new Date().toISOString(),
          })
        } catch {
          throw new DriveNotConnectedError(
            'Google Drive authorization has expired. Please reconnect.',
          )
        }
      }

      return { oauth2, drive: google.drive({ version: 'v3', auth: oauth2 }), creds: _cachedCreds ?? creds }
    }

    export class DriveNotConnectedError extends Error {
      readonly code = 'DRIVE_AUTH_REQUIRED'
      constructor(message = 'Google Drive is not connected. Owner must authorize.') {
        super(message)
        this.name = 'DriveNotConnectedError'
      }
    }

    // ---------------------------------------------------------------------------
    // Root & subfolder management (cached + in-flight deduplicated)
    // ---------------------------------------------------------------------------

    const ROOT_FOLDER_NAME = 'CardForge'

    export async function getOrCreateRootFolder(): Promise<string> {
      const inflight = _inflightFolders.get('__root__')
      if (inflight) return inflight

      const p = (async () => {
        const { drive, creds } = await getAuthenticatedDriveClient()

        if (creds.rootFolderId) {
          const memKey = `__root__:${creds.rootFolderId}`
          if (_folderCache.has(memKey)) return creds.rootFolderId
          try {
            const check = await drive.files.get({
              fileId: creds.rootFolderId,
              fields: 'id,trashed',
            })
            if (check.data.id && !check.data.trashed) {
              _folderCache.set(memKey, creds.rootFolderId)
              return creds.rootFolderId
            }
          } catch {
            // Recreate below
          }
        }

        const searchRes = await drive.files.list({
          q: `name='${ROOT_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false`,
          fields: 'files(id,name)',
          spaces: 'drive',
        })

        if (searchRes.data.files && searchRes.data.files.length > 0) {
          const folderId = searchRes.data.files[0].id!
          _folderCache.set(`__root__:${folderId}`, folderId)
          await updateRootFolderId(folderId)
          return folderId
        }

        const createRes = await drive.files.create({
          requestBody: {
            name: ROOT_FOLDER_NAME,
            mimeType: 'application/vnd.google-apps.folder',
          },
          fields: 'id',
        })

        const folderId = createRes.data.id!
        _folderCache.set(`__root__:${folderId}`, folderId)
        await updateRootFolderId(folderId)
        return folderId
      })().finally(() => {
        _inflightFolders.delete('__root__')
      })

      _inflightFolders.set('__root__', p)
      return p
    }

    export async function getOrCreateWorkspaceFolder(
      workspaceId: string,
      collegeName?: string,
    ): Promise<string> {
      const rootId = await getOrCreateRootFolder()
      return findOrCreateFolder(collegeName || workspaceId, rootId)
    }

    export async function findOrCreateFolder(name: string, parentId: string): Promise<string> {
      const cacheKey = `${parentId}::${name}`
      const cached = _folderCache.get(cacheKey)
      if (cached) return cached

      const inflight = _inflightFolders.get(cacheKey)
      if (inflight) return inflight

      const p = (async () => {
        const { drive } = await getAuthenticatedDriveClient()

        const searchRes = await drive.files.list({
          q: `name='${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`,
          fields: 'files(id,name)',
          spaces: 'drive',
        })

        if (searchRes.data.files && searchRes.data.files.length > 0) {
          const id = searchRes.data.files[0].id!
          _folderCache.set(cacheKey, id)
          return id
        }

        const createRes = await drive.files.create({
          requestBody: {
            name,
            mimeType: 'application/vnd.google-apps.folder',
            parents: [parentId],
          },
          fields: 'id',
        })

        const id = createRes.data.id!
        _folderCache.set(cacheKey, id)
        return id
      })().finally(() => {
        _inflightFolders.delete(cacheKey)
      })

      _inflightFolders.set(cacheKey, p)
      return p
    }
