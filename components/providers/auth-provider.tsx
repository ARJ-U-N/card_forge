'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'
import {
  browserLocalPersistence,
  browserSessionPersistence,
  onAuthStateChanged,
  sendPasswordResetEmail,
  setPersistence,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
  type User as FirebaseUser,
} from 'firebase/auth'
import { getFirebaseAuth } from '@/lib/firebase/client'
import { isFirebaseConfigured } from '@/lib/firebase/config'
import {
  getAuthMe,
  subscribeToUser,
  subscribeToWorkspace,
  type AuthMe,
} from '@/lib/firebase/repositories'
import {
  clearSessionCookie,
  setSessionCookie,
} from '@/lib/auth/session-cookie'
import type { User, Workspace } from '@/lib/models/types'

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated'

/**
 * Server-side authorization result for the signed-in Firebase user, from
 * `/api/auth/me` (Firebase token + server env / portal claims only — never Drive).
 */
export type AccessState = 'pending' | 'authorized' | 'not-authorized' | 'error'

interface AuthContextValue {
  status: AuthStatus
  access: AccessState
  firebaseUser: FirebaseUser | null
  user: User | null
  workspace: Workspace | null
  /** True while the user is signed in but the role/profile is still loading. */
  isProfileLoading: boolean
  isConfigured: boolean
  signIn: (input: {
    email: string
    password: string
    remember: boolean
  }) => Promise<void>
  resetPassword: (email: string) => Promise<void>
  signOut: () => Promise<void>
  retryAccess: () => void
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>(
    isFirebaseConfigured ? 'loading' : 'unauthenticated',
  )
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null)
  const [authMe, setAuthMe] = useState<AuthMe | null>(null)
  const [access, setAccess] = useState<AccessState>('pending')
  const [accessNonce, setAccessNonce] = useState(0)
  const [profileUser, setProfileUser] = useState<User | null>(null)
  const [workspace, setWorkspace] = useState<Workspace | null>(null)

  useEffect(() => {
    if (!isFirebaseConfigured) return
    const auth = getFirebaseAuth()
    return onAuthStateChanged(auth, (nextUser) => {
      setFirebaseUser(nextUser)
      if (nextUser) {
        setSessionCookie(true)
        setStatus('authenticated')
      } else {
        clearSessionCookie()
        setAuthMe(null)
        setAccess('pending')
        setProfileUser(null)
        setWorkspace(null)
        setStatus('unauthenticated')
      }
    })
  }, [])

  // 1. Role resolution — Firebase ID token + server env only (works with Drive disconnected).
  useEffect(() => {
    if (!firebaseUser) return
    let cancelled = false
    setAccess('pending')
    getAuthMe()
      .then((result) => {
        if (cancelled) return
        if (result.ok) {
          setAuthMe(result.me)
          setAccess('authorized')
        } else {
          setAuthMe(null)
          setAccess(result.status === 403 ? 'not-authorized' : 'error')
        }
      })
      .catch(() => {
        if (!cancelled) setAccess('error')
      })
    return () => {
      cancelled = true
    }
  }, [firebaseUser, accessNonce])

  // 2. Profile details (Drive data) — best-effort; never decides the role.
  useEffect(() => {
    if (!firebaseUser || !authMe) {
      setProfileUser(null)
      return
    }
    const unsubscribe = subscribeToUser(
      firebaseUser.uid,
      (nextUser) => setProfileUser(nextUser),
      (error) => console.warn('[auth] profile load failed (role still from auth)', error),
    )
    return unsubscribe
  }, [firebaseUser, authMe])

  const user = useMemo<User | null>(() => {
    if (!firebaseUser || !authMe) return null
    const now = new Date().toISOString()
    const base: User = profileUser ?? {
      id: authMe.uid,
      email: authMe.email,
      authUid: authMe.uid,
      workspaceId: authMe.workspaceId,
      role: authMe.role,
      profile: {
        displayName: firebaseUser.displayName || authMe.displayName,
        photoURL: firebaseUser.photoURL ?? null,
        jobTitle: null,
        phone: null,
      },
      createdAt: now,
      updatedAt: now,
    }
    // Authorization fields always come from the auth result, never from Drive data.
    return {
      ...base,
      role: authMe.role,
      workspaceId: authMe.workspaceId,
      ...(authMe.portalFolderId ? { portalFolderId: authMe.portalFolderId } : {}),
    }
  }, [firebaseUser, authMe, profileUser])

  const isProfileLoading = !!firebaseUser && access === 'pending'

  useEffect(() => {
    const workspaceId = user?.workspaceId
    if (!workspaceId) {
      setWorkspace(null)
      return
    }
    return subscribeToWorkspace(workspaceId, setWorkspace, (error) =>
      console.error('[auth] workspace subscription failed', error),
    )
  }, [user?.workspaceId])

  const signIn = useCallback<AuthContextValue['signIn']>(
    async ({ email, password, remember }) => {
      const auth = getFirebaseAuth()
      await setPersistence(
        auth,
        remember ? browserLocalPersistence : browserSessionPersistence,
      )
      await signInWithEmailAndPassword(auth, email, password)
      setSessionCookie(remember)
    },
    [],
  )

  const resetPassword = useCallback(async (email: string) => {
    await sendPasswordResetEmail(getFirebaseAuth(), email)
  }, [])

  const signOut = useCallback(async () => {
    await firebaseSignOut(getFirebaseAuth())
    clearSessionCookie()
  }, [])

  const retryAccess = useCallback(() => setAccessNonce((n) => n + 1), [])

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      access,
      firebaseUser,
      user,
      workspace,
      isProfileLoading,
      isConfigured: isFirebaseConfigured,
      signIn,
      resetPassword,
      signOut,
      retryAccess,
    }),
    [
      status,
      access,
      firebaseUser,
      user,
      workspace,
      isProfileLoading,
      signIn,
      resetPassword,
      signOut,
      retryAccess,
    ],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}
