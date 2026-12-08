import { describe, expect, it } from 'vitest';
import { terminalName, terminalTouchDue } from './terminalSessions.js';

describe('terminalName', () => {
  it('drops control characters and bidi overrides and isolates', () => {
    expect(terminalName('tagave\u0007 on\u001b studio')).toBe('tagave  on  studio');
    // U+202E would show "oiduts no evagat" reversed; U+2066–U+2069 isolate runs
    expect(terminalName('tagave on ‮oiduts')).toBe('tagave on  oiduts');
    for (const cp of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      expect(terminalName(`a${String.fromCodePoint(cp)}b`), cp.toString(16)).toBe('a b');
    }
    expect(terminalName('‮⁦')).toBe('tagave CLI');
  });
});

describe('terminalTouchDue', () => {
  it('is due once the last use is more than an hour old', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    expect(terminalTouchDue('2026-12-06T10:59:00Z', now)).toBe(true);
    expect(terminalTouchDue(new Date('2026-12-06T11:30:00Z'), now)).toBe(false);
  });
});
