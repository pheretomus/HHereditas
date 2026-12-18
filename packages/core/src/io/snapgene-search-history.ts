/**
 * SnapGene search history (packet 0x23): the terms typed into the Find bar of this document,
 * stored as an xz-compressed JSON array (`[]` when nothing was searched).
 */
import { compressXz, decompressXz, isXz } from './xz';
import type { ParseWarning } from './types';

/** Decode packet 0x23; a damaged packet reads as an empty history with a warning. */
export function parseSearchHistoryPacket(payload: Uint8Array, warnings: ParseWarning[]): string[] {
  if (payload.length === 0) return [];
  try {
    const text = new TextDecoder().decode(isXz(payload) ? decompressXz(payload) : payload);
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value)) throw new Error('not an array');
    return value.map((v) => (typeof v === 'string' ? v : JSON.stringify(v)));
  } catch (error) {
    warnings.push({ message: `The search history of the SnapGene file could not be read (${error instanceof Error ? error.message : String(error)}); it starts empty.` });
    return [];
  }
}

/** Encode the search history as packet 0x23. */
export function encodeSearchHistoryPacket(terms: readonly string[]): Uint8Array {
  return compressXz(new TextEncoder().encode(JSON.stringify(terms)));
}
