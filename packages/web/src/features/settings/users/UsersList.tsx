/**
 * Settings › People, the parts that only draw, as settings groups (spec
 * §6): People (a person's row: name, email, role, how they sign in, when
 * they were last here, the owner's controls; the list under the group's
 * head as Backups lists its files), Invite (Email, Role, Invite: an
 * action), Open links, and the one-time link panel. A person's role saves
 * when changed (after its confirm), its outcome in People's head.
 * SettingsUsersPage wires them to the API; the stories render them with
 * fixtures.
 */
import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ROLES, ROLE_LABELS, type InviteView, type Role, type UserView } from '@tagave/shared';
import { Badge, Button, HelpToggle, Input, Menu, Select, SettingsGroup, SettingsRow, showToast, type BadgeTone, type MenuItem } from '../../../ui/primitives';
import { shortDate } from '../../../lib/format/time';
import styles from './UsersList.module.css';

const ROLE_TONE: Record<Role, BadgeTone> = { owner: 'accent', editor: 'info', listener: 'neutral' };

function day(iso: string): string {
  return shortDate(iso, { time: false });
}

/** "Seen 3 Oct", or never. */
export function lastSeenText(iso: string | null): string {
  return iso ? `Seen ${day(iso)}` : 'Never signed in';
}

/** How the person signs in, in a few words; `service`: the login service's name. */
export function signInText(u: Pick<UserView, 'twoFactor' | 'passkeys'> & Partial<Pick<UserView, 'password' | 'oidc'>>, service = 'Login service'): string {
  const parts: string[] = [];
  if (u.password ?? true) parts.push('Password');
  if (u.oidc) parts.push(service);
  if (u.passkeys > 0) parts.push(u.passkeys === 1 ? '1 passkey' : `${u.passkeys} passkeys`);
  if (u.twoFactor) parts.push('authenticator');
  if (parts.length === 0) return 'No way to sign in';
  const [first, ...rest] = parts;
  return [first!.charAt(0).toUpperCase() + first!.slice(1), ...rest].join(', ');
}

export function RoleBadge({ role }: { role: Role }) {
  return <Badge tone={ROLE_TONE[role]}>{ROLE_LABELS[role]}</Badge>;
}

export interface UserRowActions {
  onRole: (role: Role) => void;
  onToggleDisabled: () => void;
  onResetSignIn: () => void;
  onRemove: (data: 'keep' | 'delete') => void;
}

export interface UserRowProps {
  user: UserView;
  actions: UserRowActions;
  busy?: boolean;
  /** The login service's name, for people linked to it. */
  service?: string | undefined;
  /** Under the row: the set-password panel, a link, an error. */
  children?: ReactNode;
}

export function UserRow({ user, actions, busy = false, service, children }: UserRowProps) {
  const selectId = useId();
  const removed = user.status === 'removed';
  const menu: MenuItem[] = removed
    ? [{ key: 'delete', label: 'Delete their data', hint: 'Ratings, reviews and listens', tone: 'danger', disabled: busy, onSelect: () => actions.onRemove('delete') }]
    : [
        { key: 'reset', label: 'New set-password link', disabled: busy || user.status === 'disabled', onSelect: actions.onResetSignIn },
        user.status === 'disabled'
          ? { key: 'enable', label: 'Turn sign-in back on', disabled: busy, onSelect: actions.onToggleDisabled }
          : { key: 'disable', label: 'Turn off sign-in', disabled: busy, onSelect: actions.onToggleDisabled },
        { key: 'remove-keep', label: 'Remove, keep their data', tone: 'danger', separated: true, disabled: busy, onSelect: () => actions.onRemove('keep') },
        { key: 'remove-delete', label: 'Remove and delete their data', tone: 'danger', disabled: busy, onSelect: () => actions.onRemove('delete') },
      ];
  return (
    <li className={styles.row} data-status={user.status}>
      <div className={styles.main}>
        <div className={styles.name}>
          <span dir="auto">{user.name}</span>
          {user.isSelf && <span className={styles.self}>(you)</span>}
          {user.status === 'disabled' && <Badge tone="warning">Sign-in off</Badge>}
          {removed && <Badge tone="neutral">Removed</Badge>}
        </div>
        {!removed && <div className={styles.email}>{user.email}</div>}
        <div className={styles.meta}>
          {removed ? 'Account closed; their data is kept' : <>{signInText(user, service)} · {lastSeenText(user.lastSeenAt)}</>}
        </div>
      </div>
      <div className={styles.controls}>
        {user.isSelf || removed ? (
          <RoleBadge role={user.role} />
        ) : (
          <>
            <label htmlFor={selectId} className="visually-hidden">Role for {user.name}</label>
            <Select id={selectId} dense value={user.role} disabled={busy} onChange={(e) => actions.onRole(e.target.value as Role)} className={styles.roleSelect}>
              {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
            </Select>
          </>
        )}
        {!user.isSelf && <Menu size="sm" label={`More for ${user.name}`} items={menu} />}
      </div>
      {children && <div className={styles.under}>{children}</div>}
    </li>
  );
}

export function PendingLinkRow({ invite, onRevoke, busy = false }: { invite: InviteView; onRevoke: () => void; busy?: boolean }) {
  return (
    <li className={styles.row}>
      <div className={styles.main}>
        <div className={styles.name}>
          <span>{invite.email}</span>
          {invite.purpose === 'invite' ? <RoleBadge role={invite.role} /> : <Badge tone="neutral">Set-password link</Badge>}
        </div>
        <div className={styles.meta}>
          {invite.expired ? `Expired ${day(invite.expiresAt)}` : `Until ${day(invite.expiresAt)}`}
        </div>
      </div>
      <div className={styles.controls}>
        {!invite.expired && <Button variant="quiet-danger" size="sm" onClick={onRevoke} disabled={busy}>Revoke</Button>}
      </div>
    </li>
  );
}

/** People: everyone who can sign in, the list under the head; `status` the last role change's outcome. */
export function PeopleGroup({ status = null, children }: { status?: ReactNode; children: ReactNode }) {
  return <SettingsGroup title="People" status={status} after={<ul className={styles.list}>{children}</ul>} />;
}

export interface InviteGroupProps {
  email: string;
  role: Role;
  onEmail: (email: string) => void;
  onRole: (role: Role) => void;
  onInvite: () => void;
  pending?: boolean;
  /** the link just made (LinkPanel), in place of the fields */
  made?: ReactNode;
}

/** Invite: an email and a role, then Invite (an action: it makes a one-time link, nothing is saved). */
export function InviteGroup({ email, role, onEmail, onRole, onInvite, pending = false, made = null }: InviteGroupProps) {
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (email.trim() && !pending) onInvite();
  };
  return (
    <form noValidate onSubmit={submit}>
      <SettingsGroup
        title="Invite"
        help="No email is sent: copy the link and send it yourself"
        after={made ?? <div className={styles.actions}><Button type="submit" size="sm" disabled={!email.trim()} loading={pending}>Invite</Button></div>}
      >
        {!made && <>
          <SettingsRow label="Email">
            <Input dense className={styles.field} type="email" required value={email} onChange={(e) => onEmail(e.target.value)} autoComplete="off" />
          </SettingsRow>
          <SettingsRow label="Role">
            <Select dense className={styles.roleSelect} value={role} onChange={(e) => onRole(e.target.value as Role)}>
              {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
            </Select>
          </SettingsRow>
        </>}
      </SettingsGroup>
    </form>
  );
}

/** Open links: invites and set-password links not used yet. */
export function OpenLinksGroup({ children }: { children: ReactNode }) {
  return <SettingsGroup title="Open links" after={<ul className={styles.list}>{children}</ul>} />;
}

/** The one-time link, shown once right after it is made. */
export function LinkPanel({ title, link, expiresAt, onDone }: { title: ReactNode; link: string; expiresAt: string; onDone: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      showToast({ message: 'Link copied' });
    } catch {
      // no clipboard permission (plain http): select it for a manual copy
      input.current?.select();
    }
  };
  return (
    <div className={styles.linkPanel} role="status">
      <div className={styles.linkHead}>
        <span className={styles.linkTitle}>{title}</span>
        <HelpToggle label="One-time link">Works once. Not shown again.</HelpToggle>
      </div>
      <div className={styles.linkRow}>
        <Input ref={input} dense readOnly value={link} aria-label="One-time link" onFocus={(e) => e.currentTarget.select()} className={styles.linkInput} />
        <Button size="sm" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy link'}</Button>
      </div>
      <span className={styles.meta}>Until {day(expiresAt)}</span>
      <div><Button variant="quiet" size="sm" onClick={onDone}>Done</Button></div>
    </div>
  );
}

export const usersListStyles = styles;
