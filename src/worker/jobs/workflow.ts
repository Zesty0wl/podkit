/**
 * One Workflow class runs every kind of background job. The job's type picks a handler from
 * the registry; the `jobs` table mirrors status/progress so the admin UI can poll it.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { run } from '../lib/db';
import { nowIso } from '../lib/time';
import { logEvent } from '../lib/events';
import { JOB_HANDLERS } from './registry';
import type { JobParams } from './types';

export class JobWorkflow extends WorkflowEntrypoint<Env, JobParams> {
  async run(event: Readonly<WorkflowEvent<JobParams>>, step: WorkflowStep): Promise<unknown> {
    const { jobId, type, params } = event.payload;
    const db = this.env.DB;
    const handler = JOB_HANDLERS[type];

    await step.do('mark running', async () => {
      await run(db, `UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'`, nowIso(), jobId);
      return null;
    });

    if (!handler) {
      await step.do('unknown type', async () => {
        await run(db, `UPDATE jobs SET status = 'error', error = ?, updated_at = ? WHERE id = ?`, `Unknown job type ${type}`, nowIso(), jobId);
        return null;
      });
      return null;
    }

    try {
      const result = await handler({
        env: this.env,
        jobId,
        params,
        step,
        progress: async (fraction, message) => {
          await run(
            db,
            `UPDATE jobs SET progress = ?, message = COALESCE(?, message), updated_at = ? WHERE id = ?`,
            Math.max(0, Math.min(1, fraction)),
            message ?? null,
            nowIso(),
            jobId,
          );
        },
      });
      await step.do('mark done', async () => {
        await run(
          db,
          `UPDATE jobs SET status = CASE WHEN status = 'cancelled' THEN status ELSE 'done' END,
                  progress = 1, result = ?, updated_at = ? WHERE id = ?`,
          result === undefined ? null : JSON.stringify(result),
          nowIso(),
          jobId,
        );
        return null;
      });
      return result ?? null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await step.do('mark failed', async () => {
        await run(db, `UPDATE jobs SET status = 'error', error = ?, updated_at = ? WHERE id = ?`, message, nowIso(), jobId);
        await logEvent(db, 'jobs', `${type} job failed: ${message}`, { level: 'error', data: { jobId } });
        return null;
      });
      throw err;
    }
  }
}
