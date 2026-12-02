/**
 * Shared `libraries.settings` JSONB read/patch helpers used by both api and worker.
 */
import type postgres from 'postgres';

type Sql = postgres.Sql<any>;

export interface DropPoolSetting {
  enabled: boolean;
  scanRootId: string | null;
  dirPath: string | null;
}

/** Read `libraries.settings` as a plain object (never throws on null or stringified JSON). */
export async function readLibrarySettings(sql: Sql, libraryId: string): Promise<Record<string, unknown>> {
  const [r] = await sql<Array<{ settings: unknown }>>`select settings from libraries where id = ${libraryId}`;
  const s = typeof r?.settings === 'string' ? JSON.parse(r.settings) : r?.settings;
  return s && typeof s === 'object' ? (s as Record<string, unknown>) : {};
}

/** Atomically patch one top-level key of `libraries.settings`, preserving all other keys. */
export async function patchLibrarySetting(sql: Sql, libraryId: string, key: string, value: unknown): Promise<void> {
  await sql`
    update libraries
       set settings = (case when jsonb_typeof(settings) = 'object' then settings else '{}'::jsonb end)
                      || jsonb_build_object(${key}::text, ${JSON.stringify(value)}::text::jsonb)
     where id = ${libraryId}`;
}

/** Extract normalized drop-pool configuration from a `libraries.settings` object. */
export function readDropPool(settings: Record<string, unknown>): DropPoolSetting {
  const p = (settings['dropPool'] ?? {}) as Partial<DropPoolSetting>;
  return {
    enabled: p.enabled === true,
    scanRootId: typeof p.scanRootId === 'string' ? p.scanRootId : null,
    dirPath: typeof p.dirPath === 'string' && p.dirPath ? p.dirPath : null,
  };
}
