import { describe, expect, it } from 'vitest';
import { paintBases } from './strand-colors';

describe('paintBases', () => {
  it('paints both strands and clears again', () => {
    const c = paintBases(undefined, { start: 2, end: 6 }, 'red', 'both', 'linear', 20);
    expect(c).toEqual({ top: [{ start: 2, end: 6, color: 'red' }], bottom: [{ start: 2, end: 6, color: 'red' }] });
    expect(paintBases(c, { start: 0, end: 20 }, null, 'both', 'linear', 20)).toBeUndefined();
  });
  it('splits an existing colour around a new one and merges neighbours of one colour', () => {
    let c = paintBases(undefined, { start: 0, end: 10 }, 'red', 'top', 'linear', 20);
    c = paintBases(c, { start: 3, end: 5 }, 'blue', 'top', 'linear', 20);
    expect(c?.top).toEqual([{ start: 0, end: 3, color: 'red' }, { start: 3, end: 5, color: 'blue' }, { start: 5, end: 10, color: 'red' }]);
    c = paintBases(c, { start: 3, end: 5 }, 'red', 'top', 'linear', 20);
    expect(c?.top).toEqual([{ start: 0, end: 10, color: 'red' }]);
    expect(c?.bottom).toEqual([]);
  });
  it('handles a range across the origin of a circular molecule', () => {
    const c = paintBases(undefined, { start: 18, end: 23 }, 'green', 'top', 'circular', 20);
    expect(c?.top).toEqual([{ start: 18, end: 23, color: 'green' }]);
    const cleared = paintBases(c, { start: 0, end: 2 }, null, 'top', 'circular', 20);
    expect(cleared?.top).toEqual([{ start: 2, end: 3, color: 'green' }, { start: 18, end: 20, color: 'green' }]);
  });
});
