import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { acpBinaryPath, acpEnv, acpFingerprint } from './antigravity-acp.ts';
import { UsageContractViolation, type RouteCommand, type UsageObservation, type UsageSnapshot } from './types.ts';

const run = promisify(execFile);
const GROUPS = ['Gemini Models', 'Claude and GPT models'] as const;
const WINDOWS = ['Weekly Limit Remaining', 'Five Hour Limit Remaining'] as const;
const QUOTA_ARGS = ['--sandbox', '--mode', 'plan', '--settings',
  '{"disableSlashCommands":false,"useG1Credits":false}', '--output-format', 'json',
  '--print-timeout', '15s', '--print', '/usage'];
const inFlight = new Map<string, Promise<UsageSnapshot>>();

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Require the CLI's metadata envelope and a complete, explicitly named pair of windows per pool. */
export function parseAntigravityQuota(stdout: string, observedAt: string): UsageObservation[] {
  let result: Record<string, unknown> | undefined;
  try { result = record(JSON.parse(stdout)); } catch { /* invalid metadata envelope */ }
  if (!result || result.status !== 'SUCCESS') throw new Error('invalid quota response');
  const usage = record(result.usage);
  if ((typeof result.num_turns === 'number' && result.num_turns > 0) ||
      (usage && Object.values(usage).some(value => typeof value === 'number' && value > 0)))
    throw new UsageContractViolation('Antigravity quota command reported model work');
  const command = record(result.command);
  if (command?.name !== 'usage' || result.num_turns !== 0 || !usage ||
      usage.total_tokens !== 0 || Object.values(usage).some(value => value !== 0))
    throw new Error('quota response did not attest zero model usage');
  const groups = record(command.data)?.groups;
  if (!Array.isArray(groups)) throw new Error('quota response has no groups');
  const rows: UsageObservation[] = [];
  const pools = new Set<string>();
  for (const value of groups) {
    const group = record(value);
    if (!group || typeof group.name !== 'string' || pools.has(group.name) || !Array.isArray(group.buckets))
      throw new Error('invalid quota group');
    pools.add(group.name);
    if (!GROUPS.some(name => name === group.name) && group.name !== 'Gemini 4 Argon')
      throw new Error('unrecognized quota pool');
    const windows = new Set<string>();
    for (const value of group.buckets) {
      const bucket = record(value);
      if (!bucket || typeof bucket.name !== 'string' || windows.has(bucket.name) ||
          !WINDOWS.some(name => name === bucket.name)) throw new Error('invalid quota window');
      windows.add(bucket.name);
      if (bucket.disabled === true) {
        rows.push({ pool: group.name, window: bucket.name, remaining_percent: 0, resets_at: null, closed: true, observed_at: observedAt });
        continue;
      }
      const fraction = bucket.remaining_fraction, reset = bucket.reset_time;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1 ||
          typeof reset !== 'string' || !/Z$|[+-]\d{2}:\d{2}$/.test(reset) || !Number.isFinite(Date.parse(reset)))
        throw new Error('invalid quota allowance or reset time');
      rows.push({ pool: group.name, window: bucket.name, remaining_percent: Math.round(fraction * 10000) / 100,
        resets_at: reset, observed_at: observedAt });
    }
    if (group.name !== 'Gemini 4 Argon' && WINDOWS.some(window => !windows.has(window)))
      throw new Error('missing required quota window');
  }
  if (GROUPS.some(pool => !pools.has(pool))) throw new Error('missing required quota pool');
  return rows;
}

function settingsGeneration(profile: string): string {
  const config = path.join(profile, '.gemini');
  const settings = path.join(config, 'antigravity-cli', 'settings.json');
  const hookFile = path.join(config, 'config', 'hooks.json');
  const settingsData = fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8').replace(/^\uFEFF/, '') : '{}';
  const local = record(JSON.parse(settingsData));
  const hooks = fs.existsSync(hookFile) ? record(JSON.parse(fs.readFileSync(hookFile, 'utf8').replace(/^\uFEFF/, ''))) : undefined;
  if (!local || local.hooks || (hooks && Object.keys(hooks).length))
    throw new Error('quota reader requires the default hook-free Antigravity startup');
  return createHash('sha256').update(settingsData).digest('hex');
}

/** Use the exact qualified ACP binary and the same local subscription-auth environment. */
export async function readAntigravityAcpQuota(command: RouteCommand, fingerprint: string, onShared?: () => void): Promise<UsageSnapshot> {
  const profile = os.homedir();
  const generation = settingsGeneration(profile);
  const key = JSON.stringify([command.file, command.prefix ?? [], fingerprint, profile, generation]);
  const pending = inFlight.get(key);
  if (pending) {
    onShared?.();
    return pending;
  }
  const work = (async () => {
    const executable = acpBinaryPath(command);
    if (await acpFingerprint(command) !== fingerprint) throw new Error('qualified Antigravity binary changed');
    const observedAt = new Date().toISOString();
    const env = { ...acpEnv(), DO_NOT_TRACK: '1' };
    if (Object.keys(env).some(key => /^AGY_ADC_AUTH$/i.test(key) && env[key as keyof typeof env]))
      throw new Error('alternate Antigravity authentication is configured');
    const { stdout } = await run(executable, [...(command.prefix ?? []), ...QUOTA_ARGS], {
      cwd: os.tmpdir(), env, windowsHide: true, timeout: 20_000, maxBuffer: 64 * 1024,
    }).catch(() => { throw new Error('Antigravity quota command failed'); });
    const rows = parseAntigravityQuota(stdout, observedAt);
    if (settingsGeneration(profile) !== generation || await acpFingerprint(command) !== fingerprint)
      throw new Error('Antigravity executable or settings changed during quota read');
    return { rows, source: 'acp:cli-usage', completeInventory: true };
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, work);
  return work;
}
