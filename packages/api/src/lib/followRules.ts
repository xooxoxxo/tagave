/**
 * Follow-rule defaults for a new followed_artists row (XO-345): delegates to
 * `@tagave/core` › `parseFollowRulesFromSettings`.
 */
import { parseFollowRulesFromSettings, type FollowRules } from '@tagave/core';

export function followDefaultsFor(settings: unknown): Pick<FollowRules, 'includePrimary' | 'excludeSecondary'> {
  const rules = parseFollowRulesFromSettings(settings);
  return { includePrimary: [...rules.includePrimary], excludeSecondary: [...rules.excludeSecondary] };
}
