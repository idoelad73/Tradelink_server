import { describe, it, expect } from 'vitest';
import { validatePassword } from '../../utils/passwordPolicy.js';

describe('validatePassword', () => {
  it('accepts exactly 8 characters with upper, lower and symbol', () => {
    expect(validatePassword('Abcdefg!').ok).toBe(true);
  });

  it('accepts passwords longer than 8 characters', () => {
    expect(validatePassword('Abcdefghijkl!23').ok).toBe(true);
  });

  it('rejects passwords shorter than 8 characters', () => {
    const r = validatePassword('Abcde!');
    expect(r.ok).toBe(false);
    expect(r.unmet).toEqual(['be at least 8 characters long']);
  });

  it('lists every unmet rule', () => {
    const r = validatePassword('abcdefgh');
    expect(r.ok).toBe(false);
    expect(r.unmet).toHaveLength(2); // missing uppercase + symbol
  });

  it('rejects non-strings', () => {
    expect(validatePassword(undefined).ok).toBe(false);
  });

  // bcrypt only reads the first 72 bytes — anything longer would be silently
  // cut, so two passwords sharing their first 72 bytes would both log in.
  describe('maximum length (72 bytes)', () => {
    const base = 'Aa!';   // satisfies upper + lower + symbol

    it('accepts exactly 72 characters', () => {
      expect(validatePassword(base + 'b'.repeat(69)).ok).toBe(true);
    });

    it('rejects 73 characters and says why', () => {
      const r = validatePassword(base + 'b'.repeat(70));
      expect(r.ok).toBe(false);
      expect(r.unmet).toEqual(['be at most 72 characters long']);
      expect(r.message).toMatch(/at most 72 characters/);
    });

    it('counts bytes, not characters — multi-byte letters use more of the limit', () => {
      // 'é' is 2 bytes in UTF-8: 3 + 34×2 = 71 bytes fits, 3 + 35×2 = 73 does not
      expect(validatePassword(base + 'é'.repeat(34)).ok).toBe(true);
      expect(validatePassword(base + 'é'.repeat(35)).ok).toBe(false);
    });
  });
});
