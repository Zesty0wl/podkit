/** The signed-in user, loaded once from /api/auth/me. */
import { createContext, useContext } from 'react';

export type Role = 'admin' | 'editor' | 'report';
const RANK: Record<Role, number> = { report: 1, editor: 2, admin: 3 };

export interface Me {
  id: number;
  username: string;
  email: string;
  role: Role;
}

export interface SessionInfo {
  user: Me | null;
  /** Show basics for the chrome (title, artwork thumb, public URL). */
  podcast: { title: string; artwork_url: string | null; public_url: string; setup_completed: boolean } | null;
  /** True when no admin exists yet (first run). */
  needs_setup: boolean;
  /** "Sign in with Google" is set up and on. */
  google_sign_in: boolean;
  version: string;
  /** Optional integrations that are set up (null when signed out). */
  features: { ai: boolean; vault: boolean } | null;
}

export const SessionContext = createContext<{ session: SessionInfo; refresh: () => Promise<void> }>({
  session: { user: null, podcast: null, needs_setup: false, google_sign_in: false, version: '', features: null },
  refresh: async () => {},
});

export function useSession() {
  return useContext(SessionContext);
}

export function can(user: Me | null, role: Role): boolean {
  return !!user && RANK[user.role] >= RANK[role];
}
