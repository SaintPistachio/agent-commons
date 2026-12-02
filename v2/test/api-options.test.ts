import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { RunContext } from '../src/adapters/types.ts';
import { openaiApi } from '../src/adapters/openai-api.ts';
import { openAICreditUsage } from '../src/adapters/openai-credits.ts';
import { openAIModelVisibility } from '../src/adapters/openai-models.ts';

const prices = { input: '1', output: '2' };
function fixture(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-api-options-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({ models: {
    'gpt-5.4-mini': { capabilities: { responses: { tiers: { default: prices } } } },
    'gpt-6.2-sol': { capabilities: { responses: { tiers: { default: prices, batch: prices, flex: prices } } } },
    'gpt-6.1-terra': { capabilities: { responses: { tiers: { default: prices, batch: prices } } } },
    'gpt-6-luna': { capabilities: { responses: { tiers: { default: prices } } } },
    'gpt-6.2-astra': { capabilities: { responses: { tiers: { default: prices } } } },
    'gpt-test-other': { capabilities: { embeddings: {} } },
  } }));
  fs.writeFileSync(path.join(home, 'openai-public-inventory.json'), JSON.stringify({ models: [
    { model: 'gpt-5.4-mini', endpoints: ['/v1/responses'], efforts: ['none', 'low', 'medium', 'high', 'xhigh'] },
    { model: 'gpt-6.2-sol', endpoints: ['/v1/responses'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { model: 'gpt-6.1-terra', endpoints: ['/v1/responses'], efforts: ['none', 'low', 'medium', 'high', 'xhigh'] },
  ] }));
  return {
    home,
    options: { openaiHelper: { file: process.execPath, cwd: home } },
    overrides: { openaiModelRefresh: false },
  };
}

test('API validation accepts explicit Responses models and rejects unknown or non-Responses models', t => {
  const { home, options } = fixture(t);
  const job = { mode: 'advice', minutes: 1, home, options };
  const input = { max_cost_usd: '1', purpose: 'Test validation', deliverable: 'A verdict' };
  assert.equal(openaiApi.validate({ ...input, model: 'gpt-6.1-terra' }, job).tier, 'default');
  for (const model of ['gpt-test-missing', 'gpt-test-other'])
    assert.throws(() => openaiApi.validate({ ...input, model }, job), /not a Responses model/);
});

test('API validation checks efforts and synchronous tiers against the resolved model', t => {
  const { home, options } = fixture(t);
  const job = { mode: 'advice', minutes: 1, home, options };
  const input = { model: 'gpt-6.2-sol', max_cost_usd: '1', purpose: 'Test validation', deliverable: 'A verdict' };
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(openaiApi.validate({ ...input, effort, tier: 'flex' }, job).tier, 'flex');
  assert.equal(openaiApi.validate({ ...input, tier: 'default' }, job).tier, 'default');
  for (const effort of ['none', 'minimal'])
    assert.throws(() => openaiApi.validate({ ...input, effort }, job), /effort must be one of/);
  for (const tier of ['batch', 'fast'])
    assert.throws(() => openaiApi.validate({ ...input, tier }, job), /tier must be default or flex/);
  assert.equal(openaiApi.validate({ ...input, model: 'gpt-5.4-mini', effort: 'xhigh' }, job).tier, 'default');
  assert.throws(() => openaiApi.validate({ ...input, model: 'gpt-5.4-mini', effort: 'max' }, job), /gpt-5.4-mini does not support reasoning effort max/);
  const { model: _explicit, ...implicit } = input;
  assert.throws(() => openaiApi.validate({ ...implicit, effort: 'max' }, { ...job, model: 'gpt-6.1-terra' }), /gpt-6.1-terra does not support reasoning effort max/);
  assert.throws(() => openaiApi.validate({ ...implicit, tier: 'flex' }, { ...job, model: 'gpt-6.1-terra' }), /no flex pricing/);
});

test('API catalog exclusions prevent a registered historical model from being selected', t => {
  const { home, options } = fixture(t);
  const inventory = path.join(home, 'openai-public-inventory.json');
  const existing = JSON.parse(fs.readFileSync(inventory, 'utf8'));
  fs.writeFileSync(inventory, JSON.stringify({ ...existing, excluded: ['gpt-5.4-mini'] }));
  assert.ok(![...openaiApi.activeModels!({ home, options })].includes('gpt-5.4-mini'));
  assert.throws(() => openaiApi.validate({ model: 'gpt-5.4-mini', effort: 'medium' },
    { home, mode: 'advice', minutes: 1, options }), /outside the current OpenAI API inventory/);
});

test('API launch stops before reaching the helper if a queued effort becomes unsupported', t => {
  const { home } = fixture(t);
  const outcomes: unknown[] = [];
  const ctx = { home, finish: (status: string, fields: unknown) => outcomes.push({ status, fields }) } as unknown as RunContext;
  openaiApi.launch({ model: 'gpt-6.1-terra', effort: 'max' }, ctx);
  assert.deepEqual(outcomes, [{ status: 'failed', fields: { error:
    'MODEL_EFFORT_UNAVAILABLE: gpt-6.1-terra does not support reasoning effort max; supported by Agent Commons: low, medium, high, xhigh' } }]);
});

test('API discovery lists registry models with efforts and tiers, and identifies automatic profiles', async t => {
  const ctx = fixture(t);
  const previousProfiles = [...openaiApi.profiles];
  const previousDefault = openaiApi.capabilities.defaultModel;
  try {
    const rows = await openaiApi.discover!(ctx);
    assert.deepEqual(rows.map(row => row.model).sort(), ['gpt-5.4-mini', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol']);
    assert.deepEqual(rows.completeSources, ['registry']);
    const efforts = (model: string) => rows.find(row => row.model === model)?.efforts;
    assert.deepEqual(efforts('gpt-5.4-mini'), ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(efforts('gpt-6.2-sol'), ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(efforts('gpt-6.1-terra'), ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(efforts('gpt-6-luna'), []);
    assert.deepEqual(rows.find(row => row.model === 'gpt-6.2-sol')?.tiers, ['batch', 'default', 'flex']);
    assert.deepEqual(rows.find(row => row.model === 'gpt-6.1-terra')?.tiers, ['batch', 'default']);
    const visibility = openAIModelVisibility(ctx.home, ctx.home).join('\n');
    assert.match(visibility, /luna: gpt-6-luna; automatic profile seeds: fast\/min, fast\/low/);
    assert.match(visibility, /terra: gpt-6\.1-terra; automatic profile seeds:.*code\/med/);
    assert.match(visibility, /sol: gpt-6\.2-sol; automatic profile seeds:.*review\/high/);
    assert.match(visibility, /astra: gpt-6\.2-astra; automatic profile seeds:.*deep\/max/);
  } finally {
    openaiApi.profiles.splice(0, openaiApi.profiles.length, ...previousProfiles);
    openaiApi.capabilities.defaultModel = previousDefault;
  }
});

test('API usage reads injected local credits output and reports the spendable grant', async t => {
  const ctx = fixture(t);
  const script = path.join(ctx.home, 'helper.cjs');
  const credits = {
    observed_balance_usd: '80.00',
    estimated_remaining_usd: '50.00',
    spendable_estimate_after_reservations_usd: '20.00',
    grants: [
      { amount_usd: '50', remaining_usd: '0', expires_at: '2030-01-01T00:00:00Z' },
      { amount_usd: '40', expires_at: '2030-03-01T00:00:00Z' },
      { remaining_usd: '10', expires_at: '2030-02-01T00:00:00Z' },
    ],
  };
  fs.writeFileSync(script, `
if (process.argv.slice(2).join(' ') !== 'credits --ac-job') process.exit(1);
process.stdout.write(${JSON.stringify(JSON.stringify(credits))});
`);
  const snapshot = await openaiApi.observeUsage!({
    ...ctx, options: { openaiHelper: { ...ctx.options.openaiHelper, prefix: [script] } },
  });
  assert.deepEqual(snapshot?.rows, [{
    pool: 'prepaid', window: 'grant', remaining_percent: 25, resets_at: '2030-02-01T00:00:00.000Z',
  }]);
  assert.match(snapshot?.source ?? '', /observed balance \$80; estimated remaining \$50; spendable after reservations \$20/);
  assert.deepEqual(openAICreditUsage({ observed_balance_usd: '0' }).rows, [{
    pool: 'prepaid', window: 'grant', remaining_percent: null, resets_at: null,
  }]);
  // The helper's weekly spend budget becomes a paced row (display figures; the helper still admits each request).
  const weekly = openAICreditUsage({ observed_balance_usd: '90', spendable_estimate_after_reservations_usd: '90',
    weekly_budget: { status: 'active', weekly_limit_usd: '20', available_for_new_requests_usd: '15', reset_at: '2030-01-08T04:00:00-06:00',
      display_from_stale_costs: true } });
  assert.deepEqual(weekly.rows[1], { pool: 'prepaid', window: 'weekly', remaining_percent: 75, resets_at: '2030-01-08T10:00:00.000Z' });
  assert.match(weekly.source, /this week \$15 of \$20 \(from the last Costs read\)/);
  assert.equal(openAICreditUsage({ observed_balance_usd: '90', weekly_budget: { status: 'active', weekly_limit_usd: '0', reset_at: '2030-01-08T10:00:00Z' } }).rows.length, 1);
  // The weekly row never makes the route look exhausted: its cap is advisory.
  assert.deepEqual(openaiApi.routeQuotaWindows!(weekly.rows.map(row => ({ ...row, route: 'openai-api', observed_at: '', source: '', stale: false })))
    .map(row => row.window), ['grant']);
});
