import { initializeApp } from 'firebase/app';
import { connectAuthEmulator, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore } from 'firebase/firestore';
import {
  FIREBASE_API_KEY,
  FIREBASE_AUTH_DOMAIN,
  FIREBASE_AUTH_EMULATOR_HOST,
  FIREBASE_MESSAGING_SENDER_ID,
  FIREBASE_PROJECT_ID,
  FIREBASE_STORAGE_BUCKET,
  FIREBASE_APP_ID,
  FIRESTORE_EMULATOR_HOST,
} from './env';

const firebaseConfig = {
  apiKey: FIREBASE_API_KEY,
  authDomain: FIREBASE_AUTH_DOMAIN,
  projectId: FIREBASE_PROJECT_ID,
  storageBucket: FIREBASE_STORAGE_BUCKET,
  messagingSenderId: FIREBASE_MESSAGING_SENDER_ID,
  appId: FIREBASE_APP_ID,
};

export const app = initializeApp(firebaseConfig);

// Emulator mode (sync convergence suites): redirect before any auth/firestore
// use. The singletons here are the same ones SessionManager (getAuth) and
// FirestoreSyncTransport (getFirestore) resolve, so everything follows.
if (FIREBASE_AUTH_EMULATOR_HOST) {
  connectAuthEmulator(getAuth(app), `http://${FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
}
if (FIRESTORE_EMULATOR_HOST) {
  const [host, port] = FIRESTORE_EMULATOR_HOST.split(':');
  connectFirestoreEmulator(getFirestore(app), host, Number(port));
}
