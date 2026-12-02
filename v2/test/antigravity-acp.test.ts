import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { antigravity } from '../src/adapters/antigravity.ts';
import { acceptedAntigravityIdentity, type SeedProfile } from '../src/adapters/antigravity-inventory.ts';
import { parseAntigravityQuota } from '../src/adapters/antigravity-quota.ts';
import { acpFingerprint } from '../src/adapters/antigravity-acp.ts';
import { claude } from '../src/adapters/claude.ts';
import { Prober } from '../src/prober.ts';
import { Runner } from '../src/runner.ts';
import { Store, type Actor } from './fixtures/service.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const FINAL = ['completed', 'failed', 'needs_review', 'cancelled'];

function writeFakeAcpServer(dir: string): string {
  const script = path.join(dir, 'fake-acp.mjs');
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    import path from 'node:path';
    import readline from 'node:readline';

    const mode = process.env.FAKE_ACP_MODE || 'ok';
    const logFile = process.env.FAKE_ACP_LOG;
    const record = (entry) => {
      if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
    };
    if (process.argv.at(-1) === '/usage') {
      if (mode === 'quota-unavailable') process.exit(1);
      const reset = new Date(Date.now() + 3600000).toISOString();
      const buckets = fraction => [
        { name: 'Weekly Limit Remaining', remaining_fraction: fraction, reset_time: reset },
        { name: 'Five Hour Limit Remaining', remaining_fraction: 1, reset_time: reset },
      ];
      if (mode === 'google-quota-closed') record({ quotaProbe: true });
      process.stdout.write(JSON.stringify({ status: 'SUCCESS', num_turns: 0, usage: { total_tokens: 0 },
        command: { name: 'usage', data: { groups: [
          { name: 'Gemini Models', buckets: buckets(mode === 'google-quota-closed' ? 0 : 0.88) },
          { name: 'Claude and GPT models', buckets: buckets(mode === 'both-pools-open' ? 0.7 : 0) },
        ] } } }));
      process.exit(0);
    }
    record({
      argv: process.argv.slice(2),
      hasSecrets: {
        GEMINI_API_KEY: 'GEMINI_API_KEY' in process.env,
        GOOGLE_API_KEY: 'GOOGLE_API_KEY' in process.env,
        OPENAI_API_KEY: 'OPENAI_API_KEY' in process.env,
        ANTHROPIC_API_KEY: 'ANTHROPIC_API_KEY' in process.env,
        AGY_ACP_CCPA_PROJECT: 'AGY_ACP_CCPA_PROJECT' in process.env,
        BROWSER: 'BROWSER' in process.env,
      },
    });

    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    let currentModel = 'gemini-4-neon';
    let currentEffort = 'high';
    let currentMode = 'default';
    let pendingToolPermId = 100;
    let sessionStarts = 0;
    let timedPromptId;
    const rl = readline.createInterface({ input: process.stdin });

    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        return send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.16' },
            agentCapabilities: { loadSession: true },
          },
        });
      }
      if (msg.method === 'session/new') {
        record({ sessionStart: ++sessionStarts, cwd: msg.params.cwd, mcpServers: msg.params.mcpServers });
        if (mode === 'start-fails' || (mode === 'start-retry' && sessionStarts === 1)) {
          return send({jsonrpc: '2.0', id: msg.id, error: {code: -32603, message: 'Failed to start Antigravity conversation'}});
        }
        if (mode === 'auth-error') {
          return send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Authentication required' },
          });
        }
        return send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: '11111111-1111-4111-8111-111111111111',
            _meta: { antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } },
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
                { modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
                { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
                { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
                { modelId: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
                { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
                { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
              ],
            },
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
                { id: 'plan', name: 'Plan' },
              ],
            },
            configOptions: [
              {
                id: 'model',
                currentValue: currentModel,
                options: [
                  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                  { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
                  { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
                  { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
                  { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
                  { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
                  { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
                ],
              },
              {
                id: 'thought_level',
                currentValue: currentEffort,
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                  { value: 'xhigh', name: 'Extra' },
                ],
              },
              {
                id: 'mode',
                currentValue: currentMode,
                options: [
                  { value: 'default', name: 'Default' },
                  { value: 'accept-edits', name: 'Accept edits' },
                  { value: 'plan', name: 'Plan' },
                ],
              },
            ],
          },
        });
      }
      if (msg.method === 'session/set_config_option') {
        const { configId, value } = msg.params || {};
        record({ setConfig: { configId, value } });
        if (mode === 'effort-refused' && configId === 'thought_level' && value === 'medium')
          return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Effort is not available' } });
        if (configId === 'model') currentModel = value;
        if (configId === 'thought_level') currentEffort = value;
        if (configId === 'mode') currentMode = value;
        return send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [
          { id: 'model', currentValue: currentModel },
          { id: 'thought_level', currentValue: currentEffort },
          { id: 'mode', currentValue: currentMode },
        ] } });
      }
      if (msg.method === 'session/prompt') {
        const text = msg.params?.prompt?.[0]?.text ?? '';
        record({ prompt: text, model: currentModel, effort: currentEffort, mode: currentMode });
        if (text === 'QUOTA') {
          return send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32002, message: 'Gemini 4 Argon weekly limit reached; quota exhausted' },
          });
        }
        if (text === 'QUOTA_NOTICE') {
          send({ jsonrpc: '2.0', method: 'session/update', params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Third-party quota reached. Please switch to Gemini models. Resets in 1h.' } },
          } });
          return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
        if (text === 'CRASH_MID_TURN') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial...' } } },
          });
          setTimeout(() => process.exit(2), 20);
          return;
        }
        if (text === 'WAIT_FOR_TIMEOUT') {
          timedPromptId = msg.id;
          return;
        }
        if (text === 'SLEEP_CANCEL') {
          // Wait for session/cancel notification or process kill.
          return;
        }
        if (text === 'PROJECT_PERMISSION_TEST') {
          const sessionId = msg.params.sessionId;
          const name = 'mcp_ac-project_read_file';
          const broker = { toolCallId: 'call_project_1', sessionUpdate: 'tool_call', name };
          const differentSession = { toolCallId: 'call_project_2', sessionUpdate: 'tool_call', name };
          const notify = (id, update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: id, update } });
          const permit = (id, toolCall) => send({
            jsonrpc: '2.0', id: pendingToolPermId++, method: 'session/request_permission',
            params: { sessionId: id, toolCall, options: [
              { optionId: 'opt_permanent', kind: 'allow_always' },
              { optionId: 'opt_allow', kind: 'allow_once' },
              { optionId: 'opt_reject', kind: 'reject_once' },
            ] },
          });
          globalThis.__pendingPrompt = msg;
          globalThis.__expectedReplies = 5;
          notify(sessionId, broker);
          notify('another-session', differentSession);
          permit('another-session', broker);
          permit(sessionId, broker);
          notify(sessionId, broker);
          permit(sessionId, broker);
          permit(sessionId, differentSession);
          const empty = { ...broker, toolCallId: '' };
          notify(sessionId, empty);
          permit(sessionId, empty);
          return;
        }
        if (text === 'PERMISSION_TEST') {
          const toolPermId = pendingToolPermId++;
          const askPermId = pendingToolPermId++;
          const fsWriteId = pendingToolPermId++;
          send({
            jsonrpc: '2.0',
            id: toolPermId,
            method: 'session/request_permission',
            params: {
              sessionId: msg.params.sessionId,
              toolCall: { toolCallId: 'call_write_1', title: 'Write file' },
              options: [
                { optionId: 'opt_allow', kind: 'allow_once', name: 'Allow' },
                { optionId: 'opt_reject', kind: 'reject_once', name: 'Reject' },
              ],
            },
          });
          send({
            jsonrpc: '2.0',
            id: askPermId,
            method: 'session/request_permission',
            params: {
              sessionId: msg.params.sessionId,
              toolCall: { toolCallId: 'interaction_q1', title: 'Question' },
              options: [{ optionId: 'opt_yes', kind: 'allow_once', name: 'Yes' }],
            },
          });
          send({
            jsonrpc: '2.0',
            id: fsWriteId,
            method: 'fs/write_text_file',
            params: { path: 'x.txt', content: 'nope' },
          });
          // Store prompt id and emit completion after client replies arrive.
          globalThis.__pendingPrompt = msg;
          return;
        }
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', usage: { inputTokens: 12, outputTokens: 34 } } },
        });
        if (text === 'Explain this') send({
          jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought fixture' } } },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp: ' } } },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text } } },
        });
        return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn',
          ...(text === 'Explain this' ? { usage: { cachedInputTokens: 0 } } : {}) } });
      }
      if (msg.method === 'session/cancel') {
        record({ cancelled: true });
        if (timedPromptId !== undefined) send({ jsonrpc: '2.0', id: timedPromptId, result: { stopReason: 'cancelled' } });
        return;
      }
      if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        setTimeout(() => process.exit(0), 10);
        return;
      }
      // Responses to server-initiated requests during PERMISSION_TEST
      if (typeof msg.id === 'number' && msg.id >= 100) {
        record({ clientReply: msg });
        globalThis.__permReplies = (globalThis.__permReplies || 0) + 1;
        if (globalThis.__permReplies === (globalThis.__expectedReplies || 3) && globalThis.__pendingPrompt) {
          const p = globalThis.__pendingPrompt;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: p.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read-only ok' } } },
          });
          send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'end_turn' } });
        }
      }
    });
  `);
  return script;
}

function fixture(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ac2-ag-acp-'));
  const home = path.join(base, 'home');
  const root = path.join(base, 'repo');
  fs.mkdirSync(root, { recursive: true });
  const script = writeFakeAcpServer(base);
  const logFile = path.join(base, 'acp-log.jsonl');
  const store = new Store(home);
  const actor: Actor = store.createActor('claude-desktop', 'participant', 'claude-desktop').actor;
  store.setActorTags(actor.id, 'anthropic', null);
  const call = (method: string, input: Record<string, unknown> = {}) => store.call(actor, method, input);
  const project = call('project_create', { name: 'Repo', root, operation_id: randomUUID() }).project;
  const acpCmd = { file: process.execPath, prefix: [script] };

  const runners: Runner[] = [];
  const makeRunner = async () => {
    if (store.platformState('antigravity')?.bin_source !== 'acp') {
      store.recordProbe(antigravity.capabilities, {
        state: 'verified', cliVersion: '1.5.16',
        binarySha256: await acpFingerprint(acpCmd),
        binary: { path: fs.realpathSync(acpCmd.file), version: '1.5.16', source: 'acp' },
      });
    }
    const r = new Runner(store, home, { antigravityAcp: acpCmd, tickMs: 25 });
    runners.push(r);
    return r;
  };

  const submit = (prompt: string, extra: Record<string, unknown> = {}) =>
    call('job_submit', { project_id: project.id, prompt, route: 'antigravity', operation_id: randomUUID(), ...extra }).job;

  const until = async (id: string, statuses: string[], ms = 15000) => {
    const end = Date.now() + ms;
    for (;;) {
      const job = call('job_status', { job_id: id }).job;
      if (statuses.includes(job.status)) return job;
      if (Date.now() > end) throw new Error(`job ${id} stuck in ${job.status}`);
      await sleep(30);
    }
  };

  const readLog = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
    : [];

  t.after(() => {
    for (const r of runners) r.stop();
    store.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  return { base, home, root, script, logFile, store, actor, call, project, acpCmd, makeRunner, submit, until, readLog };
}

test('Antigravity ACP probe verifies server version/hash and reports auth-required failures as blocked', async t => {
  const f = fixture(t);
  const prober = new Prober(f.store, f.home, {}, { adapters: ['antigravity'], antigravityAcp: f.acpCmd, schedule: false });
  t.after(() => prober.stop());

  await prober.probe('antigravity');
  const state = f.store.platformState('antigravity')!;
  const expectedSha = await acpFingerprint(f.acpCmd);
  assert.equal(state.probe_state, 'verified');
  assert.equal(state.cli_version, '1.5.16');
  assert.equal(state.binary_sha256, expectedSha);

  const prevMode = process.env.FAKE_ACP_MODE;
  process.env.FAKE_ACP_MODE = 'auth-error';
  t.after(() => {
    if (prevMode === undefined) delete process.env.FAKE_ACP_MODE;
    else process.env.FAKE_ACP_MODE = prevMode;
  });
  const blocked = await antigravity.probe({ home: f.home, options: {}, overrides: { antigravityAcp: f.acpCmd } });
  assert.equal(blocked.state, 'blocked');
  assert.match(blocked.reason ?? '', /Google sign-in/i);
});

test('an invalid ACP pin blocks qualification and replacement blocks launch', async t => {
  const f = fixture(t);
  const blocked = await antigravity.probe({ home: f.home, options: { antigravityAcp: f.acpCmd },
    overrides: {}, binPath: path.join(f.base, 'missing.exe') });
  assert.equal(blocked.state, 'blocked');
  assert.match(blocked.reason ?? '', /pinned ACP/);
  const runner = await f.makeRunner();
  fs.appendFileSync(f.script, '\n// replaced after qualification\n');
  const job = f.submit('This must never reach ACP');
  runner.start();
  const failed = await f.until(job.id, ['failed']);
  assert.match(failed.error, /binary changed after its probe/);
  assert.deepEqual(f.readLog(), []);
});

test('the qualified ACP executable supplies both quota pools through its own usage command', async t => {
  const f = fixture(t);
  f.store.setRouteBin(antigravity.capabilities, f.acpCmd.file);
  const prober = new Prober(f.store, f.home, { antigravityAcp: f.acpCmd }, { adapters: ['antigravity'], schedule: false });
  t.after(() => prober.stop());
  await prober.probe('antigravity');
  const state = f.store.platformState('antigravity')!;
  assert.equal(state.bin_source, 'acp');
  assert.equal(state.binary_sha256, await acpFingerprint(f.acpCmd));
  assert.equal(state.bin_selected_path, fs.realpathSync(f.acpCmd.file));
  assert(f.store.routeModels('antigravity').some(row => row.source === 'acp-catalog'));
  assert.equal(state.usage_last_error, null);
  assert.deepEqual(f.store.usageFor('antigravity').map(row => [row.pool, row.remaining_percent]), [
    ['Claude and GPT models', 100], ['Claude and GPT models', 0], ['Gemini Models', 100], ['Gemini Models', 88],
  ]);
  (await f.makeRunner()).start();
  const job = f.submit('Qualify pinned fixture');
  assert.equal((await f.until(job.id, FINAL)).status, 'completed');
});

test('Antigravity rejects incomplete quota and any response reporting inference', () => {
  const row = { status: 'SUCCESS', num_turns: 0, usage: { total_tokens: 0 },
    command: { name: 'usage', data: { groups: [] } } };
  const observedAt = new Date().toISOString();
  assert.throws(() => parseAntigravityQuota(JSON.stringify(row), observedAt), /missing required quota pool/);
  assert.throws(() => parseAntigravityQuota(JSON.stringify({ ...row, num_turns: 1 }), observedAt), /reported model work/);
  assert.throws(() => parseAntigravityQuota(JSON.stringify({ ...row, usage: { total_tokens: 1 } }), observedAt), /reported model work/);
});

test('Antigravity rejects strict medium reviews before queuing and preserves allowed effort fitting', async t => {
  const f = fixture(t);
  const previousLog = process.env.FAKE_ACP_LOG;
  process.env.FAKE_ACP_LOG = f.logFile;
  t.after(() => {
    if (previousLog === undefined) delete process.env.FAKE_ACP_LOG;
    else process.env.FAKE_ACP_LOG = previousLog;
  });
  const options = { intent: 'review', repair: 'off' };
  const runner = await f.makeRunner();
  const plan = { route: 'antigravity', cost: 'sub', prompt: 'Review the supplied change', ...options };
  const preview = (pins: Record<string, string> = {}) => f.store.planRoute(f.actor, { ...plan, ...pins });
  const counts = () => f.store.db.prepare('SELECT (SELECT count(*) FROM jobs) jobs, (SELECT count(*) FROM artifacts) artifacts').get();
  const before = counts();
  fs.writeFileSync(path.join(f.root, 'evidence.txt'), 'Evidence for the review');
  const strictPins: Array<Record<string, string>> = [{ effort: 'medium' }, { eff: 'med' }];
  for (const pins of strictPins) {
    const blocked = preview(pins);
    assert.equal(blocked.resolved.effort, 'medium');
    assert.equal(blocked.resolved.error, 'MODEL_UNAVAILABLE: no validated review model at medium');
    assert(blocked.skipped.includes('ag:model_effort_unavailable'));
    assert(!blocked.eligible.some((entry: { route: string }) => entry.route === 'antigravity'));
    assert.throws(() => f.submit(plan.prompt, { ...plan, ...pins, context_refs: ['file:evidence.txt'] }), {
      code: 'MODEL_UNAVAILABLE', message: 'no validated review model at medium',
    });
  }
  assert.deepEqual(counts(), before);
  assert.deepEqual(f.readLog(), []);

  const defaultReview = f.submit(plan.prompt, options);
  const highReview = f.submit(plan.prompt, { ...options, effort: 'high' });
  const repairReview = f.submit(plan.prompt, { ...options, effort: 'medium', repair: 'auto' });
  assert.equal(defaultReview.req_eff, 'med');
  assert.equal(defaultReview.resolved_eff, 'high');
  assert.equal(preview().resolved.effort, 'high');
  assert.equal(preview({ effort: 'high' }).resolved.error, null);
  assert.equal(preview({ effort: 'medium', repair: 'auto' }).resolved.effort, 'high');
  runner.start();
  for (const job of [defaultReview, highReview, repairReview]) {
    const completed = await f.until(job.id, FINAL);
    assert.equal(completed.status, 'completed', completed.error);
    assert.equal(completed.options.cli.transport, 'acp');
  }
  assert.deepEqual(f.readLog().filter(entry => entry.prompt).map(entry => entry.effort), ['high', 'high', 'high']);
});

test('Antigravity strict effort uses accepted profiles and allows Claude only after direct exhaustion', t => {
  const f = fixture(t);
  for (const platform of [antigravity, claude]) {
    f.store.recordProbe(platform.capabilities, { state: 'verified', cliVersion: '1.5.16' });
  }
  const approval = { status: 'passed', cli_sha256: '1'.repeat(64), agent_sha256: '2'.repeat(64),
    implementation: { 'routing-seed.json': '3'.repeat(64) } };
  const state = path.join(f.home, 'helpers', 'antigravity');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'acceptance.json'), JSON.stringify(approval));
  const seed = JSON.parse(fs.readFileSync(new URL('../helpers/antigravity/routing-seed.json', import.meta.url), 'utf8')).profiles as SeedProfile[];
  const writeInventory = (reviewModels: string[]) => {
    const at = new Date().toISOString();
    const variants = seed.map(profile => ({ model: profile.model,
      profile: reviewModels.includes(profile.model) ? { ...profile, tasks: [...profile.tasks, 'review'] } : profile }));
    fs.writeFileSync(path.join(state, 'agent-commons-inventory.json'), JSON.stringify({
      identity: acceptedAntigravityIdentity(approval), observedAt: at, catalogAt: at, quota: [], variants,
    }));
  };
  const options = { route: 'antigravity', intent: 'review', eff: 'med', repair: 'off', cost: 'sub', prompt: 'Review the supplied change' };
  writeInventory(['claude-opus-5-5-medium']);
  const plan = f.store.planRoute(f.actor, { ...options, route: 'auto' });
  assert(plan.skipped.includes('ag:model_effort_unavailable'));
  assert.equal(plan.picked_route, 'claude');
  assert.equal(f.submit(options.prompt, { ...options, route: 'auto' }).route, 'claude');

  const claudeWindow = { pool: 'default', window: 'weekly', resets_at: new Date(Date.now() + 3600000).toISOString() };
  f.store.recordUsage('claude', [{ ...claudeWindow, remaining_percent: 0 }], 'operator');
  assert.equal(f.store.routeUsageExhausted('claude'), true);
  assert.equal(f.store.planRoute(f.actor, options).resolved.error, null);
  assert.equal(f.submit(options.prompt, options).effort, 'medium');

  f.store.recordUsage('claude', [{ ...claudeWindow, remaining_percent: 100 }], 'operator');
  assert.equal(f.store.routeUsageExhausted('claude'), false);
  writeInventory(['gemini-4-argon-medium']);
  assert.equal(f.store.planRoute(f.actor, options).resolved.error, null);
  assert.equal(f.submit(options.prompt, options).effort, 'medium');
});

test('Antigravity stops a pinned Google model before sending the prompt when live quota is exhausted', async t => {
  const f = fixture(t);
  const prevMode = process.env.FAKE_ACP_MODE, prevLog = process.env.FAKE_ACP_LOG;
  process.env.FAKE_ACP_MODE = 'google-quota-closed';
  process.env.FAKE_ACP_LOG = f.logFile;
  t.after(() => {
    if (prevMode === undefined) delete process.env.FAKE_ACP_MODE; else process.env.FAKE_ACP_MODE = prevMode;
    if (prevLog === undefined) delete process.env.FAKE_ACP_LOG; else process.env.FAKE_ACP_LOG = prevLog;
  });
  (await f.makeRunner()).start();
  const job = f.submit('Must not be submitted', { model: 'gemini-4-neon' });
  const done = await f.until(job.id, FINAL);
  assert.equal(done.status, 'failed');
  assert.match(done.error, /^AG_NO_OPEN_POOL: Gemini Models/);
  assert.ok(f.readLog().some(entry => entry.quotaProbe));
  assert.ok(f.readLog().every(entry => !entry.prompt));
});

test('automatic Antigravity Opus fallback uses open quota from the local sign-in after direct Claude exhaustion', async t => {
  const f = fixture(t);
  const previous = process.env.FAKE_ACP_MODE;
  process.env.FAKE_ACP_MODE = 'both-pools-open';
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_ACP_MODE;
    else process.env.FAKE_ACP_MODE = previous;
  });
  const submit = (prompt: string) => {
    const job = f.submit(prompt, { model: 'claude-opus-5-5', effort: 'medium' });
    f.store.annotateJob(job.id, { auto: { picked: 'antigravity' } });
    return job;
  };
  (await f.makeRunner()).start();
  f.store.recordUsage('claude', [{ pool: 'default', window: 'weekly', remaining_percent: 40,
    resets_at: new Date(Date.now() + 3600000).toISOString() }], 'operator');
  const directAvailable = await f.until(submit('Prefer direct Claude').id, FINAL);
  assert.equal(directAvailable.status, 'failed');
  assert.match(directAvailable.error, /reserved for direct Claude quota exhaustion/);
  assert.equal(directAvailable.options.acp_execution, undefined);

  f.store.recordUsage('claude', [{ pool: 'default', window: 'weekly', remaining_percent: 0,
    resets_at: new Date(Date.now() + 3600000).toISOString() }], 'operator');
  const done = await f.until(submit('Check fallback admission').id, FINAL);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.result, 'acp: Check fallback admission');
  assert.equal(done.options.model_evidence.configured_model, 'claude-opus-5-5');
  assert.equal(done.options.model_evidence.served_model, null);
  assert.equal(done.options.ag_quota_probe.auth_scope, 'local-sign-in');
  assert.equal(done.options.ag_quota_probe.account_binding, 'unverified');

  const sonnet = f.submit('Check Sonnet in the Antigravity Claude pool', { model: 'claude-sonnet-5-5-medium', effort: 'medium' });
  const sonnetDone = await f.until(sonnet.id, FINAL);
  assert.equal(sonnetDone.status, 'completed', sonnetDone.error);
  assert.equal(sonnetDone.options.model_evidence.configured_model, 'claude-sonnet-5-5');
  assert.equal(sonnetDone.options.model_evidence.configured_effort, 'medium');

  process.env.FAKE_ACP_MODE = 'ok';
  const closed = await f.until(submit('Antigravity Claude quota exhausted').id, FINAL);
  assert.equal(closed.status, 'failed');
  assert.match(closed.error, /^AG_NO_OPEN_POOL: Claude and GPT models/);
  assert.equal(closed.options.acp_execution, undefined);

  process.env.FAKE_ACP_MODE = 'quota-unavailable';
  const unavailable = await f.until(submit('Antigravity quota unavailable').id, FINAL);
  assert.equal(unavailable.status, 'failed');
  assert.match(unavailable.error, /^AG_NO_OPEN_POOL: fresh Antigravity Claude quota is unverified/);
  assert.equal(unavailable.options.acp_execution, undefined);
});

test('Antigravity ACP retries an explicit transient session failure once before any prompt', async t => {
  const f = fixture(t);
  const prevMode = process.env.FAKE_ACP_MODE, prevLog = process.env.FAKE_ACP_LOG;
  process.env.FAKE_ACP_MODE = 'start-retry';
  process.env.FAKE_ACP_LOG = f.logFile;
  t.after(() => {
    if (prevMode === undefined) delete process.env.FAKE_ACP_MODE;
    else process.env.FAKE_ACP_MODE = prevMode;
    if (prevLog === undefined) delete process.env.FAKE_ACP_LOG;
    else process.env.FAKE_ACP_LOG = prevLog;
  });

  const probe = () => antigravity.probe({ home: f.home, options: {}, overrides: { antigravityAcp: f.acpCmd } });
  assert.equal((await probe()).state, 'verified');
  assert.deepEqual(f.readLog().filter(row => 'sessionStart' in row).map(row => row.sessionStart), [1, 2]);

  (await f.makeRunner()).start();
  const job = f.submit('Retry startup first', { model: 'gemini-4-neon-high' });
  const done = await f.until(job.id, FINAL);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.result, 'acp: Retry startup first');
  const summary = JSON.parse(fs.readFileSync(path.join(f.home, 'jobs', job.id, 'stdout.json'), 'utf8'));
  assert.equal(summary.session_attempts, 2);
  assert.equal(summary.stage, 'session/prompt');

  process.env.FAKE_ACP_MODE = 'start-fails';
  const failing = f.submit('Do not send this prompt', { model: 'gemini-4-neon-high' });
  const failed = await f.until(failing.id, FINAL);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /^ACP_BEFORE_SUBMISSION: session\/new failed/);
  const before = JSON.parse(fs.readFileSync(path.join(f.home, 'jobs', failing.id, 'stdout.json'), 'utf8'));
  assert.equal(before.session_attempts, 2);
  assert.equal(before.stage, 'session/new');
  assert.equal(before.prompt_wait_ms, undefined);
});

test('Antigravity ACP records a prompt deadline separately from operator cancellation', async t => {
  const f = fixture(t);
  const job = f.submit('WAIT_FOR_TIMEOUT', { model: 'gemini-4-neon-high' });
  f.store.db.prepare('UPDATE jobs SET timeout_ms=1500 WHERE id=?').run(job.id);
  (await f.makeRunner()).start();
  const done = await f.until(job.id, FINAL);
  assert.equal(done.status, 'needs_review');
  assert.match(done.error, /^TIMEOUT:.*never replayed/);
  const summary = JSON.parse(fs.readFileSync(path.join(f.home, 'jobs', job.id, 'stdout.json'), 'utf8'));
  assert.equal(summary.stage, 'session/prompt');
  assert.equal(summary.session_attempts, 1);
  assert.equal(summary.response_chars, 0);
  assert.ok(summary.prompt_wait_ms > 0);
  if (process.platform === 'win32') assert.equal(summary.stopReason, 'cancelled');
});

test('Antigravity ACP discovery writes acp-catalog.json, marks hidden models, and updates discoverySummary', async t => {
  const f = fixture(t);
  const rows = await antigravity.discover!({ home: f.home, options: {}, overrides: { antigravityAcp: f.acpCmd } });
  assert.equal(rows.length, 7);
  assert.ok(rows.completeSources?.includes('acp-catalog'));
  assert.equal(rows.find(r => r.model === 'gemini-4-neon-high')?.hidden, false);
  assert.equal(rows.find(r => r.model === 'gemini-4-neon-high')?.state, 'validated');
  assert.equal(rows.find(r => r.model === 'claude-sonnet-5-5-high')?.hidden, false);
  assert.equal(rows.find(r => r.model === 'claude-sonnet-5-5-high')?.state, 'discovered');
  assert.equal(rows.find(r => r.model === 'gpt-oss-120b-medium')?.hidden, true);
  assert.equal(rows.find(r => r.model === 'gemini-pro-orchestrator-neon')?.hidden, true);

  const summary = antigravity.discoverySummary!({ home: f.home, options: { antigravityAcp: f.acpCmd }, overrides: {} });
  assert.match(summary, /Antigravity ACP catalog current \(1\.5\.16, Google AI Pro\)/);
  assert.match(summary, /7 models/);
});

test('an ACP refresh acknowledges its own catalog write and checks again when the catalog expires', async t => {
  const f = fixture(t);
  const at = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: at });
  const prober = new Prober(f.store, f.home, { antigravityAcp: f.acpCmd }, { adapters: ['antigravity'], schedule: false });
  t.after(() => prober.stop());
  await prober.probe('antigravity');
  const discovery = () => f.store.modelDiscoveryState('antigravity')?.last_attempt_at;
  const first = discovery();
  assert.ok(first);

  t.mock.timers.setTime(at + 60_000);
  await prober.refreshModelCatalogs();
  assert.equal(discovery(), first);

  t.mock.timers.setTime(at + 61 * 60_000);
  await prober.refreshModelCatalogs();
  const refreshed = discovery();
  assert.notEqual(refreshed, first);
  assert.ok(f.store.routeModels('antigravity').some(row => row.model === 'gemini-4-carbon-high'));

  t.mock.timers.setTime(at + 62 * 60_000);
  await prober.refreshModelCatalogs();
  assert.equal(discovery(), refreshed);
});

test('an advertised Carbon High variant takes precedence over the profile effort', async t => {
  const f = fixture(t);
  f.store.recordDiscovery('antigravity', await antigravity.discover!({
    home: f.home, options: { antigravityAcp: f.acpCmd }, overrides: {},
  }));
  (await f.makeRunner()).start();
  const job = f.submit('Carbon check', { model: 'gemini-4-carbon-high', intent: 'code', eff: 'med' });
  const done = await f.until(job.id, FINAL);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.reported_model, null);
  assert.equal(done.options.model_evidence.configured_model, 'gemini-4-carbon');
  assert.equal(done.options.model_evidence.configured_effort, 'high');
});

test('Antigravity ACP advice job sets config, assembles chunks, scrubs secrets, and validates model', async t => {
  const f = fixture(t);
  const prevEnv = {
    FAKE_ACP_LOG: process.env.FAKE_ACP_LOG,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    AGY_ACP_CCPA_PROJECT: process.env.AGY_ACP_CCPA_PROJECT,
    BROWSER: process.env.BROWSER,
  };
  f.store.recordDiscovery(
    'antigravity',
    await antigravity.discover!({ home: f.home, options: {}, overrides: { antigravityAcp: f.acpCmd } }),
  );
  process.env.FAKE_ACP_LOG = f.logFile;
  process.env.GEMINI_API_KEY = 'AIzaSy' + 'FakeTestSecretValue123456789012345';
  process.env.GOOGLE_API_KEY = 'AIzaSy' + 'FakeGoogleKeyValue123456789012345';
  process.env.OPENAI_API_KEY = 'sk-' + 'testfakekeyvalue12345678901234567890';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-' + 'testfakekeyvalue12345678901234';
  process.env.AGY_ACP_CCPA_PROJECT = 'hijack';
  process.env.BROWSER = 'echo';
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  (await f.makeRunner()).start();
  const job = f.submit('Explain this', { model: 'gemini-4-hydrogen-low', effort: 'low' });
  const done = await f.until(job.id, FINAL);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.result, 'acp: Explain this');
  assert.equal(done.reported_model, null);
  assert.equal(done.options.reported_effort, null);
  assert.equal(done.tokens_in, 12);
  assert.equal(done.tokens_out, 34);
  assert.equal(done.options.effective_family, 'google');
  assert.equal(done.options.usage_detail.cached_input, 0);
  assert.deepEqual(done.options.model_evidence, {
    selected_model: 'gemini-4-hydrogen', selected_effort: 'low',
    configured_model: 'gemini-4-hydrogen', configured_effort: 'low',
    served_model: null, served_effort: null, reason: 'unsupported_cli_version',
  });
  assert.equal(done.options.ag_quota_probe.outcome, 'observed');
  assert.equal(done.options.ag_quota_probe.account_binding, 'unverified');
  assert.ok(done.options.ag_quota_probe.elapsed_ms >= 0);
  const timing = done.options.acp_execution;
  assert.ok(timing.dispatch_ms >= 0);
  assert.ok(timing.first_thought_ms >= 0 && timing.first_text_ms >= timing.first_thought_ms);
  assert.ok(timing.terminal_reply_ms >= timing.first_text_ms);
  assert.equal(timing.usage_updates, 1);
  assert.deepEqual(timing.usage_sources, { inputTokens: 'update', outputTokens: 'update', cachedInputTokens: 'terminal' });

  const log = f.readLog();
  assert.deepEqual(log.find((e: any) => e.sessionStart).mcpServers, []);
  assert.deepEqual(log[0].hasSecrets, {
    GEMINI_API_KEY: false,
    GOOGLE_API_KEY: false,
    OPENAI_API_KEY: false,
    ANTHROPIC_API_KEY: false,
    AGY_ACP_CCPA_PROJECT: false,
    BROWSER: false,
  });
  assert.ok(log[0].argv.includes('--sandbox'));
  assert.ok(log[0].argv.includes('--include-default-customizations=false'));
  assert.deepEqual(
    log.filter((e: any) => e.setConfig).map((e: any) => e.setConfig),
    [
      { configId: 'mode', value: 'plan' },
      { configId: 'model', value: 'gemini-4-hydrogen' },
      { configId: 'thought_level', value: 'low' },
    ],
  );
  assert.equal(f.store.routeModels('antigravity').find(m => m.model === 'gemini-4-hydrogen-low')?.state, 'validated');
});

test('Antigravity ACP attaches a single scoped project MCP only when requested', async t => {
  const f = fixture(t);
  const previousLog = process.env.FAKE_ACP_LOG;
  process.env.FAKE_ACP_LOG = f.logFile;
  t.after(() => {
    if (previousLog === undefined) delete process.env.FAKE_ACP_LOG;
    else process.env.FAKE_ACP_LOG = previousLog;
  });
  const sub = path.join(f.root, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'visible.txt'), 'fixture marker');
  fs.writeFileSync(path.join(sub, '.env'), 'blocked marker');
  fs.writeFileSync(path.join(f.root, 'outside.txt'), 'outside marker');
  (await f.makeRunner()).start();
  const job = f.submit('Find the marker', { tools: 'project', cwd: 'sub' });
  const done = await f.until(job.id, FINAL);
  assert.equal(done.status, 'completed', done.error);
  const session = f.readLog().find((e: any) => e.sessionStart);
  assert.deepEqual(done.options.project_mcp, { listed: false, calls: 0 });
  assert.equal(path.basename(session.cwd), 'project-tool-workspace');
  assert.equal(session.mcpServers.length, 1);
  const [server] = session.mcpServers;
  assert.equal(server.name, 'ac-project');
  assert.deepEqual(server.env, []);
  const client = new Client({ name: 'fixture', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, cwd: session.cwd }));
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['read_file', 'grep', 'list_dir']);
    const call = (name: string, filePath: string) => client.callTool({ name, arguments: { path: filePath } });
    assert.match(JSON.stringify(await call('read_file', 'visible.txt')), /fixture marker/);
    assert.match(JSON.stringify(await call('list_dir', '.')), /visible\.txt/);
    assert.doesNotMatch(JSON.stringify(await call('list_dir', '.')), /\.env|outside\.txt/);
    assert.doesNotMatch(JSON.stringify(await call('read_file', '../outside.txt')), /outside marker/);
    assert.doesNotMatch(JSON.stringify(await call('read_file', '.env')), /blocked marker/);
    assert.equal((await call('write_file', 'visible.txt')).isError, true);
    assert.deepEqual(fs.readFileSync(server.args[3], 'utf8').trim().split(/\r?\n/), ['list', 'call', 'call', 'call', 'call', 'call']);
  } finally { await client.close(); }
});

test('Antigravity ACP denies permissions and write requests in read-only advice mode', async t => {
  const f = fixture(t);
  const prevLog = process.env.FAKE_ACP_LOG;
  process.env.FAKE_ACP_LOG = f.logFile;
  t.after(() => {
    if (prevLog === undefined) delete process.env.FAKE_ACP_LOG;
    else process.env.FAKE_ACP_LOG = prevLog;
  });

  (await f.makeRunner()).start();
  const job = f.submit('PERMISSION_TEST', { model: 'gemini-4-neon-high' });
  const done = await f.until(job.id, FINAL);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.result, 'read-only ok');

  const replies = f.readLog().filter((e: any) => e.clientReply).map((e: any) => e.clientReply);
  assert.equal(replies.length, 3);
  assert.deepEqual(replies[0].result, { outcome: { outcome: 'selected', optionId: 'opt_reject' } });
  assert.deepEqual(replies[1].result, { outcome: { outcome: 'cancelled' } });
  assert.equal(replies[2].error.code, -32601);
});

test('Antigravity ACP grants one permission only for an announced scoped MCP read in its session', async t => {
  const f = fixture(t);
  const previousLog = process.env.FAKE_ACP_LOG;
  process.env.FAKE_ACP_LOG = f.logFile;
  t.after(() => { if (previousLog === undefined) delete process.env.FAKE_ACP_LOG; else process.env.FAKE_ACP_LOG = previousLog; });
  (await f.makeRunner()).start();
  const job = f.submit('PROJECT_PERMISSION_TEST', { tools: 'project' });
  const done = await f.until(job.id, FINAL);
  assert.equal(done.status, 'completed', done.error);
  const choices = f.readLog().flatMap((entry: any) => entry.clientReply?.result?.outcome?.optionId ?? []);
  assert.deepEqual(choices, ['opt_reject', 'opt_allow', 'opt_reject', 'opt_reject', 'opt_reject']);
});

test('Antigravity retries one rejected effort setting before sending the prompt', async t => {
  const f = fixture(t);
  const previousMode = process.env.FAKE_ACP_MODE, previousLog = process.env.FAKE_ACP_LOG;
  process.env.FAKE_ACP_MODE = 'effort-refused';
  process.env.FAKE_ACP_LOG = f.logFile;
  t.after(() => {
    if (previousMode === undefined) delete process.env.FAKE_ACP_MODE; else process.env.FAKE_ACP_MODE = previousMode;
    if (previousLog === undefined) delete process.env.FAKE_ACP_LOG; else process.env.FAKE_ACP_LOG = previousLog;
  });
  (await f.makeRunner()).start();
  const job = f.submit('Use a compatible effort', { model: 'gemini-4-argon', effort: 'medium' });
  const done = await f.until(job.id, FINAL);
  assert.equal(done.status, 'completed', done.error);
  assert.deepEqual(done.options.dispatch_selection_fallback, {
    requested: { model: 'gemini-4-argon', effort: 'medium' },
    used: { model: 'gemini-4-argon', effort: 'low' },
    reason: 'Antigravity ACP refused effort medium before dispatch',
  });
  const log = f.readLog();
  assert.deepEqual(log.filter(entry => entry.setConfig?.configId === 'thought_level').map(entry => entry.setConfig.value), ['medium', 'low']);
  assert.equal(log.filter(entry => entry.prompt?.includes('Use a compatible effort')).length, 1);
});

test('Antigravity ACP distinguishes pre-submission, quota, and mid-prompt failures', async t => {
  const f = fixture(t);
  const previousLog = process.env.FAKE_ACP_LOG;
  process.env.FAKE_ACP_LOG = f.logFile;
  t.after(() => { if (previousLog === undefined) delete process.env.FAKE_ACP_LOG; else process.env.FAKE_ACP_LOG = previousLog; });
  (await f.makeRunner()).start();

  const fallback = f.submit('Check with another model', { model: 'nonexistent-model-high' });
  const recovered = await f.until(fallback.id, FINAL);
  assert.equal(recovered.status, 'completed', recovered.error);
  assert.equal(recovered.options.dispatch_selection_fallback.requested.model, 'nonexistent-model-high');
  const used = recovered.options.dispatch_selection_fallback.used;
  assert.equal(recovered.options.model_evidence.configured_model, used.model);
  assert.equal(recovered.reported_model, null);
  assert.equal(recovered.options.dispatch_selection_fallback.used.effort, 'medium');

  // An exact job still fails before session/prompt if its model is unavailable.
  const badModel = f.submit('Check', { model: 'nonexistent-model-high', repair: 'off' });
  const mDone = await f.until(badModel.id, FINAL);
  assert.equal(mDone.status, 'failed');
  assert.match(mDone.error ?? '', /^MODEL_UNAVAILABLE:/);

  // 2. Quota failure on prompt records exhaustion and fails
  const quota = f.submit('QUOTA', { model: 'gemini-4-argon-medium' });
  const qDone = await f.until(quota.id, FINAL);
  assert.equal(qDone.status, 'failed');
  assert.match(qDone.error ?? '', /^(AG_POOL_EXHAUSTED|QUOTA_EXHAUSTED):/);
  assert.ok(f.store.usageFor('antigravity').some(u => u.pool === 'Gemini 4 Argon' && u.remaining_percent === 0));

  // 3. Crash after session/prompt goes to needs_review
  const crash = f.submit('CRASH_MID_TURN', { model: 'gemini-4-neon-high' });
  const cDone = await f.until(crash.id, FINAL);
  assert.equal(cDone.status, 'needs_review');
  assert.match(cDone.error ?? '', /never replayed/);

  // 4. Cancel after session/prompt goes to needs_review
  const slow = f.submit('SLEEP_CANCEL', { model: 'gemini-4-neon-high' });
  await f.until(slow.id, ['running']);
  const deadline = Date.now() + 15000;
  while (!f.readLog().some(entry => entry.prompt?.includes('SLEEP_CANCEL'))) {
    if (Date.now() > deadline) assert.fail('fixture prompt was not dispatched');
    await sleep(30);
  }
  f.call('job_cancel', { job_id: slow.id, operation_id: randomUUID() });
  const sDone = await f.until(slow.id, FINAL);
  assert.equal(sDone.status, 'needs_review');
  assert.match(sDone.error ?? '', /^CANCELLED/);
  const notice = f.submit('QUOTA_NOTICE', { model: 'gemini-4-hydrogen-low' });
  const nDone = await f.until(notice.id, FINAL);
  assert.equal(nDone.status, 'failed');
  assert.match(nDone.error ?? '', /^(AG_POOL_EXHAUSTED|QUOTA_EXHAUSTED):/);
  const thirdParty = f.store.usageFor('antigravity').find(u => u.pool === 'Claude and GPT models' && u.remaining_percent === 0);
  assert.ok(thirdParty?.resets_at && Date.parse(thirdParty.resets_at) > Date.now() + 50 * 60_000);
  assert.ok(!f.store.usageFor('antigravity').some(u => u.pool === 'Gemini Models' && u.remaining_percent === 0));
});

test('Antigravity ACP review steers away from the caller family (anthropic)', async t => {
  const f = fixture(t);
  const prevLog = process.env.FAKE_ACP_LOG;
  process.env.FAKE_ACP_LOG = f.logFile;
  t.after(() => {
    if (prevLog === undefined) delete process.env.FAKE_ACP_LOG;
    else process.env.FAKE_ACP_LOG = prevLog;
  });

  const task = f.call('task_create', { project_id: f.project.id, title: 'Review me', operation_id: randomUUID() }).task;
  const job = f.submit('Review this change', {
    task_id: task.id,
    task: 'review',
    effort: 'high',
  });
  f.store.annotateJob(job.id, { review_for: f.actor.id });
  (await f.makeRunner()).start();
  const done = await f.until(job.id, FINAL);
  assert.equal(done.status, 'completed', done.error);
  assert.match(done.options.model_evidence.configured_model, /^gemini-/);
  assert.equal(done.reported_model, null);
  assert.notEqual(done.options.effective_family, 'anthropic');
});
