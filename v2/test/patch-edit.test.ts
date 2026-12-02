import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Runner } from '../src/runner.ts';
import { Store, type Json } from './fixtures/service.ts';
import { patchCheckArgs, resolvePatchCheck, runPatchCheck } from '../src/patch-check.ts';
import type { RunnerOptions } from '../src/adapters/types.ts';
import { patchWorktreeExecutables } from '../src/adapters/shared.ts';
import { turnRequestId } from '../src/adapters/openai-api-tools.ts';
import { renderProjectTasks } from '../src/viewer.ts';
import { overlappingEditScope } from '../src/task-prerequisites.ts';
import { adapter } from '../src/adapters/registry.ts';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-patch-edit-'));
  const repo = path.join(root, 'repo'), home = path.join(root, 'home'), helper = path.join(root, 'helper');
  for (const folder of [repo, home, helper]) fs.mkdirSync(folder);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'README.md'), 'committed original\n');
  const commit = () => { git('add', 'README.md'); git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'); };
  commit();
  const base = git('rev-parse', 'HEAD');
  const store = new Store(home);
  const actor = store.createActor('patch-fixture', 'participant', 'patch-fixture').actor;
  const call = (method: string, fields: Json) => store.call(actor, method, { operation_id: randomUUID(), ...fields });
  const project = call('project_create', { name: 'Patch fixture', root: repo }).project;
  const checkConfig = (protected_paths: string[] = ['package.json']) => fs.writeFileSync(path.join(home, 'patch-checks.json'), JSON.stringify({
    docker: process.execPath, projects: [{ root: repo, checks: { verify: { image: `example/check@sha256:${'a'.repeat(64)}`,
      argv: ['node', '--test'], timeout_seconds: 10, protected_paths, share_failure_output: true } } }],
  }));
  checkConfig();
  const checkCalls: string[] = [];
  const fake = (name: string, cwd?: string) => ({ file: process.execPath, prefix: [fileURLToPath(new URL(`./fixtures/fake-${name}.mjs`, import.meta.url))], cwd });
  const makeRunner = (patchCheck: RunnerOptions['patchCheck'] = {
    preflight() {}, run: async (_check, cwd) => {
      const text = fs.readFileSync(path.join(cwd, 'README.md'), 'utf8').trim();
      checkCalls.push(text);
      return { exitCode: text === 'verified answer' ? 0 : 1, output: 'approved-check-failure-marker' };
    },
  }) => {
    const runner = new Runner(store, home, { tickMs: 20, patchCheck, claude: fake('claude'), codex: fake('codex'),
      antigravity: fake('antigravity'), openaiHelper: fake('openai-helper', helper) });
    t.after(() => runner.stop());
    return runner;
  };
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const submit = (route: string, fields: Json = {}) => call('job_submit', { project_id: project.id, route, mode: 'edit', check: 'verify',
    prompt: 'PATCH-EDIT-FIXTURE update the answer', context_refs: ['file:README.md'],
    ...(route === 'openai-api' ? { max_cost_usd: '0.050000', purpose: 'Verify patch editing', deliverable: 'Verified patch' } : {}), ...fields }).job;
  const untilDone = async (id: string) => {
    for (let n = 0; n < 300; n++) {
      const job = store.jobRecord(id)!;
      if (!['queued', 'running'].includes(job.status)) return job;
      await wait(25);
    }
    throw new Error(`fixture job stuck: ${JSON.stringify(store.jobRecord(id)?.options?.patch_state)}`);
  };
  return { store, base, git, commit, repo, home, helper, project, call, checkConfig, checkCalls, makeRunner, submit, untilDone };
}

test('all four adapters revise a patch against refreshed context, with the main checkout untouched', async t => {
  const f = fixture(t);
  const jobs = ['claude', 'codex', 'antigravity', 'openai-api'].map(route => f.submit(route, { intent: 'edit' }));
  fs.writeFileSync(path.join(f.repo, 'README.md'), 'new branch revision\n');
  f.commit();
  fs.writeFileSync(path.join(f.repo, 'README.md'), 'uncommitted user work\n');
  const runner = f.makeRunner(); runner.start();
  try {
    const completed = await Promise.all(jobs.map(job => f.untilDone(job.id)));
    for (const job of completed) {
      assert.equal(job.status, 'completed', `${job.route}: ${job.error}`);
      assert.equal(job.base_revision, f.base);
      assert.equal(job.turns, 2);
      assert.deepEqual(job.options.patch_attempts.map((a: Json) => a.check.exit_code), [1, 0]);
      assert.deepEqual(job.changed_files, ['README.md']);
      assert.match(f.store.artifactContent(job.options.diff_artifact)!, /\+verified answer/);
      assert.match(f.store.artifactContent(job.options.patch_contexts[1])!, /@ctx file:README\.md[^\n]*\n.*draft answer/);
      assert.deepEqual(job.options.patch_ctx_coverage[job.options.patch_contexts[1]], [
        { ref: 'file:README.md', lines: '1-1', state: 'included' },
      ]);
      assert.equal(fs.readFileSync(path.join(job.workdir, 'README.md'), 'utf8'), 'verified answer\n');
    }
    assert.equal(fs.readFileSync(path.join(f.repo, 'README.md'), 'utf8'), 'uncommitted user work\n');
    assert.equal(f.checkCalls.length, 8);
    const paid = completed.find(job => job.route === 'openai-api')!;
    const requests = fs.readFileSync(path.join(f.helper, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(row => row.command === 'invoke').map(row => row.request);
    assert.deepEqual(requests.map(req => req.external_request_id), [turnRequestId(paid.id, 1), turnRequestId(paid.id, 2)]);
    assert.deepEqual(requests.map(req => req.max_cost_usd), ['0.050000', '0.039999']);
    assert.equal(paid.cost_usd, '0.020000250');
    assert.equal(paid.tokens_in, 42);
  } finally { runner.stop(); }
});

test('one checked edit and cross-family review survive replay and runner restart before the operator decision', async t => {
  const f = fixture(t);
  f.store.setActorTags('patch-fixture', 'anthropic', 'claude');
  f.store.recordProbe(adapter('codex')!.capabilities, { state: 'verified' });
  const task = f.call('air_tx', { project_id: f.project.id,
    packet: '@air1\n#0 tnew rev_pol=cross "Verify resumable edit"\n#1 tclm t=#0 v=1' }).handles['0'].split('@')[0];
  const operation_id = randomUUID();
  const edit = f.submit('claude', { task_id: task, operation_id });
  assert.equal(f.submit('claude', { task_id: task, operation_id }).id, edit.id);
  const first = f.makeRunner(); first.start();
  const checked = await f.untilDone(edit.id);
  assert.equal(checked.status, 'completed', checked.error);
  assert.equal(checked.options.patch_attempts.at(-1).check.exit_code, 0);
  first.stop();
  const moveOperation = randomUUID();
  const request = { project_id: f.project.id, packet: `@air1\n#0 tupd t=${task} v=2 st=rev`, operation_id: moveOperation };
  const moved = f.call('air_tx', request);
  assert.equal(f.call('air_tx', request).handles['0'], moved.handles['0']);
  const review = f.store.jobByRef(/review=(j\d+)/.exec(moved.air)![1]);
  assert.equal(review.route, 'codex');
  const second = f.makeRunner(); second.start();
  const reviewed = await f.untilDone(review.id);
  assert.equal(reviewed.consult_verdict, 'ok', reviewed.error);
  second.stop();
  const last = f.makeRunner(); last.start();
  assert.equal(f.store.jobRecord(edit.id)?.status, 'completed');
  assert.equal(f.store.jobRecord(review.id)?.consult_verdict, 'ok');
  assert.match(f.call('air_get', { handles: task }).air, /st=rev/);
  const reviewHandle = f.store.handleOf('j', review.id);
  const integrated = f.call('air_tx', { project_id: f.project.id,
    packet: `@air1\n#0 out j=${reviewHandle} v=accepted "Operator reviewed the saved evidence"\n#1 tupd t=${task} v=3 st=done` });
  assert.match(integrated.air, /ok/);
  assert.equal((f.store.db.prepare('SELECT count(*) n FROM jobs').get() as { n: number }).n, 2);
});

test('Git prerequisites require an integrated commit and pin both native and patch edit worktrees', async t => {
  const f = fixture(t);
  const tx = (packet: string) => f.call('air_tx', { project_id: f.project.id, packet: '@air1\n' + packet });
  const created = tx('#0 tnew "Prerequisite"\n#1 tnew deps=#0:git "Dependent"\n#2 tclm t=#0 v=1\n#3 tclm t=#1 v=1');
  const prerequisite = created.handles[0].split('@')[0], dependent = created.handles[1].split('@')[0];
  assert.equal(f.call('task_read', { task_id: dependent }).task.status, 'blocked');
  tx(`#0 tupd t=${prerequisite} v=2 st=rev`);
  assert.match(f.call('air_get', { handles: dependent }).air, /awaiting review/);
  assert.match(renderProjectTasks(f.store.db, 1)!, /awaiting review/);
  const linked = { task_id: dependent };
  assert.throws(() => f.submit('invalid-route', linked), new RegExp(`${prerequisite} \\(awaiting review\\)`));
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM jobs').get()!.n, 0);
  assert.equal(fs.existsSync(path.join(f.home, 'worktrees')), false);
  tx(`#0 tupd t=${prerequisite} v=3 st=done`);
  assert.match(renderProjectTasks(f.store.db, 1)!, /awaiting integration commit/);
  assert.throws(() => f.submit('claude', linked), /awaiting integration commit/);
  f.git('checkout', '-qb', 'prerequisite');
  fs.writeFileSync(path.join(f.repo, 'integrated.txt'), 'integrated source\n');
  f.git('add', 'integrated.txt');
  f.git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'integrate prerequisite');
  const integrated = f.git('rev-parse', 'HEAD');
  tx(`#0 tupd t=${prerequisite} v=4 integrated_rev=${integrated}`);
  f.git('checkout', '--detach', f.base);
  assert.match(f.call('air_get', { handles: dependent }).air, /integration commit missing from base/);
  assert.match(renderProjectTasks(f.store.db, 1)!, /integration commit missing from base/);
  assert.throws(() => f.submit('claude', linked), /integration commit missing from base/);
  f.git('checkout', 'prerequisite');
  const patch = f.submit('claude', linked);
  const native = f.call('job_submit', { project_id: f.project.id, route: 'claude', mode: 'edit', prompt: 'EDIT a file', ...linked }).job;
  assert.equal(patch.options.patch_edit.base, integrated);
  assert.equal(native.options.edit_base, integrated);
  f.git('checkout', '--detach', f.base);
  f.store.db.prepare('UPDATE projects SET approved_git_dir=NULL WHERE id=?').run(f.project.id);
  assert.match(renderProjectTasks(f.store.db, 1, 'j2')!, /job j2's base/);
  assert.doesNotMatch(renderProjectTasks(f.store.db, 1, 'j2')!, /integration commit missing from base/);
  const runner = f.makeRunner();
  runner.start();
  try {
    for (const original of [patch, native]) {
      const job = await f.untilDone(original.id);
      assert.equal(job.status, 'completed', job.error);
      assert.equal(job.base_revision, integrated);
    }
  } finally { runner.stop(); }
});

test('a prerequisite reopened after submission prevents dispatch and clears integration evidence', async t => {
  const f = fixture(t);
  const tx = (packet: string) => f.call('air_tx', { project_id: f.project.id, packet: '@air1\n' + packet });
  const r = tx(`#0 tnew "A"\n#1 tnew deps=#0:git "B"\n#2 tclm t=#0 v=1\n#3 tupd t=#0 v=2 st=done integrated_rev=${f.base}`);
  const prerequisite = r.handles[0].split('@')[0], dependent = r.handles[1].split('@')[0];
  const job = f.submit('claude', { task_id: dependent });
  tx(`#0 tupd t=${prerequisite} v=3 st=open`);
  assert.equal(f.call('task_read', { task_id: prerequisite }).task.integrated_revision, null);
  const runner = f.makeRunner();
  runner.start();
  try {
    const result = await f.untilDone(job.id);
    assert.equal(result.status, 'failed');
    assert.match(result.error, new RegExp(`TASK_PREREQUISITES_BLOCKED.*${prerequisite}`));
    assert.equal(result.workdir, null);
    assert.equal(f.checkCalls.length, 0);
  } finally { runner.stop(); }
});

test('job overlap warnings use repository paths and survive AIR replay', t => {
  const f = fixture(t);
  const first = f.call('job_submit', { project_id: f.project.id, route: 'claude', mode: 'edit', prompt: 'First', edit_paths: ['src/api/'] });
  assert.equal(first.warnings, undefined);
  const input = { operation_id: randomUUID(), project_id: f.project.id,
    packet: '@air1\n#0 job route=claude mode=edit paths=src/api/routes.ts "Second"\n#1 job route=claude mode=edit paths=src/api2 "Sibling"' };
  const r = f.call('air_tx', input);
  const replay = f.call('air_tx', input);
  assert.deepEqual(r.warnings, ['j2: j1 overlaps src/api/routes.ts']);
  assert.deepEqual(replay.warnings, r.warnings);
  assert.match(replay.air, /! edit_overlap.*j1 overlaps src\/api\/routes\.ts/);
  assert.equal(overlappingEditScope('Src/API', 'src/api/routes.ts', true), 'src/api/routes.ts');
  assert.equal(overlappingEditScope('Src/API', 'src/api/routes.ts', false), undefined);
  assert.equal(overlappingEditScope('src/a', 'src/ab', true), undefined);
  assert.throws(() => f.submit('claude', { edit_paths: ['../outside'] }), /repository-relative/);
});

test('AIR job requires an approved name and blocks a traversal patch before running the check', async t => {
  const f = fixture(t);
  assert.throws(() => f.submit('antigravity', { check: 'unknown' }), /PATCH_CHECK_NOT_APPROVED|not approved/);
  assert.throws(() => f.submit('claude', { shell: true }), /shell and tool sets/);
  assert.throws(() => f.submit('claude', { context_refs: ['file:missing.txt'] }), /CTX_NOT_FOUND|not found/i);
  fs.mkdirSync(path.join(f.repo, 'subdir'));
  assert.throws(() => f.submit('claude', { cwd: 'subdir' }), /select the registered repository root/);
  const reply = f.call('air_tx', { project_id: f.project.id,
    packet: '@air1\n#0 job route=antigravity mode=edit check=verify "PATCH-EDIT-FIXTURE PATCH-ESCAPE-FIXTURE"' });
  const handle = JSON.stringify(reply).match(/#0=(j\d+)/)?.[1];
  assert(handle, JSON.stringify(reply));
  const job = f.call('job_status', { job_id: handle }).job;
  const runner = f.makeRunner(); runner.start();
  try {
    const done = await f.untilDone(job.id);
    assert.equal(done.status, 'failed');
    assert.match(done.error, /PATCH_EDIT_REJECTED/);
    assert.equal(f.checkCalls.length, 0);
    assert.equal(fs.readFileSync(path.join(done.workdir, 'README.md'), 'utf8'), 'committed original\n');
  } finally { runner.stop(); }
});

test('a paid provider outcome with unknown spend never starts another turn or applies a patch', async t => {
  const f = fixture(t);
  const job = f.submit('openai-api', { prompt: 'PATCH-EDIT-FIXTURE PATCH-UNCERTAIN-FIXTURE' });
  const runner = f.makeRunner(); runner.start();
  try {
    const done = await f.untilDone(job.id);
    assert.equal(done.status, 'needs_review');
    assert.equal(done.error, 'PATCH_EDIT_UNKNOWN_SPEND');
    assert.equal(done.turns, 1);
    assert.equal(f.checkCalls.length, 0);
    assert.equal(fs.readFileSync(path.join(done.workdir, 'README.md'), 'utf8'), 'committed original\n');
    const calls = fs.readFileSync(path.join(f.helper, 'calls.log'), 'utf8');
    runner.stop();
    const restarted = f.makeRunner(); restarted.start();
    assert.equal(f.store.jobRecord(job.id)?.status, 'needs_review');
    assert.equal(f.store.jobRecord(job.id)?.turns, 1);
    assert.equal(fs.readFileSync(path.join(f.helper, 'calls.log'), 'utf8'), calls);
  } finally { runner.stop(); }
});

test('approved Docker checks use fixed arguments and a read-only source mount with no network', t => {
  const f = fixture(t);
  const check = resolvePatchCheck(f.home, f.repo, 'verify');
  const source = path.join(f.home, 'source');
  const args = patchCheckArgs(check, source, 'ac-check-test');
  for (const expected of ['--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--user', '65534:65534'])
    assert(args.includes(expected), expected);
  assert(args.includes(`type=bind,source=${source},target=/input,readonly`));
  assert(!args.includes('--privileged'));
  assert.deepEqual(args.slice(-2), ['node', '--test']);
});

test('patch edits preserve CRLF in a checkout and reject edits to protected check inputs', async t => {
  const f = fixture(t);
  f.git('config', 'core.autocrlf', 'true');
  const job = f.submit('claude');
  const runner = f.makeRunner(); runner.start();
  try {
    const done = await f.untilDone(job.id);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(fs.readFileSync(path.join(done.workdir, 'README.md'), 'utf8'), 'verified answer\r\n');
    f.checkConfig(['README.md']);
    const protectedJob = await f.untilDone(f.submit('claude').id);
    assert.equal(protectedJob.error, 'PATCH_EDIT_PROTECTED_CHECK_PATH');
    assert.equal(f.checkCalls.length, 2);
    assert.equal(fs.readFileSync(path.join(protectedJob.workdir, 'README.md'), 'utf8'), 'committed original\r\n');
  } finally { runner.stop(); }
});

test('an unavailable sandbox fails before provider submission or worktree creation', async t => {
  const f = fixture(t);
  const job = f.submit('openai-api');
  const runner = f.makeRunner({
    preflight() { throw new Error('approved Linux check image is unavailable locally'); },
    async run() { throw new Error('check should not run'); },
  });
  runner.start();
  try {
    const done = await f.untilDone(job.id);
    assert.equal(done.status, 'failed');
    assert.match(done.error, /approved Linux check image is unavailable locally/);
    assert.equal(done.workdir, null);
    assert(!fs.existsSync(path.join(f.helper, 'calls.log')));
  } finally { runner.stop(); }
});

test('revision context represents each modified file even when the first patch block is large', async t => {
  const f = fixture(t);
  const job = f.submit('antigravity', { context_refs: [], prompt: 'PATCH-EDIT-FIXTURE PATCH-EXCERPTS-FIXTURE' });
  const runner = f.makeRunner({ preflight() {}, async run(_check, cwd) {
    const current = fs.readFileSync(path.join(cwd, 'later.txt'), 'utf8');
    return { exitCode: current === 'later verified\n' ? 0 : 1, output: 'approved-check-failure-marker' };
  } });
  runner.start();
  try {
    const done = await f.untilDone(job.id);
    assert.equal(done.status, 'completed', done.error);
    const context = f.store.artifactContent(done.options.patch_contexts[0])!;
    assert.match(context, /first\.txt\nx/);
    assert.match(context, /later\.txt\nlater draft/);
    assert.equal(fs.readFileSync(path.join(done.workdir, 'later.txt'), 'utf8'), 'later verified\n');
  } finally { runner.stop(); }
});

test('the check snapshot honors cancellation and a missing Docker executable settles', async t => {
  const f = fixture(t);
  const check = { ...resolvePatchCheck(f.home, f.repo, 'verify'), docker: path.join(f.home, 'missing-docker.exe') };
  const cancellation = new AbortController();
  cancellation.abort();
  const cancelled = await runPatchCheck(check, f.repo, path.join(f.home, 'cancelled-check'), 'ac-check-cancelled', 5000,
    () => assert.fail('cancelled snapshot must not launch'), cancellation.signal);
  assert.equal(cancelled.error, 'PATCH_CHECK_INTERRUPTED');
  fs.writeFileSync(path.join(f.repo, 'verify.sh'), '#!/bin/sh\nexit 0\n');
  f.git('update-index', '--add', '--chmod=+x', 'verify.sh');
  const executablePaths = patchWorktreeExecutables(f.repo, undefined);
  assert.deepEqual(executablePaths, ['verify.sh']);
  const dir = path.join(f.home, 'missing-check');
  const unavailable = await runPatchCheck(check, f.repo, dir, 'ac-check-missing', 5000, () => {}, undefined, executablePaths);
  assert.equal(unavailable.error, 'PATCH_CHECK_UNAVAILABLE');
  assert(!fs.existsSync(path.join(dir, 'source')));
  const manifest = path.join(dir, 'executable-paths');
  assert.equal(fs.readFileSync(manifest, 'utf8'), './verify.sh\0');
  assert(patchCheckArgs(check, path.join(dir, 'source'), 'ac-check-test', manifest)
    .includes(`type=bind,source=${manifest},target=/ac-executable-paths,readonly`));
});
