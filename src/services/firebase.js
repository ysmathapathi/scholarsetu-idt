import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from "firebase/auth";
import { initializeApp } from "firebase/app";

const firebaseConfig = {
  apiKey: process.env.REACT_APP_FIREBASE_API_KEY,
  authDomain: process.env.REACT_APP_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.REACT_APP_FIREBASE_PROJECT_ID,
  appId: process.env.REACT_APP_FIREBASE_APP_ID,
};

export const isGoogleSignInConfigured = Object.values(firebaseConfig).every(Boolean);
const app = isGoogleSignInConfigured ? initializeApp(firebaseConfig) : null;
const auth = app ? getAuth(app) : null;
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export async function signInWithGooglePopup() {
  if (!auth) {
    throw new Error("Google sign-in is not configured for this deployment.");
  }
  const result = await signInWithPopup(auth, googleProvider);
  return result.user.getIdToken();
}

export function signOutFromFirebase() {
  return auth ? signOut(auth) : Promise.resolve();
}
