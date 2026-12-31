import { makeRecord, parseSnapGene } from '@hhereditas/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { platform, SAVE_FORMATS } from '../../platform';
import { isDirty } from '../../state/documents';
import { useSettings } from '../../state/settings';
import { getActiveDocument, useApp } from '../../state/store';
import { exportDocument, renameDocument, resolveSaveAs, saveDocument, siblingFilePath, syncedFileName } from '../files';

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

describe('Plasmid rename and file-name synchronization', () => {
  beforeEach(() => {
    useApp.setState({ documents: [], activeId: null, sheet: null, sheetOptions: {}, closePrompt: null, status: null });
    useSettings.setState({ recentFiles: [] });
  });

  afterEach(() => {
    delete platform.renameFile;
    vi.restoreAllMocks();
  });

  it('computes sibling file paths cleanly for POSIX and Windows paths', () => {
    expect(siblingFilePath('/home/lab/pUC19.dna', 'pUC19_GFP.dna')).toBe('/home/lab/pUC19_GFP.dna');
    expect(siblingFilePath('C:\\Lab\\Plasmids\\pUC19.gb', 'pUC19_GFP.gb')).toBe('C:\\Lab\\Plasmids\\pUC19_GFP.gb');
    expect(syncedFileName('pUC19.dna', 'pUC19_GFP')).toBe('pUC19_GFP.dna');
    expect(syncedFileName(null, 'pUC19_GFP')).toBeNull();
  });

  it('renames a clean .dna file on disk, updates recent files, and keeps the document clean without rewriting bytes', async () => {
    const rec = makeRecord({ name: 'pUC19', seq: 'ATGCGTACGTAG', topology: 'circular' });
    useApp.getState().openRecords([rec], { filePath: '/lab/pUC19.dna', fileName: 'pUC19.dna', format: 'snapgene' });
    useSettings.getState().addRecent({ path: '/lab/pUC19.dna', name: 'pUC19.dna', length: 12, topology: 'circular' });

    const renameSpy = vi.fn().mockResolvedValue(undefined);
    platform.renameFile = renameSpy;
    const writeSpy = vi.spyOn(platform, 'writeFile').mockResolvedValue();

    const ok = await renameDocument('pUC19_GFP-v2');
    expect(ok).toBe(true);
    expect(renameSpy).toHaveBeenCalledWith('/lab/pUC19.dna', '/lab/pUC19_GFP-v2.dna');
    expect(writeSpy).not.toHaveBeenCalled();

    const doc = getActiveDocument()!;
    expect(doc.record.name).toBe('pUC19_GFP-v2');
    expect(doc.fileName).toBe('pUC19_GFP-v2.dna');
    expect(doc.filePath).toBe('/lab/pUC19_GFP-v2.dna');
    expect(isDirty(doc)).toBe(false);
    expect(useSettings.getState().recentFiles[0]).toMatchObject({
      path: '/lab/pUC19_GFP-v2.dna',
      name: 'pUC19_GFP-v2.dna',
    });
  });

  it('renames a clean GenBank file on disk and writes the updated LOCUS name', async () => {
    const rec = makeRecord({ name: 'pOld', seq: 'ATGCGTACGTAG', topology: 'circular' });
    useApp.getState().openRecords([rec], { filePath: 'C:\\Lab\\pOld.gb', fileName: 'pOld.gb', format: 'genbank' });

    const renameSpy = vi.fn().mockResolvedValue(undefined);
    platform.renameFile = renameSpy;
    const writeSpy = vi.spyOn(platform, 'writeFile').mockResolvedValue();

    const ok = await renameDocument('pNew_1');
    expect(ok).toBe(true);
    expect(renameSpy).toHaveBeenCalledWith('C:\\Lab\\pOld.gb', 'C:\\Lab\\pNew_1.gb');
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toEqual({ path: 'C:\\Lab\\pNew_1.gb', name: 'pNew_1.gb', format: 'genbank' });
    expect(String(writeSpy.mock.calls[0][1])).toContain('LOCUS       pNew_1');
    expect(isDirty(getActiveDocument()!)).toBe(false);
  });

  it('renames a dirty document on disk without flushing unrelated unsaved edits', async () => {
    const rec = makeRecord({ name: 'pDirty', seq: 'ATGCGTACGTAG', topology: 'circular' });
    useApp.getState().openRecords([rec], { filePath: '/lab/pDirty.dna', fileName: 'pDirty.dna', format: 'snapgene' });
    useApp.getState().applyEdit({ kind: 'insert', gap: 2, bases: 'GG' });
    expect(isDirty(getActiveDocument()!)).toBe(true);

    const renameSpy = vi.fn().mockResolvedValue(undefined);
    platform.renameFile = renameSpy;
    const writeSpy = vi.spyOn(platform, 'writeFile').mockResolvedValue();

    const ok = await renameDocument('pDirty_Renamed');
    expect(ok).toBe(true);
    expect(renameSpy).toHaveBeenCalledWith('/lab/pDirty.dna', '/lab/pDirty_Renamed.dna');
    expect(writeSpy).not.toHaveBeenCalled();
    expect(getActiveDocument()!.filePath).toBe('/lab/pDirty_Renamed.dna');
    expect(getActiveDocument()!.record.name).toBe('pDirty_Renamed');
    expect(isDirty(getActiveDocument()!)).toBe(true);
  });

  it('rejects invalid names (spaces, symbols, Windows reserved names) and keeps state untouched on disk error', async () => {
    const rec = makeRecord({ name: 'pSafe', seq: 'ATGCGTACGTAG', topology: 'circular' });
    useApp.getState().openRecords([rec], { filePath: '/lab/pSafe.dna', fileName: 'pSafe.dna', format: 'snapgene' });

    const renameSpy = vi.fn().mockRejectedValue(new Error('A file named "pTaken.dna" already exists'));
    platform.renameFile = renameSpy;

    expect(await renameDocument('pSafe copy')).toBe(false);
    expect(await renameDocument('CON')).toBe(false);
    expect(await renameDocument('pSafe/1')).toBe(false);
    expect(await renameDocument('-pSafe')).toBe(false);
    expect(renameSpy).not.toHaveBeenCalled();

    // Disk collision leaves state unchanged
    expect(await renameDocument('pTaken')).toBe(false);
    expect(renameSpy).toHaveBeenCalledWith('/lab/pSafe.dna', '/lab/pTaken.dna');
    expect(getActiveDocument()!.record.name).toBe('pSafe');
    expect(getActiveDocument()!.filePath).toBe('/lab/pSafe.dna');
  });
});
