import { describe, expect, it } from 'vitest';
import { makeRecord } from '../seq/features';
import { deleteRange, insertBases } from './edit';
import { reverseComplementRecord, rotateOrigin, setTopology } from './transform';

const rec = () =>
  makeRecord({
    seq: 'AAAACCCCGGGGTTTT',
    topology: 'linear',
    strandColors: { top: [{ start: 4, end: 8, color: 'red' }], bottom: [{ start: 12, end: 16, color: 'magenta' }] },
    searchHistory: ['AmpR'],
  });

describe('base colours follow the bases', () => {
  it('move with an insertion before them and are kept otherwise', () => {
    const r = insertBases(rec(), 0, 'GG');
    expect(r.strandColors).toEqual({ top: [{ start: 6, end: 10, color: 'red' }], bottom: [{ start: 14, end: 18, color: 'magenta' }] });
    expect(r.searchHistory).toEqual(['AmpR']);
  });
  it('shrink when coloured bases are deleted and vanish when all are', () => {
    expect(deleteRange(rec(), { start: 4, end: 6 }).strandColors).toEqual({ top: [{ start: 4, end: 6, color: 'red' }], bottom: [{ start: 10, end: 14, color: 'magenta' }] });
    expect(deleteRange(rec(), { start: 12, end: 16 }).strandColors).toEqual({ top: [{ start: 4, end: 8, color: 'red' }], bottom: [] });
  });
  it('swap strands and mirror on reverse complement', () => {
    expect(reverseComplementRecord(rec()).strandColors).toEqual({ top: [{ start: 0, end: 4, color: 'magenta' }], bottom: [{ start: 8, end: 12, color: 'red' }] });
  });
  it('rotate with the origin of a circular molecule', () => {
    const circular = setTopology(rec(), 'circular');
    expect(rotateOrigin(circular, 6).strandColors).toEqual({ top: [{ start: 14, end: 18, color: 'red' }], bottom: [{ start: 6, end: 10, color: 'magenta' }] });
  });
});
