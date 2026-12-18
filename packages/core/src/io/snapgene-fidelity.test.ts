/**
 * Everything a SnapGene file holds survives parse -> write -> parse: cloning history with its
 * embedded ancestors, chromatogram reads with their alignment, base colours, search history,
 * references. Uses the user's TALED file (test_file/ at the repository root) when present.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { SeqRecord } from '../types';
import { parseSnapGene, writeSnapGene } from './snapgene';
import { readPackets } from './snapgene-binary';
import { compressXz, decompressXz } from './xz';
import { encodeZtr } from './ztr';
import { parseChromatogram } from './chromatogram';
import { encodeBgzf } from './bam';
import { decompressBgzf } from './snapgene-alignments';
import { compressedDnaBases, decodeCompressedDna, encodeCompressedDna } from './snapgene-compressed-dna';
import { applyManipulationActions } from './snapgene-history';

const TALED = join(__dirname, '..', '..', '..', '..', 'test_file', 'TALED_Right-ND1_CseDa01_G384N-UGI.dna');

/** Comparable form: generated ids and save times removed, SnapGene details (keyed by generated ids) listed in order. */
const strip = (o: unknown): unknown =>
  JSON.parse(
    JSON.stringify(o, (k, v) => {
      if (k === 'id' && typeof v === 'string') return undefined;
      if (k === 'LastModified' || k === 'LastModified.UTC' || k === 'date') return undefined;
      if (v && typeof v === 'object' && !Array.isArray(v) && 'features' in v && 'primers' in v && !Array.isArray((v as { features: unknown }).features)) {
        const d = v as { features: Record<string, unknown>; primers: Record<string, unknown> };
        return { ...d, features: Object.values(d.features), primers: Object.values(d.primers) };
      }
      return v;
    }),
  );

describe('xz', () => {
  it('round-trips through its own decoder', () => {
    for (const n of [0, 1, 100, 70000]) {
      const data = Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff);
      expect(decompressXz(compressXz(data))).toEqual(data);
    }
  });
});

describe('compressed DNA block', () => {
  it('packs G/A/T/C two bits each and keeps marked ranges', () => {
    const dna = { flags: 3, runs: [{ kind: 1, length: 9, bases: 'GATCGATCG' }], ranges: [{ first: 0, last: 8 }] };
    const decoded = decodeCompressedDna(encodeCompressedDna(dna));
    expect(decoded).toEqual(dna);
    expect(compressedDnaBases(decoded!)).toBe('GATCGATCG');
  });
});

describe('manipulation actions', () => {
  it('derive the input molecule from the product', () => {
    expect(applyManipulationActions('AAAATCTCCC', [{ type: 'REMOVE', range: { first: 4, last: 6 } }])).toEqual({ seq: 'AAAACCC' });
    expect(applyManipulationActions('AAAACCC', [{ type: 'INSERT', position: 4, residues: { type: 'GENERIC', residues: 'tct' } }])).toEqual({ seq: 'AAAATCTCCC' });
    expect(applyManipulationActions('ACGT', [{ type: 'FLIP' }])).toEqual({ seq: 'ACGT' });
    expect(applyManipulationActions('AACG', [{ type: 'FLIP' }])).toEqual({ seq: 'CGTT' });
  });
});

describe('ZTR and BGZF writers', () => {
  it('write a chromatogram that the reader reads back', () => {
    const bases = 'ACGTACGTAC';
    const peaks = bases.split('').map((_, i) => i * 10 + 5);
    const channel = () => Array.from({ length: 100 }, (_, i) => (i * 7) % 300);
    const trace = { a: channel(), c: channel(), g: channel(), t: channel(), peaks };
    const quality = [10, 20, 30, 40, 50, 60, 50, 40, 30, 20];
    const read = parseChromatogram(encodeZtr({ bases, quality, trace, runDate: '2026-07-21' }));
    expect(read?.bases).toBe(bases);
    expect(read?.quality).toEqual(quality);
    expect(read?.trace).toEqual(trace);
    expect(read?.runDate).toBe('2026-07-21');
  });
  it('write BGZF that decompresses to the input', () => {
    const data = Uint8Array.from({ length: 200000 }, (_, i) => (i * 13) & 0xff);
    expect(decompressBgzf(encodeBgzf(data))).toEqual(data);
  });
});

describe.skipIf(!existsSync(TALED))('a SnapGene 8 file with history, reads and colours', () => {
  // read in beforeAll: the body of a skipped suite still runs, and the file is absent on CI
  let original: ReturnType<typeof parseSnapGene>;
  let first: SeqRecord;
  let written: Uint8Array;
  let second: SeqRecord;
  beforeAll(() => {
    original = parseSnapGene(new Uint8Array(readFileSync(TALED)), { fileName: 'TALED.dna' });
    first = original.records[0];
    written = writeSnapGene(first);
    second = parseSnapGene(written, { fileName: 'TALED.dna' }).records[0];
  });

  it('reads without warnings and writes every kind of packet it read', () => {
    expect(original.warnings).toEqual([]);
    const before = new Set(readPackets(new Uint8Array(readFileSync(TALED))).packets.map((p) => p.type));
    const after = new Set(readPackets(written).packets.map((p) => p.type));
    for (const t of before) if (t !== 0x03 && t !== 0x0d) expect(after.has(t), `packet 0x${t.toString(16)}`).toBe(true);
  });

  it('keeps the history tree and the seven ancestors with their bases and annotations', () => {
    expect(first.history?.files).toHaveLength(7);
    expect(strip(second.history?.root)).toEqual(strip(first.history?.root));
    for (let i = 0; i < 7; i++) {
      const a = first.history!.files[i];
      const b = second.history!.files[i];
      expect(b.id).toBe(a.id);
      expect(b.record.seq).toBe(a.record.seq);
      expect(a.record.seq.length).toBeGreaterThan(6000);
      expect(strip(b.record.features)).toEqual(strip(a.record.features));
      expect(strip(b.record.primers)).toEqual(strip(a.record.primers));
      expect(strip(b.bases)).toEqual(strip(a.bases));
      expect(b.record.meta.extras?.LastModified).toBe(a.record.meta.extras?.LastModified);
    }
  });

  it('keeps the reads with their chromatograms, qualities and alignment', () => {
    expect(first.alignedSequences).toHaveLength(5);
    expect(strip(second.alignedSequences)).toEqual(strip(first.alignedSequences));
    expect(second.alignedSequences![0].trace?.a.length).toBeGreaterThan(1000);
  });

  it('keeps base colours, the search history and the references', () => {
    expect(second.strandColors).toEqual(first.strandColors);
    expect(first.strandColors?.top.length).toBe(6);
    expect(second.searchHistory).toEqual([]);
    expect(second.meta.references).toEqual(first.meta.references);
    expect(first.meta.references?.[0].pubMedID).toBe('35472302');
  });
});
