/** Optional bindings: not every deployment has them, so `wrangler types` can't declare them. */
interface Env {
  /** Cloudflare Email Service, for emailed sign-in codes and invites (see the README). */
  EMAIL?: SendEmail;
}
