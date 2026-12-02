/**
 * Unified Settings search input (§4.2): 34px flat 8px-radius input in the
 * Settings rail (and mobile Settings index). Pressing "/" outside an editable
 * field focuses it; explicit "×" button clears when non-empty; Escape clears.
 */
import { useEffect, useRef } from 'react';
import { isOverlayOpen } from '../../lib/format/overlay';
import styles from './SettingsSearch.module.css';

export interface SettingsSearchProps {
  value: string;
  onChange: (value: string) => void;
  /** Press "/" outside editable fields to focus. Default true. */
  slashShortcut?: boolean;
  className?: string | undefined;
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

export function SettingsSearch({ value, onChange, slashShortcut = true, className }: SettingsSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!slashShortcut) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || isEditable(event.target) || isOverlayOpen()) return;
      event.preventDefault();
      inputRef.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [slashShortcut]);

  const clear = () => {
    onChange('');
    inputRef.current?.focus();
  };

  return (
    <div className={className ? `${styles.wrap} ${className}` : styles.wrap}>
      <input
        ref={inputRef}
        type="search"
        className={styles.input}
        aria-label="Search settings"
        placeholder="Search settings"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.preventDefault();
            onChange('');
          }
        }}
      />
      <svg className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="11" cy="11" r="6.5" />
        <path d="m16 16 4 4" />
      </svg>
      {value ? (
        <button type="button" className={styles.clear} aria-label="Clear search" onClick={clear}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      ) : (
        slashShortcut && <kbd className={styles.kbd} aria-hidden="true">/</kbd>
      )}
    </div>
  );
}
