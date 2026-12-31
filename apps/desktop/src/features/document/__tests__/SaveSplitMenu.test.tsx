import { makeRecord } from '@hhereditas/core';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { platform } from '../../../platform';
import { createDocument } from '../../../state/documents';
import { useApp } from '../../../state/store';
import { SnapGeneWorkspace } from '../SnapGeneWorkspace';

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 900,
    bottom: 700,
    width: 900,
    height: 700,
    toJSON: () => ({}),
  } as DOMRect);
  useApp.setState({ documents: [], activeId: null, sheet: null, sheetOptions: {}, closePrompt: null, status: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Save split-button dropdown menu', () => {
  it('opens Save, Save As…, separator, Export Map (.png), and Export Map (.svg) when clicking the arrow next to Save', async () => {
    const user = userEvent.setup();
    const rec = makeRecord({ name: 'pTest', seq: 'ATGCGTACGTAG'.repeat(40), topology: 'circular' });
    useApp.getState().openRecords([rec], { filePath: '/tmp/pTest.dna', fileName: 'pTest.dna', format: 'snapgene' });
    const doc = useApp.getState().documents[0] ?? createDocument(rec, { fileName: 'pTest.dna', format: 'snapgene' });

    const saveExportSpy = vi.spyOn(platform, 'saveExportedFile').mockResolvedValue('pTest.svg');

    render(
      <SnapGeneWorkspace
        doc={doc}
        shownDoc={doc}
        documents={[
          {
            id: doc.id,
            name: rec.name,
            length: rec.seq.length,
            topology: rec.topology,
            molecule: rec.molecule,
            edited: false,
          },
        ]}
        enzymeSites={[]}
        primerSites={[]}
        orfs={[]}
        searchHits={null}
        summary={null}
        inspector={<div />}
        searchRef={createRef<HTMLInputElement>()}
        searchQuery=""
        onSearchQueryChange={() => undefined}
        onSearchSubmit={() => undefined}
        onSelectSidebarItem={() => undefined}
      />,
    );

    const arrowBtn = screen.getByRole('button', { name: 'Save options' });
    await user.click(arrowBtn);

    const menu = await screen.findByRole('menu');
    const items = screen.getAllByRole('menuitem');
    expect(items.map((el) => el.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      expect.stringMatching(/^Save(Ctrl\+S|⌘S)?$/),
      expect.stringMatching(/^Save As…(Ctrl\+Shift\+S|⇧⌘S)?$/),
      'Export Map (.png)',
      'Export Map (.svg)',
    ]);

    // Separator sits between Save As… and Export Map (.png)
    const separator = menu.querySelector('[role="separator"]');
    expect(separator).not.toBeNull();

    // Selecting Export Map (.svg) exports the SVG map
    await user.click(items[3]);
    expect(saveExportSpy).toHaveBeenCalledTimes(1);
    expect(saveExportSpy.mock.calls[0][0].defaultName).toBe('pTest.svg');
    expect(saveExportSpy.mock.calls[0][0].extension).toBe('svg');
    expect(String(saveExportSpy.mock.calls[0][0].data)).toContain('pTest');

    // Action toolbar no longer has Detect, Clone, or Gel buttons (moved into top Tools menu)
    const toolbar = screen.getByRole('toolbar', { name: 'Document actions' });
    expect(toolbar.textContent).not.toContain('Detect');
    expect(toolbar.textContent).not.toContain('Clone');
    expect(toolbar.textContent).not.toContain('Gel');

    // Tab strip left buttons (Toggle Side Panel, Open File) have been removed
    expect(screen.queryByRole('button', { name: 'Toggle Side Panel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open File' })).toBeNull();

    // Top Tools menu contains Detect Common Features, Clone, and Digest & Gel…
    await user.click(screen.getByRole('button', { name: 'Tools' }));
    const toolsMenu = await screen.findByRole('menu');
    expect(toolsMenu.textContent).toContain('Detect Common Features');
    expect(toolsMenu.textContent).toContain('Clone');
    expect(toolsMenu.textContent).toContain('Digest & Gel…');
  });
});
