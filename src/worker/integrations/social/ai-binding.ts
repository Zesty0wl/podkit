/** Binds social copy generation to the shared AI provider layer (integrations/ai). */
import { generateWithRetry, getAiClient } from '../ai';
import type { SocialAi } from './ai';

/** The configured provider as a SocialAi, or null when no provider/key is set. */
export async function resolveTextAi(env: Env): Promise<SocialAi | null> {
  const client = await getAiClient(env);
  if (!client) return null;
  return {
    async generate(system, user, opts) {
      const r = await generateWithRetry(client, { model: client.defaultModel, system, prompt: user, maxTokens: opts.maxTokens });
      return r.text;
    },
  };
}
