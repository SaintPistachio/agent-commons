import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { adapter } from '../src/adapters/registry.ts';
import { loadRoom, loadStatus, renderRoom, roomReport } from '../src/viewer.ts';
import { Runner } from '../src/runner.ts';
import { AIR_WORKER_PRIMER } from '../src/air/primer.ts';
import type { WorkloadPromptBytes } from '../src/group-review.ts';
import { Store, type Json } from './fixtures/service.ts';

function fixture(t: TestContext, routes = ['claude', 'antigravity', 'codex'], deliberation = false) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-group-review-'));
  const home = path.join(base, 'home'), root = path.join(base, 'repo');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'evidence.txt'), 'frozen evidence before start');
  let store = new Store(home);
  const { actor } = store.createActor('group-owner', 'operator');
  t.after(() => { store.close(); fs.rmSync(base, { recursive: true, force: true }); });
  for (const id of routes) store.recordProbe(adapter(id)!.capabilities, { state: 'verified' });
  store.setModelEntitlement('claude', 'opus', true);
  store.setModelEntitlement('codex', 'gpt-6.2-sol', true);
  store.call(actor, 'project_create', { name: 'Candidate', root, operation_id: randomUUID() });
  const call = (method: string, args: Json) => store.call(actor, method, args);
  const tx = (line: string, operation_id = randomUUID() as string) => call('air_tx', { project_id: 'p1', packet: '@air1\n#0 ' + line, operation_id });
  const open = (seats = 'claude,ag') => tx(`ropen subj="Candidate review" seats=${seats} "Assess every part of the candidate"`).handles['0'] as string;
  const start = (group: string, name = 'Verification', id?: string) => {
    const result = tx(`rstep g=${group} name="${name}" ctx=file:evidence.txt "Check package and behavior"`, id);
    // Existing fixtures exercise workloads recorded under the one-round policy.
    if (!deliberation && !result.replayed) {
      store.db.prepare("UPDATE group_workloads SET state=json_remove(state,'$.protocol') WHERE rowid=(SELECT max(rowid) FROM group_workloads)").run();
    }
    return result;
  };
  const workload = (number = 1) => store.db.prepare('SELECT * FROM group_workloads WHERE number=?').get(number) as Json;
  const startLegacyWorkload = (group: string, name: string, number: number) => {
    start(group, name);
    const current = workload(number);
    const { quorum, discussionEffort, preferOpenAIApi, ...state } = JSON.parse(current.state);
    store.db.prepare('UPDATE group_workloads SET state=? WHERE id=?').run(JSON.stringify(state), current.id);
  };
  const jobs = (group: string, phase: string, work = 1) => {
    const discussion = store.db.prepare('SELECT id FROM discussions WHERE seq=?').get(Number(group.slice(1)))!;
    const rows = store.db.prepare("SELECT seq FROM jobs WHERE room_id=? AND room_round=? AND json_extract(options,'$.group_phase')=? ORDER BY seq")
      .all(discussion.id, work, phase);
    return rows.map((row): Json & { handle: string } => ({ handle: 'j' + row.seq, ...store.jobByRef('j' + row.seq) }));
  };
  const finish = (job: Json, proposal?: string, reported = job.model) => store.updateJob(job.id, {
    result: `Finding from ${job.route} about the entire workload.\n@air1\n#0 chk verdict=${proposal ? 'ok' : 'chg'} "${proposal ? 'support=' + proposal : 'review determination'}"`,
    status: 'completed', reported_model: reported, finished_at: new Date().toISOString(),
  });
  const respond = (job: Json, verdict: string, summary: string, body: string) => store.updateJob(job.id, {
    result: `${body}\n@air1\n#0 chk verdict=${verdict} ${JSON.stringify(summary)}`,
    status: 'completed', reported_model: job.model, finished_at: new Date().toISOString(),
  });
  const progress = () => store.progressGroupWorkloads();
  const restart = () => { store.close(); store = new Store(home); };
  return { home, root, actor, get store() { return store; }, call, tx, open, start, startLegacyWorkload, workload, jobs, finish, respond, progress, restart };
}

test('deliberation exposes actual responses and can select a revision of the minority proposal', t => {
  const f = fixture(t, undefined, true);
  const group = f.open('claude,ag,codex');
  f.start(group);
  const proposals = f.jobs(group, 'determination');
  for (const [index, proposal] of proposals.entries()) {
    assert.doesNotMatch(proposal.prompt, /Group determinations and discussion/);
    f.respond(proposal, 'ok', 'implementation plan', index < 2 ? 'Use a local index.' : 'Use a small cache.');
  }
  f.progress();
  const reviews = f.jobs(group, 'discussion');
  assert.equal(reviews.length, 3);
  for (const review of reviews) {
    assert.match(review.prompt, /Use a local index/);
    assert.match(review.prompt, /Use a small cache/);
    assert.match(review.prompt, /There is no vote/);
  }
  f.respond(reviews[0], 'chg', 'question for Codex', 'How will the cache invalidate on an update?');
  f.respond(reviews[1], 'chg', 'question for Claude', 'Is the index a dependency we need to maintain?');
  f.progress();
  assert.equal(f.jobs(group, 'final').length, 0);
  f.respond(reviews[2], 'ok', 'revised proposal', 'Use a cache keyed by the immutable revision to avoid invalidation.');
  f.progress();
  assert.equal(f.workload().outcome, null);
  f.restart();
  f.progress();
  const replies = f.jobs(group, 'final');
  assert.equal(replies.length, 3);
  for (const reply of replies) {
    assert.equal(reply.options.ctx_artifact, proposals[0].options.ctx_artifact);
    assert.ok(reply.prompt.includes(reviews[2].handle));
    assert.match(reply.prompt, /How will the cache invalidate/);
    assert.match(reply.prompt, /Is the index a dependency/);
    assert.match(reply.prompt, /cache keyed by the immutable revision/);
    assert.match(reply.prompt, /Reply directly to prior reviewer responses/);
  }
  f.respond(replies[0], 'ok', 'support=' + reviews[2].handle, 'The revision key answers my objection.');
  f.respond(replies[1], 'ok', 'support=' + proposals[0].handle, 'I still prefer the index for cache size.');
  f.respond(replies[2], 'ok', 'support=' + reviews[2].handle, 'Keep the revision-keyed cache.');
  f.progress();
  assert.match(f.workload().outcome, new RegExp('Agreed by quorum: proposal ' + reviews[2].handle));
  assert.match(f.workload().outcome, /Recorded dissent: ag/);
});

test('a seat can ask the owner, and a reply restarts the same workload with shared clarified evidence', t => {
  const f = fixture(t, undefined, true);
  const group = f.open();
  f.start(group);
  const before = f.jobs(group, 'determination');
  f.respond(before[0], 'blk', 'clarify: Is offline support required?', 'This changes where we store the data.');
  f.finish(before[1]);
  f.progress();
  const pending = JSON.parse(f.workload().state).clarification;
  assert.ok(pending);
  const air = f.call('air_get', { handles: group }).air;
  const handle = /awaiting_clarification=(m\d+)/.exec(air)![1];
  assert.match(air, /Is offline support required/);
  f.restart();
  f.progress();
  assert.equal(f.jobs(group, 'determination').length, 2);
  assert.equal(f.jobs(group, 'discussion').length, 0);
  f.tx(`dpost g=${group} "This room post does not answer the question."`);
  f.progress();
  assert.equal(f.jobs(group, 'determination').length, 2);
  const answer = `dpost g=${group} reply=${handle} "Yes, offline support is required."`;
  const { actor: observer } = f.store.createActor('observer', 'participant');
  assert.throws(() => f.store.call(observer, 'air_tx', {
    project_id: 'p1', packet: '@air1\n#0 ' + answer, operation_id: randomUUID(),
  }), { code: 'OWNER_REQUIRED' });
  const operation = randomUUID();
  f.tx(answer, operation);
  assert.equal(f.tx(answer, operation).replayed, true);
  f.progress();
  const fresh = f.jobs(group, 'determination').slice(2);
  assert.equal(fresh.length, 2);
  assert.equal(fresh[0].options.ctx_artifact, fresh[1].options.ctx_artifact);
  assert.notEqual(fresh[0].options.ctx_artifact, before[0].options.ctx_artifact);
  const evidence = f.store.artifactContent(fresh[0].options.ctx_artifact)!;
  assert.match(evidence, /frozen evidence before start/);
  assert.match(evidence, /Yes, offline support is required/);
  for (const job of fresh) assert.doesNotMatch(job.prompt, /Group determinations and discussion/);
  assert.equal(f.workload().number, 1);
  assert.equal(JSON.parse(f.workload().state).clarification, undefined);

  fresh.forEach(job => f.finish(job));
  f.progress();
  const discussion = f.jobs(group, 'discussion');
  f.respond(discussion[0], 'blk', 'clarify: Is sync also required?', 'The implementation tradeoff depends on sync.');
  f.finish(discussion[1]);
  f.progress();
  assert.match(f.call('air_get', { handles: group }).air, /Is sync also required/);
  assert.match(renderRoom(loadRoom(f.store.db, group)!, { mode: 'live' }), /Waiting for owner clarification/);
  f.tx('dclose g=' + group + ' "Close the example without another answer."');
  assert.match(f.workload().outcome, /Closed by the owner while awaiting clarification/);
});

test('a final majority does not close the decision over an unresolved reviewer concern', t => {
  const f = fixture(t, undefined, true);
  const group = f.open('claude,ag,codex');
  f.start(group);
  const proposals = f.jobs(group, 'determination');
  proposals.forEach(job => f.finish(job));
  f.progress();
  f.jobs(group, 'discussion').forEach(job => f.respond(job, 'chg', 'tradeoff', 'Can it recover the previous state?'));
  f.progress();
  f.progress();
  const replies = f.jobs(group, 'final');
  assert.equal(replies.length, 3);
  f.finish(replies[0], proposals[0].handle);
  f.finish(replies[1], proposals[0].handle);
  f.respond(replies[2], 'blk', 'missing recovery test', 'The proposed recovery path has not been tested.');
  f.progress();
  f.progress();
  const followUp = f.jobs(group, 'final').slice(3);
  assert.equal(followUp.length, 3);
  assert.ok(followUp.every(job => job.options.group_followup));
  assert.ok(followUp.every(job => job.prompt.includes('The proposed recovery path has not been tested.')));
  assert.equal(f.jobs(group, 'escalation').length, 0);
  f.finish(followUp[0], proposals[0].handle);
  f.finish(followUp[1], proposals[0].handle);
  f.respond(followUp[2], 'blk', 'missing recovery test', 'The proposed recovery path has not been tested.');
  f.progress();
  assert.match(f.workload().outcome, /reached quorum but reviewer concerns remain/);
  assert.match(f.workload().outcome, /codex .*withheld support/);
  assert.match(f.call('air_get', { handles: group }).air, /recovery path has not been tested/);
});

test('ordinary seats get a focused follow-up before a specific technical question can escalate', t => {
  const f = fixture(t, undefined, true);
  f.store.setModelEntitlement('codex', 'gpt-6.2-astra', true);
  const group = f.open();
  f.start(group);
  const proposals = f.jobs(group, 'determination');
  proposals.forEach(job => f.finish(job));
  f.progress();
  f.jobs(group, 'discussion').forEach(job => f.respond(job, 'chg', 'tradeoff', 'Compare both disk layouts.'));
  f.progress();
  f.progress();
  const replies = f.jobs(group, 'final');
  f.finish(replies[0], proposals[0].handle);
  f.respond(replies[1], 'chg', 'proposed revision', 'Use the faster layout only if the write is atomic.');
  f.progress();
  assert.equal(f.jobs(group, 'escalation').length, 0);
  f.restart();
  f.progress();
  const followUp = f.jobs(group, 'final').slice(2);
  assert.deepEqual(followUp.map(job => job.model), replies.map(job => job.model));
  assert.ok(followUp.every(job => job.prompt.includes('Use the faster layout only if the write is atomic.')));
  f.finish(followUp[0], replies[1].handle);
  f.respond(followUp[1], 'blk', 'escalate: Is the write atomic across volumes?', 'The two documented guarantees appear contradictory.');
  f.progress();
  const escalation = f.jobs(group, 'escalation');
  assert.equal(escalation.length, 1);
  assert.match(escalation[0].prompt, /Is the write atomic across volumes/);
  assert.match(escalation[0].prompt, /Compare both disk layouts/);
  f.finish(escalation[0]);
  f.progress();
  assert.match(f.workload().outcome, /recommendation recorded.*disagreement remains open/i);
});

test('a group waits for the shared Antigravity pre-dispatch probe', t => {
  const f = fixture(t, undefined, true);
  let status: 'pending' | 'ready' = 'pending';
  f.store.setAntigravityGroupProbe(() => status);
  const group = f.open();
  f.start(group);
  f.progress();
  assert.equal(f.jobs(group, 'determination').length, 0);
  status = 'ready';
  f.progress();
  assert.equal(f.jobs(group, 'determination').length, 2);
  status = 'pending';
  const limits = { claude: 1, antigravity: 1 };
  assert.equal(f.store.claimQueuedJob(limits, 2)?.route, 'claude');
  assert.equal(f.store.claimQueuedJob(limits, 2), null);
  assert.equal(f.jobs(group, 'determination').find(job => job.route === 'antigravity')?.status, 'queued');
  status = 'ready';
  assert.equal(f.store.claimQueuedJob(limits, 2)?.route, 'antigravity');
});

for (const valid of [true, false]) {
  test(`an OpenAI escalation uses ${valid ? 'Pro with valid frozen evidence' : 'Standard with invalid evidence links'}`, t => {
    const f = fixture(t, ['claude', 'antigravity', 'openai-api'], true);
    f.store.setModelEntitlement('openai-api', 'gpt-6.2-astra', true);
    f.store.recordUsage('openai-api', [{ pool: 'prepaid', window: 'grant', remaining_percent: 80,
      resets_at: new Date(Date.now() + 86400_000).toISOString() }], 'test-grant');
    const group = f.open();
    f.start(group);
    const proposals = f.jobs(group, 'determination');
    f.respond(proposals[0], 'ok', 'implementation plan', 'The database operation is atomic.');
    f.respond(proposals[1], 'ok', 'implementation plan', 'The two operations can commit independently.');
    f.progress();
    f.jobs(group, 'discussion').forEach(job => f.respond(job, 'chg', 'tradeoff', 'The documented guarantees differ.'));
    f.progress();
    f.progress();
    const initial = f.jobs(group, 'final');
    f.finish(initial[0], proposals[0].handle);
    f.finish(initial[1], proposals[1].handle);
    f.progress();
    f.progress();
    const followUp = f.jobs(group, 'final').slice(2);
    const evidence = f.store.handleOf('a', f.workload().evidence_id);
    f.finish(followUp[0], proposals[0].handle);
    f.respond(followUp[1], 'blk', `escalate: Can these changes commit independently? [evidence=${valid ? evidence : 'a999999'}; claims=${proposals[0].handle},${proposals[1].handle}]`,
      'One proposal relies on a shared transaction and the other cites a documented implicit commit.');
    f.progress();
    const escalations = f.jobs(group, 'escalation');
    assert.equal(escalations.length, 1);
    const job = escalations[0];
    assert.equal(job.route, 'openai-api');
    assert.equal(job.options.reasoning_mode, valid ? 'pro' : 'standard');
    assert.equal(job.effort, 'medium');
    f.restart();
    f.progress();
    assert.equal(f.jobs(group, 'escalation').length, 1);
  });
}

test('a final transcript that exceeds a seat limit preserves the recorded discussion without another blind review', t => {
  const f = fixture(t, undefined, true);
  const group = f.open();
  f.start(group);
  const proposals = f.jobs(group, 'determination');
  proposals.forEach(job => f.finish(job));
  f.progress();
  f.jobs(group, 'discussion').forEach(job => f.respond(job, 'chg', 'tradeoff', 'Rationale. '.repeat(200)));
  f.progress();
  const caps = adapter('antigravity')!.capabilities;
  const normal = caps.maxPromptChars;
  caps.maxPromptChars = 900;
  try { f.progress(); } finally { caps.maxPromptChars = normal; }
  const replies = f.jobs(group, 'final');
  assert.equal(replies.length, 1);
  f.finish(replies[0], proposals[0].handle);
  f.progress();
  assert.equal(f.jobs(group, 'determination').length, 2);
  assert.match(f.workload().outcome, /shared evidence and full discussion exceed/);
});

test('new groups release identical frozen evidence and blind determinations, replay safely, and support successive workloads', async t => {
  const f = fixture(t);
  const group = f.open();
  const op = randomUUID(), started = f.start(group, 'Verification', op);
  assert.match(started.air, /g\d+@w1\(j\d+,j\d+\)/);
  assert.equal(f.start(group, 'Verification', op).replayed, true);
  assert.throws(() => f.start(group, 'Conflicting workload'), { code: 'ROOM_BUSY' });
  assert.throws(() => f.tx(`dclose g=${group} "Premature"`), { code: 'ROOM_BUSY' });
  const pair = f.jobs(group, 'determination');
  assert.deepEqual(pair.map(j => j.route), ['claude', 'antigravity']);
  assert.match(pair[1].model, /^gemini-4-neon-/);
  assert.equal(pair[0].options.ctx_artifact, pair[1].options.ctx_artifact);
  assert.equal(pair[0].options.room_transcript_range, undefined);
  fs.writeFileSync(path.join(f.root, 'evidence.txt'), 'different evidence after start');
  const original = f.store.artifactContent(pair[0].options.ctx_artifact)!;
  assert.match(original, /before start/);
  assert.doesNotMatch(original, /after start/);
  f.finish(pair[0], undefined, 'claude-opus-5-5');
  f.progress();
  assert.doesNotMatch(f.call('air_get', { handles: group + ',' + pair[0].handle }).air, /Finding from claude/);
  assert.doesNotMatch(f.call('air_get', { handles: 'p1:?Finding' }).air, /Finding from claude/);
  assert.doesNotMatch((await f.store.airWait(f.actor, { handles: pair[0].handle, brief: true })).air, /Finding from claude/);
  assert.equal(f.call('air_get', { handles: pair[0].handle, raw: true }).raw[0].complete, false);
  assert.equal(f.call('job_status', { job_id: pair[0].id }).job.result, null);
  assert.equal(loadStatus(f.store.db, f.home).recentJobs.find(job => job.handle === pair[0].handle)?.verdict, null);
  const read = () => renderRoom(loadRoom(f.store.db, group)!, { mode: 'live' });
  assert.doesNotMatch(read(), /Finding from claude/);
  f.restart();
  f.finish(pair[1]);
  f.progress();
  assert.match(f.call('air_get', { handles: 'p1:?Finding' }).air, /Finding from claude/);
  const discussion = f.jobs(group, 'discussion');
  assert.equal(discussion.length, 2);
  for (const job of discussion) {
    assert.equal(job.options.ctx_artifact, pair[0].options.ctx_artifact);
    assert.match(job.prompt, /Finding from claude/);
    assert.match(job.prompt, /Finding from antigravity/);
    f.finish(job, pair[0].handle);
  }
  f.progress();
  assert.match(f.workload().outcome, /^Agreed/);
  assert.equal(f.jobs(group, 'escalation').length, 0);
  assert.match(read(), /Verification/);
  assert.match(read(), /gemini-4-neon/);
  assert.match(read(), /Finding from claude/);
  f.start(group, 'Optimization');
  assert.equal(f.workload(2).name, 'Optimization');
  assert.match(f.store.artifactContent(f.workload(2).evidence_id)!, /after start/);
  assert.doesNotMatch(f.jobs(group, 'determination', 2)[0].prompt, /Finding from claude/);
  f.store.db.prepare("UPDATE jobs SET options='' WHERE id=?").run(pair[0].id);
  assert.match(f.call('air_get', { handles: 'p1:?Finding' }).air, /Finding from claude/);
});

test('direct Claude exhaustion lets Antigravity fill distinct Neon and Opus seats', t => {
  const f = fixture(t);
  f.store.recordUsage('claude', [{ pool: 'default', window: 'weekly', remaining_percent: 0,
    resets_at: new Date(Date.now() + 3600000).toISOString() }], 'operator');
  const group = f.open();
  f.start(group);
  const [opus, neon] = f.jobs(group, 'determination');
  assert.equal(opus.route, 'antigravity');
  assert.match(opus.model, /^claude-opus-.*-high$/);
  assert.equal(opus.req_eff, 'med');
  assert.equal(opus.options.group_expected_effort, 'high');
  assert.equal(neon.route, 'antigravity');
  assert.match(neon.model, /^gemini-4-neon-/);
  assert.equal(f.store.groupDispatchRefusal(opus), null);
  assert.equal(f.store.groupDispatchRefusal(neon), null);
  f.finish(opus);
  f.store.updateJob(opus.id, { reported_effort: 'high' });
  f.finish(neon);
  f.progress();
  const discussion = f.jobs(group, 'discussion');
  assert.equal(discussion.length, 2);
  assert.match(discussion[0].model, /^claude-opus-/);
  assert.match(discussion[1].model, /^gemini-4-neon-/);
  discussion.forEach(job => f.finish(job, neon.handle));
  f.progress();
  assert.match(f.workload().outcome, /^Agreed/);
});

test('a transient Claude cooldown alone does not unlock Antigravity Opus', t => {
  const f = fixture(t);
  f.store.db.prepare("UPDATE platform_state SET cooldown_until=?, cooldown_reason=? WHERE adapter_id='claude'")
    .run(new Date(Date.now() + 3600000).toISOString(), 'QUOTA_EXHAUSTED: HTTP 429');
  const group = f.open();
  f.start(group);
  assert.equal(f.store.routeUsageExhausted('claude'), false);
  assert.ok(f.jobs(group, 'determination').every(job => !String(job.model).startsWith('claude-')));
});

test('Antigravity excludes other makers and replaces quota exhaustion without counting a mismatched result', t => {
  const f = fixture(t);
  const group = f.open();
  f.start(group);
  const [claude, ag] = f.jobs(group, 'determination');
  f.finish(claude);
  f.store.updateJob(ag.id, { status: 'failed', error: 'QUOTA_EXHAUSTED: confirmed', finished_at: new Date().toISOString() });
  f.progress();
  const replacement = f.jobs(group, 'determination').at(-1)!;
  assert.equal(replacement.route, 'codex');
  assert.doesNotMatch(replacement.prompt, /Finding from claude/);
  assert.equal(replacement.options.ctx_artifact, ag.options.ctx_artifact);
  f.finish(replacement, undefined, 'claude-opus-5-5');
  f.progress();
  assert.match(f.workload().outcome, /^Unresolved: too few independent determinations/);
  assert.match(f.workload().state, /Expected gpt-6.2-sol; provider reported claude-opus-5-5/);
  assert.equal(f.store.jobByRef(replacement.handle).consult_verdict, 'none');
  assert.equal(f.jobs(group, 'discussion').length, 0);
});

test('a route with no execution model receipt does not consume other models on that route', t => {
  const f = fixture(t);
  f.store.setModelEntitlement('codex', 'gpt-6.2-astra', true);
  const group = f.open('claude,codex');
  f.start(group);
  const [claude, codex] = f.jobs(group, 'determination');
  f.finish(claude);
  f.finish(codex, undefined, null);
  f.progress();
  const attempts = f.jobs(group, 'determination');
  assert.deepEqual(attempts.map(job => job.route), ['claude', 'codex', 'antigravity']);
  assert.doesNotMatch(f.call('air_get', { handles: codex.handle }).air, /Finding from codex/);
});

test('one-round escalation requires a served Codex model and accepts the verdict with optional p=1 omitted', async t => {
  const f = fixture(t);
  const model = 'gpt-6.2-astra';
  f.store.setModelEntitlement('codex', model, true);
  const fake = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
  const group = f.open();
  for (const [index, [scenario, expected]] of [['MATCH', model], ['WRONG-EFFORT', model], ['REROUTED', 'gpt-5.2'], ['UNREPORTED', null], ['CONFLICTING', null]].entries()) {
    const work = index + 1;
    f.start(group, `MODEL-RECEIPT ${scenario}`);
    const determinations = f.jobs(group, 'determination', work);
    determinations.forEach(job => f.finish(job));
    f.progress();
    f.jobs(group, 'discussion', work).forEach((job, i) => f.finish(job, determinations[i].handle));
    f.progress();
    const [escalation] = f.jobs(group, 'escalation', work);
    assert.equal(escalation.model, model);
    assert.equal(escalation.req_eff, 'med');
    assert.equal(escalation.effort, 'medium');
    const runner = new Runner(f.store, f.home, { codex: { file: process.execPath, prefix: [fake] }, tickMs: 50 });
    runner.start();
    try {
      await f.store.airWait(f.actor, { handles: escalation.handle, wait_seconds: 15, brief: true });
    } finally { runner.stop(); }
    f.progress();
    const done = f.store.jobByRef(escalation.handle);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(done.reported_model, expected, String(scenario));
    assert.equal(done.options.reported_model_source, expected === model ? 'codex-provider-response' : expected ? 'codex-server-model-log' : undefined);
    assert.equal(done.options.reported_effort, expected === model ? (scenario === 'WRONG-EFFORT' ? 'ultra' : 'medium') : undefined);
    assert.equal(fs.readFileSync(path.join(f.home, 'jobs', done.id, 'stderr.log'), 'utf8'), '', 'raw provider trace must not be saved');
    assert.deepEqual(done.options.air, { ok: true, nodes: 1, verdict: 'ok', p: null, summary: 'Alpha' });
    const accepted = expected === model && scenario !== 'WRONG-EFFORT';
    assert.equal(done.consult_verdict, accepted ? 'ok' : 'none');
    const state = JSON.parse(f.workload(work).state);
    assert.equal(state.recommendation?.text, accepted ? 'Recommendation: use Alpha.' : undefined);
    assert.equal(f.jobs(group, 'final', work).length, 0);
  }
});

test('configuration-only Antigravity evidence preserves the completed answer and selects an independent reviewer', t => {
  const f = fixture(t);
  const group = f.open();
  f.start(group);
  const [claude, ag] = f.jobs(group, 'determination');
  f.store.annotateJob(ag.id, { cli: { transport: 'acp' }, model_evidence: {
    configured_model: 'gemini-4-neon', configured_effort: 'medium', served_model: null, served_effort: null,
  } });
  f.finish(claude, undefined, 'claude-opus-5-5');
  f.finish(ag);
  f.progress();

  const attempts = f.jobs(group, 'determination');
  assert.deepEqual(attempts.map(job => job.route), ['claude', 'antigravity', 'codex']);
  assert.match(f.call('air_get', { handles: group }).air, /verified served model/);
  const replacement = attempts[2];
  f.finish(replacement);
  f.progress();
  for (const vote of f.jobs(group, 'discussion')) f.finish(vote, claude.handle);
  f.progress();
  assert.equal(f.workload().phase, 'done');
  assert.equal(f.store.jobByRef(ag.handle)?.status, 'completed');
  const readback = f.call('air_get', { handles: ag.handle, raw: true });
  assert.match(readback.raw[0].content, /Finding from antigravity/);
  assert.match(readback.air, /configured_model=gemini-4-neon.*served_model=unverified/);
  assert.doesNotMatch(readback.air, /reported_model=/);
  const job = f.call('job_status', { job_id: ag.handle }).job;
  assert.equal(job.reported_model, null);
  assert.equal(job.options.model_evidence.configured_effort, 'medium');
});

test('Antigravity execution records count only when the served model matches the seat', t => {
  const f = fixture(t);
  const group = f.open();
  f.start(group);
  const [claude, ag] = f.jobs(group, 'determination');
  const markReceipt = (job: Json, model: string) => f.store.annotateJob(job.id, {
    cli: { transport: 'acp' },
    model_evidence: { source: 'antigravity-local-generation', served_model: model, served_effort: 'medium' },
  });
  f.finish(claude, undefined, 'claude-opus-5-5');
  markReceipt(ag, ag.model);
  f.finish(ag);
  f.progress();
  const [claudeVote, agVote] = f.jobs(group, 'discussion');
  assert.equal(agVote.route, 'antigravity');
  f.finish(claudeVote, claude.handle, 'claude-opus-5-5');
  const mismatch = 'gemini-4-argon-high';
  markReceipt(agVote, mismatch);
  f.finish(agVote, claude.handle, mismatch);
  f.progress();
  f.progress();
  const current = f.jobs(group, 'determination');
  assert.equal(current.length, 3);
  assert.notEqual(current[2].id, ag.id);
  const room = f.call('air_get', { handles: group }).air;
  assert.match(room, /Antigravity execution record/);
  assert.match(room, /provider reported gemini-4-argon-high/);
  assert.match(f.call('air_get', { handles: ag.handle }).air, /served_model=gemini-4-neon-medium.*model_source=antigravity-local-generation/);
});

test('uncertain jobs prevent fallback until settlement and expose neither duplicate jobs nor duplicate posts after restart', t => {
  const f = fixture(t);
  const group = f.open();
  f.start(group);
  const [first, second] = f.jobs(group, 'determination');
  f.finish(first);
  f.store.updateJob(second.id, { status: 'needs_review', error: 'UNCERTAIN_SUBMISSION' });
  f.restart();
  f.progress();
  assert.equal(f.jobs(group, 'determination').length, 2);
  assert.equal(f.workload().phase, 'determination');
  assert.match(f.call('air_get', { handles: group }).air, /needs_review/);
  f.store.settleJob(second.handle, 'failed', 'Provider confirmed no request ran', 'local operator');
  f.progress();
  f.restart();
  f.progress();
  const attempts = f.jobs(group, 'determination');
  assert.equal(attempts.filter(j => j.route === 'antigravity' && j.id === second.id).length, 1);
  assert.equal((f.call('air_get', { handles: group }).air.match(/SETTLED:/g) ?? []).length, 2, 'one routing note and one transcript post');
});

test('an in-flight workload started with the old rules still runs its final discussion', t => {
  const f = fixture(t);
  f.store.setModelEntitlement('codex', 'gpt-6.2-astra', true);
  const group = f.open();
  for (const [index, agrees] of [true, false].entries()) {
    const work = index + 1;
    f.startLegacyWorkload(group, 'Escalation ' + work, work);
    const determinations = f.jobs(group, 'determination', work);
    determinations.forEach(job => f.finish(job));
    f.progress();
    f.jobs(group, 'discussion', work).forEach((job, i) => f.finish(job, determinations[i].handle));
    f.progress();
    const [escalation] = f.jobs(group, 'escalation', work);
    assert.equal(escalation.model, 'gpt-6.2-astra');
    assert.match(escalation.prompt, /Recorded verdict: ok support=/);
    f.restart();
    f.progress();
    assert.equal(f.jobs(group, 'escalation', work).length, 1);
    f.finish(escalation);
    f.progress();
    f.progress();
    const final = f.jobs(group, 'final', work);
    assert.equal(final.length, 2);
    assert.match(final[0].prompt, /Recorded verdict: ok support=/);
    final.forEach((job, i) => f.finish(job, agrees || i === 0 ? escalation.handle : determinations[1].handle));
    f.progress();
    assert.match(f.workload(work).outcome, agrees ? /^Agreed/ : /^Unresolved/);
    assert.equal(f.jobs(group, 'escalation', work).length, 1);
  }
});

test('named duplicate-maker routes do not consume two seats and credible agreement reports missing coverage', t => {
  const f = fixture(t, ['claude', 'antigravity']);
  const group = f.open('claude,ag,gem');
  f.start(group);
  const determinations = f.jobs(group, 'determination');
  assert.deepEqual(determinations.map(job => job.route), ['claude', 'antigravity']);
  determinations.forEach(job => f.finish(job));
  f.progress();
  f.jobs(group, 'discussion').forEach(job => f.finish(job, determinations[0].handle));
  f.progress();
  assert.match(f.workload().outcome, /^Agreed by quorum[\s\S]*Quorum: 2 of 3[\s\S]*gem: No eligible distinct model/);
});

test('a two-of-three vote reaches quorum and records dissent in one discussion', t => {
  const f = fixture(t);
  const group = f.open('claude,ag,codex');
  f.start(group);
  const proposals = f.jobs(group, 'determination');
  assert.equal(proposals.length, 3);
  proposals.forEach(job => f.finish(job));
  f.progress();
  f.jobs(group, 'discussion').forEach((job, index) => f.finish(job, proposals[index === 2 ? 2 : 0].handle));
  f.progress();
  assert.match(f.workload().outcome, /^Agreed by quorum[\s\S]*Quorum: 2 of 3[\s\S]*codex: j3/);
});

test('a replacement during discussion assesses the whole workload before it sees peer results', t => {
  const f = fixture(t);
  const group = f.open();
  f.start(group);
  const [claude, ag] = f.jobs(group, 'determination');
  f.finish(claude);
  f.finish(ag);
  f.progress();
  const [claudeDiscussion, agDiscussion] = f.jobs(group, 'discussion');
  f.finish(claudeDiscussion, claude.handle);
  f.store.recordUsage('antigravity', [{ pool: 'Gemini Models', window: 'exhaustion', remaining_percent: 0, resets_at: new Date(Date.now() + 3600_000).toISOString() }], 'confirmed-quota');
  f.store.updateJob(agDiscussion.id, { status: 'failed', error: 'AG_POOL_EXHAUSTED: confirmed' });
  f.progress();
  f.progress();
  const replacement = f.jobs(group, 'determination').at(-1)!;
  assert.equal(replacement.route, 'antigravity', 'an open native pool is preferred to a new platform');
  assert.notEqual(replacement.model, ag.model);
  assert.doesNotMatch(replacement.prompt, /Finding from /);
  f.finish(replacement);
  f.progress();
  const newDiscussion = f.jobs(group, 'discussion').slice(2);
  assert.equal(newDiscussion.length, 1);
  const [job] = newDiscussion;
  assert.match(job.prompt, /Finding from claude/);
  assert.ok(!job.prompt.includes('[' + replacement.handle + ' · '));
  assert.ok(job.prompt.includes('[' + ag.handle + ' · '));
  f.finish(job, claude.handle);
  f.progress();
  assert.match(f.workload().outcome, new RegExp('^Agreed by quorum:.*' + claude.handle));
  const usage = loadRoom(f.store.db, group)!.workloads![0].usage!;
  assert.deepEqual(usage.stages.map(stage => [stage.stage, stage.attempts]), [['Determination', 3], ['Discussion', 3]]);
  assert.deepEqual(new Set(usage.attempts.map(attempt => attempt.handle)),
    new Set([claude, ag, claudeDiscussion, agDiscussion, replacement, job].map(attempt => attempt.handle)));
});

for (const [route, name, model] of [
  ['openai-api', 'api', 'gpt-6.2-sol'],
  ['gemini-api', 'gem', 'gemini-4-neon'],
] as const) {
  test(`the ${route} seat requires fresh eligible credit before submitting through its helper adapter`, t => {
    const f = fixture(t, ['claude', route]);
    f.store.setModelEntitlement(route, model, true);
    const group = f.open('claude,' + name);
    f.start(group, 'No verified credit');
    assert.deepEqual(f.jobs(group, 'determination').map(job => job.route), ['claude']);
    f.finish(f.jobs(group, 'determination')[0]);
    f.progress();
    f.store.recordUsage(route, [{ pool: 'prepaid', window: 'grant', remaining_percent: 80, resets_at: new Date(Date.now() + 86400_000).toISOString() }], 'test-grant');
    f.start(group, 'Available credit');
    const paid = f.jobs(group, 'determination', 2).find(job => job.route === route);
    assert.ok(paid, String(f.workload(2).state));
    assert.equal(paid.options.cost_class, 'paid');
    assert.equal(Number(paid.options.max_cost_usd), 2);
    assert.equal(paid.helper_job_id, null, 'queuing makes no API request');
  });
}

test('OpenAI recovery records the helper-reported model without a new provider submission', async t => {
  const f = fixture(t, ['claude', 'openai-api']);
  const model = 'gpt-6.2-sol';
  f.store.setModelEntitlement('openai-api', model, true);
  f.store.recordUsage('openai-api', [{ pool: 'prepaid', window: 'grant', remaining_percent: 80, resets_at: new Date(Date.now() + 86400_000).toISOString() }], 'test-grant');
  const group = f.open('claude,api');
  f.start(group);
  const [claude, paid] = f.jobs(group, 'determination');
  f.finish(claude);
  f.store.updateJob(paid.id, { status: 'needs_review' });
  const artifact = path.join(f.home, 'helper-output-fixture.json');
  fs.writeFileSync(artifact, JSON.stringify({ output: 'Recovered review.\n@air1\n#0 chk verdict=chg "A recovered determination"' }));
  const reply = { status: 'completed', artifact, job_id: 'fixture-helper-job', cost_usd: '0.01', reported_model: paid.model + '-2026-11-19' };
  await adapter('openai-api')!.reconcile!(f.store.jobByRef(paid.handle), {
    store: f.store,
    home: f.home,
    options: { openaiHelper: { file: process.execPath, prefix: ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify(reply))})`, '--'] } },
  });
  assert.equal(f.store.jobByRef(paid.handle).reported_model, reply.reported_model);
  f.progress();
  assert.deepEqual(f.jobs(group, 'discussion').map(job => job.route), ['claude', 'openai-api']);
});

test('an OpenAI seat uses API credit first and falls back to Codex after a definitive admission refusal', t => {
  const f = fixture(t, ['claude', 'codex', 'openai-api']);
  const credit = (percent: number) => f.store.recordUsage('openai-api', [{ pool: 'prepaid', window: 'grant',
    remaining_percent: percent, resets_at: new Date(Date.now() + 86400_000).toISOString() }], 'test-grant');
  credit(80);
  const group = f.open('claude,codex');
  f.start(group);
  const [claude, api] = f.jobs(group, 'determination');
  assert.equal(api.route, 'openai-api');
  f.finish(claude);
  f.store.updateJob(api.id, { status: 'needs_review', error: 'HELPER_OUTCOME_UNCLEAR' });
  f.restart();
  f.progress();
  assert.equal(f.jobs(group, 'determination').length, 2);
  f.store.updateJob(api.id, { status: 'failed', error: 'HELPER_BLOCKED: allocation_exhausted' });
  f.progress();
  const replacement = f.jobs(group, 'determination').at(-1)!;
  assert.equal(replacement.route, 'codex');
  assert.equal(replacement.options.ctx_artifact, api.options.ctx_artifact);
  assert.equal(JSON.parse(f.workload().state).openAIApiExhausted, true);
  f.restart();
  f.progress();
  assert.equal(f.jobs(group, 'determination').length, 3);
});

test('a split group prefers eligible OpenAI API escalation, then Codex when the helper is out of credit', t => {
  const f = fixture(t, ['claude', 'antigravity', 'codex', 'openai-api']);
  f.store.setModelEntitlement('codex', 'gpt-6.2-astra', true);
  f.store.setModelEntitlement('openai-api', 'gpt-6.2-astra', true);
  f.store.recordUsage('openai-api', [{ pool: 'prepaid', window: 'grant', remaining_percent: 80,
    resets_at: new Date(Date.now() + 86400_000).toISOString() }], 'test-grant');
  const group = f.open();
  f.start(group);
  const proposals = f.jobs(group, 'determination');
  proposals.forEach(job => f.finish(job));
  f.progress();
  f.jobs(group, 'discussion').forEach((job, i) => f.finish(job, proposals[i].handle));
  f.progress();
  const [first] = f.jobs(group, 'escalation');
  assert.equal(first.route, 'openai-api');
  f.store.updateJob(first.id, { status: 'failed', error: 'HELPER_FAILED: insufficient_quota', helper_job_id: 'fixture-receipt', cost_usd: '0' });
  f.progress();
  f.restart();
  f.progress();
  const attempts = f.jobs(group, 'escalation');
  assert.deepEqual(attempts.map(job => job.route), ['openai-api', 'codex']);
  f.finish(attempts[1]);
  f.progress();
  assert.equal(JSON.parse(f.workload().state).recommendation.job, attempts[1].handle);
  assert.equal(f.jobs(group, 'final').length, 0);
});

for (const accepted of [false, true]) {
  test(`helper refusal ${accepted ? 'with' : 'without'} submission evidence ${accepted ? 'blocks' : 'allows'} replacement`, t => {
    const f = fixture(t, ['claude', 'openai-api', 'codex']);
    f.store.setModelEntitlement('openai-api', 'gpt-6.2-sol', true);
    f.store.recordUsage('openai-api', [{ pool: 'prepaid', window: 'grant', remaining_percent: 80, resets_at: new Date(Date.now() + 86400_000).toISOString() }], 'test-grant');
    const group = f.open('claude,api');
    f.start(group);
    const [claude, paid] = f.jobs(group, 'determination');
    f.finish(claude);
    f.store.db.prepare('UPDATE jobs SET started_at=? WHERE id=?').run(new Date().toISOString(), paid.id);
    f.store.updateJob(paid.id, { status: 'failed', error: 'HELPER_BLOCKED: fixture refusal',
      ...(accepted ? { helper_job_id: 'not-a-pre-admission-refusal', cost_usd: '0.03' } : {}) });
    f.progress();
    assert.equal(f.jobs(group, 'determination').some(job => job.route === 'codex'), !accepted);
    if (accepted) {
      const state = JSON.parse(f.workload().state);
      assert.match(state.seats[1].missing, /HELPER_BLOCKED/);
      assert.ok(['escalation', 'done'].includes(f.workload().phase));
    }
  });
}

test('discussion admission refusal preserves a sibling job while selecting a replacement', t => {
  const f = fixture(t);
  const group = f.open();
  f.start(group);
  const [claude, ag] = f.jobs(group, 'determination');
  f.finish(claude);
  f.finish(ag);
  const caps = adapter('antigravity')!.capabilities;
  const normal = caps.maxPromptChars;
  caps.maxPromptChars = 900;
  try { f.progress(); } finally { caps.maxPromptChars = normal; }
  assert.equal(f.jobs(group, 'discussion').length, 1);
  f.finish(f.jobs(group, 'discussion')[0], claude.handle);
  assert.equal(f.workload().phase, 'discussion');
  assert.match(f.workload().state, /discussion could not start \(PROMPT_TOO_LARGE\)/);
  f.progress();
  f.progress();
  assert.equal(f.jobs(group, 'determination').length, 3);
});

test('a definite escalation refusal can use the next higher model without duplicate dispatch after restart', t => {
  const f = fixture(t);
  f.store.setModelEntitlement('claude', 'fable', true);
  f.store.setModelEntitlement('codex', 'gpt-6.2-astra', true);
  const group = f.open();
  f.start(group);
  const determinations = f.jobs(group, 'determination');
  determinations.forEach(job => f.finish(job));
  f.progress();
  f.jobs(group, 'discussion').forEach((job, i) => f.finish(job, determinations[i].handle));
  f.progress();
  const first = f.jobs(group, 'escalation')[0];
  assert.equal(first.model, 'fable');
  f.store.updateJob(first.id, { status: 'failed', error: 'QUOTA_EXHAUSTED: pre-run refusal' });
  f.progress();
  f.restart();
  f.progress();
  const attempts = f.jobs(group, 'escalation');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].model, 'gpt-6.2-astra');
});

test('a failed state transition with no outstanding submissions records a blocked outcome', t => {
  const f = fixture(t);
  const group = f.open();
  f.start(group);
  f.jobs(group, 'determination').forEach(job => f.finish(job));
  f.store.db.exec(`CREATE TRIGGER test_refuse_discussion BEFORE INSERT ON jobs
    WHEN json_extract(NEW.options,'$.group_phase')='discussion'
    BEGIN SELECT RAISE(ABORT, 'fixture internal error'); END;`);
  f.progress();
  assert.match(f.workload().outcome, /^Blocked: group progression encountered an internal error/);
  assert.equal(f.jobs(group, 'discussion').length, 0);
});

test('four configured seats still require three votes, then close on the consultation recommendation', t => {
  const f = fixture(t);
  const group = f.open('claude,ag,codex,gem');
  f.store.setModelEntitlement('codex', 'gpt-6.2-astra', true);
  f.start(group);
  const proposals = f.jobs(group, 'determination');
  assert.equal(proposals.length, 3);
  for (const job of proposals) f.finish(job);
  f.progress();
  f.jobs(group, 'discussion').forEach((job, index) => f.finish(job, proposals[index === 2 ? 2 : 0].handle));
  f.progress();
  const [job] = f.jobs(group, 'escalation');
  assert.ok(job);
  assert.match(job.prompt, /Quorum: 3 of 4 configured seats/);
  f.restart();
  f.progress();
  f.finish(job);
  f.progress();
  assert.match(f.workload().outcome, /^No quorum[\s\S]*gem: missing/);
  assert.equal(f.jobs(group, 'final').length, 0);
  assert.equal(f.jobs(group, 'discussion').length, 3);
  assert.equal(f.jobs(group, 'escalation').length, 1);
  assert.match(f.call('air_get', { handles: group }).air, /quorum=3.*consultation=j\d+/);
  assert.match(renderRoom(loadRoom(f.store.db, group)!, { mode: 'live' }), /Higher-tier recommendation/);
});

test('ordinary effort stays medium and only an explicitly difficult discussion runs at high', t => {
  const f = fixture(t);
  const group = f.open('claude:high,ag:max');
  assert.throws(() => f.tx(`rstep g=${group} eff=max "Invalid"`), { code: 'INVALID_INPUT' });
  f.tx(`rstep g=${group} name=Hard eff=high "Full hard workload"`);
  const proposals = f.jobs(group, 'determination');
  assert.deepEqual(proposals.map(job => job.req_eff), ['med', 'med']);
  assert.equal(proposals[1].model, 'gemini-4-neon-medium');
  proposals.forEach(job => f.finish(job));
  f.progress();
  const discussion = f.jobs(group, 'discussion');
  assert.deepEqual(discussion.map(job => job.req_eff), ['high', 'high']);
  assert.equal(discussion[1].model, 'gemini-4-neon-high');
});

test('a determination stopped at its output limit keeps the partial reply sealed', t => {
  const f = fixture(t);
  const group = f.open();
  f.start(group);
  const [first] = f.jobs(group, 'determination');
  const partial = 'Sealed partial review finding.';
  f.store.updateJob(first.id, { status: 'failed', result: partial, error: 'HELPER_INCOMPLETE: max_output_tokens' });
  assert.equal(f.store.jobRecord(first.id)!.result, partial);
  const raw = f.call('air_get', { handles: first.handle, raw: true }).raw[0];
  assert.equal(raw.content, '');
  assert.equal(raw.complete, false);
  assert.match(raw.reason, /held until release/);
  assert.doesNotMatch(renderRoom(loadRoom(f.store.db, group)!, { mode: 'live' }), /Sealed partial review finding/);
});

test('long determinations are unavailable as artifacts until released and retain their middle across restart', t => {
  const f = fixture(t);
  const group = f.open();
  f.start(group);
  const [one, two] = f.jobs(group, 'determination');
  const result = 'x'.repeat(49000) + '\nRETAINED-MIDDLE\n' + 'y'.repeat(19000) + '\n@air1\n#0 chk verdict=chg "Valid determination"';
  f.store.updateJob(one.id, { result, status: 'completed', reported_model: one.model, usage_detail: { cached_input: 0, uncached_input: 221, reasoning: null } });
  assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM artifacts WHERE kind='job_output'").get()?.n, 0);
  assert.doesNotMatch(f.call('air_get', { handles: one.handle, raw: true }).air, /RETAINED-MIDDLE/);
  assert.match(f.call('air_get', { handles: 'p1:?RETAINED-MIDDLE' }).air, /hits=0/);
  f.restart();
  f.finish(two);
  f.progress();
  const released = f.call('air_get', { handles: one.handle, raw: true });
  assert.equal(released.raw[0].content, result);
  assert.equal(released.raw[0].complete, true);
  assert.match(released.air, /cached_input=0.*uncached_input=221.*reasoning_tokens=unavailable/);
});

test('the combined opt-in prompt experiment stabilizes evidence and keeps full determinations behind the excerpts', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'evidence.txt'), 'Frozen evidence \u00e9 \u{1F680}');
  const runner = new Runner(f.store, f.home, { experimentalGroupPrompt: 'combined' });
  const group = f.open();
  f.start(group);
  const proposals = f.jobs(group, 'determination');
  const result = 'Opening proposal\n- Material finding \u4e2d\n' + 'Detailed background. '.repeat(300)
    + '\n@air1\n#0 chk verdict=chg "Material finding summary"';
  for (const job of proposals) f.store.updateJob(job.id, { result, status: 'completed', reported_model: job.model });
  f.progress();
  const [one, two] = f.jobs(group, 'discussion');
  const prompt = (job: Json, bytes?: WorkloadPromptBytes) =>
    (runner as unknown as { workerPrompt(input: Json, bytes?: WorkloadPromptBytes): string }).workerPrompt(job, bytes);
  const fences = (text: string) => [...text.matchAll(/^===DATA-([a-f0-9]{32})===/gm)].map(match => match[1]);
  assert.equal(fences(prompt(one))[0], fences(prompt(two))[0]);
  const reference = fences(prompt(one));
  assert.equal(reference.length, 2);
  assert.notEqual(reference[1], fences(prompt(one))[1]);
  const bytes = { primer: 0, evidence: 0, discussion: 0, total: 0 };
  const measured = prompt(one, bytes);
  const withoutNonces = (text: string) => text.replace(/(===DATA-|===END-DATA-)[a-f0-9]{32}===/g, '$1===');
  assert.equal(withoutNonces(measured), withoutNonces(prompt(one)), 'measuring keeps the complete fenced prompt');
  const packed = f.store.artifactContent(one.options.ctx_artifact)!;
  const [start, end] = one.options.room_transcript_range;
  assert.deepEqual(bytes, { primer: Buffer.byteLength(AIR_WORKER_PRIMER), evidence: Buffer.byteLength(packed),
    discussion: Buffer.byteLength(one.prompt.slice(start, end)), total: Buffer.byteLength(measured) });
  assert.ok(bytes.total > measured.length, 'UTF-8 bytes include multi-byte characters');
  assert.match(one.prompt, /Finding excerpts:[\s\S]*Material finding/);
  assert.ok(one.prompt.length < result.length);
  assert.equal(f.call('air_get', { handles: proposals[0].handle, raw: true }).raw[0].content, result);
});

test('completed workload reports reconcile paid receipts, unknowns and repeated context in both views', t => {
  const f = fixture(t);
  const group = f.open();
  f.start(group);
  const [claude, other] = f.jobs(group, 'determination');
  f.respond(claude, 'ok', 'review determination', 'HELD-UNTIL-RELEASE');
  const render = () => renderRoom(loadRoom(f.store.db, group)!, { mode: 'live' });
  assert.doesNotMatch(render(), /Usage and cost|HELD-UNTIL-RELEASE/);
  f.finish(other);
  f.progress();
  const [first, second] = f.jobs(group, 'discussion');
  f.finish(first, claude.handle);
  f.finish(second, claude.handle);
  f.progress();
  assert.equal(f.workload().phase, 'done');

  const receipt = f.store.db.prepare('UPDATE jobs SET route=?, status=?, cost_usd=?, tokens_in=?, tokens_out=? WHERE id=?');
  receipt.run('claude', 'completed', null, 45, 7, claude.id);
  receipt.run('openai-api', 'failed', null, null, null, other.id);
  receipt.run('openai-api', 'failed', '0.100000001', 30, 0, first.id);
  receipt.run('gemini-api', 'completed', '0.2', 40, 4, second.id);
  f.store.annotateJob(claude.id, { usage_detail: { cached_input: 0, cache_write_input: 15 } });
  f.store.db.prepare("UPDATE jobs SET started_at=created_at, error='HELPER_BLOCKED: job_cap_exceeded' WHERE id=?").run(other.id);
  const runner = new Runner(f.store, f.home);
  const workerPrompt = (job: Json, bytes: WorkloadPromptBytes) =>
    (runner as unknown as { workerPrompt(input: Json, bytes: WorkloadPromptBytes): string }).workerPrompt(job, bytes);
  for (const job of [claude, first, second]) {
    const bytes = { primer: 0, evidence: 0, discussion: 0, total: 0 };
    workerPrompt(job, bytes);
    f.store.annotateJob(job.id, { workload_prompt_bytes: bytes });
  }

  const room = loadRoom(f.store.db, group)!;
  const usage = room.workloads![0].usage!;
  assert.deepEqual(usage.totals.tokens.slice(0, 4), [
    { total: 130, recorded: 3 }, { total: 11, recorded: 3 }, { total: 0, recorded: 1 }, { total: 15, recorded: 1 },
  ]);
  assert.equal(usage.totals.cost, '$0.300000001');
  assert.equal(usage.totals.unresolved, 0);
  assert.equal(usage.repeatedEvidence, 2 * usage.attempts[0].promptBytes.evidence!);
  assert.equal(usage.repeatedDiscussion, usage.attempts[3].promptBytes.discussion);
  assert.equal(usage.attempts[1].promptBytes.total, null, 'historical jobs retain unknown prompt bytes');
  assert.equal(usage.attempts[1].cost, '$0.00');
  assert.deepEqual(usage.attempts.filter(attempt => attempt.chargedWithoutReview).map(attempt => attempt.handle), [first.handle]);

  const live = renderRoom(room, { mode: 'live' });
  const snapshot = roomReport(f.home, group);
  for (const html of [live, snapshot]) {
    assert.match(html, /Usage and cost[\s\S]*Tokens and API cost by stage[\s\S]*Prompt bytes by stage[\s\S]*Job attempts/);
    assert.match(html, /\$0\.300000001/);
    assert.match(html, /No usable review/);
  }
  assert.match(live, new RegExp(`href="/j/${first.handle.slice(1)}">${first.handle}</a>`));
  assert.match(snapshot, new RegExp(`href="#${first.handle}">${first.handle}</a>`));

  f.store.db.prepare('UPDATE jobs SET cost_usd=NULL WHERE id=?').run(second.id);
  f.store.annotateJob(second.id, { known_project_turn_cost_usd: '0.05' });
  const partial = loadRoom(f.store.db, group)!.workloads![0].usage!;
  assert.equal(partial.totals.cost, '$0.150000001');
  assert.equal(partial.totals.unresolved, 1);
  f.store.db.prepare("UPDATE jobs SET options=json_remove(options,'$.known_project_turn_cost_usd') WHERE id=?").run(second.id);
  assert.match(render(), /\$0\.100000001 <span class="small">\(1\/3 unresolved\)/);

  const change = second.prompt.replace('HELD-UNTIL-RELEASE', 'CHANGED-PEER-TEXT!');
  assert.notEqual(change, second.prompt);
  assert.equal(Buffer.byteLength(change), Buffer.byteLength(second.prompt));
  f.store.db.prepare('UPDATE jobs SET prompt=? WHERE id=?').run(change, second.id);
  assert.equal(loadRoom(f.store.db, group)!.workloads![0].usage!.repeatedDiscussion, 0);
});

test('an excluded long reply is retained privately until the workload closes', t => {
  const f = fixture(t, ['claude', 'antigravity']);
  const group = f.open();
  f.start(group);
  const [one, two] = f.jobs(group, 'determination');
  const result = 'a'.repeat(49000) + '\nEXCLUDED-MIDDLE\n' + 'b'.repeat(19000) + '\n@air1\n#0 chk verdict=chg "Wrong execution model"';
  f.store.updateJob(one.id, { result, status: 'completed', reported_model: 'not-the-selected-model' });
  f.progress();
  const hash = f.store.jobByRef(one.handle).options.group_output_hash;
  assert.ok(hash);
  assert.throws(() => f.call('artifact_read', { artifact_id: hash }));
  assert.equal(f.call('air_get', { handles: one.handle, raw: true }).raw[0].complete, false);
  f.restart();
  f.finish(two);
  f.progress();
  assert.equal(f.workload().phase, 'done');
  const released = f.call('air_get', { handles: one.handle, raw: true }).raw[0];
  assert.equal(released.content, result);
  assert.equal(f.store.jobByRef(one.handle).consult_verdict, 'none');
});

test('a model stronger than the actual ordinary seats may advise even below frontier tier', t => {
  const f = fixture(t);
  f.store.setModelEntitlement('claude', 'opus', false);
  f.store.setModelEntitlement('claude', 'sonnet', true);
  f.store.setModelEntitlement('antigravity', 'gemini-4-neon', false);
  const group = f.open();
  f.start(group);
  const proposals = f.jobs(group, 'determination');
  assert.equal(proposals[0].model, 'sonnet');
  assert.match(proposals[1].model, /^gemini-.*-medium$/);
  proposals.forEach(job => f.finish(job));
  f.progress();
  f.jobs(group, 'discussion').forEach((job, i) => f.finish(job, proposals[i].handle));
  f.progress();
  assert.equal(f.jobs(group, 'escalation')[0]?.model, 'gpt-6.2-sol');
});
