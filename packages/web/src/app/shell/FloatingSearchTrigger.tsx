/**
 * Optional whisper-faint top-center floating Search trigger on desktop views
 * (Browse, Detail, Care). Never enclosed in a horizontal top bar; hidden when
 * `showSearchBar === false`, on Settings / Your settings routes so it never
 * clashes with Settings search, and in the setup, where it covers the title.
 */
import { forwardRef } from 'react';
import { isMacPlatform } from './navModel';
import styles from './FloatingSearchTrigger.module.css';

/** True when the floating top-center Search pill should render for this route and pref. */
export function shouldShowFloatingSearch(pathname: string, showSearchBar: boolean): boolean {
  if (!showSearchBar) return false;
  if (pathname === '/settings' || pathname.startsWith('/settings/')) return false;
  if (pathname === '/onboarding' || pathname.startsWith('/onboarding/')) return false;
  if (pathname === '/you' || pathname.startsWith('/you/')) return false;
  return true;
}

export interface FloatingSearchTriggerProps {
  onOpen: () => void;
  /** True while SearchModal is open so the pill smoothly displaces out of the way. */
  open?: boolean;
  /** Forces the hover glow state (for Storybook reference stories). */
  hovered?: boolean;
}

export const FloatingSearchTrigger = forwardRef<HTMLButtonElement, FloatingSearchTriggerProps>(
  function FloatingSearchTrigger({ onOpen, open = false, hovered = false }, ref) {
    const shortcut = isMacPlatform() ? '⌘K' : 'Ctrl K';
    return (
      <div className={styles.wrap} data-open={open ? '' : undefined} data-floating-search="">
        <button
          ref={ref}
          type="button"
          className={styles.pill}
          data-hovered={hovered ? '' : undefined}
          onClick={onOpen}
          aria-haspopup="dialog"
          aria-label="Search your library"
          tabIndex={open ? -1 : undefined}
        >
          <svg className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <span className={styles.label}>Search</span>
          <kbd className={styles.kbd}>{shortcut}</kbd>
        </button>
      </div>
    );
  },
);
