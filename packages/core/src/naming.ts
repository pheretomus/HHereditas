/**
 * Plasmid / sequence naming rules shared between inline map renaming, properties dialogs,
 * and file-name synchronization.
 *
 * Rules are designed to satisfy Windows file-system constraints and stay safe across shell,
 * Python/R/bioinformatics pipelines, GenBank LOCUS lines, and SnapGene `.dna` filenames:
 *  - No whitespace of any kind (spaces, tabs, newlines).
 *  - Only ASCII letters (`A-Z`, `a-z`), ASCII digits (`0-9`), hyphen (`-`), and underscore (`_`).
 *    (All Windows forbidden characters `\ / : * ? " < > |`, control chars, dots, quotes,
 *    brackets, and shell metacharacters are disallowed.)
 *  - Cannot start with `-` (avoids CLI option-flag ambiguity in scripts).
 *  - Cannot match a Windows reserved device name (`CON`, `PRN`, `AUX`, `NUL`, `COM0`-`COM9`, `LPT0`-`LPT9`).
 *  - Length between 1 and {@link MAX_PLASMID_NAME_LENGTH} characters.
 */

export const MAX_PLASMID_NAME_LENGTH = 120;

const ALLOWED_PLASMID_NAME = /^[A-Za-z0-9_-]+$/;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

export type PlasmidNameInvalidReason =
  | 'empty'
  | 'whitespace'
  | 'too-long'
  | 'leading-hyphen'
  | 'invalid-chars'
  | 'windows-reserved';

export interface PlasmidNameValidation {
  valid: boolean;
  reason?: PlasmidNameInvalidReason;
  message?: string;
}

/** Validate a plasmid / sequence name against coding-safe and Windows filename rules. */
export function validatePlasmidName(name: string): PlasmidNameValidation {
  if (name.length === 0) {
    return { valid: false, reason: 'empty', message: 'Name cannot be empty' };
  }
  if (/\s/.test(name)) {
    return { valid: false, reason: 'whitespace', message: 'Spaces are not allowed (use - or _)' };
  }
  if (name.length > MAX_PLASMID_NAME_LENGTH) {
    return {
      valid: false,
      reason: 'too-long',
      message: `Name must be ${MAX_PLASMID_NAME_LENGTH} characters or fewer`,
    };
  }
  if (name.startsWith('-')) {
    return { valid: false, reason: 'leading-hyphen', message: 'Name cannot start with "-"' };
  }
  if (!ALLOWED_PLASMID_NAME.test(name)) {
    return {
      valid: false,
      reason: 'invalid-chars',
      message: 'Use only A–Z, a–z, 0–9, - and _',
    };
  }
  if (WINDOWS_RESERVED_NAME.test(name)) {
    return {
      valid: false,
      reason: 'windows-reserved',
      message: `"${name}" is a reserved Windows filename`,
    };
  }
  return { valid: true };
}

/** True when `name` satisfies {@link validatePlasmidName}. */
export function isValidPlasmidName(name: string): boolean {
  return validatePlasmidName(name).valid;
}

/**
 * Convert an arbitrary string into a valid plasmid/file stem that passes {@link validatePlasmidName}.
 * Whitespace becomes `_`, disallowed symbols are stripped, leading `-` characters are removed,
 * Windows reserved names receive a `_1` suffix, and the result is bounded to {@link MAX_PLASMID_NAME_LENGTH}.
 */
export function sanitizePlasmidName(raw: string, fallback = 'Untitled'): string {
  const safeFallback = isValidPlasmidName(fallback) ? fallback : 'Untitled';
  let s = raw
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[-_]+|_+$/g, '');
  if (!s) return safeFallback;
  if (s.length > MAX_PLASMID_NAME_LENGTH) {
    s = s.slice(0, MAX_PLASMID_NAME_LENGTH).replace(/_+$/g, '');
  }
  if (!s) return safeFallback;
  if (WINDOWS_RESERVED_NAME.test(s)) {
    s = `${s}_1`;
  }
  return isValidPlasmidName(s) ? s : safeFallback;
}
