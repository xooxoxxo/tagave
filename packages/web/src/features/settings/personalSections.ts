/**
 * Personal settings sections (Personal group inside unified Settings):
 * everyone has Account & security and Appearance; a module section
 * (Listening, DJ, Listen elsewhere, Connections) is listed while its module
 * is on. A link to a module section that is off redirects to Account &
 * security (the modules rule). Plain module so Layout and router can read it.
 */

/** Whether each module with a personal section is on; null while unknown. */
export type PersonalModules = {
  player: boolean | null;
  dj: boolean | null;
  listenElsewhere: boolean | null;
  connections: boolean | null;
};

export type PersonalSection = {
  value: string;
  label: string;
  /** listed only while this module is on */
  module?: keyof PersonalModules;
  /** reachable by link, not in the nav */
  unlisted?: boolean;
};

export const PERSONAL_SECTIONS: readonly PersonalSection[] = [
  { value: 'account', label: 'Account & security' },
  { value: 'appearance', label: 'Appearance' },
  // Appearance › Theme › Custom, a screen of its own on a phone
  { value: 'custom-theme', label: 'Custom theme', unlisted: true },
  { value: 'listening', label: 'Listening', module: 'player' },
  { value: 'dj', label: 'DJ', module: 'dj' },
  { value: 'listen-elsewhere', label: 'Listen elsewhere', module: 'listenElsewhere' },
  { value: 'connections', label: 'Connections', module: 'connections' },
];

/** The listed personal sections, a module section only while its module is on. */
export function personalNav(modules: PersonalModules): PersonalSection[] {
  return PERSONAL_SECTIONS.filter((s) => !s.unlisted && (!s.module || modules[s.module] === true));
}

/** Look up a personal section by slug. */
export function personalSection(value: string): PersonalSection | undefined {
  return PERSONAL_SECTIONS.find((s) => s.value === value);
}

/**
 * A personal section's address and its module: off goes to Account & security
 * (replace), never an Off value; `wait` while the module loads; null opens it.
 */
export function personalGate(section: string, modules: PersonalModules): '/settings/account' | 'wait' | null {
  const module = PERSONAL_SECTIONS.find((s) => s.value === section)?.module;
  if (!module) return null;
  const on = modules[module];
  if (on === false) return '/settings/account';
  return on === null ? 'wait' : null;
}

/**
 * From GET /facets (manifest id → on) and the player's `installed`: the
 * same rule Settings › Modules uses for anyone but the owner
 * (SettingsModulesPage.tsx › moduleRows).
 */
export function personalModules(o: { enabled: Record<string, boolean> | null; playerInstalled: boolean | null }): PersonalModules {
  const { enabled, playerInstalled } = o;
  const on = (id: string) => (enabled ? enabled[id] === true : null);
  return { player: playerInstalled, dj: on('dj'), listenElsewhere: on('listen-links'), connections: on('mc') };
}
