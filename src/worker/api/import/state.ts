/** Bookkeeping for the Docker PodKit import, kept in settings rows the import owns. */
import { getSetting, setSetting } from '../../lib/settings';

export const STATE_KEY = 'import_state';
export const LOCK_KEY = 'import_locked';
/** { watermark: <highest DuckDB download id imported> }, updated inside each download batch. */
export const DOWNLOADS_WATERMARK_KEY = 'import_downloads';

export interface ImportState {
  source?: { title?: string; guid?: string | null; base_url?: string; app_version?: string; schema_version?: number; timezone?: string };
  started_at?: string;
  runs?: number;
  last_bundle?: { kind?: string; created_at?: string; since?: string | null };
  user_map?: Record<string, number>;
  paused?: { path: string[]; value: unknown }[];
  restored?: { path: string[]; value: unknown }[];
  dropped_settings?: Record<string, unknown>;
  sealed_secrets?: string[];
  settings_imported_at?: string;
  podcast_imported_at?: string;
  theme_from_import?: boolean;
  legacy_website_theme?: string;
  finished_at?: string;
}

export function getImportState(db: D1Database): Promise<ImportState> {
  return getSetting<ImportState>(db, STATE_KEY, {});
}

export async function patchImportState(db: D1Database, patch: Partial<ImportState>): Promise<ImportState> {
  const next = { ...(await getImportState(db)), ...patch };
  await setSetting(db, STATE_KEY, next);
  return next;
}

export async function isLocked(db: D1Database): Promise<boolean> {
  const v = await getSetting<unknown>(db, LOCK_KEY, null);
  return !!v && v !== false;
}
