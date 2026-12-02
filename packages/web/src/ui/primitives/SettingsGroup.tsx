/**
 * Spacious cardless 2-column editorial hairline SettingsGroup (§4.3):
 * Left column (220px): sentence-case group title + optional `?` help +
 * optional quiet subtitle/meta/status.
 * Right column (1fr, max 620px): crisp 1px hairline-divided rows directly on
 * --canvas (no <Surface> card, no drop shadow), plus optional footer/after.
 *
 * SettingsRow always wraps `[value, children]` together in one right-aligned
 * flex slot (`justify-content: flex-end; gap: 12px`) regardless of `help`, so
 * values never drift into the horizontal center of the row.
 */
import type { ReactNode } from 'react';
import { HelpToggle } from './HelpToggle';
import styles from './SettingsGroup.module.css';

export interface SettingsGroupProps {
  title: string;
  /** An anchor a link can land on (`/settings/modules#integrations`). */
  id?: string;
  /** Behind a `?` beside the title. */
  help?: ReactNode;
  /** Quiet subtitle or status line under the title, e.g. "2 factors" or "3 · 1.2 MB". */
  meta?: ReactNode;
  /** Beside/under the title, e.g. `<SaveStatus>` after an instant choice. */
  status?: ReactNode;
  /** The rows, separated by 1px hairlines. */
  children?: ReactNode;
  /** Content below the rows inside the right column (dirty-only Save bar, inline flows, tables). */
  after?: ReactNode;
  className?: string;
}

/** A ReactNode worth rendering; `0` is a value, not "nothing". */
function shown(node: ReactNode): boolean {
  return node != null && node !== false && node !== '';
}

export function SettingsGroup({ title, id, help, meta, status, children, after, className }: SettingsGroupProps) {
  const hasBody = shown(children) || shown(after);
  return (
    <section
      id={id}
      aria-label={title}
      data-setting-group={title}
      className={[styles.group, className].filter(Boolean).join(' ')}
    >
      <div className={styles.groupHead}>
        <div className={styles.groupTitleRow}>
          <h3 className={styles.groupTitle}>{title}</h3>
          {shown(help) && <HelpToggle label={title}>{help}</HelpToggle>}
        </div>
        {shown(meta) && <span className={styles.groupMeta}>{meta}</span>}
        {status}
      </div>
      {hasBody && (
        <div className={styles.groupBody}>
          {shown(children) && <div className={styles.list}>{children}</div>}
          {after}
        </div>
      )}
    </section>
  );
}

export interface SettingsRowProps {
  label: string;
  /** Behind a `?` beside the label. */
  help?: ReactNode;
  /** A read-only value on the right, before any control. */
  value?: ReactNode;
  /** The control. */
  children?: ReactNode;
  /** 'label' (default) wraps one control so clicking the label focuses it; 'div' when the control is a group (SegmentedControl). */
  as?: 'label' | 'div';
}

export function SettingsRow({ label, help, value, children, as = 'label' }: SettingsRowProps) {
  const Tag = as;
  const hasRight = shown(value) || shown(children);
  if (!help) {
    return (
      <Tag className={styles.row} data-setting-label={label}>
        <span className={styles.rowLabel}>{label}</span>
        {hasRight && <span className={styles.rowControl}>{value}{children}</span>}
      </Tag>
    );
  }
  // A button inside a <label> would take the label from the control, so with
  // help the row is a div: the label (display: contents) still wraps the text
  // and the control, and the `?` sits outside it, after the text.
  return (
    <div className={`${styles.row} ${styles.withHelp}`} data-setting-label={label}>
      <Tag className={styles.rowField}>
        <span className={styles.rowLabel}>{label}</span>
        {hasRight && <span className={styles.rowControl}>{value}{children}</span>}
      </Tag>
      <HelpToggle label={label}>{help}</HelpToggle>
    </div>
  );
}
