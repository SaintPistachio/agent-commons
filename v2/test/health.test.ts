// The watchdog's health line in air_sync replies (hardening plan Phase 2, decision D2).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { Store } from './fixtures/service.ts';
import { codex } from '../src/adapters/codex.ts';
import { healthLine, HEALTH_FILE, STALE_MS } from '../src/health.ts';

function home(t: any) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac2-health-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const write = (dir: string, data: unknown) => fs.writeFileSync(path.join(dir, HEALTH_FILE), typeof data === 'string' ? data : JSON.stringify(data));
const watchdog = fileURLToPath(new URL('../scripts/automation/Watch-AcHealth.ps1', import.meta.url));
const taskFixture = [
  'function Get-ScheduledTask {',
  '  [CmdletBinding()] param([string]$TaskName, [string]$TaskPath)',
  "  if ($TaskName -ne 'AgentCommonsV2') { return }",
  '  $script:taskReads++',
  '  $state = switch ($env:AC_TEST_TASK) {',
  "    Missing { Write-Error 'Test task not found' -Category ObjectNotFound }",
  "    Unknown { Write-Error 'Test scheduler unavailable' -Category ResourceUnavailable }",
  "    Ready { if ($script:taskReads -eq 1) { 'Ready' } else { 'Running' } }",
  "    RecentlyStarted { 'Running' }",
  '    default { $env:AC_TEST_TASK }',
  '  }',
  '  [pscustomobject]@{ State = $state }',
  '}',
  'function Get-ScheduledTaskInfo {',
  '  [CmdletBinding()] param([Parameter(ValueFromPipeline)]$Task)',
  '  process {',
  "    $ageSeconds = if ($env:AC_TEST_TASK -eq 'RecentlyStarted') { 1 } else { 600 }",
  '    [pscustomobject]@{ LastRunTime = (Get-Date).AddSeconds(-$ageSeconds) }',
  '  }',
  '}',
  '& $env:AC_TEST_WATCHDOG -DataRoot $env:AC_TEST_HOME -Destination $env:AC_TEST_HOME -Url $env:AC_TEST_URL -ServiceStartupGraceSeconds $env:AC_TEST_GRACE -NoToast',
].join('\n');

test('watchdog confirms startup before reporting a service failure', { skip: process.platform !== 'win32' }, async t => {
  const command = Buffer.from(taskFixture, 'utf16le').toString('base64');
  const scenarios = [
    { name: 'ready immediately', task: 'Running', delay: 0, grace: 60, retries: false },
    { name: 'recovers after the observed startup gap', task: 'Ready', delay: 14_000, grace: 60, retries: true },
    { name: 'recovers when scheduler state is unavailable', task: 'Unknown', delay: 1_000, grace: 4, retries: true },
    { name: 'recovers after a confirmed recent service launch', task: 'RecentlyStarted', delay: 1_000, grace: 4, retries: true },
    { name: 'reports a persistent outage at the deadline', task: 'Queued', delay: Infinity, grace: 4, retries: true },
    { name: 'missing task fails immediately', task: 'Missing', delay: Infinity, grace: 60, retries: false, taskProblem: true },
    { name: 'disabled task fails immediately', task: 'Disabled', delay: Infinity, grace: 60, retries: false, taskProblem: true },
    { name: 'long-running task fails immediately', task: 'Running', delay: Infinity, grace: 60, retries: false },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async sub => {
      const dir = home(sub);
      fs.writeFileSync(path.join(dir, '_offdrive-backup.log'), '2026-12-01T05:05:00 failed: test backup failure\n');
      let first = 0;
      let last = 0;
      let probes = 0;
      const server = createServer((request, response) => {
        assert.equal(request.url, '/health');
        last = performance.now();
        if (++probes === 1) {
          first = last;
          if (scenario.delay === 14_000) { request.socket.destroy(); return; }
        }
        const status = last - first >= scenario.delay ? 'ready' : 'unready-' + probes;
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ status }));
      });
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      sub.after(() => server.close());
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const { stdout } = await promisify(execFile)('pwsh', ['-NoProfile', '-EncodedCommand', command], {
        env: { ...process.env, AC_TEST_WATCHDOG: watchdog, AC_TEST_HOME: dir, AC_TEST_TASK: scenario.task,
          AC_TEST_URL: 'http://127.0.0.1:' + address.port, AC_TEST_GRACE: String(scenario.grace) },
      });
      const { problems } = JSON.parse(fs.readFileSync(path.join(dir, HEALTH_FILE), 'utf8'));
      const byId = new Map<string, string>(problems.map(({ id, text }: { id: string; text: string }) => [id, text]));
      assert.ok(byId.has('backup-run'), 'unrelated backup checks still run');
      assert.ok(probes > 0);
      assert.equal(probes > 1, scenario.retries);
      assert.equal(stdout.includes('waiting for Agent Commons health'), scenario.retries);
      if (scenario.delay === Infinity) {
        assert.equal(byId.get('service'), "/health answered status 'unready-" + probes + "'");
      } else {
        assert.ok(last - first >= scenario.delay);
        assert.ok(!byId.has('service'));
      }
      if (scenario.task === 'Queued') {
        assert.ok(last - first >= 3_500, 'rechecks near the end of the grace period');
      } else {
        assert.equal(byId.has('service-task'), !!scenario.taskProblem);
      }
    });
  }
});

test('no health file, or no problems: no line', t => {
  const dir = home(t);
  assert.equal(healthLine(dir), null);
  write(dir, { checked_at: new Date().toISOString(), problems: [] });
  assert.equal(healthLine(dir), null);
});

test('problems are listed on one line; a stale or broken file is reported', t => {
  const dir = home(t), at = Date.now();
  write(dir, { checked_at: new Date(at).toISOString(), problems: [{ id: 'backup', text: 'last run failed (exit 1)', since: new Date(at).toISOString() }, { id: 'service', text: '/health did not answer' }] });
  assert.equal(healthLine(dir, at), '! health n=2 "backup: last run failed (exit 1) | service: /health did not answer"');
  assert.match(healthLine(dir, at + STALE_MS + 1000)!, /^! health watchdog=stale since=/);
  write(dir, '{not json');
  assert.match(healthLine(dir)!, /watchdog=unreadable/);
});

test('air_sync shows the health line in snapshots and deltas while a problem lasts', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac2-health-'));
  const home = path.join(dir, 'data');
  const store = new Store(home);
  t.after(() => { try { store.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const actor = store.createActor('claude-desktop', 'participant', 'claude-desktop').actor;
  const repo = path.join(dir, 'repo'); fs.mkdirSync(repo);
  store.call(actor, 'project_create', { name: 'Repo', root: repo, operation_id: randomUUID() });
  write(home, { checked_at: new Date().toISOString(), problems: [{ id: 'backup', text: 'stale' }] });
  const first = store.call(actor, 'air_sync', { project_id: 'p1' }).air as string;
  assert.equal(first.split('\n')[1], '! health n=1 "backup: stale"');
  const delta = store.call(actor, 'air_sync', { project_id: 'p1' }).air as string;
  assert.match(delta, /^! health n=1/m);
  write(home, { checked_at: new Date().toISOString(), problems: [] });
  assert.doesNotMatch(store.call(actor, 'air_sync', { project_id: 'p1' }).air as string, /! health/);
});

test('Watch-AcHealth flags Codex banked resets expiring within ResetExpiryDays and stays quiet otherwise', t => {
  if (process.platform !== 'win32') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac2-watch-reset-'));
  const backupDir = path.join(dir, 'backups'); fs.mkdirSync(backupDir);
  const store = new Store(dir);
  t.after(() => { try { store.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  store.recordProbe(codex.capabilities, { state: 'verified' });
  const nowMs = Date.now();
  store.recordUsageMeta('codex', {
    meta: {
      resetCredits: {
        availableCount: 1,
        capturedAt: new Date(nowMs - 60_000).toISOString(),
        credits: [{ id: 'r1', status: 'available', grantedAt: new Date(nowMs - 3600_000).toISOString(), expiresAt: new Date(nowMs + 24 * 3600_000).toISOString() }],
      },
    },
  });
  store.close();

  const script = fileURLToPath(new URL('../scripts/automation/Watch-AcHealth.ps1', import.meta.url));
  execFileSync('pwsh', ['-NoProfile', '-File', script, '-DataRoot', dir, '-Destination', backupDir, '-Url', 'http://127.0.0.1:1', '-ServiceStartupGraceSeconds', '0', '-NoToast'], { stdio: 'pipe' });
  const first = JSON.parse(fs.readFileSync(path.join(dir, HEALTH_FILE), 'utf8'));
  assert.ok(first.problems.some((p: any) => p.id === 'codex-reset-expiry'), 'expiring reset within 3 days is flagged');

  const reopened = new Store(dir);
  reopened.recordUsageMeta('codex', {
    meta: {
      resetCredits: {
        availableCount: 1,
        capturedAt: new Date(nowMs - 60_000).toISOString(),
        credits: [{ id: 'r1', status: 'available', grantedAt: new Date(nowMs - 3600_000).toISOString(), expiresAt: new Date(nowMs + 10 * 86_400_000).toISOString() }],
      },
    },
  });
  reopened.close();

  execFileSync('pwsh', ['-NoProfile', '-File', script, '-DataRoot', dir, '-Destination', backupDir, '-Url', 'http://127.0.0.1:1', '-ServiceStartupGraceSeconds', '0', '-NoToast'], { stdio: 'pipe' });
  const second = JSON.parse(fs.readFileSync(path.join(dir, HEALTH_FILE), 'utf8'));
  assert.ok(!second.problems.some((p: any) => p.id === 'codex-reset-expiry'), 'reset expiring in 10 days is not flagged');
});

test('Watch-AcHealth reports a backup run whose last status line failed, and clears it after a good run', t => {
  if (process.platform !== 'win32') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac2-watch-backup-run-'));
  const backupDir = path.join(dir, 'backups'); fs.mkdirSync(backupDir);
  new Store(dir).close();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runLog = path.join(backupDir, '_offdrive-backup.log');
  const script = fileURLToPath(new URL('../scripts/automation/Watch-AcHealth.ps1', import.meta.url));
  const cloudDir = path.join(dir, 'cloud'); fs.mkdirSync(cloudDir);
  const run = (cloud = false) => {
    execFileSync('pwsh', ['-NoProfile', '-File', script, '-DataRoot', dir, '-Destination', backupDir, '-Url', 'http://127.0.0.1:1', '-ServiceStartupGraceSeconds', '0', '-NoToast',
      ...(cloud ? ['-CloudDestination', cloudDir] : [])], { stdio: 'pipe' });
    return JSON.parse(fs.readFileSync(path.join(dir, HEALTH_FILE), 'utf8')).problems.find((p: any) => p.id === 'backup-run');
  };
  const failed = '2026-11-25T02:30:04 off-drive ok: copied\n2026-11-25T02:30:09 failed: cli.ts bundle command failed (exit 1)\n';
  fs.writeFileSync(runLog, failed + 'continuation\n'.repeat(60));
  assert.match(run()?.text ?? '', /last backup run failed at 2026-11-25T02:30:09: cli\.ts bundle command failed/, 'found past later non-status lines');

  // With a cloud destination the off-drive step alone does not clear the failure; the cloud step does.
  fs.appendFileSync(runLog, '2026-11-25T10:20:00 off-drive ok: copied\n');
  assert.ok(run(true), 'cloud step of the new run has not finished');
  assert.equal(run(), undefined, 'without a cloud destination the off-drive step ends the run');
  fs.appendFileSync(runLog, '2026-11-25T10:20:20 cloud ok: verified x\n');
  assert.equal(run(true), undefined);
});
