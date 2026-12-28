/** Optional bindings and variables: not every deployment has them, so `wrangler types` can't declare them. */
interface Env {
  /** Cloudflare Email Service, for emailed sign-in codes and invites (see the README). */
  EMAIL?: SendEmail;
  /** "true" shows the Riffology Vault album art lookup. It suits few shows, so it's off unless a deployment asks for it. */
  RIFFOLOGY_VAULT?: string;
}
