import { createHash } from 'node:crypto';

export const sha256Hex = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** Deterministic JSON (sorted keys) so hashes of equal data are equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Deterministic sheet id: the same physical sheet scanned twice (same centre, shift, roll number)
 * always maps to the same id, so duplicates collapse on a unique constraint.
 */
export const deterministicSheetId = (centreCode: string, shiftId: string, rollNumber: string): string =>
  sha256Hex(`${centreCode}|${shiftId}|${rollNumber}`).slice(0, 32);
