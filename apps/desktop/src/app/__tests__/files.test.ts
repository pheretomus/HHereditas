import { makeRecord, parseSnapGene } from '@hhereditas/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { platform, SAVE_FORMATS } from '../../platform';
import { isDirty } from '../../state/documents';
import { getActiveDocument, useApp } from '../../state/store';
import { exportDocument, resolveSaveAs, saveDocument } from '../files';

describe('SnapGene first-class save and export', () => {
  beforeEach(() => {
    useApp.setState({ documents: [], activeId: null, sheet: null, sheetOptions: {}, closePrompt: null, status: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists SnapGene without an experimental label in SAVE_FORMATS', () => {
    const sg = SAVE_FORMATS.find((f) => f.format === 'snapgene');
    expect(sg).toEqual({ format: 'snapgene', name: 'SnapGene', extension: 'dna' });
  });

  it('saves a SnapGene .dna document in place without opening Save As', async () => {
    const rec = makeRecord({ name: 'pTest', seq: 'ATGCGTACGTAG', topology: 'circular' });
    useApp.getState().openRecords([rec], { filePath: '/tmp/pTest.dna', fileName: 'pTest.dna', format: 'snapgene' });
    useApp.getState().applyEdit({ kind: 'insert', gap: 2, bases: 'GG' });
    expect(isDirty(getActiveDocument()!)).toBe(true);

    const chooseSpy = vi.spyOn(platform, 'chooseSaveTarget');
    const writeSpy = vi.spyOn(platform, 'writeFile').mockResolvedValue();

    const ok = await saveDocument();
    expect(ok).toBe(true);
    expect(chooseSpy).not.toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const [writtenTarget, writtenData] = writeSpy.mock.calls[0];
    expect(writtenTarget).toEqual({ path: '/tmp/pTest.dna', name: 'pTest.dna', format: 'snapgene' });
    expect(writtenData).toBeInstanceOf(Uint8Array);
    const parsed = parseSnapGene(writtenData as Uint8Array, { fileName: 'pTest.dna' });
    expect(parsed.records[0].seq).toBe('ATGGGCGTACGTAG');
    expect(isDirty(getActiveDocument()!)).toBe(false);
  });

  it('defaults Save As to .dna for a SnapGene document', async () => {
    const rec = makeRecord({ name: 'pVector', seq: 'ATGCGTACGTAG', topology: 'circular' });
    useApp.getState().openRecords([rec], { filePath: '/tmp/pVector.dna', fileName: 'pVector.dna', format: 'snapgene' });

    const chooseSpy = vi.spyOn(platform, 'chooseSaveTarget').mockResolvedValue({
      path: '/tmp/pVector-copy.dna',
      name: 'pVector-copy.dna',
      format: 'snapgene',
    });
    vi.spyOn(platform, 'writeFile').mockResolvedValue();

    const ok = await saveDocument(undefined, true);
    expect(ok).toBe(true);
    expect(chooseSpy).toHaveBeenCalledWith('pVector.dna', 'snapgene');
    expect(getActiveDocument()!.filePath).toBe('/tmp/pVector-copy.dna');
    expect(getActiveDocument()!.format).toBe('snapgene');
  });

  it('exports a copy via Save As sheet without changing the open document path or format', async () => {
    const rec = makeRecord({ name: 'pOrig', seq: 'ATGCGTACGTAG', topology: 'circular' });
    useApp.getState().openRecords([rec], { filePath: '/tmp/pOrig.gb', fileName: 'pOrig.gb', format: 'genbank' });

    vi.spyOn(platform, 'chooseSaveTarget').mockResolvedValue(undefined);
    const writeSpy = vi.spyOn(platform, 'writeFile').mockResolvedValue();

    const promise = exportDocument('snapgene');
    await Promise.resolve();
    expect(useApp.getState().sheet).toBe('save-as');
    expect(useApp.getState().sheetOptions.format).toBe('snapgene');
    expect(useApp.getState().sheetOptions.defaultName).toBe('pOrig.dna');

    resolveSaveAs({ path: null, name: 'pOrig.dna', format: 'snapgene' });
    const ok = await promise;
    expect(ok).toBe(true);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][1]).toBeInstanceOf(Uint8Array);
    // Open document metadata remains unchanged
    expect(getActiveDocument()!.filePath).toBe('/tmp/pOrig.gb');
    expect(getActiveDocument()!.format).toBe('genbank');
  });
});
