// Read-only room viewer: room-report snapshots and the loopback `view` pages read the database without changing it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store, type Actor } from './fixtures/service.ts';
import { adapter } from '../src/adapters/registry.ts';
import { listRooms, loadRoom, loadStatus, openViewerDb, renderRoom, renderSavedJob, renderStatus, roomReport, startViewer, statusReport } from '../src/viewer.ts';

function fixture(t: any, mode: 'directed' | 'parallel' = 'directed') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ac2-viewer-'));
  const home = path.join(base, 'home'), repo = path.join(base, 'repo'); fs.mkdirSync(repo);
  const store = new Store(home);
  // Viewer handles close before the folder is removed (Windows keeps open SQLite files locked).
  const closers: Array<() => unknown> = [];
  t.after(async () => { for (const close of closers.reverse()) await close(); try { store.close(); } catch {} fs.rmSync(base, { recursive: true, force: true }); });
  const claude: Actor = store.createActor('claude-desktop', 'participant', 'claude-desktop').actor;
  for (const id of ['claude', 'codex', 'antigravity']) store.recordProbe(adapter(id)!.capabilities, { state: 'verified' });
  const call = (method: string, input: Record<string, unknown> = {}) => store.call(claude, method, input);
  call('project_create', { name: 'Repo', root: repo, operation_id: randomUUID() });
  const tx = (packet: string) => call('air_tx', { project_id: 'p1', packet, operation_id: randomUUID() });
  const brief = tx('@air1\n#0 art name=brief.md kind=research "Brief: compare <b>ideas</b>"').handles['0'] as string;
  const g = tx(`@air1\n#0 ropen subj="Pick <script>alert(1)</script> ideas" seats=codex:high:critic,ag:high:ops mode=${mode} max_r=2 "Which ideas should we adopt?"`).handles['0'] as string;
  const jobs = /\(([^)]*)\)/.exec(tx(`@air1\n#0 rstep g=${g} ctx=art:${brief} "first pass"`).handles['0'])![1].split(/[,;]/);
  const finish = (job: string, verdict: string) => store.updateJob(store.jobByRef(job).id, { status: 'completed', finished_at: new Date().toISOString(),
    result: `Adopt the git hardening.\n@air1\n#0 chk verdict=${verdict} p=.8 "${verdict} from this seat"` });
  finish(jobs[0], 'ok'); finish(jobs[1], 'chg');
  return { store, home, repo, g, jobs, brief, closers, call };
}

test('loadRoom gathers seats, rounds, jobs, posts and context artifacts', t => {
  const f = fixture(t);
  const db = openViewerDb(f.home);
  f.closers.push(() => db.close());
  const room = loadRoom(db, f.g)!;
  assert.equal(room.handle, f.g);
  assert.deepEqual(room.seats.map(s => s.seat), ['critic', 'ops']);
  assert.deepEqual(room.jobs.map(j => [j.handle, j.round, j.seat, j.route, j.verdict]), [[f.jobs[0], 1, 'critic', 'codex', 'ok'], [f.jobs[1], 1, 'ops', 'antigravity', 'chg']]);
  assert.deepEqual(room.messages.map(m => [m.sender, m.evidence]), [['seat:critic', [f.jobs[0]]], ['seat:ops', [f.jobs[1]]]]);
  assert.equal(room.jobs[0].message, room.messages[0].handle, 'each job links to the post it produced');
  assert.ok(room.artifacts.some(a => a.handle === f.brief && a.used_by.length === 2), 'the brief is listed with both seats that read it');
  assert.equal(loadRoom(db, 'g999'), null);
  assert.deepEqual(listRooms(db).map(r => [r.handle, r.jobs, r.messages]), [[f.g, 2, 2]]);
});

test('rendered pages escape stored text and the snapshot embeds artifact content', t => {
  const f = fixture(t);
  const db = openViewerDb(f.home);
  f.closers.push(() => db.close());
  const html = renderRoom(loadRoom(db, f.g)!, { mode: 'live' });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.match(html, /Pick &lt;script&gt;alert\(1\)&lt;\/script&gt; ideas/);
  const snapshot = roomReport(f.home, f.g);
  assert.match(snapshot, /Brief: compare &lt;b&gt;ideas&lt;\/b&gt;/, 'artifact text is embedded, escaped');
  assert.match(snapshot, new RegExp(`id="${f.jobs[1]}"`));
  assert.doesNotMatch(snapshot, /href="\/(?:g|j)\//, 'room report links within the export');
  assert.throws(() => roomReport(f.home, 'g999'), /no room/);
});

function get(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers, agent: false }, response => {
      const chunks: Buffer[] = [];
      response.on('data', c => chunks.push(c));
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject); request.end();
  });
}

test('the live viewer needs its start key, checks Host, serves only GET, and never writes', async t => {
  const f = fixture(t);
  const before = (f.store.db.prepare('SELECT count(*) n FROM events').get() as any).n;
  const viewer = await startViewer(f.home, 0);
  f.closers.push(() => viewer.close());
  const origin = new URL(viewer.url).origin;
  assert.equal((await get(origin + '/')).status, 401, 'no key, no page');
  assert.equal((await get(origin + '/?k=' + 'x'.repeat(viewer.token.length))).status, 401);
  const entry = await get(viewer.url);
  assert.equal(entry.status, 303);
  const cookie = String(entry.headers['set-cookie']).split(';')[0];
  assert.match(String(entry.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  const list = await get(origin + '/', { cookie });
  assert.equal(list.status, 200);
  assert.match(list.headers['content-security-policy'] as string, /default-src 'none'/);
  assert.match(list.body, new RegExp(`href="/g/${f.g.slice(1)}"`));
  const room = await get(origin + '/g/' + f.g.slice(1), { cookie });
  assert.equal(room.status, 200);
  assert.match(room.body, /<h2 id="discussion">Discussion<\/h2>/);
  assert.match(room.body, /<h3 id="round-1">Round 1<\/h3>/);
  assert.match(room.body, /<article class="transcript-post"/);
  assert.doesNotMatch(room.body, /Seats by round/);
  assert.equal((await get(origin + '/a/' + f.brief.slice(1), { cookie })).status, 200);
  assert.equal((await get(origin + '/g/999', { cookie })).status, 404);
  assert.equal((await get(origin + '/', { cookie, host: 'evil.example' })).status, 421, 'DNS rebinding is refused');
  assert.equal((await get(origin + '/', { cookie }, 'POST')).status, 405);
  assert.equal((f.store.db.prepare('SELECT count(*) n FROM events').get() as any).n, before, 'viewing adds nothing to the database');
});

test('Activity filters and paginates readable outcomes without repeating room jobs', async t => {
  const f = fixture(t, 'parallel');
  const tx = (packet: string) => f.call('air_tx', { project_id: 'p1', packet, operation_id: randomUUID() });
  const room = loadRoom(f.store.db, f.g)!;
  const first = room.messages[0].handle;
  f.store.recordProbe(adapter('antigravity')!.capabilities, { state: 'unavailable' });
  const nextRound = tx(`@air1\n#0 rstep g=${f.g} "Recheck the decision"`).handles['0'] as string;
  assert.match(nextRound, /ops:unavailable/);
  tx(`@air1\n#0 dpost g=${f.g} reply=${first} "Follow-up about the first reply"\n#1 dclose g=${f.g} "Keep the original backup."`);
  const submit = (prompt: string) => f.call('job_submit', { project_id: 'p1', route: 'codex', prompt, operation_id: randomUUID() }).job;
  const done = submit('Read the decision');
  f.store.updateJob(done.id, { status: 'completed', result: 'This is the <saved> answer.' });
  const failed = submit('Inspect a failed check');
  f.store.updateJob(failed.id, { status: 'needs_review', error: 'TIMEOUT: submission uncertain' });
  const jobHandle = f.store.handleOf('j', done.id)!;
  const failedHandle = f.store.handleOf('j', failed.id)!;
  const newerGroup = tx('@air1\n#0 dopen subj="New group" "This group was created later."').handles['0'] as string;
  const setGroupDate = f.store.db.prepare('UPDATE discussions SET created_at=? WHERE seq=?');
  setGroupDate.run('2025-01-01T00:00:00.000Z', Number(f.g.slice(1)));
  setGroupDate.run('2025-01-04T00:00:00.000Z', Number(newerGroup.slice(1)));
  const setJobDates = f.store.db.prepare('UPDATE jobs SET created_at=?,finished_at=? WHERE id=?');
  setJobDates.run('2025-01-02T00:00:00.000Z', '2030-01-02T00:00:00.000Z', done.id);
  setJobDates.run('2025-01-03T00:00:00.000Z', '2025-01-03T00:00:00.000Z', failed.id);
  f.store.db.prepare('UPDATE messages SET created_at=? WHERE discussion_id=(SELECT id FROM discussions WHERE seq=?)')
    .run('2030-01-03T00:00:00.000Z', Number(f.g.slice(1)));
  const viewer = await startViewer(f.home, 0);
  f.closers.push(() => viewer.close());
  const origin = new URL(viewer.url).origin, cookie = String((await get(viewer.url)).headers['set-cookie']).split(';')[0];
  const read = async (url: string) => (await get(origin + url, { cookie })).body;
  const activity = await read('/');
  const links = (html: string) => Array.from(html.matchAll(/<h2><a href="(\/[gj]\/\d+)"/g), match => match[1]);
  const href = (handle: string) => `/${handle[0]}/${handle.slice(1)}`;
  assert.match(activity, /<h1>Activity<\/h1>/);
  assert.match(activity, /Keep the original backup/);
  assert.match(activity, /This is the &lt;saved&gt; answer/);
  assert.match(activity, /TIMEOUT: submission uncertain/);
  for (const worker of f.jobs) assert.ok(!activity.includes(`href="/j/${worker.slice(1)}"`));
  assert.deepEqual(links(activity), [newerGroup, failedHandle, jobHandle, f.g].map(href));
  assert.deepEqual(links(await read('/?kind=groups')), [newerGroup, f.g].map(href));
  assert.deepEqual(links(await read('/?kind=jobs')), [failedHandle, jobHandle].map(href));
  const group = await read('/g/' + f.g.slice(1));
  assert.ok(group.indexOf('Keep the original backup') < group.indexOf('id="discussion"'));
  assert.match(group, new RegExp(`href="#${first}">Reply to ${first}`));
  assert.match(group, /id="round-2"[\s\S]*ops · No job recorded for this round/);
  const transcript = (group.match(/<article class="transcript-post"[\s\S]*?<\/article>/g) ?? []).join('');
  assert.equal((transcript.match(/Adopt the git hardening\./g) ?? []).length, 2, 'one visible copy for each seat post');
  const worker = await read('/j/' + f.jobs[0].slice(1));
  assert.match(worker, new RegExp(`href="/g/${f.g.slice(1)}#${first}"`));
  assert.match(await read('/j/' + jobHandle.slice(1)), /<h2 id="answer">Saved answer<\/h2><p class="reader-text">This is the &lt;saved&gt; answer/);
  const failedPage = await read('/j/' + failedHandle.slice(1));
  assert.match(failedPage, /<h2 id="error">Saved error<\/h2><p class="reader-text">TIMEOUT: submission uncertain/);
  assert.match(failedPage, /Job triage.*Copyable handoff/s);
  assert.doesNotMatch(failedPage, /<h2>Saved changes/);
  for (let i = 0; i < 30; i++) submit(`Additional request ${i}`);
  const firstPage = await read('/?kind=jobs');
  assert.match(firstPage, /href="\/\?kind=jobs&amp;page=2">Older entries/);
  assert.equal((firstPage.match(/<h2><a href="\/j\//g) ?? []).length, 30);
  const secondPage = await read('/?kind=jobs&page=2');
  assert.match(secondPage, /Read the decision/);
  assert.match(secondPage, /href="\/\?kind=jobs">Newer entries/);
  f.store.db.prepare('UPDATE jobs SET finished_at=? WHERE id=?').run('2031-01-01T00:00:00.000Z', done.id);
  assert.deepEqual(links(await read('/?kind=jobs')), links(firstPage));
  assert.deepEqual(links(await read('/?kind=jobs&page=2')), links(secondPage));
});

test('saved job details distinguish a charged attempt without an answer from an admission refusal', t => {
  const f = fixture(t);
  const seq = Number(f.jobs[0].slice(1));
  f.store.db.prepare("UPDATE jobs SET route='openai-api',status='failed',cost_usd='0.35288',result=NULL,error='HELPER_INCOMPLETE: max_output_tokens' WHERE seq=?").run(seq);
  assert.match(renderSavedJob(f.store.db, f.home, seq, null)!, /Billing: \$0\.35288 confirmed - no usable answer recorded/);
  const setRefusal = f.store.db.prepare('UPDATE jobs SET route=?, cost_usd=NULL, started_at=?, error=? WHERE seq=?');
  const started = new Date().toISOString();
  setRefusal.run('openai-api', started, 'HELPER_BLOCKED: job_cap_exceeded', seq);
  assert.match(renderSavedJob(f.store.db, f.home, seq, null)!, /Billing: No charge/);
  setRefusal.run('gemini-api', started, 'HELPER_BLOCKED: provider_billing_refused', seq);
  assert.match(renderSavedJob(f.store.db, f.home, seq, null)!, /Billing: No charge/);
  setRefusal.run('gemini-api', null, 'WORKER_ROUTE_GATED', seq);
  assert.match(renderSavedJob(f.store.db, f.home, seq, null)!, /Billing: No charge/);
  setRefusal.run('openai-api', started, 'GROUP_MODEL_NO_LONGER_ELIGIBLE', seq);
  assert.match(renderSavedJob(f.store.db, f.home, seq, null)!, /Billing: No charge/);
  setRefusal.run('gemini-api', started, 'SPAWN_FAILED: example unavailable_BEFORE_SUBMISSION', seq);
  assert.match(renderSavedJob(f.store.db, f.home, seq, null)!, /Billing: No charge/);
  setRefusal.run('openai-api', started, 'CONTEXT_FAILED: missing context', seq);
  assert.match(renderSavedJob(f.store.db, f.home, seq, null)!, /Billing: No charge/);
  f.store.annotateJob(f.store.jobByRef(f.jobs[0]).id, { attempt_billing: 'no_charge' });
  setRefusal.run('openai-api', started, 'HELPER_BLOCKED: duplicate_scope_unresolved', seq);
  assert.match(renderSavedJob(f.store.db, f.home, seq, null)!, /Billing: Unknown/);
  setRefusal.run('gemini-api', started, 'HELPER_BLOCKED: duplicate_request', seq);
  assert.match(renderSavedJob(f.store.db, f.home, seq, null)!, /Billing: Unknown/);
});

test('saved job billing preserves uncertainty beside recorded subtotals and zero placeholders', t => {
  const f = fixture(t);
  const job = f.store.jobByRef(f.jobs[0]);
  const seq = Number(f.jobs[0].slice(1));
  const setCost = f.store.db.prepare("UPDATE jobs SET route='openai-api', status=?, cost_usd=?, error=?, started_at=created_at WHERE id=?");
  const render = () => renderSavedJob(f.store.db, f.home, seq, null)!;
  setCost.run('needs_review', '0.000000000', 'PATCH_EDIT_UNKNOWN_SPEND', job.id);
  assert.match(render(), /Billing: Unknown/);
  setCost.run('running', '0.02', null, job.id);
  assert.match(render(), /Billing: \$0\.02 recorded - total unresolved/);
  setCost.run('failed', '0.03', 'HELPER_BLOCKED: duplicate_scope_unresolved (turn 2)', job.id);
  assert.match(render(), /Billing: \$0\.03 recorded - total unresolved/);
  setCost.run('failed', '0.04', 'operator settlement', job.id);
  f.store.annotateJob(job.id, { settled: { from: 'needs_review' } });
  assert.match(render(), /Billing: \$0\.04 recorded - total unresolved/);
  f.store.annotateJob(job.id, { settled: null, api_turns: [
    { status: 'completed', cost_usd: '0.04' }, { status: 'helper:uncertain', cost_usd: '0' },
  ] });
  assert.match(render(), /Billing: \$0\.04 recorded - total unresolved/);
  f.store.annotateJob(job.id, { api_turns: [], patch_attempts: [{ worker: 'needs_review' }] });
  assert.match(render(), /Billing: \$0\.04 recorded - total unresolved/);
});

test('job viewer serves the saved patch after the checkout changes and labels missing bytes', async t => {
  const f = fixture(t);
  const input = path.join(f.repo, 'notes.txt');
  fs.writeFileSync(input, 'original line\nsecond line\n');
  const job = f.call('job_submit', { project_id: 'p1', mode: 'edit', prompt: 'Review fixture',
    context_refs: ['file:notes.txt:1-1'], operation_id: randomUUID() }).job;
  f.store.updateJob(job.id, { status: 'completed', base_revision: 'a'.repeat(40), workdir: f.repo });
  f.store.attachDiff(job.id, 'diff --git "a/<file>" "b/<file>"\n+saved\ndiff --git a/x b/x\nBinary files differ\n', '+1 -0 (2f)');
  fs.writeFileSync(path.join(f.repo, 'unrelated.txt'), 'dirty live file');
  fs.writeFileSync(input, 'replacement line\n');
  const diff = f.store.jobRecord(job.id)!.options.diff_artifact;
  const sha = (f.store.db.prepare('SELECT sha256 FROM artifacts WHERE id=?').get(diff) as { sha256: string }).sha256;
  const viewer = await startViewer(f.home, 0);
  f.closers.push(() => viewer.close());
  const cookie = String((await get(viewer.url)).headers['set-cookie']).split(';')[0];
  const handle = f.store.handleOf('j', job.id)!;
  const url = new URL(`/j/${handle.slice(1)}`, viewer.url).href;
  const before = f.store.db.prepare('SELECT count(*) n FROM events').get();
  const review = await get(url, { cookie });
  assert.equal(review.status, 200);
  assert.match(review.body, /&lt;file&gt;/);
  assert.match(review.body, /\+saved/);
  assert.match(review.body, /file:notes\.txt:1-1[^<]*lines 1-1[^<]*included/);
  assert.match(f.store.artifactContent(f.store.jobRecord(job.id)!.options.ctx_artifact)!, /original line/);
  assert.doesNotMatch(review.body, /dirty live file/);
  const binary = await get(url + '?file=1', { cookie });
  assert.match(binary.body, /Binary files differ/);
  assert.doesNotMatch(binary.body, /\+saved/);
  fs.unlinkSync(path.join(f.home, 'artifacts', sha));
  assert.match((await get(url, { cookie })).body, /Saved patch artifact is unavailable/);
  assert.deepEqual(f.store.db.prepare('SELECT count(*) n FROM events').get(), before);
});

test('handoff and triage use authenticated, redacted job evidence and preserve completed quarantine', async t => {
  const f = fixture(t);
  const fakeKey = 'sk-' + 'Z'.repeat(42);
  const task = f.call('air_tx', { project_id: 'p1', operation_id: randomUUID(), packet:
    `@air1\n#0 tnew next="Review ${fakeKey}\\nsecond line" "Review fixture"\n#1 tclm t=#0 v=1` }).handles['0'].split('@')[0];
  const job = f.call('job_submit', { project_id: 'p1', task_id: task, mode: 'edit', route: 'codex',
    prompt: 'PRIVATE PROMPT', operation_id: randomUUID() }).job;
  const base = 'a'.repeat(40);
  f.store.attachDiff(job.id, 'diff --git a/a b/a\n+PRIVATE PATCH\n', '+1 -0 (1f)');
  f.store.annotateJob(job.id, { diff_truncated: true, diff_omitted_count: 3, diff_omitted_files: ['PRIVATE PATH'],
    patch_attempts: [{ turn: 1, check: { name: 'PRIVATE CHECK NAME', exit_code: 0 } }] });
  f.store.updateJob(job.id, { status: 'completed', base_revision: base, finished_at: '2026-11-25T18:00:00.000Z',
    error: 'CHECK_CODE: PRIVATE ERROR', result: 'PRIVATE TRANSCRIPT' });
  f.store.recordUsage('codex', [{ pool: 'Private pool name', window: '5h', remaining_percent: 20,
    resets_at: null, observed_at: new Date(Date.now() - 7 * 3600000).toISOString() }], 'app-server');
  const handle = f.store.handleOf('j', job.id)!;
  const viewer = await startViewer(f.home, 0);
  f.closers.push(() => viewer.close());
  const cookie = String((await get(viewer.url)).headers['set-cookie']).split(';')[0];
  const url = new URL(`/j/${handle.slice(1)}`, viewer.url).href;
  const before = f.store.db.prepare('SELECT count(*) n FROM events').get();
  assert.equal((await get(url + '/handoff.txt')).status, 401);
  assert.equal((await get(url + '/handoff.txt?k=' + 'é'.repeat(48))).status, 401);
  assert.equal((await get(url + '/triage', { cookie }, 'POST')).status, 405);
  assert.equal((await get(url + '/triage', { cookie, host: 'other.example' })).status, 421);
  const page = await get(url, { cookie });
  assert.match(page.body, /Copyable handoff/);
  assert.match(page.body, /Job triage/);
  const brief = await get(url + '/handoff.txt', { cookie });
  assert.match(brief.headers['content-type']!, /^text\/plain/);
  assert.match(brief.body, new RegExp(`Agent Commons handoff ${handle}`));
  assert.match(brief.body, new RegExp(`Task: ${task}`));
  assert.match(brief.body, /Base revision: a{40}/);
  assert.match(brief.body, /Saved patch reference: a\d+ \(partial\)/);
  assert.match(brief.body, /Omitted or partial sections: 3/);
  assert.match(brief.body, /Turn 1 check: passed/);
  assert.match(brief.body, /Next action: Review \[REDACTED\] second line/);
  assert.doesNotMatch(brief.body, /PRIVATE|sk-/);
  assert.equal((await get(url + '/handoff.txt', { cookie })).body, brief.body);
  assert.equal((await get(url + '/handoff.txt', { cookie }, 'HEAD')).body, '');
  assert.deepEqual(f.store.db.prepare('SELECT count(*) n FROM events').get(), before);

  f.store.annotateJob(job.id, { startup_worker: { state: 'unverified', prior_pid: 42424 },
    patch_reconciled_turn: { status: 'completed' }, patch_state: { phase: 'worker' } });
  f.store.updateJob(job.id, { helper_job_id: 'PRIVATE HELPER ID' });
  const protectedRow = f.store.jobRecord(job.id);
  const triage = await get(url + '/triage', { cookie });
  assert.equal(triage.status, 200);
  assert.match(triage.headers['content-security-policy'] as string, /default-src 'none'/);
  assert.match(triage.body, /State: completed/);
  assert.match(triage.body, /Worker cleanup: unverified/);
  assert.match(triage.body, /job-settle requires needs_review and cannot clear this job/);
  assert.match(triage.body, /A recorded PID is historical evidence/);
  assert.match(triage.body, /Recorded helper turn status: completed/);
  assert.match(triage.body, /Current ledger status was not queried/);
  assert.match(triage.body, /Latest quota observation: .*stale/);
  assert.doesNotMatch(triage.body, /PRIVATE|42424|sk-|Private pool name/);
  assert.ok(Buffer.byteLength(triage.body) < 8192);
  assert.deepEqual(f.store.jobRecord(job.id), protectedRow);
  assert.equal((await get(new URL('/j/999999/triage', viewer.url).href, { cookie })).status, 404);
});

test('status view renders pace rings, 7-day cycle charts, banked resets, and escapes untrusted errors with zero JS', async t => {
  const f = fixture(t);
  const nowMs = Date.now();
  const resetIso = new Date(nowMs + 4 * 86_400_000).toISOString();
  const p1 = new Date(nowMs - 2 * 86_400_000).toISOString();
  const p2 = new Date(nowMs - 60_000).toISOString();
  f.store.recordUsageMeta('codex', {
    accountScope: 'scope-1',
    meta: {
      resetCredits: {
        availableCount: 1,
        capturedAt: p2,
        credits: [{ id: 'rc-1', status: 'available', grantedAt: p1, expiresAt: new Date(nowMs + 36 * 3600_000).toISOString() }],
      },
    },
  });
  f.store.recordUsage('codex', [{ pool: 'codex', window: '10080m', remaining_percent: 82, resets_at: resetIso, observed_at: p1 }], 'app-server');
  f.store.recordUsage('codex', [{ pool: 'codex', window: '10080m', remaining_percent: 64, resets_at: resetIso, observed_at: p2 }], 'app-server');
  f.store.recordUsageError('claude', { kind: 'signedOut<script>alert(1)</script>', method: 'usage', at: p2 });

  const db = openViewerDb(f.home);
  f.closers.push(() => db.close());
  const status = loadStatus(db, f.home, nowMs);
  assert.equal(status.cycles.length, 1);
  assert.equal(status.cycles[0].points.length, 2);

  const html = renderStatus(status, { mode: 'live' });
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /<svg[^>]*viewBox="0 0 64 64"/);
  assert.match(html, /<svg class="chart-svg"/);
  assert.match(html, /banked reset/);
  assert.match(html, /href="\/status"/);

  const snap = statusReport(f.home, new Date(nowMs).toISOString());
  assert.match(snap, /Status and quota/);
  assert.ok(!snap.includes('<script>'));

  const viewer = await startViewer(f.home, 0);
  f.closers.push(() => viewer.close());
  const origin = new URL(viewer.url).origin;
  assert.equal((await get(origin + '/status')).status, 401);
  const entry = await get(viewer.url);
  const cookie = String(entry.headers['set-cookie']).split(';')[0];
  const res = await get(origin + '/status', { cookie });
  assert.equal(res.status, 200);
  assert.match(res.headers['content-security-policy'] as string, /default-src 'none'/);
  assert.match(res.body, /Routes and quota pace/);
  assert.equal((await get(origin + '/status', { cookie, host: 'evil.example' })).status, 421);
});
