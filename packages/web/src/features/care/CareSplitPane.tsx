/**
 * Reusable 2-pane Master-Detail Studio Workbench for Library Care (§5.2):
 * - Desktop (>=901px): ~40-42% left scrollable queue (pinned flat 6px filter
 *   chips + buttonless 2-line hairline rows) beside ~58-60% right generously
 *   padded studio detail pane (64px cover, metadata, Open album ↗, contextual
 *   body, unclipped bottom action bar).
 * - Keyboard triage: J / ArrowDown and K / ArrowUp step through rows (disabled
 *   when focus is inside an input, textarea, select, contenteditable, or open
 *   dialog). Enter focuses the detail pane's primary action when not on a
 *   button or link.
 * - Mobile & Tablet (<=900px): collapses cleanly into a List -> Detail push
 *   stack with a 56px "← Back" bar on the detail view.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { isOverlayOpen } from '../../lib/format/overlay';
import styles from './CareSplitPane.module.css';

export interface CareFilterOption {
  value: string;
  label: string;
  count?: number;
}

/** Pinned flat 6px-radius category filter chips (zero gradients). */
export function CareFilterBar({
  options,
  value,
  onChange,
  label = 'Filter',
}: {
  options: readonly CareFilterOption[];
  value: string;
  onChange: (value: string) => void;
  label?: string;
}) {
  return (
    <div className={styles.filterBar} role="group" aria-label={label}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            className={active ? styles.filterChipActive : styles.filterChip}
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
          >
            <span>{opt.label}</span>
            {opt.count !== undefined && opt.count > 0 && (
              <span className={styles.filterCount}>{opt.count.toLocaleString()}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Buttonless 2-line hairline queue row (min-height 58px, selected accent bar). */
export function CareQueueRow({
  selected,
  onSelect,
  primary,
  secondary,
  aside,
  leading,
  itemId,
}: {
  selected: boolean;
  onSelect: () => void;
  primary: ReactNode;
  secondary?: ReactNode;
  aside?: ReactNode;
  /** Optional leading control (e.g., bulk-selection checkbox). */
  leading?: ReactNode;
  itemId?: string;
}) {
  return (
    <div
      className={selected ? styles.queueRowSelected : styles.queueRow}
      data-care-row={itemId}
      data-selected={selected ? 'true' : undefined}
    >
      {leading && (
        <div className={styles.queueLeading} onClick={(e) => e.stopPropagation()}>
          {leading}
        </div>
      )}
      <button
        type="button"
        className={styles.queueRowButton}
        aria-current={selected ? 'true' : undefined}
        onClick={onSelect}
      >
        <span className={styles.queueLine1}>
          <span className={styles.queuePrimary}>{primary}</span>
          {aside && <span className={styles.queueAside}>{aside}</span>}
        </span>
        {secondary && <span className={styles.queueSecondary}>{secondary}</span>}
      </button>
    </div>
  );
}

/** Generously padded right studio detail pane with header, body, and unclipped bottom action bar. */
export function CareDetailPane({
  cover,
  title,
  subtitle,
  meta,
  headerAction,
  actions,
  children,
}: {
  cover?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  meta?: ReactNode;
  headerAction?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className={styles.detailPane}>
      <div className={styles.detailHeader}>
        {cover && <div className={styles.detailCover}>{cover}</div>}
        <div className={styles.detailHeadText}>
          <h2 className={styles.detailTitle}>{title}</h2>
          {subtitle && <p className={styles.detailSubtitle}>{subtitle}</p>}
          {meta && <p className={styles.detailMeta}>{meta}</p>}
        </div>
        {headerAction && <div className={styles.detailHeaderAction}>{headerAction}</div>}
      </div>
      <div className={styles.detailBody}>{children}</div>
      {actions && (
        <div className={styles.detailFooter} data-care-detail-actions="">
          {actions}
        </div>
      )}
    </div>
  );
}

type KeyLike = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'defaultPrevented' | 'target' | 'preventDefault'>;

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (typeof el.tagName === 'string' && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return true;
  if (typeof el.closest === 'function' && el.closest('input, textarea, select, [contenteditable="true"], dialog[open]')) return true;
  return false;
}

/**
 * Pure keyboard handler for CareSplitPane queue navigation (J/K/ArrowDown/ArrowUp).
 * Returns the newly selected id when navigation occurred, or null otherwise.
 */
export function handleCareListKey(
  e: KeyLike,
  ids: readonly string[],
  selectedId: string | null,
  dialogOpen = false,
): string | null {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || dialogOpen) return null;
  if (isEditableTarget(e.target)) return null;
  if (ids.length === 0) return null;
  const idx = selectedId ? ids.indexOf(selectedId) : -1;
  if (e.key === 'j' || e.key === 'J' || e.key === 'ArrowDown') {
    e.preventDefault();
    const nextIdx = idx < 0 ? 0 : Math.min(idx + 1, ids.length - 1);
    return ids[nextIdx] ?? null;
  }
  if (e.key === 'k' || e.key === 'K' || e.key === 'ArrowUp') {
    e.preventDefault();
    const nextIdx = idx <= 0 ? 0 : idx - 1;
    return ids[nextIdx] ?? null;
  }
  return null;
}

export interface CareSplitPaneProps<T> {
  items: readonly T[];
  getId: (item: T) => string;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Pinned top toolbar in the left queue pane (filter chips, search, bulk select). */
  toolbar?: ReactNode;
  /** Optional footer pinned at the bottom of the left queue pane (pagination). */
  footer?: ReactNode;
  /** Accessible label for the queue list. */
  listLabel?: string;
  /** Renders each queue row. */
  renderRow: (item: T, opts: { selected: boolean; open: () => void }) => ReactNode;
  /** Renders the active detail pane for the selected item. */
  renderDetail: (item: T) => ReactNode;
  /** Shown in the left pane when items is empty. */
  emptyList?: ReactNode;
  /** Shown in the right pane when no item is selected. */
  emptyDetail?: ReactNode;
  /** Enable J/K/ArrowDown/ArrowUp queue navigation (default true). */
  keyboard?: boolean;
  /** Label shown in the <=900px mobile detail back bar (default "Back"). */
  mobileBackLabel?: string;
  /** Controlled mobile detail-stack open state (useful for Storybook mobile stories). */
  initialMobileDetail?: boolean;
}

export function CareSplitPane<T>({
  items,
  getId,
  selectedId,
  onSelect,
  toolbar,
  footer,
  listLabel = 'Items',
  renderRow,
  renderDetail,
  emptyList,
  emptyDetail,
  keyboard = true,
  mobileBackLabel = 'Back',
  initialMobileDetail = false,
}: CareSplitPaneProps<T>) {
  const [mobileDetailOpen, setMobileDetailOpen] = useState(initialMobileDetail);
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);

  const ids = items.map(getId);
  const activeItem = (selectedId ? items.find((item) => getId(item) === selectedId) : undefined) ?? items[0] ?? null;
  const activeId = activeItem ? getId(activeItem) : null;

  // Close mobile detail stack if the active item disappears (e.g., list emptied after triage)
  useEffect(() => {
    if (!activeItem && mobileDetailOpen) setMobileDetailOpen(false);
  }, [activeItem, mobileDetailOpen]);

  useEffect(() => {
    if (!keyboard) return;
    const onKey = (e: KeyboardEvent) => {
      const overlayOpen = isOverlayOpen();
      const next = handleCareListKey(e, ids, activeId, overlayOpen);
      if (next !== null) {
        onSelect(next);
        const row = listRef.current?.querySelector<HTMLElement>(`[data-care-row="${CSS.escape(next)}"]`);
        row?.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (
        e.key === 'Enter'
        && !e.defaultPrevented
        && !e.metaKey
        && !e.ctrlKey
        && !e.altKey
        && !overlayOpen
        && !isEditableTarget(e.target)
        && !(e.target instanceof HTMLButtonElement)
        && !(e.target instanceof HTMLAnchorElement)
      ) {
        const primaryBtn = detailRef.current?.querySelector<HTMLButtonElement>('[data-care-detail-actions] button:not(:disabled)');
        primaryBtn?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keyboard, ids, activeId, onSelect]);

  return (
    <div
      className={styles.split}
      data-mobile-detail={mobileDetailOpen && activeItem ? 'open' : 'closed'}
    >
      <section className={styles.queuePane} aria-label={listLabel}>
        {toolbar && <div className={styles.queueToolbar}>{toolbar}</div>}
        <div ref={listRef} className={styles.queueScroll}>
          {items.length === 0 ? (
            <div className={styles.queueEmpty}>{emptyList ?? <p className={styles.muted}>Nothing here</p>}</div>
          ) : (
            <div className={styles.queueList}>
              {items.map((item) => {
                const id = getId(item);
                const selected = id === activeId;
                return (
                  <div key={id}>
                    {renderRow(item, {
                      selected,
                      open: () => {
                        onSelect(id);
                        setMobileDetailOpen(true);
                      },
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {footer && <div className={styles.queueFooter}>{footer}</div>}
      </section>

      <section ref={detailRef} className={styles.detailStage} aria-label="Details">
        {activeItem && (
          <div className={styles.mobileDetailBar} data-care-mobile-back="">
            <button
              type="button"
              className={styles.mobileBackBtn}
              onClick={() => setMobileDetailOpen(false)}
            >
              <svg className={styles.mobileBackIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m15 5-7 7 7 7" />
              </svg>
              <span>{mobileBackLabel}</span>
            </button>
          </div>
        )}
        {activeItem ? (
          renderDetail(activeItem)
        ) : (
          <div className={styles.detailEmpty}>
            {emptyDetail ?? <p className={styles.muted}>Select an item to inspect</p>}
          </div>
        )}
      </section>
    </div>
  );
}
