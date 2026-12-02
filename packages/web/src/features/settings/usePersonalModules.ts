/**
 * Which modules with a part of the person's are on for them (Your settings'
 * module sections): from GET /facets and the player's `installed`, each
 * null while it loads.
 */
import { personalModules, type PersonalModules } from './personalSections';
import { useFacets } from '../../lib/hooks/useFacets';
import { useCapabilities } from '../player/usePlayer';

export function usePersonalModules(): PersonalModules {
  const facets = useFacets();
  const caps = useCapabilities();
  const enabled = facets.data ? Object.fromEntries(facets.data.modules.filter((m) => !m.builtIn).map((m) => [m.id, m.enabled])) : null;
  return personalModules({ enabled, playerInstalled: caps.data ? !!caps.data.player?.installed : null });
}
