import { useCallback, useSyncExternalStore } from 'react';
import { DEFAULT_ALBUM_WIDGETS, parseAlbumWidgets, type AlbumWidgetLayout } from './albumWidgets';

export type SidebarMode = 'expanded' | 'rail';
/** The offline pocket index: 'auto' keeps it on an installed app or a touch screen (pocketEnabled). */
export type PocketIndexPref = 'auto' | 'on' | 'off';

/**
 * Display preferences from Your settings › Appearance: whether the desktop
 * sidebar is expanded (236px) or collapsed to the slim icon rail (60px),
 * whether the whisper-faint top-center floating search trigger is shown,
 * the generative artwork under short albums, and how the artist page is laid
 * out. Per-browser conveniences like the theme, kept in localStorage; every
 * access is guarded, and with storage blocked the defaults apply.
 */
export interface DisplayPrefs {
  /** Desktop sidebar width: 'expanded' (236px) or 'rail' (60px icon rail, toggled with ⌘\ / Ctrl+\). */
  sidebarMode: SidebarMode;
  /** Desktop floating top-center Search trigger; ⌘K / Ctrl+K always works even when off. */
  showSearchBar: boolean;
  /** The ripple artwork under albums of five tracks or fewer, where the pane has room. */
  shortAlbumArt: boolean;
  shortAlbumWaves: boolean;
  albumWidgets: AlbumWidgetLayout;
  /** Show Direction A two-column liner notes & credits beside the tracklist on desktop (default on). */
  showAlbumLinerNotes: boolean;
  /** The artist page: 'name' (the name first, notes in a column beside the albums) or 'albums' (laid out like an album page). */
  artistLayout: 'name' | 'albums';
  /**
   * The old Adaptive colours switch, from before themes: now only which
   * theme applies until the person picks one (on: Adaptive, off: Classic;
   * themes/themeChoice.ts). Settings no longer shows it.
   */
  adaptiveColour: boolean;
  /** Show the "From the vault" shelf on Home (default on). */
  homeVaultShelf: boolean;
  /** An equalizer of light rising from the player bar's top edge while music plays (BarGlow). */
  eqGlow: boolean;
  /** A copy of the library on this device for offline answers (lib/offline/pocketSync.ts). */
  pocketIndex: PocketIndexPref;
}

export const DISPLAY_STORAGE_KEY = 'tagave-display';
export const DEFAULT_DISPLAY_PREFS: DisplayPrefs = {
  sidebarMode: 'expanded',
  showSearchBar: true,
  shortAlbumArt: true,
  shortAlbumWaves: false,
  albumWidgets: DEFAULT_ALBUM_WIDGETS,
  showAlbumLinerNotes: true,
  artistLayout: 'name',
  adaptiveColour: true,
  homeVaultShelf: true,
  eqGlow: false,
  pocketIndex: 'auto',
};

/** Migrates legacy stored sidebar values (auto-hide -> rail, always -> expanded) safely. */
function parseSidebarMode(stored: Record<string, unknown>): SidebarMode {
  const mode = stored['sidebarMode'];
  if (mode === 'expanded' || mode === 'rail') return mode;
  if (mode === 'auto-hide') return 'rail';
  if (mode === 'always') return 'expanded';
  // Legacy boolean prefs: sidebarAutoHide: true (unless pinned) -> rail; false -> expanded.
  if (stored['sidebarAutoHide'] === true) {
    return stored['sidebarPinned'] === true ? 'expanded' : 'rail';
  }
  return 'expanded';
}

/** Reads what is stored, keeping only valid values; legacy/unknown fields migrate or fall back safely. */
export function parseDisplayPrefs(raw: string | null | undefined): DisplayPrefs {
  let stored: Record<string, unknown> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object') stored = parsed as Record<string, unknown>;
  } catch { /* corrupt: defaults */ }
  return {
    sidebarMode: parseSidebarMode(stored),
    showSearchBar: typeof stored['showSearchBar'] === 'boolean' ? stored['showSearchBar'] : true,
    shortAlbumArt: typeof stored['shortAlbumArt'] === 'boolean' ? stored['shortAlbumArt'] : true,
    shortAlbumWaves: stored['shortAlbumWaves'] === true,
    albumWidgets: parseAlbumWidgets(stored['albumWidgets']),
    showAlbumLinerNotes: typeof stored['showAlbumLinerNotes'] === 'boolean' ? stored['showAlbumLinerNotes'] : true,
    artistLayout: stored['artistLayout'] === 'albums' ? 'albums' : 'name',
    adaptiveColour: typeof stored['adaptiveColour'] === 'boolean' ? stored['adaptiveColour'] : true,
    homeVaultShelf: typeof stored['homeVaultShelf'] === 'boolean' ? stored['homeVaultShelf'] : true,
    eqGlow: stored['eqGlow'] === true,
    pocketIndex: stored['pocketIndex'] === 'on' || stored['pocketIndex'] === 'off' ? stored['pocketIndex'] : 'auto',
  };
}

function read(): DisplayPrefs {
  try {
    return parseDisplayPrefs(globalThis.localStorage?.getItem(DISPLAY_STORAGE_KEY));
  } catch {
    return DEFAULT_DISPLAY_PREFS;
  }
}

const listeners = new Set<() => void>();
let current: DisplayPrefs | undefined;

export function setDisplayPrefs(patch: Partial<DisplayPrefs>): void {
  const next = { ...snapshot(), ...patch };
  try {
    globalThis.localStorage?.setItem(DISPLAY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the choice still applies for this page view.
  }
  current = next;
  listeners.forEach((l) => l());
}

function snapshot(): DisplayPrefs {
  current ??= read();
  return current;
}

/** The current preferences, outside React (app-wide services such as the pocket sync). */
export const readDisplayPrefs = snapshot;

/** Calls listener on every change, this tab's or another's; returns the unsubscribe. */
export function subscribeDisplayPrefs(listener: () => void): () => void {
  return subscribe(listener);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // another tab changed a preference
  const onStorage = (e: StorageEvent) => {
    if (e.key !== DISPLAY_STORAGE_KEY) return;
    current = parseDisplayPrefs(e.newValue);
    listener();
  };
  globalThis.addEventListener?.('storage', onStorage);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener?.('storage', onStorage);
  };
}

/** The display preferences plus a setter that merges a change; subscribers re-render on change. */
export function useDisplayPrefs(): [DisplayPrefs, (patch: Partial<DisplayPrefs>) => void] {
  const prefs = useSyncExternalStore(subscribe, snapshot, () => DEFAULT_DISPLAY_PREFS);
  const set = useCallback((patch: Partial<DisplayPrefs>) => setDisplayPrefs(patch), []);
  return [prefs, set];
}
