import { initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  getAuth,
  signInWithEmailAndPassword,
  updateProfile,
  type User,
} from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';

const app = initializeApp({
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
});

export const auth = getAuth(app);
export const db = getFirestore(app);

// The headset asks for a username, and Firebase Auth wants an email address, so the app maps one to
// the other (FirebaseAuthService.EmailFor in the Unity repo). This must match it exactly, or the
// same person ends up with two accounts.
const EMAIL_DOMAIN = '@sunar.local';
export const emailFor = (username: string) => username.trim().toLowerCase() + EMAIL_DOMAIN;

/** Same rules as the headset's FirebaseAuthService.Valid, so both reject the same input. */
export function validateCredentials(username: string, password: string): string | null {
  if (!username.trim() || !password) return 'Enter a username and password.';
  if (username.includes('@') || username.trim().includes(' ')) return 'Usernames cannot contain spaces or "@".';
  if (password.length < 6) return 'Passwords are at least 6 characters.';
  return null;
}

export async function signIn(username: string, password: string): Promise<User> {
  const result = await signInWithEmailAndPassword(auth, emailFor(username), password);
  return result.user;
}

export async function signUp(username: string, password: string): Promise<User> {
  const result = await createUserWithEmailAndPassword(auth, emailFor(username), password);
  // The headset stores the username as the display name too; do the same so both show it.
  await updateProfile(result.user, { displayName: username.trim() });
  return result.user;
}

/** The username to show and store: display name if set, else recovered from the synthetic address. */
export function usernameOf(user: User): string {
  if (user.displayName) return user.displayName;
  return (user.email ?? '').split('@')[0];
}

export function describeAuthError(e: unknown): string {
  const code = (e as { code?: string }).code ?? '';
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Wrong username or password.';
    case 'auth/email-already-in-use':
      return 'That username is taken.';
    case 'auth/weak-password':
      return 'Passwords are at least 6 characters.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a minute and try again.';
    case 'auth/network-request-failed':
      return 'Could not reach the server. Check your connection.';
    default:
      return `Sign-in failed (${code || (e as Error).message}).`;
  }
}
