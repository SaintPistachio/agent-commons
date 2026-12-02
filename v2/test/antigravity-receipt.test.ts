import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { ANTIGRAVITY_RECEIPT_SOURCE, antigravityReceiptSchema, inspectAntigravityReceipt, waitForAntigravityReceipt } from '../src/adapters/antigravity-receipt.ts';

const PROMPT = 'This is the exact ACP prompt.';
const ANSWER = 'This is the full Antigravity answer.';
const MODEL = 'gemini-4-neon-medium';

function field(index: number, value: string | Buffer): Buffer {
  const bytes = Buffer.from(value);
  assert.ok(bytes.length < 128);
  const tag = index * 8 + 2;
  return Buffer.concat([Buffer.from(tag < 128 ? [tag, bytes.length] : [(tag % 128) + 128, tag >> 7, bytes.length]), bytes]);
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ag-receipt-'));
  const session = randomUUID();
  const dir = path.join(root, 'brain', session, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(root, 'conversations'));
  const db = new DatabaseSync(path.join(root, 'conversations', session + '.db'));
  db.exec(`PRAGMA user_version = 1;
    CREATE TABLE trajectory_meta(trajectory_id TEXT, cascade_id TEXT);
    CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB);
    CREATE TABLE gen_metadata(idx INTEGER, data BLOB);`);
  db.prepare('INSERT INTO trajectory_meta VALUES(?,?)').run(session, session);
  db.prepare('INSERT INTO steps VALUES(0,14,3,?)').run(field(19, PROMPT));
  const transcript = path.join(dir, 'transcript.jsonl');
  const record = (index: number, answer: string, label = MODEL, family = 'gemini-4-neon', reportedEffort = 'Medium') => {
    const generation = Buffer.concat([field(19, family), field(21, 'Model (' + reportedEffort + ')')]);
    db.prepare('INSERT INTO steps VALUES(?,15,3,?)').run(index, field(20, field(1, answer)));
    db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(index - 1, Buffer.concat([field(1, generation), field(2, Buffer.of(index))]));
    fs.appendFileSync(transcript, JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
      step_index: index, model: label, content: 'Display preview only' }) + '\n');
  };
  const inspect = (wantedSession: string = session, prompt = PROMPT, answer = ANSWER) => inspectAntigravityReceipt(root, wantedSession, prompt, answer);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, session, db, inspect, record, transcript };
}

test('Antigravity maps known client versions to the qualified receipt decoder', () => {
  assert.equal(antigravityReceiptSchema('1.5.18'), 1);
  assert.equal(antigravityReceiptSchema('1.5.19'), 1);
  assert.equal(antigravityReceiptSchema('1.5.20'), undefined);
});

test('Antigravity verifies the exact answer from SQLite even when the transcript shows only a preview', t => {
  const f = fixture(t);
  f.record(1, ANSWER);
  assert.deepEqual(f.inspect(), { source: ANTIGRAVITY_RECEIPT_SOURCE, model: MODEL, effort: 'medium', step: 1, schema: 1 });
  assert.deepEqual(f.inspect(f.session, 'Other prompt'), { reason: 'prompt_mismatch' });
  assert.deepEqual(f.inspect(f.session, PROMPT, ANSWER.slice(0, 10)), { reason: 'answer_mismatch' });
  assert.deepEqual(f.inspect(randomUUID()), { reason: 'missing_session_files' });
  assert.deepEqual(f.inspect('..'), { reason: 'invalid_session_id' });
  f.db.prepare('UPDATE trajectory_meta SET trajectory_id=?, cascade_id=?').run(randomUUID(), randomUUID());
  assert.deepEqual(f.inspect(), { reason: 'session_identity_mismatch' });
});

test('Antigravity rejects conflicting, unlinked, mixed, or unsupported generations', t => {
  const f = fixture(t);
  f.record(1, ANSWER, MODEL, 'gemini-4-argon');
  assert.deepEqual(f.inspect(), { reason: 'conflicting_generation_model' });
  f.record(2, 'Extra', 'gemini-4-argon-high', 'gemini-4-argon', 'High');
  assert.deepEqual(f.inspect(f.session, PROMPT, ANSWER + 'Extra'), { reason: 'ambiguous_step_model' });
  f.db.exec('PRAGMA user_version=99');
  assert.deepEqual(f.inspect(), { reason: 'unsupported_storage_schema' });
});

test('Antigravity waits for delayed records and verifies each joined model invocation', async t => {
  const f = fixture(t);
  const preview = f.inspect();
  const flush = setTimeout(() => {
    f.record(1, 'First part. ');
    f.record(2, 'Second part.');
  }, 25);
  t.after(() => clearTimeout(flush));
  const wanted = 'First part. Second part.';
  assert.deepEqual(await waitForAntigravityReceipt(f.root, f.session, PROMPT, wanted, () => true, preview),
    { source: ANTIGRAVITY_RECEIPT_SOURCE, model: MODEL, effort: 'medium', step: 2, schema: 1 });
  f.db.prepare('DELETE FROM gen_metadata WHERE idx=1').run();
  assert.deepEqual(f.inspect(f.session, PROMPT, wanted), { reason: 'missing_generation_link' });
});
