import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { Store } from './fixtures/service.ts';
import { Runner } from '../src/runner.ts';
import { ISSUE_INBOX, snapshotIssueInbox } from '../src/issues.ts';
import { createBackupBundle, restoreBackupBundle } from '../src/backup-bundle.ts';
import { backupDatabase, restoreDatabase } from '../src/ops.ts';
import { SCHEMA_VERSION } from '../src/schema.ts';
import { startViewer } from '../src/viewer.ts';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-issues-'));
  const home = path.join(root, 'home');
  let store = new Store(home);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const operator = store.createActor('Operator', 'operator').actor;
  const participant = store.createActor('Reporter', 'participant').actor;
  const project = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    return store.call(operator, 'project_create', { name, root: dir, operation_id: randomUUID() }).project.id;
  };
  const first = project('First'), second = project('Second');
  const send = (packet: string, selected = first, operationId = randomUUID()) =>
    store.call(participant, 'air_tx', { packet: '@air1\n' + packet, project_id: selected, operation_id: operationId });
  const job = (selected = first, route = 'claude') => store.call(participant, 'job_submit', {
    project_id: selected, route, prompt: 'Private prompt fixture.', operation_id: randomUUID(),
  }).job;
  return { root, home, operator, participant, first, second, send, job, get store() { return store; },
    restart() { store.close(); store = new Store(home); } };
}

function writeEntry(home: string, id: string, at: string, payload: object | string) {
  const dir = path.join(home, ISSUE_INBOX);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${at.replace(/[:.]/gu, '')}-${id}.json`),
    typeof payload === 'string' ? payload : JSON.stringify({ id, at, ...payload }));
}
const journalId = () => randomUUID().replaceAll('-', '');

test('manual AIR reports are idempotent, project scoped, and checked before storing text', t => {
  const f = fixture(t);
  const packet = '#0 irep code=CLIENT_RESULT_MISSING key=run-1 "The reply did not appear."';
  const operation = randomUUID();
  const id = f.send(packet, f.first, operation).handles['0'];
  assert.match(id, /^i[1-9]\d*$/u);
  assert.equal(f.send(packet, f.first, operation).handles['0'], id);
  assert.equal(f.send(packet).handles['0'], id);
  assert.notEqual(f.send(packet, f.second).handles['0'], id);
  assert.throws(() => f.send(packet.replace('appear', 'load')), /different content/);
  const other = f.send('#0 tnew "Other project task"', f.second).handles['0'].split('@')[0];
  assert.throws(() => f.send(packet.replace('key=run-1', `key=run-2 t=${other}`)), /another project/);
  assert.throws(() => f.send(`${packet.replace('key=run-1', 'key=rolled-back')}\n#1 tclm t=${other} v=1`), /another project/);
  assert.throws(() => f.send('#0 irep code=CLIENT_FAULT key=run-3 "Report https://private.example/evidence"'), /opaque evidence/);
  assert.throws(() => f.send('#0 irep code=CLIENT_FAULT key=run-4 "Authorization: Bearer abcdefghijklmnopqrstuvwxyz12345"'), /credential/);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM issue_occurrences').get()?.n, 2);
  assert.throws(() => f.store.triageIssue(Number(id.slice(1)), 2, f.participant, { status: 'acknowledged' }), /OPERATOR_REQUIRED/);
  assert.throws(() => f.store.triageIssue(Number(id.slice(1)), 2, f.operator, { task: other }), /ISSUE_TASK_NOT_IN_SCOPE/);
});

test('startup interruption survives reconciliation, import failure, and replay', t => {
  const f = fixture(t);
  const interrupted = f.job();
  const cancelled = f.job();
  const quota = f.job();
  const graceful = f.job();
  f.store.updateJob(cancelled.id, { status: 'cancelled', error: 'CANCELLED' });
  f.store.updateJob(quota.id, { status: 'failed', error: 'QUOTA_EXHAUSTED: expected' });
  f.store.updateJob(graceful.id, { status: 'needs_review', error: 'SERVICE_STOPPED_DURING_JOB' });
  f.store.updateJob(interrupted.id, { status: 'running' });
  const runner = new Runner(f.store, f.home);
  runner.start();
  runner.stop();
  assert.equal(f.store.jobRecord(interrupted.id)?.status, 'needs_review');
  f.store.updateJob(interrupted.id, { status: 'completed', result: 'Recovered.' });
  f.store.db.exec(`CREATE TRIGGER fail_projection BEFORE INSERT ON issue_occurrences
    BEGIN SELECT raise(ABORT,'simulated failure'); END;`);
  f.store.importIssues();
  assert.equal(f.store.jobRecord(interrupted.id)?.status, 'completed');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM issues').get()?.n, 0);
  f.store.db.exec('DROP TRIGGER fail_projection');
  f.restart();
  f.store.importIssues();
  f.store.importIssues();
  const issue = f.store.db.prepare('SELECT code,occurrence_count FROM issues').get();
  assert.equal(issue?.code, 'SERVICE_UNCLEAN_STOP');
  assert.equal(issue?.occurrence_count, 1);
  const changed = f.job();
  f.store.updateJob(changed.id, { status: 'needs_review', error: 'RESULT_RECORDING_FAILED: first observation' });
  f.store.updateJob(changed.id, { status: 'failed', error: 'RESULT_RECORDING_FAILED: fixture path or raw error' });
  f.store.updateJob(changed.id, { status: 'failed', error: 'RESULT_RECORDING_FAILED: fixture path or raw error' });
  const uncertain = f.job(f.first, 'antigravity');
  f.store.updateJob(uncertain.id, { status: 'needs_review', error: 'AG_OUTCOME_UNCLEAR: session ended after dispatch' });
  f.store.importIssues();
  assert.equal(f.store.db.prepare("SELECT occurrence_count FROM issues WHERE code='RESULT_RECORDING_FAILED'").get()?.occurrence_count, 1);
  assert.equal(f.store.db.prepare("SELECT occurrence_count FROM issues WHERE code='AG_OUTCOME_UNCLEAR'").get()?.occurrence_count, 1);
  assert.doesNotMatch(JSON.stringify(f.store.db.prepare('SELECT * FROM issue_occurrences').all()), /raw error|Private prompt/);
});

test('offline watchdog observations, backup runs, and post-resolution recurrence survive database restore', async t => {
  const f = fixture(t);
  const firstRun = journalId(), secondRun = journalId();
  const date = (day: string) => `2025-01-${day}T00:00:00.000Z`;
  writeEntry(f.home, journalId(), '2099-01-01T00:00:00.000Z', { kind: 'watchdog', checks: { backup: false } });
  writeEntry(f.home, firstRun, date('01'), { kind: 'backup-failed' });
  writeEntry(f.home, secondRun, date('02'), { kind: 'backup-failed' });
  writeEntry(f.home, journalId(), date('01'), { kind: 'watchdog', checks: { backup: true, 'cloud-backup': true } });
  writeEntry(f.home, journalId(), date('02'), { kind: 'watchdog', checks: { backup: true } });
  writeEntry(f.home, journalId(), date('03'), '{invalid');
  writeEntry(f.home, journalId(), date('04'), { kind: 'watchdog', checks: { 'cloud-backup': false } });
  const pending = path.join(f.root, 'pending');
  snapshotIssueInbox(f.home, pending);
  f.store.importIssues();
  const get = (code: string) => f.store.db.prepare('SELECT * FROM issues WHERE code=?').get(code)!;
  assert.equal(get('BACKUP_RUN_FAILED').occurrence_count, 2);
  assert.equal(get('CLOUD_BACKUP_UNHEALTHY').condition_active, 0);
  assert.equal(get('OFF_DRIVE_BACKUP_UNHEALTHY').condition_active, 1);
  assert.equal(get('OFF_DRIVE_BACKUP_UNHEALTHY').occurrence_count, 1);
  assert.equal(f.store.db.prepare('SELECT checked_at FROM issue_watchdog_state').get()?.checked_at, date('04'));
  const active = get('OFF_DRIVE_BACKUP_UNHEALTHY');
  assert.throws(() => f.store.triageIssue(Number(active.id), Number(active.version), f.operator, {
    status: 'resolved', reason: 'A repair is ready.', evidence: '5faac730',
  }), /passing watchdog check/);

  const backup = get('BACKUP_RUN_FAILED');
  assert.throws(() => f.store.triageIssue(Number(backup.id), Number(backup.version), f.operator, { status: 'resolved' }), /reason/);
  assert.throws(() => f.store.triageIssue(Number(backup.id), 1, f.operator, { status: 'acknowledged' }), /version/);
  const result = f.store.triageIssue(Number(backup.id), Number(backup.version), f.operator, {
    status: 'resolved', reason: 'Confirmed a healthy recovery bundle.', evidence: '5faac730',
  });
  assert.equal(result.status, 'resolved');
  writeEntry(f.home, journalId(), date('05'), { kind: 'backup-failed' });
  f.store.importIssues();
  assert.equal(get('BACKUP_RUN_FAILED').status, 'resolved', 'late historical evidence does not reopen');
  const at = new Date(Date.now() + 1000).toISOString();
  writeEntry(f.home, journalId(), at, { kind: 'backup-failed' });
  f.store.importIssues();
  assert.equal(get('BACKUP_RUN_FAILED').status, 'open');

  const saved = await backupDatabase(f.home);
  const restored = path.join(f.root, 'restored');
  await restoreDatabase(saved.file, restored, SCHEMA_VERSION);
  fs.cpSync(path.join(pending, ISSUE_INBOX), path.join(restored, ISSUE_INBOX), { recursive: true });
  const restoredStore = new Store(restored);
  try {
    restoredStore.importIssues();
    assert.equal(restoredStore.db.prepare("SELECT occurrence_count FROM issues WHERE code='BACKUP_RUN_FAILED'").get()?.occurrence_count, 4);
    assert.equal(restoredStore.db.prepare('SELECT count(*) n FROM issue_events').get()?.n, 3);
  } finally { restoredStore.close(); }
});

test('a failed watchdog import preserves snapshot order while good backup records advance', t => {
  const f = fixture(t);
  writeEntry(f.home, journalId(), '2025-01-01T00:00:00.000Z', { kind: 'watchdog', checks: { backup: true } });
  writeEntry(f.home, journalId(), '2025-01-02T00:00:00.000Z', { kind: 'watchdog', checks: { backup: false } });
  writeEntry(f.home, journalId(), '2025-01-03T00:00:00.000Z', { kind: 'backup-failed' });
  f.store.db.exec(`CREATE TRIGGER fail_watchdog BEFORE INSERT ON issues WHEN new.source='watchdog'
    BEGIN SELECT raise(ABORT,'simulated failure'); END;`);
  f.store.importIssues();
  assert.equal(f.store.db.prepare("SELECT occurrence_count FROM issues WHERE code='BACKUP_RUN_FAILED'").get()?.occurrence_count, 1);
  assert.equal(f.store.db.prepare('SELECT checked_at FROM issue_watchdog_state').get(), undefined);
  f.store.db.exec('DROP TRIGGER fail_watchdog');
  f.store.importIssues();
  const watchdog = f.store.db.prepare("SELECT condition_active,occurrence_count FROM issues WHERE source='watchdog'").get();
  assert.equal(watchdog?.occurrence_count, 1);
  assert.equal(watchdog?.condition_active, 0);
});

test('a late episode reopens on evidence of a continuing fault after resolution', t => {
  const f = fixture(t);
  const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  const sameTime = at(-30_000);
  writeEntry(f.home, '1'.repeat(32), sameTime, { kind: 'watchdog', checks: { service: true } });
  writeEntry(f.home, '2'.repeat(32), sameTime, { kind: 'watchdog', checks: { service: false } });
  f.store.importIssues();
  const get = () => f.store.db.prepare("SELECT * FROM issues WHERE code='SERVICE_UNAVAILABLE'").get()!;
  assert.equal(get().condition_active, 0, 'both same-time snapshots were processed in order');
  writeEntry(f.home, journalId(), at(-10_000), { kind: 'watchdog', checks: { service: true } });
  const clear = get();
  f.store.triageIssue(Number(clear.id), Number(clear.version), f.operator, {
    status: 'resolved', reason: 'The preceding check passed.', evidence: 'rev:a1234567',
  });
  f.store.importIssues();
  assert.equal(get().status, 'resolved', 'an old record alone does not reopen');
  writeEntry(f.home, journalId(), at(1000), { kind: 'watchdog', checks: { service: true } });
  f.store.importIssues();
  assert.equal(get().status, 'open');
  assert.equal(get().occurrence_count, 2, 'the continuation is part of the same episode');
});

test('a standard recovery bundle includes pending observations without extra producer text', async t => {
  const f = fixture(t);
  const at = '2025-01-01T00:00:00.000Z', id = journalId();
  writeEntry(f.home, id, at, { kind: 'backup-failed', debug: 'unapproved raw producer text' });
  const stagingParent = path.join(f.root, 'staging');
  const bundle = await createBackupBundle({ home: f.home, outFile: path.join(f.root, 'bundle.acbak.tar.gz'),
    standardArchive: true, stagingParent });
  const restored = path.join(f.root, 'bundle-copy');
  await restoreBackupBundle({ sourceFile: bundle.file, home: restored, schemaVersion: SCHEMA_VERSION,
    standardArchive: true, stagingParent, skipHelper: true });
  const relative = `${at.replace(/[:.]/gu, '')}-${id}.json`;
  const saved = JSON.parse(fs.readFileSync(path.join(restored, ISSUE_INBOX, relative), 'utf8'));
  assert.deepEqual(saved, { id, at, kind: 'backup-failed' });
  const restoredStore = new Store(restored);
  try {
    restoredStore.importIssues();
    assert.equal(restoredStore.db.prepare("SELECT occurrence_count FROM issues WHERE code='BACKUP_RUN_FAILED'").get()?.occurrence_count, 1);
  } finally { restoredStore.close(); }
});

test('previous schema migrates on an isolated copy without interpreting old job failures', async t => {
  const f = fixture(t);
  const oldJob = f.job();
  f.store.updateJob(oldJob.id, { status: 'failed', error: 'ROUTE_UNAVAILABLE' });
  const backup = await backupDatabase(f.home);
  const legacy = new DatabaseSync(backup.file);
  legacy.exec(`DROP INDEX issue_pending_jobs; ALTER TABLE jobs DROP COLUMN issue_signals; ALTER TABLE jobs DROP COLUMN issue_imported;
    DROP TABLE issue_occurrences; DROP TABLE issue_events; DROP TABLE issue_watchdog_state; DROP TABLE issues; PRAGMA user_version=27;`);
  legacy.close();
  const restored = path.join(f.root, 'legacy-copy');
  await restoreDatabase(backup.file, restored, 27);
  const current = new Store(restored);
  try {
    current.importIssues();
    assert.equal(current.serviceCounts().schema_version, SCHEMA_VERSION);
    assert.equal(current.jobRecord(oldJob.id)?.status, 'failed');
    assert.equal(current.db.prepare('SELECT count(*) n FROM issues').get()?.n, 0);
  } finally { current.close(); }
  await assert.rejects(restoreDatabase(path.join(restored, 'commons.sqlite'), path.join(f.root, 'old-schema'), 27), /schema/i);
});

test('viewer keeps Issues behind the existing loopback token and escapes reports', async t => {
  const f = fixture(t);
  const ref = f.send('#0 irep code=CLIENT_FAULT key=run-1 "Client displayed <b>unexpected markup</b>."').handles['0'];
  const viewer = await startViewer(f.home, 0);
  try {
    const url = new URL(viewer.url);
    assert.equal((await fetch(new URL('/issues', url))).status, 401);
    const entry = await fetch(viewer.url, { redirect: 'manual' });
    const cookie = entry.headers.get('set-cookie')!.split(';')[0];
    const list = await fetch(new URL('/issues', url), { headers: { cookie } });
    assert.match(await list.text(), /&lt;b&gt;unexpected markup&lt;\/b&gt;/u);
    const detail = await fetch(new URL(`/issues/${ref.slice(1)}`, url), { headers: { cookie } });
    assert.match(await detail.text(), /Occurrences \(1\)/u);
    assert.equal((await fetch(new URL('/issues', url), { headers: { cookie }, method: 'POST' })).status, 405);
  } finally { await viewer.close(); }
});

test('operator CLI acknowledges an issue without changing its linked repair task', t => {
  const f = fixture(t);
  const report = f.send('#0 tnew "Repair client"\n#1 irep code=CLIENT_FAULT key=run-1 t=#0 "The client stopped."');
  const task = report.handles['0'].split('@')[0], issue = report.handles['1'];
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'v2/src/cli.ts', 'issue-update',
    issue, '--version', '2', '--as', 'acknowledged', '--task', task, '--home', f.home], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /@v3 acknowledged/u);
  const repair = f.store.call(f.operator, 'task_read', { task_id: task }).task;
  assert.equal(repair.version, 1);
  assert.equal(repair.owner, null);
});

test('Windows producers publish clean atomic records that the service can read', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t);
  const script = path.resolve('v2/scripts/automation/Ac-BackupCommon.ps1');
  const run = spawnSync('pwsh.exe', ['-NoProfile', '-Command',
    ". $env:AC_ISSUE_TEST_SCRIPT; Write-AcIssueJournal $env:AC_ISSUE_TEST_HOME 'backup-failed' ([datetime]::UtcNow) ([guid]::NewGuid().ToString('N'))"],
  { encoding: 'utf8', env: { ...process.env, AC_ISSUE_TEST_HOME: f.home, AC_ISSUE_TEST_SCRIPT: script } });
  assert.equal(run.status, 0, run.stderr);
  f.store.importIssues();
  assert.equal(f.store.db.prepare("SELECT occurrence_count FROM issues WHERE code='BACKUP_RUN_FAILED'").get()?.occurrence_count, 1);
  assert.deepEqual(fs.readdirSync(path.join(f.home, ISSUE_INBOX)), []);
});
