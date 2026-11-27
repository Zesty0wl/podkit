import type { Role } from './lib/auth';

export interface SessionUser {
  id: number;
  username: string;
  email: string;
  role: Role;
}

export type AppEnv = {
  Bindings: Env;
  Variables: {
    user: SessionUser | null;
    /** True when the request is authenticated with a read-only API token. */
    readOnly: boolean;
    /** How the request was authenticated. */
    authMethod: 'session' | 'token' | null;
  };
};
