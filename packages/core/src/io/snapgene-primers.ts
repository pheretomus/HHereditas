/**
 * SnapGene `<Primers>` XML (packet 0x05) <-> {@link Primer}.
 *
 *   <Primers nextValidID="1">
 *     <HybridizationParams minContinuousMatchLen="10" allowMismatch="1" minMeltingTemperature="40" .../>
 *     <Primer recentID="0" name="M13 Forward" sequence="TGTAAAACGACGGCCAGT" description="..."
 *             dateAdded="2023-01-22T18:09:42Z">
 *       <BindingSite location="..." boundStrand="0" .../>
 *     </Primer>
 *   </Primers>
 *
 * Binding sites stored in the file are ignored: HHereditas computes them from the sequence
 * (see types.ts `Primer`). Source: fixtures; Biopython SnapGeneIO; sgffp format spec.
 */
import { IUPAC_DNA, normalizeDna } from '../seq/alphabet';
import { newId } from '../seq/id';
import type { Primer, SnapGeneDetails } from '../types';
import type { ParseWarning } from './types';
import { childElements, richTextToPlain, storeOneLine, xmlElement, type XmlElement } from './snapgene-markup';
import { clip, listCharacters } from './snapgene-messages';

/**
 * Normalize a primer sequence with `normalizeDna` (uppercase IUPAC, 'U' -> 'T') and list every
 * non-whitespace character it removed (including the digits and separators that
 * `normalizeDna` drops silently), so that callers can report them.
 */
function cleanPrimerSequence(raw: string): { seq: string; removed: string[] } {
  const { seq } = normalizeDna(raw);
  const removed = new Set<string>();
  for (const ch of raw) {
    if (/\s/.test(ch)) continue;
    const upper = ch.toUpperCase();
    if (IUPAC_DNA[upper === 'U' ? 'T' : upper] === undefined) removed.add(ch);
  }
  return { seq, removed: [...removed] };
}

/**
 * Hybridization parameters written with the primers: the values found in every fixture
 * written by recent SnapGene versions (e.g. sample-f.dna, sample-hybridization-params.dna).
 * They only steer how SnapGene itself searches for binding sites.
 */
const HYBRIDIZATION_PARAMS: ReadonlyArray<readonly [string, string]> = [
  ['minContinuousMatchLen', '10'],
  ['allowMismatch', '1'],
  ['minMeltingTemperature', '40'],
  ['showAdditionalFivePrimeMatches', '1'],
  ['minimumFivePrimeAnnealing', '15'],
];

/**
 * Read the primers of a `<Primers>` element. Sequences are normalized to uppercase IUPAC
 * ('U' -> 'T'); characters that are not nucleotide codes are dropped with a warning, and a
 * primer without any valid base is skipped. An empty description (SnapGene writes an empty
 * HTML document) is omitted.
 */
export function parsePrimers(root: XmlElement, warnings: ParseWarning[], details?: SnapGeneDetails): Primer[] {
  const primers: Primer[] = [];
  if (details) {
    const next = Number.parseInt(root.attributes.get('nextValidID') ?? '', 10);
    if (Number.isInteger(next)) details.nextPrimerId = next;
    const params = childElements(root, 'HybridizationParams')[0];
    if (params) details.hybridizationParams = Object.fromEntries(params.attributes);
  }
  childElements(root, 'Primer').forEach((element, index) => {
    const name = richTextToPlain(element.attributes.get('name') ?? '', 'line') || `Primer ${index + 1}`;
    const { seq, removed } = cleanPrimerSequence(element.attributes.get('sequence') ?? '');
    if (removed.length > 0) {
      warnings.push({ message: `Primer "${clip(name)}": removed characters that are not nucleotide codes (${listCharacters(removed)}).` });
    }
    if (seq === '') {
      warnings.push({ message: `Primer "${clip(name)}" has no sequence; skipped.` });
      return;
    }
    const description = richTextToPlain(element.attributes.get('description') ?? '', 'line');
    const hidden = element.attributes.get('visible') === '0';
    const dateAdded = element.attributes.get('dateAdded');
    const primer: Primer = {
      id: newId('p'),
      name,
      sequence: seq,
      ...(description !== '' ? { description } : {}),
      ...(hidden ? { hidden } : {}),
      ...(dateAdded && ISO_SECONDS.test(dateAdded) ? { dateAdded } : {}),
    };
    primers.push(primer);
    if (details) {
      const recentId = Number.parseInt(element.attributes.get('recentID') ?? '', 10);
      const rawSequence = element.attributes.get('sequence') ?? '';
      const rawDescription = element.attributes.get('description');
      const bindingSites = childElements(element, 'BindingSite').map((site) => ({
        attributes: Object.fromEntries(site.attributes),
        components: childElements(site, 'Component').map((c) => Object.fromEntries(c.attributes)),
      }));
      details.primers[primer.id] = {
        id: Number.isInteger(recentId) ? recentId : index,
        ...(rawSequence !== seq ? { sequence: rawSequence } : {}),
        ...(rawDescription !== undefined && rawDescription !== (primer.description ?? '') ? { description: rawDescription } : {}),
        ...(bindingSites.length > 0 ? { bindingSites } : {}),
      };
    }
  });
  return primers;
}

const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** ISO 8601 UTC timestamp without milliseconds, as in SnapGene's `dateAdded` ("2023-01-22T18:09:42Z"). */
function isoSeconds(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/**
 * Build the `<Primers>` packet text. Primer sequences are written in uppercase IUPAC
 * (invalid characters are dropped with a warning; primers left empty are not written).
 * No `<BindingSite>` elements are written, because HHereditas does not store binding sites
 * (they are computed); how SnapGene displays primers without them has not been verified.
 * Names and descriptions whose line breaks or spacing will not read back are listed in `changedText`.
 */
export function buildPrimersXml(primers: readonly Primer[], now: Date, warnings: ParseWarning[], changedText: string[] = [], options: { keepTimestamps?: boolean; details?: SnapGeneDetails } = {}): string {
  // a primer without a known date gets the save time, except in a molecule that is not being saved (a history ancestor)
  const dateAdded = options.keepTimestamps ? undefined : isoSeconds(now);
  const details = options.details;
  const storedIds = primers.map((p) => details?.primers[p.id]?.id);
  const keepIds = storedIds.every((id) => id !== undefined) && new Set(storedIds).size === storedIds.length;
  const written: string[] = [];
  let maxId = -1;
  primers.forEach((primer, index) => {
    const name = primer.name.trim() || `Primer ${index + 1}`;
    const { seq, removed } = cleanPrimerSequence(primer.sequence);
    if (removed.length > 0) {
      warnings.push({ message: `Primer "${clip(name)}": characters that are not nucleotide codes were not written (${listCharacters(removed)}).` });
    }
    if (seq === '') {
      warnings.push({ message: `Primer "${clip(name)}" has no sequence; not written.` });
      return;
    }
    const who = `Primer "${clip(name)}"`;
    const d = details?.primers[primer.id];
    const recentId = keepIds ? d!.id : written.length;
    maxId = Math.max(maxId, recentId);
    // SnapGene's own forms are written back while they still denote the record's values
    const sequence = d?.sequence !== undefined && cleanPrimerSequence(d.sequence).seq === seq ? d.sequence : seq;
    const plainDescription = primer.description !== undefined && primer.description.trim() !== '' ? primer.description.trim() : undefined;
    const description =
      d?.description !== undefined && richTextToPlain(d.description, 'line') === (plainDescription ?? '')
        ? d.description
        : plainDescription !== undefined
          ? storeOneLine(plainDescription, `${who} description`, changedText)
          : undefined;
    const sites = (d?.bindingSites ?? [])
      .map((site) => xmlElement('BindingSite', Object.entries(site.attributes), site.components.map((c) => xmlElement('Component', Object.entries(c))).join('')))
      .join('');
    written.push(
      xmlElement(
        'Primer',
        [
          ['recentID', String(recentId)],
          ['name', storeOneLine(name, `${who} name`, changedText)],
          ['sequence', sequence],
          ['description', description],
          ['visible', primer.hidden ? '0' : undefined],
          // a primer SnapGene stored without a date keeps none; a new primer gets the save time
          ['dateAdded', primer.dateAdded ?? (d ? undefined : dateAdded)],
        ],
        sites || undefined,
      ),
    );
  });
  const params = details?.hybridizationParams ? Object.entries(details.hybridizationParams) : HYBRIDIZATION_PARAMS;
  const content = xmlElement('HybridizationParams', params) + written.join('');
  const nextValidId = keepIds && details?.nextPrimerId !== undefined && details.nextPrimerId > maxId ? details.nextPrimerId : maxId + 1;
  return `<?xml version="1.0"?>${xmlElement('Primers', [['nextValidID', String(nextValidId)]], content)}\n`;
}
