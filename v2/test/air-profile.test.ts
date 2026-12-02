// AIR-T step 2b: the opt-in AIR-only tool profile (toolProfile: "air" in a connection file) and art_put.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startServer } from './fixtures/service.ts';
import { Store } from './fixtures/service.ts';
import { listedTools, toolsFor } from '../src/tools.ts';
import { JOB_SUBMISSION_GUIDANCE } from '../src/air/primer.ts';
import { antigravity } from '../src/adapters/antigravity.ts';
import { openaiApi } from '../src/adapters/openai-api.ts';
import { extractRecallQueries } from '../src/server.ts';

const MCP = fileURLToPath(new URL('../src/mcp.ts', import.meta.url));
const AIR = ['air_sync', 'air_tx', 'air_get', 'air_wait', 'art_put', 'air_plan'];

test('both profiles advertise AC submission guidance within the AIR catalog budget', () => {
  assert.deepEqual(listedTools('air').map(t => t.name), AIR);
  const write = listedTools('air').find(t => t.name === 'air_tx')!;
  assert(write.description.includes(JOB_SUBMISSION_GUIDANCE));
  assert(listedTools('full').find(t => t.name === 'job_submit')?.description.includes(JOB_SUBMISSION_GUIDANCE));
  const full = listedTools('full').map(t => t.name);
  assert.equal(full.length, 30); assert.ok(!full.includes('art_put'), 'art_put is only in the air profile');
  assert(full.includes('air_plan'));
  assert.deepEqual(listedTools().map(t => t.name), full, 'full is the default');
  const chars = JSON.stringify({ tools: listedTools('air') }).length;
  assert.ok(chars <= 3400, `the air tools/list is ${chars} characters; the budget is 3400 (about 850 tokens)`);
  assert.ok(toolsFor('air').has('art_put') && !toolsFor('air').has('task_read') && toolsFor('full').has('task_read'));
});

test('art_put stores an artifact and answers in one AIR line', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ac2-artput-'));
  const store = new Store(home);
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const actor = store.createActor('claude-desktop', 'participant', 'claude-desktop').actor;
  const project = store.call(actor, 'project_create', { name: 'Demo', operation_id: randomUUID() }).project;
  const put = (operation_id: string = randomUUID()) => store.call(actor, 'art_put', { project_id: project.id, name: 'log', content: 'hello', operation_id });
  assert.equal(put().air, 'A a1 name=log kind=text bytes=5');
  assert.equal(put().air, 'A a1 name=log kind=text bytes=5 dedup=1');
  const again = put('same-op'); assert.equal(put('same-op').air, again.air, 'a replay repeats the stored reply');
  assert.equal(Number((store.db.prepare("SELECT count(*) n FROM events WHERE kind='artifact'").get() as any).n), 1);
  assert.match(store.airDecode('p1').at(-1)!, /claude-desktop stored artifact a1 "log"/);
});

test('an air-profile connection sees only the AIR tools over MCP, as text', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ac2-profile-'));
  const home = path.join(base, 'data'), repo = path.join(base, 'repo'), other = path.join(base, 'other');
  fs.mkdirSync(repo);
  fs.mkdirSync(other);
  const seed = new Store(home);
  const token = seed.createActor('codex-desktop', 'participant', 'codex-desktop').token;
  const operator = seed.createActor('op', 'operator', 'op').actor;
  seed.call(operator, 'project_create', { name: 'Repo', root: repo, operation_id: randomUUID() });
  seed.call(operator, 'project_create', { name: 'Other', root: other, operation_id: randomUUID() });
  seed.call(operator, 'task_create', { project_id: 'p2', title: 'A task outside the review project', operation_id: randomUUID() });
  const prereq = seed.call(operator, 'task_create', { project_id: 'p1', title: 'Unfinished prerequisite', operation_id: randomUUID() }).task;
  seed.call(operator, 'task_create', { project_id: 'p1', title: 'Edit with a prerequisite',
    depends_on: [{ task_id: prereq.id, kind: 'done' }], operation_id: randomUUID() });
  seed.recordProbe(antigravity.capabilities, { state: 'verified' });
  seed.recordProbe(openaiApi.capabilities, { state: 'verified' });
  fs.writeFileSync(path.join(base, 'outside.txt'), 'OUTSIDE_CONTEXT_SENTINEL');
  fs.writeFileSync(path.join(repo, 'evidence.txt'), 'INSIDE_CONTEXT_SENTINEL');
  seed.close();
  const running = await startServer(home, 0, false);
  const clients: Client[] = [];
  t.after(async () => { for (const c of clients) await c.close(); await running.close(); fs.rmSync(base, { recursive: true, force: true }); });
  const connect = async (profile?: string) => {
    const file = path.join(home, `conn-${profile ?? 'none'}.json`);
    fs.writeFileSync(file, JSON.stringify({ url: running.url, token, actorId: 'codex-desktop', projectIds: [], selectProject: true, ...(profile ? { toolProfile: profile } : {}) }));
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--disable-warning=ExperimentalWarning', MCP, '--connection', file], stderr: 'pipe' }));
    clients.push(client);
    return client;
  };
  const air = await connect('air');
  const advertised = (await air.listTools()).tools;
  assert.deepEqual(advertised.map(tool => tool.name), AIR);
  assert.equal(advertised.find(tool => tool.name === 'air_tx')?.description, listedTools('air').find(tool => tool.name === 'air_tx')?.description);
  const sync: any = await air.callTool({ name: 'air_sync', arguments: { root: path.join(repo, 'src') } });
  assert.equal(sync.structuredContent, undefined); assert.match(sync.content[0].text, /^@air1 sync p=p1 name=Repo .*snap=1/);
  const stored: any = await air.callTool({ name: 'art_put', arguments: { project_id: 'p1', name: 'notes', content: 'a\nb', operation_id: randomUUID() } });
  assert.deepEqual(stored.content, [{ type: 'text', text: 'A a1 name=notes kind=text bytes=3' }]); assert.equal(stored.structuredContent, undefined);
  const lines: any = await air.callTool({ name: 'air_get', arguments: { handles: 'a1' } });
  assert.equal(lines.content[0].text, '@air1 get n=1\nA a1 name=notes kind=text bytes=3 lines=2 show=1-2\n|a\n|b');
  const refused: any = await air.callTool({ name: 'task_read', arguments: { task_id: 't1' } });
  assert.equal(refused.isError, true); assert.equal(refused.structuredContent, undefined);
  assert.deepEqual(refused.content, [{ type: 'text', text: '@air1 err code=UNKNOWN_TOOL msg="task_read"' }], 'an air connection only ever gets AIR text');
  // No toolProfile, or "full", keeps today's catalog; anything else is refused at startup of each call.
  const full = await connect('full');
  assert.equal((await (await connect()).listTools()).tools.length, 30);
  assert.equal((await full.listTools()).tools.length, 30);

  const spec = await air.callTool({ name: 'air_sync', arguments: { project_id: 'p1', include_spec: true, advance_cursor: false } });
  const specText = (spec.content as { text: string }[])[0].text;
  assert(specText.includes(JOB_SUBMISSION_GUIDANCE));
  assert.match(specText, /#0 job route=antigravity intent=review repair=off "/);
  const snapshot = () => ['projects', 'tasks', 'jobs', 'artifacts', 'events', 'operations', 'actor_presence', 'actor_cursors']
    .map(table => running.store.db.prepare(`SELECT * FROM ${table}`).all());
  const before = snapshot();
  const review = 'job route=antigravity intent=review repair=off';
  const jobPacket = (fields = '', project = 'p1') => `@air1 p=${project} op=copied-submit-id\n#0 ${review}${fields ? ' ' + fields : ''} "Review the evidence in this request."`;
  const preview = async (packet: string, client = air, project_id?: string) => {
    const result = await client.callTool({ name: 'air_plan', arguments: { packet, ...(project_id ? { project_id } : {}) } });
    assert.equal(result.structuredContent, undefined);
    return (result.content as { text: string }[])[0].text;
  };
  const eligible = '@air1 plan status=eligible requested_route=antigravity route=antigravity effort=high';
  assert.equal(await preview(jobPacket()), eligible);
  assert.equal(await preview(jobPacket(), full), eligible);
  assert.equal(await preview(jobPacket('ctx=file:evidence.txt')), eligible);
  const blocked = '@air1 plan status=blocked requested_route=antigravity route=antigravity effort=medium code=MODEL_UNAVAILABLE msg="no validated review model at medium"';
  for (const effort of ['eff=med', 'effort=medium']) {
    assert.equal(await preview(jobPacket(effort)), `${blocked} suggest_effort=high`);
  }
  assert.equal(await preview(jobPacket('eff=med cost=local')), blocked, 'an effort proposal must preserve the billing class');
  assert.match(await preview('@air1 p=p1\n#0 job route=openai-api max_usd=1 purpose="Review compatibility" deliv="Review findings" "Review the evidence."'),
    /^@air1 plan status=eligible requested_route=openai-api route=openai-api/);
  assert.match(await preview(jobPacket('effort=unknown')), /status=blocked .*code=INVALID_INPUT/);
  assert.match(await preview(jobPacket('proto=json')), /status=blocked .*code=INVALID_INPUT .*protocol/);
  assert.match(await preview(jobPacket('paths=evidence.txt')), /status=blocked .*code=INVALID_INPUT .*edit_paths/);
  assert.match(await preview('@air1 p=p1\n#0 job mode=edit t=t3 "Edit the project."'), /status=blocked .*code=TASK_PREREQUISITES_BLOCKED/);
  assert.match(await preview('@air1 p=p1\n#0 job mode=edit check=lint max_turns=5 "Edit the project."'), /status=blocked .*code=INVALID_INPUT .*max_turns/);
  assert.match(await preview(jobPacket('ctx=file:../outside.txt')), /status=blocked .*code=CTX_OUTSIDE_ROOT/);
  assert.match(await preview(jobPacket('t=t1')), /status=blocked .*code=TASK_NOT_IN_PROJECT/);
  assert.match(await preview(jobPacket('', 'p2'), air, 'p1'), /^@air1 err .*code=PROJECT_MISMATCH/);
  assert.match(await preview(jobPacket() + '\n#1 tnew "Do not create a task"'), /^@air1 err .*code=INVALID_INPUT/);
  assert.equal(await preview(jobPacket('', 'new-advice')), eligible);
  assert.match(await preview(jobPacket('ctx=art:a1', 'new-advice')), /status=blocked .*code=CTX_NOT_ALLOWED/);
  assert.match(await preview('@air1 p=new-advice\n#0 job route=openai-api "Review the evidence here"'), /status=blocked .*code=ONE_OFF_PAID_ROUTE/);
  const recall = jobPacket('ctx=recall:review');
  assert.deepEqual(extractRecallQueries('air_plan', { packet: recall }), [], 'preview must not request embeddings');
  assert.match(await preview(recall), /^@air1 plan status=eligible/);
  assert.deepEqual(snapshot(), before, 'preview must not write jobs, artifacts, project state, cursors, or operation receipts');
  assert(!fs.existsSync(path.join(base, 'data-worktrees')));

  const submission = '@air1 p=p1\n#0 ' + review + ' "Review the evidence supplied here."';
  const op = randomUUID();
  const submit = () => air.callTool({ name: 'air_tx', arguments: { packet: submission, operation_id: op } });
  assert.match(((await submit()).content as { text: string }[])[0].text, /^@air1 ok [\s\S]*#0=j1$/);
  assert.match(((await submit()).content as { text: string }[])[0].text, /replay=1/);
  assert.equal(running.store.jobByRef('j1').effort, 'high');
  assert.equal(running.store.db.prepare('SELECT count(*) AS count FROM jobs').get()?.count, 1);
  const bad = await connect('tiny');
  await assert.rejects(bad.listTools(), /INVALID_TOOL_PROFILE/);
});
