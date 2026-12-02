/**
 * Settings › Library sub-tabs (§4.1):
 * Organizes `/settings/library` into three lightweight top editorial sub-tabs
 * (`Folders` · `Naming` · `Drop pool & Deleting`) so owners never scroll
 * through 9 stacked groups on one endless page.
 *
 * Reads/syncs the optional `?tab=` query param so Settings search jumps land
 * directly on the right sub-tab (`folders` | `naming` | `drop-pool`).
 */
import { useId, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { nextTabIndex } from '../../ui/primitives/tabNavigation';
import styles from './SettingsLibraryPage.module.css';

export type LibraryTab = 'folders' | 'naming' | 'drop-pool';

export const LIBRARY_TABS: readonly { value: LibraryTab; label: string }[] = [
  { value: 'folders', label: 'Folders' },
  { value: 'naming', label: 'Naming' },
  { value: 'drop-pool', label: 'Drop pool & Deleting' },
];

export function parseLibraryTab(raw: unknown): LibraryTab {
  if (raw === 'naming' || raw === 'drop-pool' || raw === 'folders') return raw;
  return 'folders';
}

/** Which Library sub-tab owns a given Settings search index label. */
export function libraryTabForLabel(label: string): LibraryTab {
  const lower = label.toLowerCase();
  if (['naming', 'file', 'soundtrack', 'compilation', 'leave alone', 'examples'].includes(lower)) return 'naming';
  if (['drop pool', 'music folder', 'deleting'].includes(lower)) return 'drop-pool';
  return 'folders';
}

export interface LibraryTabsViewProps {
  /** Controlled active tab; omit to manage state locally starting from `defaultTab`. */
  tab?: LibraryTab;
  defaultTab?: LibraryTab;
  onTabChange?: (tab: LibraryTab) => void;
  folders: ReactNode;
  naming: ReactNode;
  dropPool: ReactNode;
}

/** Pure sub-tabbed Library view (stories, tests, and connected SettingsLibraryTabs). */
export function LibraryTabsView({
  tab: controlledTab,
  defaultTab = 'folders',
  onTabChange,
  folders,
  naming,
  dropPool,
}: LibraryTabsViewProps) {
  const [uncontrolledTab, setUncontrolledTab] = useState<LibraryTab>(defaultTab);
  const active = controlledTab ?? uncontrolledTab;
  const panelId = useId();
  const refs = useRef<Map<LibraryTab, HTMLButtonElement>>(new Map());

  const select = (next: LibraryTab) => {
    if (controlledTab === undefined) setUncontrolledTab(next);
    onTabChange?.(next);
  };

  return (
    <div className={styles.wrap}>
      <div className={styles.tabs} role="tablist" aria-label="Library sections">
        {LIBRARY_TABS.map((item, index) => {
          const isActive = item.value === active;
          return (
            <button
              key={item.value}
              ref={(el) => {
                if (el) refs.current.set(item.value, el);
                else refs.current.delete(item.value);
              }}
              type="button"
              role="tab"
              id={`${panelId}-tab-${item.value}`}
              aria-selected={isActive}
              aria-controls={panelId}
              tabIndex={isActive ? 0 : -1}
              data-active={isActive ? 'true' : undefined}
              className={`${styles.tab} ${isActive ? styles.tabActive : ''}`}
              onClick={() => select(item.value)}
              onKeyDown={(event) => {
                const nextIdx = nextTabIndex(event.key, index, LIBRARY_TABS.length);
                if (nextIdx === undefined) return;
                const target = LIBRARY_TABS[nextIdx];
                if (!target) return;
                event.preventDefault();
                select(target.value);
                refs.current.get(target.value)?.focus();
              }}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-${active}`}
        className={styles.panel}
      >
        {active === 'folders' && folders}
        {active === 'naming' && naming}
        {active === 'drop-pool' && dropPool}
      </div>
    </div>
  );
}

/** Router-connected Library sub-tabs: syncs `?tab=` query param cleanly. */
export function SettingsLibraryTabs({ folders, naming, dropPool }: Pick<LibraryTabsViewProps, 'folders' | 'naming' | 'dropPool'>) {
  const location = useLocation();
  const navigate = useNavigate();
  const search = (location.search ?? {}) as Record<string, unknown>;
  const active = parseLibraryTab(search['tab']);

  const onTabChange = (next: LibraryTab) => {
    void navigate({
      to: '/settings/$section',
      params: { section: 'library' },
      search: (next === 'folders' ? {} : { tab: next }) as never,
      replace: true,
    });
  };

  return (
    <LibraryTabsView
      tab={active}
      onTabChange={onTabChange}
      folders={folders}
      naming={naming}
      dropPool={dropPool}
    />
  );
}
