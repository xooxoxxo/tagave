/**
 * Current library selection - in v1 there is one music library per user
 */

import type { Library } from '@tagave/shared';
import { useMe } from '../auth/useAuth';
import { useLibraries } from './useLibrary';

/** The current library among those listed: the first music library. */
export function musicLibraryId(libraries: Library[] | undefined): string | undefined {
  return libraries?.find((l) => (l.app ?? 'music') === 'music')?.id || undefined;
}

/**
 * Get the current library ID: the first music library (one app per library;
 * a books library, the spike's, is never the current one). A library without
 * an app (an older server) is music.
 */
export function useCurrentLibrary() {
  const { data: user, isLoading: userLoading } = useMe();
  const { data: libraries, isLoading: librariesLoading } = useLibraries();

  return {
    libraryId: musicLibraryId(libraries),
    isLoading: userLoading || librariesLoading,
  };
}
