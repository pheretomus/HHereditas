// @vitest-environment jsdom
import '../../../shell/__tests__/setup';
import { makeFeature, makeRecord, type SnapGeneHistory } from '@hhereditas/core';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { useApp } from '../../../state/store';
import { HistoryView, countHistoryNodes, formatHistoryOperation, formatInputSummary } from '../HistoryView';

afterEach(() => {
  cleanup();
  useApp.setState({ documents: [], activeId: null, sheet: null, sheetOptions: {}, status: null });
});

function makeHistoryFixture(): SnapGeneHistory {
  const vectorAncestor = makeRecord({
    name: 'pUC19.dna',
    seq: 'ATGCGTACGTAGCTAGCTAG',
    topology: 'circular',
    features: [
      makeFeature({ type: 'CDS', name: 'AmpR', strand: 1, segments: [{ start: 0, end: 12 }] }),
    ],
    meta: { extras: { LastModified: '2026.1.12' } },
  });
  const insertAncestor = makeRecord({
    name: 'GFP_PCR.dna',
    seq: 'GATTACAGATTACA',
    topology: 'linear',
    features: [
      makeFeature({ type: 'CDS', name: 'GFP', strand: 1, segments: [{ start: 0, end: 14 }] }),
    ],
    meta: { extras: { LastModified: '2026.2.1' } },
  });
  return {
    root: {
      id: 2,
      name: 'pUC19-GFP.dna',
      seqLength: 34,
      circular: true,
      strandedness: 'double',
      operation: 'gibsonAssembly',
      attributes: {},
      inputSummaries: [{ manipulation: 'replace', val1: '10', val2: '15' }],
      oligos: [{ name: 'GFP_Fwd', sequence: 'GATTACA' }],
      children: [
        {
          id: 0,
          name: 'pUC19.dna',
          seqLength: 20,
          circular: true,
          strandedness: 'double',
          operation: 'invalid',
          attributes: { resurrectable: '2' },
          children: [],
        },
        {
          id: 1,
          name: 'GFP_PCR.dna',
          seqLength: 14,
          circular: false,
          strandedness: 'double',
          operation: 'amplifyFragment',
          attributes: { resurrectable: '2' },
          oligos: [
            { name: 'GFP_Fwd', sequence: 'GATTACA' },
            { name: 'GFP_Rev', sequence: 'TGTAATC' },
          ],
          children: [],
        },
      ],
    },
    files: [
      { id: 0, bases: { kind: 'explicit' }, record: vectorAncestor },
      { id: 1, bases: { kind: 'manipulation', manipulation: { properties: {}, redo: [], undo: [] } }, record: insertAncestor },
    ],
  };
}

describe('HistoryView helpers', () => {
  it('formats SnapGene operation codes and input summaries (1-based)', () => {
    expect(formatHistoryOperation('invalid')).toBe('Starting Molecule');
    expect(formatHistoryOperation('amplifyFragment')).toBe('PCR Amplification');
    expect(formatHistoryOperation('customCloningOp')).toBe('Custom Cloning Op');
    expect(formatInputSummary({ manipulation: 'insertAt', val1: '5370' })).toBe('Insert at bp 5,371');
    expect(formatInputSummary({ manipulation: 'replace', val1: '9', val2: '11' })).toBe('Replace bp 10..12 (3 bp)');
    expect(formatInputSummary({ manipulation: 'remove', val1: '0', val2: '4' })).toBe('Delete bp 1..5 (5 bp)');
  });
});

describe('HistoryView component', () => {
  it('renders the SnapGene cloning history tree, shows details, and opens an ancestor as a new document', async () => {
    const user = userEvent.setup();
    const history = makeHistoryFixture();
    expect(countHistoryNodes(history.root)).toBe(3);

    const rec = makeRecord({
      name: 'pUC19-GFP',
      seq: 'ATGCGTACGTAGCTAGCTAGGATTACAGATTACA',
      topology: 'circular',
      history,
    });
    useApp.getState().openRecords([rec]);
    const doc = useApp.getState().documents[0];

    render(<HistoryView doc={doc} />);

    // Cloning history mode is shown by default when record.history exists
    expect(screen.getByRole('tree', { name: /Cloning history tree/i })).toBeTruthy();
    expect(screen.getByText(/3 molecules · 2 embedded ancestors/i)).toBeTruthy();
    expect(screen.getAllByText('Gibson Assembly').length).toBeGreaterThan(0);
    expect(screen.getByText('pUC19')).toBeTruthy();
    expect(screen.getByText('GFP_PCR')).toBeTruthy();

    // Selecting an ancestor updates the detail pane and allows opening it as a new tab
    await user.click(screen.getByText('GFP_PCR'));
    expect(screen.getByText('Oligos / Primers Used (2)')).toBeTruthy();
    expect(screen.getByText('TGTAATC')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /Open as New Document/i }));
    const docs = useApp.getState().documents;
    expect(docs).toHaveLength(2);
    expect(docs[1].record.name).toBe('GFP_PCR');
    expect(docs[1].record.seq).toBe('GATTACAGATTACA');
    expect(docs[1].record.topology).toBe('linear');
    expect(docs[1].id).not.toBe(doc.id);

    // Switching to Session Edits shows the undo/redo table
    await user.click(screen.getByRole('radio', { name: /Session Edits/i }));
    expect(screen.getByText('Saved / Initial')).toBeTruthy();
  });

  it('shows the session edit stack with a notice when no SnapGene cloning history is present', () => {
    const rec = makeRecord({ name: 'pPlain', seq: 'ATGCGTACGTAG', topology: 'circular' });
    useApp.getState().openRecords([rec]);
    useApp.getState().applyEdit({ kind: 'insert', gap: 0, bases: 'AA' });
    const doc = useApp.getState().documents[0];

    render(<HistoryView doc={doc} />);

    expect(screen.getByText(/No embedded SnapGene cloning history/i)).toBeTruthy();
    expect(screen.getByText('Typing')).toBeTruthy();
    expect(screen.getByText('Edited (Unsaved)')).toBeTruthy();
  });
});
