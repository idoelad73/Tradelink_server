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
});
