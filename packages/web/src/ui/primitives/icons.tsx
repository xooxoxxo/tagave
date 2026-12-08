/** Small line icons, drawn in currentColor so they take the button's ink. */

/** A curved arrow turning back: undo / revert. */
export function UndoIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </svg>
  );
}

/* The player's keys (PlayerBar, the album page). Filled glyphs for the
   transport, line glyphs for close and volume, all in currentColor. */

/** A triangle pointing right: play. */
export function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M8 5.6v12.8c0 .8.9 1.3 1.6.9l10-6.4a1 1 0 0 0 0-1.8l-10-6.4C8.9 4.3 8 4.8 8 5.6z" />
    </svg>
  );
}

/** Two bars: pause. */
export function PauseIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <rect x="6.5" y="5" width="3.6" height="14" rx="1.2" />
      <rect x="13.9" y="5" width="3.6" height="14" rx="1.2" />
    </svg>
  );
}

/** Two crossing arrows: shuffle (the album in a random order). */
export function ShuffleIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 7h3.2c1.6 0 3.1.8 4 2.1l1.6 2.3 1.6 2.3c.9 1.3 2.4 2.1 4 2.1H20" />
      <path d="M4 17h3.2c1.6 0 3.1-.8 4-2.1M14.4 9.1c.9-1.3 2.4-2.1 4-2.1H20" />
      <path d="M17.5 4.5 20 7l-2.5 2.5M17.5 14.5 20 17l-2.5 2.5" />
    </svg>
  );
}

/** A bar and a triangle pointing left: previous track. */
export function PreviousIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <rect x="5" y="5.5" width="2.4" height="13" rx="1" />
      <path d="M18.5 6.6v10.8c0 .8-.9 1.3-1.6.8l-8.2-5.4a1 1 0 0 1 0-1.6l8.2-5.4c.7-.5 1.6 0 1.6.8z" />
    </svg>
  );
}

/** A triangle pointing right and a bar: next track. */
export function NextIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <rect x="16.6" y="5.5" width="2.4" height="13" rx="1" />
      <path d="M5.5 6.6v10.8c0 .8.9 1.3 1.6.8l8.2-5.4a1 1 0 0 0 0-1.6L7.1 5.8c-.7-.5-1.6 0-1.6.8z" />
    </svg>
  );
}

/** A thin cross: close. */
export function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true" focusable="false">
      <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
    </svg>
  );
}

/** A barcode in a viewfinder's corners: scan a barcode. */
export function ScanIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
      <path d="M8 8.5v7M11 8.5v7M13.5 8.5v7M16 8.5v7" />
    </svg>
  );
}

/** A speaker with one wave: volume. */
export function VolumeIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z" />
      <path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11" />
    </svg>
  );
}

/** Three lines, the last one short with a dot: the play queue. */
export function QueueIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true" focusable="false">
      <path d="M4 6.5h16M4 12h16M4 17.5h9" />
      <circle cx="18" cy="17.5" r="2" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** A chevron pointing up: move earlier. */
export function ChevronUpIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M6.5 14.5 12 9l5.5 5.5" />
    </svg>
  );
}

/* The album page's icon buttons and its ⋮ drawer (2026-10-16 evening). */

/** Three dots stacked: more actions (⋮). */
export function KebabIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <circle cx="12" cy="5.5" r="1.9" /><circle cx="12" cy="12" r="1.9" /><circle cx="12" cy="18.5" r="1.9" />
    </svg>
  );
}

/** A chevron pointing left: back. */
export function BackIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M15 5.5 8.5 12l6.5 6.5" />
    </svg>
  );
}

/** A letter i in a ring: information about the thing. */
export function InfoIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5.5" />
      <circle cx="12" cy="7.8" r="1.1" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** A head and shoulders: a person (the artist). */
export function PersonIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="8.5" r="3.6" />
      <path d="M4.8 19.5c1.2-3.3 3.9-5 7.2-5s6 1.7 7.2 5" />
    </svg>
  );
}

/** A record with its label: a physical copy. */
export function DiscIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="2.4" />
    </svg>
  );
}

/** A wrench: Maintenance and its tools. */
export function WrenchIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {/* moved up and right by its own offset: the drawn wrench sat 1 unit low-left of the box's centre */}
      <path transform="translate(0.95 -0.95)" d="M14.7 6.3a4 4 0 0 0-5.4 5.1L4 16.7V20h3.3l5.3-5.3a4 4 0 0 0 5.1-5.4l-2.5 2.5-2.4-.6-.6-2.4Z" />
    </svg>
  );
}

/** A chevron pointing down: move later. */
export function ChevronDownIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M6.5 9.5 12 15l5.5-5.5" />
    </svg>
  );
}

/* The queue and playlists (2026-10-27). */

const LINE = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true, focusable: false };

/** Lines with an arrow into the top: play next. */
export function PlayNextIcon() {
  return <svg {...LINE}><path d="M4 6h9M4 11h9M4 16h6" /><path d="M17 10v9M14 16l3 3 3-3" /></svg>;
}

/** Lines with a plus at the end: add to queue. */
export function AddQueueIcon() {
  return <svg {...LINE}><path d="M4 6h14M4 11h14M4 16h8" /><path d="M17.5 13.5v6M14.5 16.5h6" /></svg>;
}

/** Lines and a note: a playlist. */
export function PlaylistIcon() {
  return <svg {...LINE}><path d="M4 6h11M4 11h11M4 16h6" /><circle cx="16.5" cy="17" r="2.2" /><path d="M18.7 17V8.5l2.3-1" /></svg>;
}

/** Two heads and shoulders: people together (a collaborative playlist, its collaborators). */
export function PeopleIcon() {
  return <svg {...LINE}><circle cx="9" cy="8.5" r="3.2" /><path d="M3.2 19c1-3 3.2-4.6 5.8-4.6s4.8 1.6 5.8 4.6" /><path d="M15.2 5.6a3.2 3.2 0 0 1 0 5.8M17.4 14.6c1.6.6 2.8 2 3.4 4.4" /></svg>;
}

/** A heart: like (outline) and liked (filled, filled true). */
export function HeartIcon({ filled = false }: { filled?: boolean }) {
  return <svg {...LINE} fill={filled ? 'currentColor' : 'none'}><path d="M12 20.2s-7.6-4.6-8.9-9.5C2.3 7.6 4.2 4.8 7.2 4.8c2 0 3.6 1.1 4.8 2.9 1.2-1.8 2.8-2.9 4.8-2.9 3 0 4.9 2.8 4.1 5.9-1.3 4.9-8.9 9.5-8.9 9.5Z" /></svg>;
}

/** A plus: new. */
export function PlusIcon() {
  return <svg {...LINE}><path d="M12 5v14M5 12h14" /></svg>;
}

/** Six dots: drag to reorder. */
export function GripIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <circle cx="9" cy="7" r="1.4" /><circle cx="15" cy="7" r="1.4" /><circle cx="9" cy="12" r="1.4" /><circle cx="15" cy="12" r="1.4" /><circle cx="9" cy="17" r="1.4" /><circle cx="15" cy="17" r="1.4" />
    </svg>
  );
}

/** An arrow out of a tray: export. */
export function ExportIcon() {
  return <svg {...LINE}><path d="M12 15V4M8 8l4-4 4 4" /><path d="M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" /></svg>;
}

/** An arrow into a tray: import. */
export function ImportIcon() {
  return <svg {...LINE}><path d="M12 4v11M8 11l4 4 4-4" /><path d="M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" /></svg>;
}

/** A drive: the album is on disk, in the library. */
export function OnDiskIcon() {
  return <svg {...LINE}><path d="M4 14 6.5 5.5h11L20 14" /><rect x="4" y="14" width="16" height="5.5" rx="1.5" /><path d="M16.5 16.75h.01" strokeWidth="2.4" /></svg>;
}

/** A pencil: rename. */
export function RenameIcon() {
  return <svg {...LINE}><path d="M4 20h4L19 9l-4-4L4 16z" /></svg>;
}

/** A bin: delete. */
export function TrashIcon() {
  return <svg {...LINE}><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12" /></svg>;
}

/** A luggage tag: write tags to the files. */
export function TagIcon() {
  return <svg {...LINE}><path d="M4 12.5V5h7.5l8 8-7.5 7.5-8-8Z" /><path d="M8.5 8.5h.01" /></svg>;
}

/** A chevron pointing right: a submenu. */
export function ChevronRightIcon() {
  return <svg {...LINE}><path d="M9.5 6 15.5 12l-6 6" /></svg>;
}

/** Lines with a tick: save as a playlist. */
export function SaveListIcon() {
  return <svg {...LINE}><path d="M4 6h11M4 11h11M4 16h7" /><path d="M14 16.5l2.5 2.5L21 14.5" /></svg>;
}

/** Headphones: listen elsewhere (a streaming platform). */
export function ListenIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4.5 15.5v-3a7.5 7.5 0 0 1 15 0v3" />
      <rect x="3.5" y="14" width="4" height="6" rx="1.6" />
      <rect x="16.5" y="14" width="4" height="6" rx="1.6" />
    </svg>
  );
}

/* The list pages' toolbar: sort, filter, grid and list (2026-11-03). */

/** Two arrows, up and down: sort. */
export function SortIcon() {
  return <svg {...LINE}><path d="M8 19V5M4.5 8.5 8 5l3.5 3.5" /><path d="M16 5v14M12.5 15.5 16 19l3.5-3.5" /></svg>;
}

/** A funnel: filter. */
export function FilterIcon() {
  return <svg {...LINE}><path d="M4 5.5h16l-6.2 7.3v5.4l-3.6 1.8v-7.2z" /></svg>;
}

/** Four squares: the grid view. */
export function GridIcon() {
  return <svg {...LINE}><rect x="4" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" /></svg>;
}

/** Rows, a square leading each: the list view. */
export function ListIcon() {
  return <svg {...LINE}><rect x="4" y="4.5" width="4" height="4" rx="1" /><rect x="4" y="10" width="4" height="4" rx="1" /><rect x="4" y="15.5" width="4" height="4" rx="1" /><path d="M11 6.5h9M11 12h9M11 17.5h9" /></svg>;
}

/* Casting (2026-11-04). */

/** A screen with waves from its corner: cast to a device. */
export function CastIcon() {
  return <svg {...LINE}><path d="M3.5 8.5v-2a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H13.5" /><path d="M3.5 12a7.5 7.5 0 0 1 7.5 7.5M3.5 15.5a4 4 0 0 1 4 4" /><path d="M3.75 19.25h.01" strokeWidth="2.6" /></svg>;
}

/** A screen over a triangle: AirPlay. */
export function AirPlayIcon() {
  return <svg {...LINE}><path d="M7 17H5.5a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2V15a2 2 0 0 1-2 2H17" /><path d="M12 14.5l4.5 5h-9z" /></svg>;
}

/* Play in one place (2026-11-04). */

/** A speaker beside a phone: where the music plays. */
export function DevicesIcon() {
  return <svg {...LINE}><rect x="3.5" y="3.5" width="10" height="17" rx="2" /><circle cx="8.5" cy="14" r="2.6" /><path d="M8.5 7.5h.01" strokeWidth="2.4" /><rect x="16" y="8.5" width="4.5" height="12" rx="1.4" /><path d="M18.25 18h.01" strokeWidth="2.2" /></svg>;
}

/** A prompt (>_) in a rounded screen: a terminal (the tagave CLI). */
export function TerminalIcon() {
  return <svg {...LINE}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M7.5 9.5l3 2.5-3 2.5" /><path d="M12.5 15h4" /></svg>;
}

/* The DJ view (2026-11-05). */

/** Two channel faders over a crossfader: the DJ view. */
export function DjIcon() {
  return <svg {...LINE}><path d="M7 3.5v10M17 3.5v10M4 19.5h16" /><rect x="5" y="6.5" width="4" height="3" rx="1" /><rect x="15" y="9" width="4" height="3" rx="1" /><rect x="10" y="17.5" width="4" height="4" rx="1" /></svg>;
}

/** A bar and a triangle pointing right: back to the cue point. */
export function CueIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <rect x="5" y="5.5" width="2.6" height="13" rx="1" />
      <path d="M10.5 6.6v10.8c0 .8.9 1.3 1.6.8l8.2-5.4a1 1 0 0 0 0-1.6l-8.2-5.4c-.7-.5-1.6 0-1.6.8z" />
    </svg>
  );
}
