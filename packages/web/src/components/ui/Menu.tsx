import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IconButton, type ButtonSize } from './Button';
import styles from './Menu.module.css';

export interface MenuItem {
  key: string;
  label: ReactNode;
  /** one quiet line under the label */
  hint?: ReactNode;
  onSelect?: () => void;
  /** an external link instead of an action (opens in a new tab) */
  href?: string;
  disabled?: boolean;
  tone?: 'danger' | 'quiet-danger';
  /** a hairline above this item, starting a new group */
  separated?: boolean;
  /** one of a set of choices (a sort): the chosen one carries a tick */
  checked?: boolean;
}

export interface MenuProps {
  /** the trigger's accessible name, e.g. "More for this album" */
  label: string;
  items: MenuItem[];
  /** a short heading inside the menu */
  heading?: ReactNode;
  /** trigger icon; three dots by default */
  icon?: ReactNode;
  /** the trigger's size: md (48px) by default, sm (36px; 44px on touch) beside a small button */
  size?: ButtonSize;
  className?: string;
  /** extra class on the portalled menu surface (e.g. account popover width) */
  menuClassName?: string;
  /**
   * A plain trigger styled by the caller instead of the clear bubble (the
   * album page's transport strip draws ⋯ as one of its keys).
   */
  triggerClassName?: string;
  /** extra props for that plain trigger (pointer handlers for a press feel) */
  triggerProps?: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'onKeyDown' | 'className' | 'type'>;
  /** where the list lines up with a wide trigger: its right edge (the default) or its middle */
  align?: 'end' | 'centre';
  /** 'bottom' opens under/above the trigger; 'right-end' opens to the right of the sidebar, bottom-aligned above the player bar */
  placement?: 'bottom' | 'right-end';
}

export function MoreIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

/**
 * The "⋯" menu: a trigger that opens a list of actions. Arrow keys, Home and
 * End move between items, Enter picks, Escape or a click outside closes and
 * focus returns to the trigger. The list is placed in the viewport (fixed),
 * flipping above the trigger when there is no room below (or anchored to the
 * right of the sidebar when `placement="right-end"`), and closes when the
 * page scrolls under it. It renders into <body>, so no stacking context on
 * the page can cover it.
 */
export function Menu({ label, items, heading, icon, size, className, menuClassName, triggerClassName, triggerProps, align = 'end', placement = 'bottom' }: MenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  // phones: a sheet from the bottom edge, like a music app's track menu
  const [sheet, setSheet] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();

  const close = useCallback((refocus = true) => {
    setOpen(false);
    setPos(null);
    if (refocus) trigger.current?.focus();
  }, []);

  const place = useCallback(() => {
    if (placement !== 'right-end' && globalThis.matchMedia?.('(max-width: 640px)').matches) {
      setSheet(true);
      setPos({ top: 0, left: 0 });
      return;
    }
    setSheet(false);
    const t = trigger.current?.getBoundingClientRect();
    const m = list.current;
    if (!t || !m) return;
    const w = m.offsetWidth;
    const h = m.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (placement === 'right-end') {
      const aside = trigger.current?.closest('aside');
      const railRight = aside ? aside.getBoundingClientRect().right : t.right;
      const barH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--player-bar-h')) || 0;
      const left = Math.min(Math.max(8, railRight + 8), vw - w - 8);
      const bottomLimit = barH > 0 ? vh - barH - 12 : vh - 12;
      const top = Math.max(8, Math.min(bottomLimit, t.bottom) - h);
      setPos({ top, left });
      return;
    }
    const left = Math.min(Math.max(8, align === 'centre' ? t.left + t.width / 2 - w / 2 : t.right - w), vw - w - 8);
    const below = t.bottom + 6;
    const top = below + h > vh - 8 && t.top - 6 - h > 8 ? t.top - 6 - h : below;
    setPos({ top, left });
  }, [align, placement]);

  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);
  // focus moves in once the list is placed: until then it is hidden and refuses focus
  const placed = pos !== null;
  useLayoutEffect(() => {
    if (!open || !placed) return;
    // a set of choices opens on the chosen one
    const first = list.current?.querySelector<HTMLElement>('[aria-checked="true"]:not([aria-disabled="true"])')
      ?? list.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])');
    first?.focus({ preventScroll: true });
  }, [open, placed]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (list.current?.contains(t) || trigger.current?.contains(t)) return;
      close(false);
    };
    const onScroll = (e: Event) => {
      if (list.current?.contains(e.target as Node)) return;
      close(false);
    };
    const onResize = () => close(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, close]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const els = [...(list.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])') ?? [])];
    const i = els.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => { e.preventDefault(); els[(n + els.length) % els.length]?.focus(); };
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(els.length - 1);
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
    // Tab: focus goes back to the trigger first, so the browser's own Tab
    // continues from there (the menu is portalled to the end of <body>).
    else if (e.key === 'Tab') close(true);
  };

  const pick = (item: MenuItem) => {
    if (item.disabled) return;
    close();
    item.onSelect?.();
  };

  const toggleOpen = () => (open ? close() : setOpen(true));
  const openByArrow = (e: React.KeyboardEvent) => {
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setOpen(true); }
  };

  return (
    <span className={[styles.anchor, className].filter(Boolean).join(' ')}>
      {triggerClassName ? (
        <button
          {...triggerProps}
          ref={trigger}
          type="button"
          className={triggerClassName}
          aria-label={label}
          title={label}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={toggleOpen}
          onKeyDown={openByArrow}
        >
          {icon ?? <MoreIcon />}
        </button>
      ) : (
        <IconButton
          ref={trigger}
          label={label}
          {...(size ? { size } : {})}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={toggleOpen}
          onKeyDown={openByArrow}
        >
          {icon ?? <MoreIcon />}
        </IconButton>
      )}
      {open && typeof document !== 'undefined' && createPortal(
        <>
        {sheet && <div className={styles.scrim} aria-hidden="true" />}
        <div
          ref={list}
          id={id}
          role="menu"
          aria-label={label}
          className={[styles.menu, sheet ? styles.sheet : '', menuClassName ?? ''].filter(Boolean).join(' ')}
          style={sheet ? undefined : pos ? { top: pos.top, left: pos.left } : { visibility: 'hidden', top: 0, left: 0 }}
          onKeyDown={onKeyDown}
        >
          {heading && <div className={styles.heading} role="presentation">{heading}</div>}
          {items.map((item) => {
            const cls = [
              styles.item,
              item.tone === 'danger' ? styles.danger : '',
              item.tone === 'quiet-danger' ? styles.quietDanger : '',
              item.separated ? styles.separated : '',
              item.checked !== undefined ? styles.choice : '',
            ].filter(Boolean).join(' ');
            const body = (
              <>
                <span className={styles.itemLabel}>{item.label}</span>
                {item.hint && <span className={styles.itemHint}>{item.hint}</span>}
                {item.checked && <svg className={styles.tick} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>}
              </>
            );
            return item.href ? (
              <a key={item.key} role="menuitem" tabIndex={-1} className={cls} href={item.href} target="_blank" rel="noopener noreferrer" onClick={() => close()}>
                {body}
              </a>
            ) : (
              <button
                key={item.key}
                type="button"
                role={item.checked !== undefined ? 'menuitemradio' : 'menuitem'}
                aria-checked={item.checked}
                tabIndex={-1}
                className={cls}
                aria-disabled={item.disabled || undefined}
                onClick={() => pick(item)}
              >
                {body}
              </button>
            );
          })}
        </div>
        </>,
        document.body,
      )}
    </span>
  );
}
