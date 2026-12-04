/**
 * Firebase Admin SDK singleton for server-side Firebase Auth verification.
 *
 * Firebase is used strictly for Authentication (verifying ID tokens and
 * issuing custom tokens for collaborator portals). No application data is
 * stored in Firestore.
 */
import {
  type App,
  applicationDefault,
  cert,
  getApp,
  getApps,
  initializeApp,
} from 'firebase-admin/app'

function initAdmin(): App {
  if (getApps().length > 0) {
    return getApp()
  }

  const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID

  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    return initializeApp({
      credential: applicationDefault(),
      projectId,
    })
  }

  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL
  const privateKey = process.env.FIREBASE_ADMIN_PRIVATE_KEY?.replace(
    /\\n/g,
    '\n',
  )

  if (!clientEmail || !privateKey) {
    throw new Error(
      'Firebase Admin: set GOOGLE_APPLICATION_CREDENTIALS *or* both ' +
        'FIREBASE_ADMIN_CLIENT_EMAIL and FIREBASE_ADMIN_PRIVATE_KEY.',
    )
  }

  return initializeApp({
    credential: cert({ projectId, clientEmail, privateKey }),
  })
}

let _admin: App | null = null

export function getAdminApp(): App {
  if (!_admin) {
    _admin = initAdmin()
  }
  return _admin
}
