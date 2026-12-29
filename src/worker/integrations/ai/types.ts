/** Shared types for the AI provider layer (Anthropic and OpenAI over plain fetch). */

export type ProviderId = 'anthropic' | 'openai';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelInfo {
  id: string;
  name: string;
}

export interface GenerateRequest {
  model: string;
  system?: string | null;
  prompt: string;
  /** Budget for the visible answer. Anthropic gets extra headroom for thinking on top. */
  maxTokens: number;
  /** Thinking depth on Claude models that accept it; ignored elsewhere. */
  effort?: Effort | null;
}

/** Unified response from any provider. */
export interface AiResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Reasoning tokens reported by OpenAI (part of outputTokens). 0 when unknown. */
  reasoningTokens: number;
  /** True when the model stopped at the token budget rather than finishing. */
  truncated: boolean;
  /** Set when the provider declined the request (Claude `refusal` stop reason). */
  refused?: boolean;
  /** Model that actually answered if a server-side fallback ran. */
  servedBy?: string;
}

/** Error from a provider call. `transient` means a retry can reasonably succeed. */
export class AiError extends Error {
  constructor(
    message: string,
    public status: number | null = null,
    public transient = false,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

/** The `ai_settings` document (secrets are {"$enc"} values). */
export interface AiSettingsDoc {
  provider?: ProviderId;
  default_model?: string;
  /** Sticky model for heavy analyses; empty = pick the strongest available. */
  analysis_model?: string;
  anthropic_api_key?: unknown;
  openai_api_key?: unknown;
  assemblyai_api_key?: unknown;
  /** AssemblyAI speech models in priority order. */
  assemblyai_speech_models?: string[];
  /** Mark an episode explicit when a new transcript has strong language in it. On unless false. */
  auto_explicit?: boolean;
  [k: string]: unknown;
}
