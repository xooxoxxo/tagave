/**
 * Tests for shared follow-rules & naming-rules setting parsers consolidated into @tagave/core.
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_FOLLOW_RULES,
  DEFAULT_NAMING_RULES,
  parseFollowRulesFromSettings,
  parseNamingRulesSetting,
} from '../index.js';

describe('parseFollowRulesFromSettings', () => {
  it('parses both object and JSON-string settings', () => {
    const obj = { followRules: { includePrimary: ['Album', 'EP'], excludeSecondary: ['Live'], autoFollowMinAlbums: 3 } };
    expect(parseFollowRulesFromSettings(obj)).toEqual({
      includePrimary: ['Album', 'EP'],
      excludeSecondary: ['Live'],
      autoFollowMinAlbums: 3,
    });
    expect(parseFollowRulesFromSettings(JSON.stringify(obj))).toEqual({
      includePrimary: ['Album', 'EP'],
      excludeSecondary: ['Live'],
      autoFollowMinAlbums: 3,
    });
  });

  it('falls back cleanly to defaults on malformed or invalid stored values', () => {
    const defaults = parseFollowRulesFromSettings(null);
    expect(defaults.includePrimary).toEqual([...DEFAULT_FOLLOW_RULES.includePrimary].sort());
    expect(parseFollowRulesFromSettings('{invalid-json')).toEqual(defaults);
    expect(parseFollowRulesFromSettings({ followRules: { includePrimary: ['BogusType'] } })).toEqual(defaults);
  });
});

describe('parseNamingRulesSetting', () => {
  it('returns defaults with saved:false when absent or invalid', () => {
    expect(parseNamingRulesSetting(undefined)).toEqual({ rules: DEFAULT_NAMING_RULES, saved: false });
    expect(parseNamingRulesSetting({ folder: '', file: '' })).toEqual({ rules: DEFAULT_NAMING_RULES, saved: false });
  });

  it('returns validated rules with saved:true when valid', () => {
    const res = parseNamingRulesSetting(DEFAULT_NAMING_RULES);
    expect(res.saved).toBe(true);
    expect(res.rules).toEqual(DEFAULT_NAMING_RULES);
  });
});
