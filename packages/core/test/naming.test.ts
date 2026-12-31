import { describe, expect, it } from 'vitest';
import {
  isValidPlasmidName,
  MAX_PLASMID_NAME_LENGTH,
  sanitizePlasmidName,
  validatePlasmidName,
} from '../src/naming';

describe('validatePlasmidName', () => {
  it('accepts alphanumeric names with hyphens and underscores', () => {
    for (const valid of [
      'pUC19',
      'pET-28a',
      'pFA6a-kanMX6',
      'TALED_Right-ND1_CseDa01_G384N-UGI',
      '_draft_01',
      '2u_ori',
      'CON_1',
      'NUL-plasmid',
      'a'.repeat(MAX_PLASMID_NAME_LENGTH),
    ]) {
      expect(validatePlasmidName(valid)).toEqual({ valid: true });
      expect(isValidPlasmidName(valid)).toBe(true);
    }
  });

  it('rejects empty strings', () => {
    const res = validatePlasmidName('');
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('empty');
  });

  it('rejects any whitespace (spaces, tabs, newlines)', () => {
    for (const bad of ['pUC 19', ' pUC19', 'pUC19 ', 'pUC\t19', 'pUC\n19']) {
      const res = validatePlasmidName(bad);
      expect(res.valid).toBe(false);
      expect(res.reason).toBe('whitespace');
    }
  });

  it('rejects Windows illegal filename chars and coding special symbols', () => {
    const forbidden = [
      'pUC19.dna',
      'pUC/19',
      'pUC\\19',
      'pUC:19',
      'pUC*19',
      'pUC?19',
      'pUC"19',
      'pUC<19>',
      'pUC|19',
      'pUC(19)',
      'pUC+19',
      'pUC@19',
      'pUC#19',
      'pUC$19',
      'pUC%19',
      'pUC&19',
      "pUC'19",
      'pUC,19',
      'pUC;19',
      '플라스미드',
    ];
    for (const bad of forbidden) {
      const res = validatePlasmidName(bad);
      expect(res.valid).toBe(false);
      expect(res.reason).toBe('invalid-chars');
    }
  });

  it('rejects leading hyphens to prevent CLI flag ambiguity', () => {
    const res = validatePlasmidName('-pUC19');
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('leading-hyphen');
  });

  it('rejects Windows reserved device names case-insensitively', () => {
    for (const reserved of ['CON', 'con', 'Prn', 'AUX', 'nul', 'COM1', 'com9', 'COM0', 'LPT1', 'lpt9']) {
      const res = validatePlasmidName(reserved);
      expect(res.valid).toBe(false);
      expect(res.reason).toBe('windows-reserved');
    }
  });

  it('rejects names exceeding MAX_PLASMID_NAME_LENGTH', () => {
    const res = validatePlasmidName('p'.repeat(MAX_PLASMID_NAME_LENGTH + 1));
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('too-long');
  });
});

describe('sanitizePlasmidName', () => {
  it('converts arbitrary strings into valid coding/Windows-safe names', () => {
    expect(sanitizePlasmidName('my plasmid (v1.2)')).toBe('my_plasmid_v1_2');
    expect(sanitizePlasmidName('  --pUC 19 / GFP?  ')).toBe('pUC_19_GFP');
    expect(sanitizePlasmidName('CON')).toBe('CON_1');
    expect(sanitizePlasmidName('nul')).toBe('nul_1');
    expect(sanitizePlasmidName('   ***   ')).toBe('Untitled');
    expect(sanitizePlasmidName('a'.repeat(MAX_PLASMID_NAME_LENGTH + 30)).length).toBe(MAX_PLASMID_NAME_LENGTH);
  });
});
