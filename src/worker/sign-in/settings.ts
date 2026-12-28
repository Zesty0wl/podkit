/**
 * Which ways of signing in are set up. One settings document per method, each optional:
 *  - google_sign_in    enabled, client_id, client_secret_enc
 *  - apple_sign_in     enabled, services_id, team_id, key_id, private_key_enc
 *  - email_sign_in     enabled, from (needs the EMAIL binding)
 *  - password_sign_in  off
 */
import { getSettings, setSetting } from '../lib/settings';

export type Provider = 'google' | 'apple';
export const PROVIDERS: Provider[] = ['google', 'apple'];
export const PROVIDER_NAME: Record<Provider, string> = { google: 'Google', apple: 'Apple' };
export const isProvider = (v: unknown): v is Provider => PROVIDERS.includes(v as Provider);

export interface GoogleSettings {
  enabled?: boolean;
  client_id?: string;
  client_secret_enc?: unknown;
}
export interface AppleSettings {
  enabled?: boolean;
  services_id?: string;
  team_id?: string;
  key_id?: string;
  private_key_enc?: unknown;
}
export interface EmailSettings {
  enabled?: boolean;
  from?: string;
}
export interface SignInConfig {
  google: GoogleSettings;
  apple: AppleSettings;
  email: EmailSettings;
  password: { off?: boolean };
}
export type Methods = Record<'password' | 'google' | 'apple' | 'email', boolean>;

const key = (m: keyof SignInConfig) => `${m}_sign_in`;

export async function getSignInConfig(db: D1Database): Promise<SignInConfig> {
  const s = await getSettings(db, [key('google'), key('apple'), key('email'), key('password')]);
  return {
    google: (s[key('google')] ?? {}) as GoogleSettings,
    apple: (s[key('apple')] ?? {}) as AppleSettings,
    email: (s[key('email')] ?? {}) as EmailSettings,
    password: (s[key('password')] ?? {}) as { off?: boolean },
  };
}

export const saveSignInConfig = <M extends keyof SignInConfig>(db: D1Database, method: M, value: SignInConfig[M]) => setSetting(db, key(method), value);

export function methodsOn(env: Env, s: SignInConfig): Methods {
  return {
    password: !s.password.off,
    google: !!(s.google.enabled && s.google.client_id && s.google.client_secret_enc),
    apple: !!(s.apple.enabled && s.apple.services_id && s.apple.team_id && s.apple.key_id && s.apple.private_key_enc),
    email: !!(s.email.enabled && s.email.from && env.EMAIL),
  };
}

export const signInMethods = async (env: Env): Promise<Methods> => methodsOn(env, await getSignInConfig(env.DB));
