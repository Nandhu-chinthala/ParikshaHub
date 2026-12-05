import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { canonicalJson } from '@parikshahub/domain';

/**
 * SCANNING HUB SIMULATOR. Generates fictional answer-sheet images (real, valid PNGs) with machine-read answers, and uploads
 * them to the examination service in chunks with injectable faults. Everything is deterministic for a given seed.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf: Buffer): number => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** A small greyscale PNG whose pixels are derived from `seedText` so each sheet image (and checksum) is unique. */
export function makeSheetPng(seedText: string, w = 64, h = 96): Buffer {
  const rnd = mulberry32(parseInt(createHash('sha256').update(seedText).digest('hex').slice(0, 8), 16));
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w + 1)] = 0; for (let x = 0; x < w; x++) raw[y * (w + 1) + 1 + x] = rnd() < 0.08 ? 40 : 245; }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export interface SimSheet { rollNumber: string; imageBase64: string; responses: Record<string, string | null> }

export interface GenerateOptions {
  seed: number;
  rollNumbers: string[];
  questions?: number;
  /** Indexes (into rollNumbers) whose image is CORRUPT (truncated PNG) - they must be quarantined, not block the batch. */
  corruptIndexes?: number[];
  /** Probability a question is left blank. */
  blankRate?: number;
  /** Optional answer key (question -> accepted letters) so tests can control scores: share of correct answers. */
  correctShare?: number;
  key?: Record<number, string[]>;
}

export function generateSheets(o: GenerateOptions): SimSheet[] {
  const rnd = mulberry32(o.seed);
  const n = o.questions ?? 150;
  const corrupt = new Set(o.corruptIndexes ?? []);
  return o.rollNumbers.map((roll, i) => {
    const responses: Record<string, string | null> = {};
    const skill = o.correctShare ?? 0.3 + rnd() * 0.5;
    for (let q = 1; q <= n; q++) {
      if (rnd() < (o.blankRate ?? 0.1)) { responses[String(q)] = null; continue; }
      const accepted = o.key?.[q];
      if (accepted && rnd() < skill) responses[String(q)] = accepted[0]!;
      else responses[String(q)] = ['A', 'B', 'C', 'D'][Math.floor(rnd() * 4)]!;
    }
    let png = makeSheetPng(`${o.seed}:${roll}`);
    if (corrupt.has(i)) png = png.subarray(0, Math.floor(png.length / 2)); // truncated => unreadable
    return { rollNumber: roll, imageBase64: png.toString('base64'), responses };
  });
}

export class SimulatedNetworkError extends Error {}

export interface UploadFaults {
  /** After successfully sending this many chunks, drop the connection (throws). Re-run with the same batchKey to RESUME. */
  breakAfterChunks?: number;
  /** Probability a single request fails (timeout/reset) and must be retried - "poor network". */
  failRate?: number;
  /** Probability a chunk body is corrupted in transit (server answers 422; hub re-sends). */
  corruptRate?: number;
  /** Seed for the fault generator => the same faults happen on every run. */
  seed?: number;
  maxRetries?: number;
}

export interface UploadOptions {
  apiBase: string;
  token: string;
  batchKey: string;
  centreId: string;
  shiftId: string;
  sheets: SimSheet[];
  chunkSize?: number;
  faults?: UploadFaults;
  fetchFn?: typeof fetch;
  log?: (msg: string) => void;
}

export interface UploadResult { batchId: string; chunksSent: number; chunksSkipped: number; retries: number; duplicateBatch: boolean; completed: boolean; completion?: Record<string, unknown> }

/** Uploads (or resumes) a batch. Safe to call again with the same batchKey after ANY failure. */
export async function uploadBatch(o: UploadOptions): Promise<UploadResult> {
  const f = o.faults ?? {};
  const rnd = mulberry32(f.seed ?? 1);
  const doFetch = o.fetchFn ?? fetch;
  const chunkSize = o.chunkSize ?? 20;
  const log = o.log ?? (() => undefined);
  const chunks: SimSheet[][] = [];
  for (let i = 0; i < o.sheets.length; i += chunkSize) chunks.push(o.sheets.slice(i, i + chunkSize));
  let retries = 0;

  const call = async (method: string, path: string, body?: unknown, mutate = false): Promise<{ status: number; json: any }> => {
    for (let attempt = 0; ; attempt++) {
      try {
        if (rnd() < (f.failRate ?? 0)) throw new SimulatedNetworkError('connection reset');
        const raw = body === undefined ? undefined : JSON.stringify(body);
        const sent = raw && mutate && rnd() < (f.corruptRate ?? 0) ? raw.replace(/A/, 'B') : raw; // flip a byte in transit
        const res = await doFetch(`${o.apiBase}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${o.token}` }, body: sent });
        const text = await res.text();
        const json = text ? JSON.parse(text) : {};
        if (res.status === 422 || res.status >= 500) throw new SimulatedNetworkError(`server said ${res.status}`);
        return { status: res.status, json };
      } catch (err) {
        if (!(err instanceof SimulatedNetworkError) && !(err instanceof TypeError)) throw err;
        retries++;
        if (attempt >= (f.maxRetries ?? 8)) throw err;
        await new Promise((r) => setTimeout(r, Math.min(200, 10 * 2 ** attempt)));
      }
    }
  };

  const opened = await call('POST', '/scan/batches', { batchKey: o.batchKey, centreId: o.centreId, shiftId: o.shiftId, expectedChunks: chunks.length, expectedSheets: o.sheets.length });
  if (opened.status >= 400) throw new Error(`open batch failed: ${JSON.stringify(opened.json)}`);
  const batchId: string = opened.json.batchId;
  if (opened.json.duplicateOfCompletedBatch) { log(`batch ${o.batchKey} was already uploaded - nothing to do`); return { batchId, chunksSent: 0, chunksSkipped: chunks.length, retries, duplicateBatch: true, completed: true }; }
  const have = new Set<number>(opened.json.receivedChunks);
  let sent = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (have.has(i)) continue;
    if (f.breakAfterChunks !== undefined && sent >= f.breakAfterChunks) throw new SimulatedNetworkError(`connection lost after ${sent} chunks`);
    const sheets = chunks[i]!;
    const body = { checksum: createHash('sha256').update(canonicalJson(sheets)).digest('hex'), sheets };
    const r = await call('PUT', `/scan/batches/${batchId}/chunks/${i}`, body, true);
    if (r.status >= 400) throw new Error(`chunk ${i} rejected: ${JSON.stringify(r.json)}`);
    sent++;
    log(`chunk ${i + 1}/${chunks.length} ok`);
  }
  const done = await call('POST', `/scan/batches/${batchId}/complete`, {});
  if (done.status >= 400) throw new Error(`complete failed: ${JSON.stringify(done.json)}`);
  return { batchId, chunksSent: sent, chunksSkipped: chunks.length - sent, retries, duplicateBatch: false, completed: true, completion: done.json };
}
