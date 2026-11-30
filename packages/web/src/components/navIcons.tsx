/**
 * Crisp 17px 1.6px-stroke monochrome icons for the primary sidebar and mobile drawer.
 */
import type { NavIconKey } from './navModel';

const ICON = {
  viewBox: '0 0 24 24',
  width: 17,
  height: 17,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  focusable: false,
};

export function NavIcon({ name, className }: { name: NavIconKey; className?: string }) {
  const props = className ? { ...ICON, className } : ICON;
  switch (name) {
    case 'home':
      return (
        <svg {...props}>
          <path d="M4.5 10.5 12 4.5l7.5 6v8.5a1 1 0 0 1-1 1H14.5v-5.5h-5V20H5.5a1 1 0 0 1-1-1z" />
        </svg>
      );
    case 'albums':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="8.25" />
          <circle cx="12" cy="12" r="2.5" />
        </svg>
      );
    case 'artists':
      return (
        <svg {...props}>
          <circle cx="12" cy="8.25" r="3.5" />
          <path d="M5.25 19.5c1.25-3.25 3.75-4.75 6.75-4.75s5.5 1.5 6.75 4.75" />
        </svg>
      );
    case 'collection':
      return (
        <svg {...props}>
          <path d="M3.75 7.25a1.5 1.5 0 0 1 1.5-1.5h4.1l1.9 2h7.5a1.5 1.5 0 0 1 1.5 1.5v8.5a1.5 1.5 0 0 1-1.5 1.5H5.25a1.5 1.5 0 0 1-1.5-1.5z" />
        </svg>
      );
    case 'playlists':
      return (
        <svg {...props}>
          <path d="M4.5 6.5h10.5M4.5 11.5h10.5M4.5 16.5h6" />
          <circle cx="16.5" cy="17" r="2.2" />
          <path d="M18.7 17V8.5l2.3-1" />
        </svg>
      );
    case 'liked':
      return (
        <svg {...props}>
          <path d="M12 19.8s-7.25-4.35-8.5-9.05C2.75 7.8 4.5 5.25 7.4 5.25c1.9 0 3.45 1.05 4.6 2.75 1.15-1.7 2.7-2.75 4.6-2.75 2.9 0 4.65 2.55 3.9 5.5-1.25 4.7-8.5 9.05-8.5 9.05Z" />
        </svg>
      );
    case 'books':
      return (
        <svg {...props}>
          <path d="M4.5 6.25A2.25 2.25 0 0 1 6.75 4H11a2 2 0 0 1 2 2v13.5a1.75 1.75 0 0 0-1.75-1.75H4.5z" />
          <path d="M19.5 6.25A2.25 2.25 0 0 0 17.25 4H13a2 2 0 0 0-2 2v13.5a1.75 1.75 0 0 1 1.75-1.75h6.75z" />
        </svg>
      );
    case 'work':
      return (
        <svg {...props}>
          <path d="M14.7 6.3a4 4 0 0 0-5.4 5.1L4.5 16.2v3.3h3.3l4.8-4.8a4 4 0 0 0 5.1-5.4l-2.4 2.4-2.3-.6-.6-2.3z" />
        </svg>
      );
    case 'plans':
      return (
        <svg {...props}>
          <path d="M4.5 12.25V5.25h7l7.75 7.75-7 7-7.75-7.75Z" />
          <circle cx="8.75" cy="9.25" r="0.9" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

/** Flat panel-left icon for collapsing/expanding the desktop sidebar rail. */
export function SidebarToggleIcon({ className }: { className?: string }) {
  const props = className ? { ...ICON, className } : ICON;
  return (
    <svg {...props}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M9.5 4.5v15" />
    </svg>
  );
}

/** Subtle up-down chevron for the bottom account footer row. */
export function ChevronsUpDownIcon({ className }: { className?: string }) {
  const props = className ? { ...ICON, width: 15, height: 15, className } : { ...ICON, width: 15, height: 15 };
  return (
    <svg {...props}>
      <path d="m8 9 4-4 4 4" />
      <path d="m8 15 4 4 4-4" />
    </svg>
  );
}
