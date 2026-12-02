/**
 * The DJ module's Simple mode in React: each person's settings and the
 * bridge that tells the engine whether the module is on, who listens here
 * and what they chose. The settings are the person's own on the server
 * (GET/PUT /me/prefs { dj }, user_prefs 0087), so they follow them between
 * devices; this browser keeps a copy (player/djSettings.ts) for the engine
 * to read before the server answers.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { DJ_DEFAULTS, type DjSimpleSettings, type UserPrefsView } from '@tagave/shared';
import { api } from '../../lib/api/api';
import { djAvailableHere, getDjSettings, setDjModuleOn, setDjPerson, setDjSettings, subscribeDj } from './djSettings';
import { userPrefsKey } from '../../ui/themes/ThemeColours';
import { useModuleOn } from '../../lib/hooks/useFacets';
import { isCasting, useCastStore } from './cast';
import { usePlayerStore } from './engine';
import { useMe } from '../../lib/auth/useAuth';

const SAVE_MS = 300;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let saving = 0;
/** A change made here is still on its way to the server. */
const unsaved = () => saveTimer !== null || saving > 0;

/** Told how the latest change's save went (Your settings › DJ shows it). */
let settled: ((ok: boolean) => void) | null = null;

function save(client: QueryClient, onSaved?: (ok: boolean) => void) {
  settled = onSaved ?? null;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saving += 1;
    const dj = getDjSettings();
    const tell = settled;
    void api.put<UserPrefsView>('/me/prefs', { dj })
      .then((view) => {
        client.setQueryData<UserPrefsView>(userPrefsKey, (prev) => ({ theme: view?.theme ?? prev?.theme ?? null, dj: getDjSettings() }));
        // a newer change waits for its own save; only the latest one reports
        if (settled === tell && !saveTimer) tell?.(true);
      })
      .catch(() => { if (settled === tell && !saveTimer) tell?.(false); })
      .finally(() => { saving -= 1; });
  }, SAVE_MS);
}

export function useDjSettings(onSaved?: (ok: boolean) => void): [DjSimpleSettings, (patch: Partial<DjSimpleSettings>) => void] {
  const settings = useSyncExternalStore(subscribeDj, getDjSettings, () => DJ_DEFAULTS);
  const client = useQueryClient();
  const told = useRef(onSaved);
  useEffect(() => { told.current = onSaved; });
  const update = useCallback((patch: Partial<DjSimpleSettings>) => {
    setDjSettings(patch);
    save(client, (ok) => told.current?.(ok));
  }, [client]);
  return [settings, update];
}

/** Whether this device can mix at all (not an iOS home-screen app). */
export function useDjAvailableHere(): boolean {
  return djAvailableHere();
}

/** Mounted once with the player: the module's switch, the person and their Simple mode reach the engine. */
export function useDjBridge(): void {
  const on = useModuleOn('dj');
  const { data: me } = useMe();
  const id = me?.id ?? null;
  const prefs = useQuery({ queryKey: userPrefsKey, queryFn: () => api.get<UserPrefsView>('/me/prefs'), staleTime: 60_000, retry: false, enabled: !!id && on === true });
  useEffect(() => { setDjPerson(id); }, [id]);
  useEffect(() => { setDjModuleOn(on === true); }, [on]);
  // the server's copy wins (the person changed it on another device), unless a change made here is on its way
  const server = prefs.data;
  useEffect(() => {
    if (!server || unsaved()) return;
    setDjSettings(server.dj ?? DJ_DEFAULTS);
  }, [server]);
}

/** Whether the DJ view can run here now, or why not. */
export type DjViewAvailability = 'ok' | 'unknown' | 'off' | 'device' | 'casting' | 'elsewhere';

/** The rule, alone (tests). */
export function djViewAvailability(p: { moduleOn: boolean | null; availableHere: boolean; casting: boolean; remoteDeviceId: string | null }): DjViewAvailability {
  if (p.moduleOn === null) return 'unknown';
  if (!p.moduleOn) return 'off';
  if (!p.availableHere) return 'device';
  if (p.casting) return 'casting';
  if (p.remoteDeviceId) return 'elsewhere';
  return 'ok';
}

/**
 * The DJ view (Advanced mode) runs while the module is on, this device can
 * run the graph (not an iOS home-screen app), nothing is casting and no
 * other device of the person's plays.
 */
export function useDjViewAvailability(): DjViewAvailability {
  const moduleOn = useModuleOn('dj');
  const casting = useCastStore((c) => isCasting(c));
  const remoteDeviceId = usePlayerStore((s) => s.remoteDeviceId);
  return djViewAvailability({ moduleOn, availableHere: djAvailableHere(), casting, remoteDeviceId });
}

/** What the /dj route says when the view cannot run here. */
export function djUnavailableText(a: DjViewAvailability): string | null {
  switch (a) {
    case 'off': return 'Off';
    case 'device': case 'elsewhere': return 'Not on this device';
    case 'casting': return 'Casting';
    default: return null;
  }
}
