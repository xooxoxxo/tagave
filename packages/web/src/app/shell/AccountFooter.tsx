/**
 * Bottom account footer docked above the PlayerBar in the desktop sidebar
 * (expanded 236px row or 60px collapsed icon rail) and rendered inline at
 * the foot of the <=900px slide-over drawer (no nested mobile sheet).
 */
import type { Role } from '@tagave/shared';
import { Menu, type MenuItem } from '../../ui/primitives/Menu';
import { accountInitial } from './accountInitial';
import { identityMenu, roleLabel, type IdentityDot } from './navModel';
import { ChevronsUpDownIcon } from './navIcons';
import styles from './AccountFooter.module.css';

export interface AccountDiskNotice {
  tone: 'warning' | 'danger';
  text: string;
}

export interface AccountFooterProps {
  name: string;
  email: string;
  role: Role | null;
  /** the owner's status dot (identityDot), or null for none */
  dot: IdentityDot | null;
  /** compact disk warning/danger row inside the account menu, linking to /settings/status */
  diskNotice?: AccountDiskNotice | null;
  /** true when a newer app version is available (keeps accent dot on Settings if disk overrides avatar dot) */
  updateAvailable?: boolean;
  /** true when the desktop sidebar is collapsed to the 60px icon rail */
  collapsed?: boolean;
  onNavigate: (to: string) => void;
  onSignOut: () => void;
  signingOut?: boolean;
  /** signing out failed */
  signOutFailed?: boolean;
}

export function AccountFooter({
  name,
  email,
  role,
  dot,
  diskNotice = null,
  updateAvailable,
  collapsed = false,
  onNavigate,
  onSignOut,
  signingOut = false,
  signOutFailed = false,
}: AccountFooterProps) {
  const shown = name.trim() || email;
  const initial = accountInitial(name, email);
  const subtitle = roleLabel(role);
  const menuItems = identityMenu();
  const showSettingsDot = updateAvailable ?? (dot?.tone === 'info');

  const diskStatusItem: MenuItem | null = diskNotice
    ? {
        key: 'disk-status',
        label: (
          <span
            className={[
              styles.statusRow,
              diskNotice.tone === 'danger' ? styles.statusRowDanger : undefined,
            ].filter(Boolean).join(' ')}
          >
            <span
              className={[
                styles.statusDot,
                diskNotice.tone === 'danger' ? styles.dotDanger : styles.dotWarning,
              ].join(' ')}
              aria-hidden="true"
            />
            <span className={styles.statusText}>{diskNotice.text}</span>
          </span>
        ),
        onSelect: () => onNavigate('/settings/status'),
      }
    : null;

  const items: MenuItem[] = [
    ...(diskStatusItem ? [diskStatusItem] : []),
    ...menuItems.map((item): MenuItem => {
      if (item.key === 'signout') {
        return {
          key: item.key,
          label: signingOut ? 'Signing out' : item.label,
          disabled: signingOut,
          separated: true,
          tone: 'quiet-danger',
          onSelect: onSignOut,
        };
      }
      if (item.key === 'settings' && showSettingsDot) {
        return {
          key: item.key,
          label: (
            <>
              <span>{item.label}</span>
              <span className={styles.menuDot} aria-hidden="true" />
            </>
          ),
          onSelect: () => item.to && onNavigate(item.to),
        };
      }
      return {
        key: item.key,
        label: item.label,
        onSelect: () => item.to && onNavigate(item.to),
      };
    }),
  ];

  const dotToneClass = dot?.tone === 'danger'
    ? styles.dotDanger
    : dot?.tone === 'warning'
      ? styles.dotWarning
      : undefined;

  const avatar = (
    <span className={styles.avatar} aria-hidden="true">
      {initial}
      {dot && <span className={[styles.dot, dotToneClass].filter(Boolean).join(' ')} />}
    </span>
  );

  return (
    <div className={styles.root} data-collapsed={collapsed ? '' : undefined}>
      {/* Desktop (>=901px): compact trigger opening a 232px popover to the right of the footer */}
      <div className={styles.desktopOnly}>
        <Menu
          label={`Account: ${shown}${dot ? `, ${dot.label}` : ''}`}
          className={styles.menuAnchor ?? ''}
          menuClassName={styles.popover ?? ''}
          triggerClassName={collapsed ? styles.triggerRail ?? '' : styles.trigger ?? ''}
          placement="right-end"
          icon={
            <>
              {avatar}
              {!collapsed && (
                <>
                  <span className={styles.meta} aria-hidden="true">
                    <span className={styles.name}>{shown}</span>
                    {subtitle && <span className={styles.role}>{subtitle}</span>}
                  </span>
                  <ChevronsUpDownIcon className={styles.chevron ?? ''} />
                </>
              )}
            </>
          }
          heading={
            <span className={styles.who}>
              <span className={styles.popoverName}>{shown}</span>
              <span className={styles.popoverEmail}>{email}</span>
              {/* Future multi-server Servers slot sits cleanly below this header */}
            </span>
          }
          items={items}
        />
      </div>

      {/* Tablet & Phone (<=900px): inline account header + direct rows at the foot of the drawer */}
      <div className={styles.drawerOnly}>
        <div className={styles.drawerHeader}>
          {avatar}
          <span className={styles.meta}>
            <span className={styles.name}>{shown}</span>
            <span className={styles.drawerEmail}>{email}</span>
          </span>
        </div>
        <div className={styles.drawerActions}>
          {diskNotice && (
            <button
              type="button"
              className={[
                styles.drawerStatus,
                diskNotice.tone === 'danger' ? styles.statusRowDanger : undefined,
              ].filter(Boolean).join(' ')}
              onClick={() => onNavigate('/settings/status')}
            >
              <span
                className={[
                  styles.statusDot,
                  diskNotice.tone === 'danger' ? styles.dotDanger : styles.dotWarning,
                ].join(' ')}
                aria-hidden="true"
              />
              <span className={styles.statusText}>{diskNotice.text}</span>
            </button>
          )}
          {menuItems.map((item) => {
            if (item.key === 'signout') {
              return (
                <button
                  key={item.key}
                  type="button"
                  className={styles.drawerSignOut}
                  disabled={signingOut}
                  onClick={onSignOut}
                >
                  {signingOut ? 'Signing out' : item.label}
                </button>
              );
            }
            return (
              <button
                key={item.key}
                type="button"
                className={styles.drawerAction}
                onClick={() => item.to && onNavigate(item.to)}
              >
                <span>{item.label}</span>
                {item.key === 'settings' && showSettingsDot && <span className={styles.menuDot} aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      </div>

      {signOutFailed && <p role="alert" className={styles.error}>Could not sign out. Please try again.</p>}
    </div>
  );
}
