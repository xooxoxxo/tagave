import { useCallback, useSyncExternalStore } from 'react';

const getServerSnapshot = () => false;

/** Whether a media query matches now, following changes (false where there is no matchMedia). */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const m = globalThis.matchMedia?.(query);
      m?.addEventListener?.('change', onChange);
      return () => m?.removeEventListener?.('change', onChange);
    },
    [query],
  );
  const getSnapshot = useCallback(
    () => globalThis.matchMedia?.(query).matches ?? false,
    [query],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/** The phone layout (the app's own breakpoint, Layout.module.css). */
export const PHONE_QUERY = '(max-width: 720px)';
