/**
 * Keeps the enzyme display settings of the app and of the active document's file in step, so
 * that what SnapGene stored (the enzyme set shown, hidden enzymes, custom sets) is what the user
 * sees, and what the user changes here is what SnapGene will see after a save.
 *
 * - When a document becomes active, its `record.enzymeSettings` is loaded into the settings.
 * - When the settings change while a document is active, the document's `enzymeSettings` is
 *   updated (an undoable change: SnapGene stores these settings in the file).
 *
 * Mapping between the two (SnapGene kinds: 3 "Unique 6+ Cutters", 6 a saved custom set, 7
 * "Unsaved Enzyme Set", 13 "Golden Gate Enzymes"):
 *   unique <-> kind 3;  custom <-> kind 6 / 7 with the set's enzymes;  Golden Gate -> custom with
 *   SnapGene's Golden Gate enzymes;  the other displays (unique-dual, common, commercial, none)
 *   -> kind 7 with the enzymes they show, since SnapGene has no built-in set for them.
 */
import { useEffect, useRef } from 'react';
import type { EnzymeSettings, SeqRecord } from '@hhereditas/core';
import { defaultEnzymeSettings, ENZYME_SET_KINDS } from '@hhereditas/core';
import type { EnzymeDisplay } from '../shell';
import type { DocumentState } from '../state/documents';
import { useSettings, type Settings } from '../state/settings';
import { useApp } from '../state/store';
import { displayedSites } from '../state/analysis';

/** SnapGene's built-in "Golden Gate Enzymes" set (Type IIS enzymes used for Golden Gate assembly). */
export const GOLDEN_GATE_ENZYMES = ['AarI', 'BbsI', 'BsaI', 'BsmBI', 'BspQI', 'BtgZI', 'Esp3I', 'PaqCI', 'SapI'];

export interface EnzymeDisplaySettings {
  enzymeDisplay: EnzymeDisplay;
  customEnzymes: string[];
  hiddenEnzymes: string[];
}

/** The display settings a document's file asks for (SnapGene's defaults when it has none). */
export function displaySettingsFromRecord(record: SeqRecord): EnzymeDisplaySettings {
  const e = record.enzymeSettings;
  if (!e) return { enzymeDisplay: 'unique', customEnzymes: [], hiddenEnzymes: [] };
  const hiddenEnzymes = [...e.hidden];
  if (e.setKind === ENZYME_SET_KINDS.unique6) return { enzymeDisplay: 'unique', customEnzymes: [], hiddenEnzymes };
  if (e.setKind === ENZYME_SET_KINDS.goldenGate) return { enzymeDisplay: 'custom', customEnzymes: [...GOLDEN_GATE_ENZYMES], hiddenEnzymes };
  const set = e.customSets.find((s) => s.name === e.setName) ?? e.customSets[0];
  return { enzymeDisplay: 'custom', customEnzymes: [...(set?.enzymeNames ?? [])], hiddenEnzymes };
}

/** The file settings for the app's display settings, keeping what else the record's settings hold. */
export function recordSettingsFor(record: SeqRecord, display: EnzymeDisplaySettings): EnzymeSettings {
  const base = record.enzymeSettings ?? defaultEnzymeSettings();
  const hidden = [...display.hiddenEnzymes];
  if (display.enzymeDisplay === 'unique') {
    return { ...base, setKind: ENZYME_SET_KINDS.unique6, setName: 'Unique 6+ Cutters', hidden, customSets: base.customSets.filter((s) => s.saved) };
  }
  let names: string[];
  if (display.enzymeDisplay === 'custom') names = [...display.customEnzymes];
  else if (display.enzymeDisplay === 'none') names = [];
  else names = [...new Set(displayedSites(record, display.enzymeDisplay).map((s) => s.enzyme))].sort();
  if (display.enzymeDisplay === 'custom' && names.length === GOLDEN_GATE_ENZYMES.length && GOLDEN_GATE_ENZYMES.every((n) => names.includes(n))) {
    return { ...base, setKind: ENZYME_SET_KINDS.goldenGate, setName: 'Golden Gate Enzymes', hidden, customSets: base.customSets.filter((s) => s.saved) };
  }
  // a saved custom set of the file with exactly these enzymes keeps its name
  const saved = base.customSets.find((s) => s.saved && s.enzymeNames && s.enzymeNames.length === names.length && s.enzymeNames.every((n) => names.includes(n)));
  if (saved) return { ...base, setKind: ENZYME_SET_KINDS.custom, setName: saved.name, hidden, customSets: base.customSets.filter((s) => s.saved) };
  return {
    ...base,
    setKind: ENZYME_SET_KINDS.unsaved,
    setName: 'Unsaved Enzyme Set',
    hidden,
    customSets: [...base.customSets.filter((s) => s.saved), { saved: false, name: 'Unsaved Enzyme Set', enzymeNames: names }],
  };
}

function sameDisplay(a: EnzymeDisplaySettings, b: EnzymeDisplaySettings): boolean {
  return a.enzymeDisplay === b.enzymeDisplay && a.customEnzymes.join('\u0000') === b.customEnzymes.join('\u0000') && a.hiddenEnzymes.join('\u0000') === b.hiddenEnzymes.join('\u0000');
}

function sameFileSettings(a: EnzymeSettings | undefined, b: EnzymeSettings): boolean {
  if (!a) return false;
  const sets = (s: EnzymeSettings) => JSON.stringify(s.customSets);
  return a.setKind === b.setKind && a.setName === b.setName && a.hidden.join('\u0000') === b.hidden.join('\u0000') && sets(a) === sets(b);
}

const pick = (s: Settings): EnzymeDisplaySettings => ({ enzymeDisplay: s.enzymeDisplay, customEnzymes: s.customEnzymes, hiddenEnzymes: s.hiddenEnzymes });

/** Two-way sync between the settings and the active document (see the module notes). */
export function useEnzymeSettingsSync(doc: DocumentState | null): void {
  const docId = doc?.id ?? null;
  const record = doc?.record ?? null;
  const settings = useSettings();
  const loadedFor = useRef<string | null>(null);

  // document activated: load its settings
  useEffect(() => {
    if (!record || !docId) return;
    if (loadedFor.current === docId) return;
    loadedFor.current = docId;
    const wanted = displaySettingsFromRecord(record);
    if (!sameDisplay(wanted, pick(useSettings.getState()))) useSettings.getState().update(wanted);
  }, [docId, record]);

  // settings changed: write them into the document
  useEffect(() => {
    if (!record || !docId || loadedFor.current !== docId) return;
    const display = pick(settings);
    if (sameDisplay(display, displaySettingsFromRecord(record))) return;
    const next = recordSettingsFor(record, display);
    if (sameFileSettings(record.enzymeSettings, next)) return;
    useApp.getState().change((r) => ({ ...r, enzymeSettings: next }), 'Enzyme Settings');
  }, [settings.enzymeDisplay, settings.customEnzymes, settings.hiddenEnzymes, docId, record, settings]);
}
