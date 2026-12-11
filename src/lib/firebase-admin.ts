import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';

export interface FirebasePublicConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId?: string;
  storageBucket: string;
  messagingSenderId: string;
}

const EMPTY_CONFIG: FirebasePublicConfig = {
  projectId: '',
  appId: '',
  apiKey: '',
  authDomain: '',
  storageBucket: '',
  messagingSenderId: '',
};

function loadFirebaseConfig(): FirebasePublicConfig {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, '../../firebase-applet-config.json'),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];

  for (const cfgPath of candidates) {
    try {
      if (!fs.existsSync(cfgPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as Partial<FirebasePublicConfig>;
      if (!parsed || typeof parsed !== 'object') continue;
      const projectId = String(parsed.projectId || '').trim();
      if (!projectId || projectId === 'remixed-project-id') continue;
      return {
        projectId,
        appId: String(parsed.appId || ''),
        apiKey: String(parsed.apiKey || ''),
        authDomain: String(parsed.authDomain || ''),
        firestoreDatabaseId: parsed.firestoreDatabaseId,
        storageBucket: String(parsed.storageBucket || ''),
        messagingSenderId: String(parsed.messagingSenderId || ''),
      };
    } catch {
      // Ignore malformed/unreadable config and continue fallback chain
    }
  }

  const envProjectId = String(
    process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || ''
  ).trim();
  return { ...EMPTY_CONFIG, projectId: envProjectId };
}

export const firebaseConfig = loadFirebaseConfig();

let adminApp: App | null = null;
if (firebaseConfig.projectId) {
  try {
    adminApp = getApps().length
      ? getApp()
      : initializeApp({
          projectId: firebaseConfig.projectId,
        });
  } catch (err) {
    console.warn('[krug][firebase] Failed to initialize Firebase Admin SDK:', err);
    adminApp = null;
  }
}

const authInstance: Auth | null = adminApp ? getAuth(adminApp) : null;

export const adminAuth = {
  verifyIdToken: async (idToken: string, checkRevoked?: boolean) => {
    if (!authInstance) {
      throw new Error('Firebase Auth is not configured');
    }
    return authInstance.verifyIdToken(idToken, checkRevoked);
  },
};
