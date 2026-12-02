import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { call } from '../../src/client.ts';
import { adapter } from '../../src/adapters/registry.ts';
import { startServer } from './service.ts';

// Opt-in end-to-end exercise. The injected executable handles one fixed test request.
// It never dispatches a provider or evaluates commands from a job prompt.
const script = fileURLToPath(import.meta.url);
const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const testDirectory = path.join(sourceRoot, 'v2', 'test');
const request = 'Run the fixed Agent Commons v2 test suite fixture.';

if (process.argv[2] === '--worker') {
  const log = process.argv[3];
  assert(path.isAbsolute(log));
  const scope = process.argv[4];
  assert(scope === 'full' || scope === 'viewer' || scope === 'installed');
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  assert.equal(stdin.trim(), request);
  const names = scope === 'viewer' ? ['viewer.test.ts']
    : scope === 'installed' ? ['invariants.test.ts', 'viewer.test.ts']
    : fs.readdirSync(testDirectory).filter(name => name.endsWith('.test.ts')).sort();
  const output = fs.openSync(log, 'wx');
  const status = await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', '--test-reporter=spec', '--test-concurrency=6',
      ...names.map(name => path.join(testDirectory, name))], {
      cwd: sourceRoot, stdio: ['ignore', output, output], windowsHide: true,
    });
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  }).finally(() => fs.closeSync(output));
  const contents = fs.readFileSync(log, 'utf8');
  const counts = Object.fromEntries([...contents.matchAll(/^ℹ (tests|pass|fail|skipped) (\d+)\s*$/gm)]
    .map(match => [match[1], Number(match[2])]));
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: status !== 0,
    num_turns: 1, result: JSON.stringify({ exitCode: status, ...counts, testFiles: names.length }) }));
  process.exitCode = status;
} else {
  const option = process.argv[2];
  assert(process.argv.length === 2 || (process.argv.length === 3 && ['--viewer-only', '--installed'].includes(option)));
  const scope = option === '--viewer-only' ? 'viewer' : option === '--installed' ? 'installed' : 'full';
  if (scope === 'full' && !fs.existsSync(path.join(sourceRoot, 'tools', 'gemini-capabilities', 'registry.json'))) {
    throw new Error('Run the full suite in the source checkout. Use --installed for packaged release acceptance.');
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-suite-job-'));
  const home = path.join(root, 'service');
  const log = path.join(root, 'suite.log');
  console.log(JSON.stringify({ evidence: root, suiteLog: log }));
  const worker = { claude: { file: process.execPath, prefix: [script, '--worker', log, scope] }, tickMs: 50 };
  const first = await startServer(home, 0, worker);
  let closed = false;
  try {
    const { actor, token } = first.store.createActor('Isolated test operator', 'operator');
    const client = { url: first.url, actorId: actor.id, token };
    await assert.rejects(call({ ...client, token: 'invalid' }, 'air_sync', { root: sourceRoot }),
      { code: 'UNAUTHENTICATED' });
    const project = (await call(client, 'project_create', { name: 'AC suite fixture', root: sourceRoot,
      operation_id: randomUUID() })).project;
    first.store.recordProbe(adapter('claude')!.capabilities, { state: 'verified' });
    const handle = first.store.handleOf('p', project.id)!;
    const submit = { project_id: handle, operation_id: randomUUID(), packet:
      `@air1 p=${handle}\n#0 job route=claude cost=sub mode=advice proto=text repair=off "${request}"` };
    const job = (await call(client, 'air_tx', submit)).handles['0'];
    assert.match(job, /^j\d+$/);
    assert.equal((await call(client, 'air_tx', submit)).handles['0'], job);
    console.log(JSON.stringify({ submitted: job, operationReplayed: true }));
    const deadline = Date.now() + Number(first.store.jobByRef(job).timeout_ms) + 50_000;
    let receipt;
    do {
      assert(Date.now() < deadline, 'The AC job did not settle within its timeout and one wait interval');
      receipt = await call(client, 'air_wait', { handles: job, wait_seconds: 40, brief: true });
    } while (!/@air1 wait n=1 done=1\b/.test(receipt.air));
    const jobRecord = first.store.jobByRef(job);
    const evidence = { handle: job, status: jobRecord.status, output: jobRecord.result, error: jobRecord.error };
    console.log(JSON.stringify(evidence));
    assert.equal(first.store.db.prepare('SELECT count(*) AS n FROM jobs').get()?.n, 1);
    assert.equal(jobRecord.status, 'completed', JSON.stringify(evidence));
    const summary = JSON.parse(jobRecord.result);
    assert.equal(summary.exitCode, 0);
    assert.ok(summary.tests > 0);
    assert.ok(summary.pass > 0, 'The suite completed without a passing test');
    assert.equal(summary.pass + summary.skipped, summary.tests);
    assert.equal(summary.fail, 0);
    await first.close();
    closed = true;

    const restarted = await startServer(home, 0, worker);
    try {
      const resumed = { ...client, url: restarted.url };
      const persisted = await call(resumed, 'air_wait', { handles: job, wait_seconds: 1, brief: true });
      assert.match(persisted.air, /st=completed/);
      assert.equal(restarted.store.jobByRef(job).result, jobRecord.result);
      assert.equal(restarted.store.db.prepare('SELECT count(*) AS n FROM jobs').get()?.n, 1);
      console.log(JSON.stringify({ restarted: true, resultPersisted: true, authenticatedWait: true, ...summary }));
    } finally {
      await restarted.close();
    }
  } finally {
    if (!closed) await first.close();
  }
}
