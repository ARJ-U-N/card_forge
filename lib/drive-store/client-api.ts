/**
 * Client-side helper for calling `/api/data/...` with Firebase Auth ID token
 * and managing reactive subscriptions (instant local refetch on mutation +
 * 30-second background poll, matching Firestore `onSnapshot`'s `Unsubscribe` API).
 */
import { getFirebaseAuth } from '@/lib/firebase/client'

export type Unsubscribe = () => void

const POLL_INTERVAL_MS = 30_000

// Topic -> Set of active refresh callbacks
const _topicListeners = new Map<string, Set<() => void>>()

function addTopicListener(topic: string, refresh: () => void): () => void {
  let set = _topicListeners.get(topic)
  if (!set) {
    set = new Set()
    _topicListeners.set(topic, set)
  }
  set.add(refresh)
  return () => {
    const s = _topicListeners.get(topic)
    if (!s) return
    s.delete(refresh)
    if (s.size === 0) _topicListeners.delete(topic)
  }
}

/** Notify all active subscribers matching any of the given topics to refetch immediately. */
export function notifyDataTopics(...topics: string[]): void {
  const notified = new Set<() => void>()
  for (const topic of topics) {
    const set = _topicListeners.get(topic)
    if (!set) continue
    for (const fn of set) notified.add(fn)
  }
  for (const fn of notified) {
    try {
      fn()
    } catch {
      // Ignore individual subscriber errors
    }
  }
}

export async function getAuthHeaders(): Promise<Record<string, string>> {
  try {
    const auth = getFirebaseAuth()
    const current = auth.currentUser
    if (!current) return {}
    const token = await current.getIdToken()
    return token ? { Authorization: `Bearer ${token}` } : {}
  } catch {
    return {}
  }
}

export async function dataApiGet<T>(
  path: string,
  params?: Record<string, string | null | undefined>,
  requireAuth = true,
): Promise<T> {
  const qs = new URLSearchParams()
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, v)
    }
  }
  const url = `/api/data/${path}${qs.toString() ? `?${qs.toString()}` : ''}`
  const headers: Record<string, string> = requireAuth ? await getAuthHeaders() : {}

  const res = await fetch(url, {
    method: 'GET',
    headers,
    cache: 'no-store',
  })

  const json = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error((json as { error?: string })?.error || `Request failed (${res.status})`)
  }
  return json as T
}

export async function dataApiPost<T>(
  path: string,
  body: Record<string, unknown>,
  requireAuth = true,
): Promise<T> {
  const authHeaders = requireAuth ? await getAuthHeaders() : {}
  const res = await fetch(`/api/data/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify(body),
  })

  const json = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error((json as { error?: string })?.error || `Request failed (${res.status})`)
  }
  return json as T
}

/**
 * Create a reactive subscription compatible with Firestore's `onSnapshot`:
 *   1. Immediately fetches data and invokes `onChange`
 *   2. Re-fetches immediately whenever a local mutation calls `notifyDataTopics(...)`
 *   3. Polls quietly every 30s while the browser tab is visible
 */
export function createDataSubscription<T>(
  topics: string[],
  fetcher: () => Promise<T>,
  onChange: (data: T) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  let active = true
  let inFlight = false
  let queued = false

  const runFetch = async () => {
    if (!active) return
    if (inFlight) {
      queued = true
      return
    }
    inFlight = true
    try {
      const data = await fetcher()
      if (active) onChange(data)
    } catch (err) {
      if (active && onError) {
        onError(err instanceof Error ? err : new Error(String(err)))
      }
    } finally {
      inFlight = false
      if (queued && active) {
        queued = false
        void runFetch()
      }
    }
  }

  void runFetch()

  const removers = topics.map((t) => addTopicListener(t, () => void runFetch()))

  const timer =
    typeof window !== 'undefined'
      ? window.setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          void runFetch()
        }, POLL_INTERVAL_MS)
      : null

  return () => {
    active = false
    for (const rm of removers) rm()
    if (timer !== null && typeof window !== 'undefined') {
      window.clearInterval(timer)
    }
  }
}
