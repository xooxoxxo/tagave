/**
 * Reusable drilldown rail slot in Layout.tsx (shared by Settings in PR 3 and
 * Library Care in PR 5).
 *
 * When a full-screen drilldown workspace mounts on desktop (>=901px), it
 * replaces the main app sidebar with its dedicated rail inside Layout's
 * <aside>, keeping the docked AccountFooter and full-width PlayerBar intact
 * with zero double-sidebar. On <=900px the mobile hamburger drawer keeps the
 * main navigation while the drilldown renders its own responsive list/stack.
 */
import { createContext, useContext, useLayoutEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export type DrilldownKind = 'settings' | 'care';

export interface DrilldownReturn {
  pathname: string;
  search?: Record<string, unknown>;
}

export interface DrilldownRailContextValue {
  /** DOM target inside Layout's desktop sidebar rail, right above AccountFooter. */
  portalTarget: HTMLElement | null;
  /** True at desktop >=901px where the drilldown rail replaces the main sidebar. */
  isDesktop: boolean;
  /** Last non-drilldown route to return to when clicking "← Back to tagave". */
  returnTo: DrilldownReturn;
  /** Registers or clears the active drilldown rail on Layout. */
  setActive: (kind: DrilldownKind | null) => void;
}

export const DrilldownRailContext = createContext<DrilldownRailContextValue | null>(null);

/** True for any Settings (or legacy /you) path. */
export function isSettingsPath(pathname: string): boolean {
  return pathname === '/settings' || pathname.startsWith('/settings/') || pathname === '/you' || pathname.startsWith('/you/');
}

/** True for any Library Care (/work or /plans) path. */
export function isCarePath(pathname: string): boolean {
  return pathname === '/work' || pathname.startsWith('/work/') || pathname === '/plans' || pathname.startsWith('/plans/');
}

/** Reads the Layout drilldown rail context (null outside Layout, e.g. standalone stories). */
export function useDrilldownRailContext(): DrilldownRailContextValue | null {
  return useContext(DrilldownRailContext);
}

/**
 * Activates a drilldown rail on Layout while mounted and returns the slot info.
 * Returns null outside Layout (so Storybook stories can render inline frames).
 */
export function useDrilldownRail(kind: DrilldownKind): DrilldownRailContextValue | null {
  const ctx = useContext(DrilldownRailContext);
  const setActive = ctx?.setActive;
  useLayoutEffect(() => {
    if (!setActive) return;
    setActive(kind);
    return () => setActive(null);
  }, [kind, setActive]);
  return ctx;
}

/**
 * Portals a drilldown rail's content into Layout's desktop sidebar slot while
 * mounted. Renders nothing on <=900px (where Layout's drawer keeps main nav).
 */
export function DrilldownRailPortal({ kind, children }: { kind: DrilldownKind; children: ReactNode }) {
  const ctx = useDrilldownRail(kind);
  if (!ctx || !ctx.isDesktop || !ctx.portalTarget) return null;
  return createPortal(children, ctx.portalTarget);
}
