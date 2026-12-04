/**
 * Client-side helper for calling `/api/data/...` with Firebase Auth ID token
 * and managing reactive subscriptions (instant local refetch on mutation +
 * 30-second background poll, matching Firestore `onSnapshot`'s `Unsubscribe` API).
 *
 * Includes:
 *   - In-flight GET deduplication so simultaneous identical reads share 1 request
 *   - Reference-counted shared subscription channels (`shareKey`) so multiple
 *     mounted components watching the same resource share 1 timer & 1 fetch
 */
import { getFirebaseAuth } from '@/lib/firebase/client'

export type Unsubscribe = () => void

const POLL_INTERVAL_MS = 30_000

// Topic -> Set of active refresh callbacks
const _topicListeners = new Map<string, Set<() => void>>()

// In-flight GET deduplication map (`key -> Promise`)
const _inflightGets = new Map<string, Promise<unknown>>()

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
  const dedupeKey = `${requireAuth ? 'auth:' : 'pub:'}${url}`

  let pending = _inflightGets.get(dedupeKey)
  if (!pending) {
    pending = (async () => {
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
      return json
    })().finally(() => {
      if (_inflightGets.get(dedupeKey) === pending) {
        _inflightGets.delete(dedupeKey)
      }
    })
    _inflightGets.set(dedupeKey, pending)
  }

  const result = await pending
  return structuredClone(result) as T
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

// ---------------------------------------------------------------------------
// Reference-counted shared subscriptions
// ---------------------------------------------------------------------------

interface SharedSubscriber {
  onChange: (data: unknown) => void
  onError?: (error: Error) => void
}

interface SharedChannel {
  subscribers: Set<SharedSubscriber>
  hasValue: boolean
  lastValue: unknown
  inFlight: boolean
  queued: boolean
  removers: Array<() => void>
  timer: number | null
  runFetch: () => Promise<void>
}

const _sharedChannels = new Map<string, SharedChannel>()

/**
 * Create a reactive subscription compatible with Firestore's `onSnapshot`:
 *   1. Immediately fetches data and invokes `onChange`
 *   2. Re-fetches immediately whenever a local mutation calls `notifyDataTopics(...)`
 *   3. Polls quietly every 30s while the browser tab is visible
 *   4. When `shareKey` is supplied, shares 1 fetch & 1 timer across co-mounted subscribers
 */
export function createDataSubscription<T>(
  topics: string[],
  fetcher: () => Promise<T>,
  onChange: (data: T) => void,
  onError?: (error: Error) => void,
  shareKey?: string,
): Unsubscribe {
  if (shareKey) {
    let channel = _sharedChannels.get(shareKey)
    const sub: SharedSubscriber = {
      onChange: (d) => onChange(structuredClone(d) as T),
      onError,
    }

    if (!channel) {
      const created: SharedChannel = {
        subscribers: new Set([sub]),
        hasValue: false,
        lastValue: undefined,
        inFlight: false,
        queued: false,
        removers: [],
        timer: null,
        runFetch: async () => {
          if (created.subscribers.size === 0) return
          if (created.inFlight) {
            created.queued = true
            return
          }
          created.inFlight = true
          try {
            const data = await fetcher()
            created.lastValue = data
            created.hasValue = true
            for (const s of [...created.subscribers]) {
              if (created.subscribers.has(s)) s.onChange(data)
            }
          } catch (err) {
            const errorObj = err instanceof Error ? err : new Error(String(err))
            for (const s of [...created.subscribers]) {
              if (created.subscribers.has(s) && s.onError) s.onError(errorObj)
            }
          } finally {
            created.inFlight = false
            if (created.queued && created.subscribers.size > 0) {
              created.queued = false
              void created.runFetch()
            }
          }
        },
      }
      created.removers = topics.map((t) => addTopicListener(t, () => void created.runFetch()))
      created.timer =
        typeof window !== 'undefined'
          ? window.setInterval(() => {
              if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
              void created.runFetch()
            }, POLL_INTERVAL_MS)
          : null

      _sharedChannels.set(shareKey, created)
      void created.runFetch()
      channel = created
    } else {
      channel.subscribers.add(sub)
      if (channel.hasValue) {
        const snapshot = channel.lastValue
        queueMicrotask(() => {
          if (channel!.subscribers.has(sub)) {
            sub.onChange(snapshot)
          }
        })
      } else if (!channel.inFlight) {
        void channel.runFetch()
      }
    }

    const activeChannel = channel
    return () => {
      activeChannel.subscribers.delete(sub)
      if (activeChannel.subscribers.size === 0) {
        for (const rm of activeChannel.removers) rm()
        if (activeChannel.timer !== null && typeof window !== 'undefined') {
          window.clearInterval(activeChannel.timer)
        }
        if (_sharedChannels.get(shareKey) === activeChannel) {
          _sharedChannels.delete(shareKey)
        }
      }
    }
  }

  // Unshared subscription fallback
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
