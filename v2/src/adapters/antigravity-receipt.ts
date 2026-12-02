import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const RECEIPT_SCHEMAS: ReadonlyMap<string, number> = new Map([['1.5.18', 1], ['1.5.19', 1]]);
export function antigravityReceiptSchema(version: string | undefined): number | undefined {
  return version === undefined ? undefined : RECEIPT_SCHEMAS.get(version);
}
export const ANTIGRAVITY_RECEIPT_SOURCE = 'antigravity-local-generation';
const SESSION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max|ultra)$/;
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const MAX_STEPS = 256;
const MODEL_STEP = 15;
const USER_STEP = 14;
const DONE = 3;

type Receipt = { source: typeof ANTIGRAVITY_RECEIPT_SOURCE; model: string; effort: string | null; step: number; schema: 1 };
type Evidence = Receipt | { reason: string };
type Step = { idx: number; step_type: number; status: number; step_payload: Uint8Array | null };
type Field = { number: number; value: number | Buffer };

function varint(bytes: Buffer, start: number): [number, number] {
  let value = 0;
  let index = start;
  for (let shift = 0; shift < 70 && index < bytes.length; shift += 7) {
    const next = bytes[index++];
    value += (next & 127) * 2 ** shift;
    if (!(next & 128)) return [value, index];
  }
  throw new Error('Invalid Antigravity record');
}

function* fields(bytes: Buffer): Iterable<Field> {
  let cursor = 0;
  while (cursor < bytes.length) {
    const [tag, afterTag] = varint(bytes, cursor);
    const number = Math.floor(tag / 8);
    cursor = afterTag;
    if (!Number.isSafeInteger(tag) || number < 1) throw new Error('Invalid Antigravity field');
    const wire = tag % 8;
    if (wire === 0) {
      const [value, next] = varint(bytes, cursor);
      cursor = next;
      yield { number, value };
      continue;
    }
    let size: number;
    if (wire === 2) [size, cursor] = varint(bytes, cursor);
    else if (wire === 1) size = 8;
    else if (wire === 5) size = 4;
    else throw new Error('Unknown Antigravity field type');
    if (!Number.isSafeInteger(size) || size > bytes.length - cursor) throw new Error('Truncated Antigravity field');
    if (wire === 2) yield { number, value: bytes.subarray(cursor, cursor + size) };
    cursor += size;
  }
}

function buffers(bytes: Buffer, field: number): Buffer[] {
  return Array.from(fields(bytes)).flatMap(item => item.number === field && Buffer.isBuffer(item.value) ? [item.value] : []);
}

function singleBuffer(bytes: Buffer, field: number): Buffer | undefined {
  const values = buffers(bytes, field);
  return values.length === 1 ? values[0] : undefined;
}

function generation(data: Buffer) {
  const modelRecord = singleBuffer(data, 1);
  const packedIndices = singleBuffer(data, 2);
  if (!modelRecord || !packedIndices?.length) return null;
  const model = singleBuffer(modelRecord, 19)?.toString('utf8');
  const displayName = singleBuffer(modelRecord, 21)?.toString('utf8');
  if (!model || !MODEL_ID.test(model)) return null;
  const indices: number[] = [];
  for (let cursor = 0; cursor < packedIndices.length;) {
    const [value, next] = varint(packedIndices, cursor);
    if (!Number.isSafeInteger(value) || indices.length === MAX_STEPS) return null;
    indices.push(value);
    cursor = next;
  }
  const displayEffort = /\((minimal|low|medium|high|xhigh|max|ultra)\)$/i.exec(displayName ?? '')?.[1].toLowerCase();
  return { model, indices, effort: EFFORT_SUFFIX.exec(model)?.[1] ?? displayEffort ?? null };
}

function sessionFile(root: string, ...parts: string[]): string | null {
  const expected = path.join(root, ...parts);
  const actual = fs.realpathSync(expected);
  const exact = process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  return exact && fs.statSync(actual).isFile() ? actual : null;
}

function modelLabels(file: string): Map<number, string> {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size > MAX_RECORD_BYTES) throw new Error('Oversized Antigravity transcript');
    const bytes = Buffer.alloc(size);
    const read = fs.readSync(fd, bytes);
    const labels = new Map<number, string>();
    for (const line of bytes.subarray(0, read).toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row?.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL' || row.status !== 'DONE') continue;
      if (!Number.isSafeInteger(row.step_index) || typeof row.model !== 'string' || !MODEL_ID.test(row.model)
          || labels.has(row.step_index)) throw new Error('Ambiguous Antigravity model step');
      labels.set(row.step_index, row.model);
    }
    return labels;
  } finally { fs.closeSync(fd); }
}

export function inspectAntigravityReceipt(root: string, sessionId: string, prompt: string, answer: string): Evidence {
  if (!SESSION_ID.test(sessionId)) return { reason: 'invalid_session_id' };
  if (!prompt.trim() || !answer.trim()) return { reason: 'missing_prompt_or_answer' };
  let db: DatabaseSync | undefined;
  try {
    root = fs.realpathSync(root);
    const database = sessionFile(root, 'conversations', sessionId + '.db');
    const transcript = sessionFile(root, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!database || !transcript) return { reason: 'invalid_session_path' };
    const before = fs.statSync(database);
    const walPath = database + '-wal';
    const wal = fs.statSync(walPath, { throwIfNoEntry: false });
    if (before.size > 4 * MAX_RECORD_BYTES || (wal?.size ?? 0) > 4 * MAX_RECORD_BYTES)
      return { reason: 'oversized_session_database' };
    // A closed database in WAL mode can require write access to create its shared-memory file.
    // Use the immutable read only when there is no WAL, and discard it if the file changes.
    const databaseUrl = pathToFileURL(database);
    if (!wal) databaseUrl.searchParams.set('immutable', '1');
    db = new DatabaseSync(databaseUrl, { readOnly: true, timeout: 0 });
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 1) return { reason: 'unsupported_storage_schema' };
    const identity = db.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 2').all();
    if (identity.length !== 1 || (identity[0].trajectory_id !== sessionId && identity[0].cascade_id !== sessionId))
      return { reason: 'session_identity_mismatch' };
    const steps = db.prepare(`SELECT idx, step_type, status, CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload
      FROM steps WHERE step_type IN (?, ?) ORDER BY idx LIMIT ?`).all(MAX_RECORD_BYTES, USER_STEP, MODEL_STEP, MAX_STEPS + 1) as Step[];
    const input = steps.filter(step => step.step_type === USER_STEP);
    const outputs = steps.filter(step => step.step_type === MODEL_STEP);
    if (input.length !== 1 || input[0].idx !== steps[0]?.idx || input[0].status !== DONE || !input[0].step_payload
        || !Buffer.from(input[0].step_payload).includes(Buffer.from(prompt))) return { reason: 'prompt_mismatch' };
    if (!outputs.length || steps.length > MAX_STEPS || outputs.some(step => step.status !== DONE || !step.step_payload))
      return { reason: 'incomplete_model_steps' };
    const labels = modelLabels(transcript);
    const model = labels.get(outputs[0].idx);
    if (!model || labels.size !== outputs.length || outputs.some(step => labels.get(step.idx) !== model))
      return { reason: 'ambiguous_step_model' };
    const text = outputs.map(step => {
      const planner = singleBuffer(Buffer.from(step.step_payload!), 20);
      return planner ? singleBuffer(planner, 1)?.toString('utf8') : undefined;
    });
    if (text.some(part => part === undefined) || text.join('').trim() !== answer.trim()) return { reason: 'answer_mismatch' };
    const records = db.prepare(`SELECT CASE WHEN length(data) <= ? THEN data END AS data
      FROM gen_metadata ORDER BY idx LIMIT ?`).all(MAX_RECORD_BYTES, MAX_STEPS + 1);
    if (!records.length || records.length > MAX_STEPS) return { reason: 'missing_generations' };
    const models = records.map(row => row.data instanceof Uint8Array ? generation(Buffer.from(row.data)) : null);
    const linked = new Set<number>();
    const family = model.replace(EFFORT_SUFFIX, '');
    const effortFromLabel = EFFORT_SUFFIX.exec(model)?.[1] ?? null;
    for (const run of models) {
      if (!run || run.model.replace(EFFORT_SUFFIX, '') !== family
          || (effortFromLabel && run.effort && run.effort !== effortFromLabel)) return { reason: 'conflicting_generation_model' };
      const matching = outputs.filter(step => run.indices.includes(step.idx));
      if (matching.length !== 1 || linked.has(matching[0].idx)) return { reason: 'ambiguous_generation_link' };
      linked.add(matching[0].idx);
    }
    if (linked.size !== outputs.length) return { reason: 'missing_generation_link' };
    if (!wal) {
      const after = fs.statSync(database);
      if (fs.existsSync(walPath) || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size)
        return { reason: 'session_database_changed' };
    }
    const effort = effortFromLabel && models.every(run => run?.effort === effortFromLabel) ? effortFromLabel : null;
    return { source: ANTIGRAVITY_RECEIPT_SOURCE, model, effort, step: outputs[outputs.length - 1].idx, schema: 1 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { reason: 'missing_session_files' };
    return { reason: 'unreadable_session_records' };
  } finally { db?.close(); }
}

export async function waitForAntigravityReceipt(root: string, sessionId: string, prompt: string, answer: string,
  active: () => boolean, first: Evidence): Promise<Evidence> {
  const until = performance.now() + 2200;
  let result = first;
  while (true) {
    if ('source' in result || result.reason === 'invalid_session_id' || result.reason === 'unsupported_storage_schema'
        || !active() || performance.now() >= until) return result;
    await delay(125);
    if (!active()) return result;
    result = inspectAntigravityReceipt(root, sessionId, prompt, answer);
  }
}
