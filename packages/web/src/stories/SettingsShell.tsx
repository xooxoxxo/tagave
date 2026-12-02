import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import type { SettingsBreadcrumb } from '../features/settings/SettingsPage';
import styles from '../features/settings/SettingsPage.module.css';

/**
 * Pure presentation frame for Storybook stories (reproduces the 240px Settings
 * rail + optional docked footer + spacious --canvas content area, and collapses
 * cleanly to the Settings index list or section view on phone widths).
 */
export interface SettingsShellProps {
  /** 'list' on phone /settings index; 'section' everywhere else. */
  view: 'list' | 'section';
  rail: ReactNode;
  phoneList?: ReactNode;
  footer?: ReactNode;
  heading?: string | null;
  breadcrumb?: SettingsBreadcrumb | null;
  children?: ReactNode;
}

export function SettingsShell({ view, rail, phoneList, footer, heading, breadcrumb, children }: SettingsShellProps) {
  if (view === 'list') {
    return (
      <div className={styles.listWrap} data-view="list">
        {phoneList ?? rail}
      </div>
    );
  }
  return (
    <div className={styles.storyShell}>
      <aside className={styles.storyRail}>
        {rail}
        {footer}
      </aside>
      <div className={styles.storyStage}>
        <div className={styles.canvas} data-view="section">
          {(breadcrumb || heading) && (
            <header className={styles.header}>
              {breadcrumb && (
                <nav className={styles.breadcrumb} aria-label="Breadcrumb">
                  <Link to={breadcrumb.parentTo as never} className={styles.breadcrumbLink}>{breadcrumb.parentLabel}</Link>
                  <span className={styles.breadcrumbSep} aria-hidden="true">/</span>
                  <span className={styles.breadcrumbCurrent}>{breadcrumb.currentLabel}</span>
                </nav>
              )}
              {heading && <h1 className={styles.title}>{heading}</h1>}
            </header>
          )}
          <div className={styles.body}>{children}</div>
        </div>
      </div>
    </div>
  );
}
