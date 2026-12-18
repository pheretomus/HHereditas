import { describe, expect, it } from 'vitest';
import { makeRecord, ENZYME_SET_KINDS } from '@hhereditas/core';
import { displaySettingsFromRecord, GOLDEN_GATE_ENZYMES, recordSettingsFor } from '../enzymeSettingsSync';

const base = () => makeRecord({ seq: 'GAATTCGGATCCAAGCTTGCGGCCGC'.repeat(10), topology: 'circular' });

describe('enzyme settings <-> SnapGene file', () => {
  it('reads the file\'s enzyme set, hidden enzymes and custom set', () => {
    const r = { ...base(), enzymeSettings: { setKind: 3, setName: 'Unique 6+ Cutters', minOrfCodons: 75, hidden: ['EcoRI'], customSets: [] } };
    expect(displaySettingsFromRecord(r)).toEqual({ enzymeDisplay: 'unique', customEnzymes: [], hiddenEnzymes: ['EcoRI'] });
    const c = { ...base(), enzymeSettings: { setKind: 6, setName: 'Mine', minOrfCodons: 75, hidden: [], customSets: [{ saved: true, name: 'Mine', enzymeNames: ['BamHI', 'HindIII'] }] } };
    expect(displaySettingsFromRecord(c)).toEqual({ enzymeDisplay: 'custom', customEnzymes: ['BamHI', 'HindIII'], hiddenEnzymes: [] });
    const g = { ...base(), enzymeSettings: { setKind: 13, setName: 'Golden Gate Enzymes', minOrfCodons: 75, hidden: [], customSets: [] } };
    expect(displaySettingsFromRecord(g).customEnzymes).toEqual(GOLDEN_GATE_ENZYMES);
    expect(displaySettingsFromRecord(base())).toEqual({ enzymeDisplay: 'unique', customEnzymes: [], hiddenEnzymes: [] });
  });

  it('writes the app\'s display back as SnapGene settings', () => {
    const r = base();
    const unique = recordSettingsFor(r, { enzymeDisplay: 'unique', customEnzymes: [], hiddenEnzymes: ['EcoRI'] });
    expect(unique.setKind).toBe(ENZYME_SET_KINDS.unique6);
    expect(unique.hidden).toEqual(['EcoRI']);
    const custom = recordSettingsFor(r, { enzymeDisplay: 'custom', customEnzymes: ['BamHI', 'HindIII'], hiddenEnzymes: [] });
    expect(custom.setKind).toBe(ENZYME_SET_KINDS.unsaved);
    expect(custom.customSets).toEqual([{ saved: false, name: 'Unsaved Enzyme Set', enzymeNames: ['BamHI', 'HindIII'] }]);
    const gg = recordSettingsFor(r, { enzymeDisplay: 'custom', customEnzymes: [...GOLDEN_GATE_ENZYMES], hiddenEnzymes: [] });
    expect(gg.setKind).toBe(ENZYME_SET_KINDS.goldenGate);
    const none = recordSettingsFor(r, { enzymeDisplay: 'none', customEnzymes: [], hiddenEnzymes: [] });
    expect(none.customSets[0]).toEqual({ saved: false, name: 'Unsaved Enzyme Set', enzymeNames: [] });
    // a saved set of the file with the same enzymes keeps its name
    const withSaved = { ...r, enzymeSettings: { setKind: 3, setName: 'Unique 6+ Cutters', minOrfCodons: 75, hidden: [], customSets: [{ saved: true, name: 'Mine', enzymeNames: ['BamHI', 'HindIII'] }] } };
    const back = recordSettingsFor(withSaved, { enzymeDisplay: 'custom', customEnzymes: ['HindIII', 'BamHI'], hiddenEnzymes: [] });
    expect(back.setKind).toBe(ENZYME_SET_KINDS.custom);
    expect(back.setName).toBe('Mine');
    // round trip: what is written reads back as the same display
    expect(displaySettingsFromRecord({ ...r, enzymeSettings: custom })).toEqual({ enzymeDisplay: 'custom', customEnzymes: ['BamHI', 'HindIII'], hiddenEnzymes: [] });
  });
});
