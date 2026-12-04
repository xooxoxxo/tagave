/**
 * A change made here to what the pocket index holds (a copy added or edited,
 * a wantlist entry taken or removed): pocketChanged() lets the pocket sync
 * (pocketSync.ts) run at once, without its 15 minutes, when online. Its own
 * module so the hooks that write call it without importing the sync.
 */
const listeners = new Set<() => void>();

export function pocketChanged(): void {
  listeners.forEach((l) => l());
}

/** The sync listens here; returns the stop. */
export function onPocketChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
