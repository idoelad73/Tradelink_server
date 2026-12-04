import { describe, it, expect } from 'vitest';
import { splitDepositCents, toCents } from '../../utils/depositLedger.js';

// One card hold is divided between the bookings it covers (N1). Whatever the
// inputs, the parts must add up to the hold — to the cent.

const sum = (xs) => xs.reduce((s, x) => s + x, 0);

describe('splitDepositCents', () => {
  it('uses the bookings\' own deposit amounts when they add up to the hold', () => {
    expect(splitDepositCents(72_000, [400, 320])).toEqual([40_000, 32_000]);
  });

  it('one booking gets the whole hold', () => {
    expect(splitDepositCents(40_000, [400])).toEqual([40_000]);
    expect(splitDepositCents(40_000, [null])).toEqual([40_000]);
    expect(splitDepositCents(40_000, [123.45])).toEqual([40_000]);   // Stripe's amount wins
  });

  it('a booking with no amount on record gets what the others leave', () => {
    expect(splitDepositCents(70_000, [400, null])).toEqual([40_000, 30_000]);
    expect(splitDepositCents(70_000, [null, 400])).toEqual([30_000, 40_000]);
  });

  it('several bookings with no amount share the rest equally, to the cent', () => {
    const parts = splitDepositCents(50_001, [400, null, 0]);
    expect(parts).toEqual([40_000, 5_001, 5_000]);
    expect(sum(parts)).toBe(50_001);
  });

  it('divides in proportion when the amounts do not add up to the hold', () => {
    expect(splitDepositCents(36_000, [400, 320])).toEqual([20_000, 16_000]);   // hold is half the sum
    const odd = splitDepositCents(10_000, [100, 100, 100]);
    expect(odd).toEqual([3_334, 3_333, 3_333]);
    expect(sum(odd)).toBe(10_000);
  });

  it('divides equally when no amount is known at all', () => {
    expect(splitDepositCents(10_001, [null, null])).toEqual([5_001, 5_000]);
  });

  it('never invents or loses a cent', () => {
    for (const [total, weights] of [
      [99_999, [33.33, 33.33, 33.34]], [1, [5, 5, 5]], [100_000, [0.01, 999.99]], [77_777, [null, 12.5, null, 700]],
    ]) {
      const parts = splitDepositCents(total, weights);
      expect(sum(parts)).toBe(total);
      expect(parts.every((p) => Number.isInteger(p) && p >= 0)).toBe(true);
    }
  });

  it('no bookings → nothing', () => {
    expect(splitDepositCents(10_000, [])).toEqual([]);
  });
});

describe('toCents', () => {
  it('rounds to whole cents and treats junk as zero', () => {
    expect(toCents(320.4)).toBe(32_040);
    expect(toCents(288.35999999999996)).toBe(28_836);
    expect(toCents(null)).toBe(0);
    expect(toCents('abc')).toBe(0);
  });
});
