/**
 * Unified Settings IA (§4.1):
 * - Personal (visible to everyone; module sections shown only while enabled):
 *   Account & security, Appearance (+ unlisted custom-theme), Listening, DJ,
 *   Listen elsewhere, Connections.
 * - Server (role-gated via @tagave/shared permissions):
 *   Listener: none (no "Server" heading shown).
 *   Editor: Tag writing, Follow rules.
 *   Owner: Library, Tag writing, Follow rules, People, Modules, Remote access, Backups,
 *   Updates, Status (+ unlisted setup-checklist).
 *
 * Plain module (not the lazy SettingsPage chunk) so Layout and router can read it.
 */
import { can, type Permission, type Role } from '@tagave/shared';
import { PERSONAL_SECTIONS, personalSection, personalNav, type PersonalModules, type PersonalSection } from './personalSections';

export { PERSONAL_SECTIONS, personalSection, personalNav, type PersonalModules, type PersonalSection };

export type ServerSection = {
  value: string;
  label: string;
  permission: Permission;
  /** reachable by link, not in the nav */
  unlisted?: boolean;
};

export const SERVER_SECTIONS: readonly ServerSection[] = [
  { value: 'library', label: 'Library', permission: 'system.manage' },
  { value: 'tag-writing', label: 'Tag writing', permission: 'library.edit' },
  { value: 'follow-rules', label: 'Follow rules', permission: 'library.edit' },
  { value: 'people', label: 'People', permission: 'users.manage' },
  { value: 'modules', label: 'Modules', permission: 'system.manage' },
  { value: 'remote-access', label: 'Remote access', permission: 'system.manage' },
  { value: 'backups', label: 'Backups', permission: 'system.manage' },
  { value: 'updates', label: 'Updates', permission: 'system.manage' },
  { value: 'status', label: 'Status', permission: 'system.manage' },
  // First run shows it on Home; the route stays for direct links.
  { value: 'setup-checklist', label: 'Setup checklist', permission: 'system.manage', unlisted: true },
];

export type SettingsScope = 'personal' | 'server';

export type UnifiedSection =
  | { scope: 'personal'; section: PersonalSection }
  | { scope: 'server'; section: ServerSection };

/** The listed server sections the role may open, in nav order. */
export function settingsNav(role: Role | null): ServerSection[] {
  return SERVER_SECTIONS.filter((s) => !s.unlisted && can(role, s.permission));
}

/** Both Personal and Server listed sections for this role and active modules. */
export function unifiedSettingsNav(role: Role | null, modules: PersonalModules): { personal: PersonalSection[]; server: ServerSection[] } {
  return {
    personal: personalNav(modules),
    server: settingsNav(role),
  };
}

/** The role may open the server section (a link to it leads somewhere, not to Not available). */
export function canOpenSection(role: Role | null, value: string): boolean {
  const section = serverSection(value);
  return !!section && can(role, section.permission);
}

export function serverSection(value: string): ServerSection | undefined {
  return SERVER_SECTIONS.find((s) => s.value === value);
}

/** Resolves any Settings section slug across Personal and Server scopes. */
export function findSettingsSection(value: string): UnifiedSection | undefined {
  const personal = personalSection(value);
  if (personal) return { scope: 'personal', section: personal };
  const server = serverSection(value);
  if (server) return { scope: 'server', section: server };
  return undefined;
}
