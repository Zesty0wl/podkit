import type { WorkflowStep } from 'cloudflare:workers';

export interface JobParams {
  jobId: string;
  type: string;
  params: Record<string, unknown>;
}

export interface JobContext {
  env: Env;
  jobId: string;
  params: Record<string, unknown>;
  /** Durable step API: wrap every side effect in step.do(); poll with step.sleep(). */
  step: WorkflowStep;
  /** Record progress (0..1) and a status message for the admin UI. Call inside a step.do(). */
  progress(fraction: number, message?: string): Promise<void>;
}

/** A job handler. Its return value is stored as the job result (must be JSON-serialisable). */
export type JobHandler = (ctx: JobContext) => Promise<unknown>;
