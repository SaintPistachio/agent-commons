import { roomTranscriptRange, usageCount, type WorkloadPromptBytes } from './group-review.ts';

export const WORKLOAD_TOKEN_COLUMNS = [
  ['input', 'Input'], ['output', 'Output'], ['cached', 'Cache reads'],
  ['cacheWrite', 'Cache writes'], ['reasoning', 'Reasoning'],
] as const;

export const WORKLOAD_PROMPT_COLUMNS = [
  ['primer', 'Protocol primer'], ['evidence', 'Frozen evidence'],
  ['discussion', 'Peer discussion'], ['total', 'Assembled prompt'],
] as const satisfies ReadonlyArray<readonly [keyof WorkloadPromptBytes, string]>;

type TokenKey = typeof WORKLOAD_TOKEN_COLUMNS[number][0];
type PromptKey = keyof WorkloadPromptBytes;
type Readings<Key extends string> = Record<Key, number | null>;
type Subtotal = { total: number | null; recorded: number };

interface WorkloadUsageOptions {
  group_phase?: unknown;
  group_followup?: unknown;
  workload_prompt_bytes?: Partial<WorkloadPromptBytes>;
  room_transcript_range?: unknown;
  ctx_artifact?: unknown;
  usage_detail?: { cached_input?: unknown; cache_write_input?: unknown; reasoning?: unknown };
  attempt_billing?: unknown;
  known_project_turn_cost_usd?: unknown;
  settled?: { from?: string };
  api_turns?: Array<{ status?: string; cost_usd?: unknown }>;
  patch_attempts?: Array<{ worker?: string; helper_job_id?: string; cost_usd?: unknown }>;
}

interface PaidAttemptEvidence {
  route: string;
  status: string;
  started_at: string | null;
  helper_job_id: string | null;
  error: string | null;
  cost_usd: unknown;
  options: Pick<WorkloadUsageOptions, 'attempt_billing' | 'known_project_turn_cost_usd' | 'settled' | 'api_turns' | 'patch_attempts'>;
}

interface WorkloadUsageJob extends PaidAttemptEvidence {
  handle: string;
  seat: string | null;
  prompt: string;
  tokens_in: unknown;
  tokens_out: unknown;
  usableReview: boolean;
  options: WorkloadUsageOptions;
}

const STAGE_LABELS = {
  determination: 'Determination', discussion: 'Discussion', final: 'Final review', escalation: 'Escalation',
} as const;

function stageLabel(options: WorkloadUsageOptions): string {
  if (options.group_followup === true) return 'Focused follow-up';
  const stage = options.group_phase;
  return typeof stage === 'string' && Object.hasOwn(STAGE_LABELS, stage)
    ? STAGE_LABELS[stage as keyof typeof STAGE_LABELS] : 'Stage unavailable';
}

const USD_UNITS = 1_000_000_000n;

function usdUnits(value: unknown): bigint | null {
  // AC stores the helper amount as decimal text. Keep fractional cents through aggregation.
  const match = /^(\d+)(?:\.(\d{1,9}))?$/.exec(typeof value === 'string' || typeof value === 'number' ? String(value) : '');
  return match ? BigInt(match[1]) * USD_UNITS + BigInt((match[2] ?? '').padEnd(9, '0')) : null;
}

export function recordedUsd(amount: bigint): string {
  const fraction = (amount % USD_UNITS).toString().padStart(9, '0').replace(/0+$/, '').padEnd(2, '0');
  return `$${amount / USD_UNITS}.${fraction}`;
}

const PRE_SUBMISSION_ERRORS = new Set([
  'CANCELLED_BEFORE_START', 'CANCELLED_BEFORE_SUBMISSION', 'TIMEOUT_BEFORE_SUBMISSION', 'INTERRUPTED_BEFORE_SUBMISSION',
  'SPAWN_FAILED_BEFORE_SUBMISSION', 'HELPER_LAUNCH_FAILED_BEFORE_SUBMISSION', 'LAUNCH_FAILED', 'CONTEXT_FAILED',
  'ROUTE_UNAVAILABLE', 'ROUTE_EXECUTABLE_NOT_FOUND', 'MODEL_UNAVAILABLE', 'MODEL_EFFORT_UNAVAILABLE',
  'REASONING_MODE_UNAVAILABLE', 'GROUP_MODEL_NO_LONGER_ELIGIBLE', 'TOOLSET_NO_TOOLS', 'TASK_PREREQUISITES_BLOCKED',
  'WORKER_ROUTE_GATED', 'WORKER_TOOLSET_GATED', 'WORKER_MODE_GATED', 'ACL_REQUIRED', 'PROJECT_ARCHIVED',
  'ONE_OFF_ADVICE_ONLY', 'ONE_OFF_PAID_ROUTE', 'ONE_OFF_ROUTE_UNCONFINED',
  'PROJECT_ROOT_INVALID', 'PROJECT_ROOT_REQUIRED', 'PROJECT_ROOT_UNAPPROVED', 'PROJECT_ROOT_CHANGED',
]);

function knownNoCharge(job: PaidAttemptEvidence, refused: boolean): boolean {
  if ((job.status !== 'failed' && job.status !== 'cancelled') || job.helper_job_id) return false;
  const error = job.error ?? '';
  return refused || job.options.attempt_billing === 'no_charge' || job.started_at === null
    || PRE_SUBMISSION_ERRORS.has(error.split(':', 1)[0]) || /^SPAWN_FAILED: [\s\S]*_BEFORE_SUBMISSION$/.test(error);
}

function unresolvedTurns(options: PaidAttemptEvidence['options']): boolean {
  const noSubmission = ['blocked', 'not_submitted', 'helper:blocked'];
  const unsettled = ['submitting', 'unknown', 'uncertain'];
  if (Array.isArray(options.api_turns) && options.api_turns.some(turn => {
    const status = turn?.status ?? '';
    return !noSubmission.includes(status) && (unsettled.includes(status.replace(/^helper:/, '')) || usdUnits(turn?.cost_usd) === null);
  })) return true;
  return Array.isArray(options.patch_attempts) && options.patch_attempts.some(attempt =>
    attempt?.worker === 'needs_review' || ((attempt?.worker === 'completed' || !!attempt?.helper_job_id) && usdUnits(attempt?.cost_usd) === null));
}

export function paidAttemptBilling(job: PaidAttemptEvidence) {
  if (job.route !== 'openai-api' && job.route !== 'gemini-api') return null;
  const refusal = /^HELPER_BLOCKED: ([^\s:]+)/.exec(job.error ?? '');
  const cost = usdUnits(job.cost_usd);
  const partial = job.route === 'gemini-api' ? usdUnits(job.options.known_project_turn_cost_usd) : null;
  // A saved amount can be only the settled turns. A manual job settlement does not settle provider billing.
  if (job.status === 'running' || job.status === 'needs_review' || job.options.settled?.from === 'needs_review'
      || refusal?.[1].startsWith('duplicate') || unresolvedTurns(job.options) || (cost === null && partial !== null)) {
    const known = cost ?? partial;
    return { known: known !== null && known > 0n ? known : null, unresolved: true };
  }
  if (cost !== null) return { known: cost, unresolved: false };
  return knownNoCharge(job, !!refusal)
    ? { known: 0n, unresolved: false } : { known: null, unresolved: true };
}

function tokenReadings(job: WorkloadUsageJob): Readings<TokenKey> {
  const detail = job.options.usage_detail;
  const input = usageCount(job.tokens_in);
  const cached = usageCount(detail?.cached_input);
  const cacheWrite = usageCount(detail?.cache_write_input);
  return {
    // Claude reports uncached input in tokens_in. The other routes report total input.
    input: job.route === 'claude'
      ? (input !== null && cached !== null && cacheWrite !== null ? input + cached + cacheWrite : null)
      : input,
    output: usageCount(job.tokens_out), cached, cacheWrite, reasoning: usageCount(detail?.reasoning),
  };
}

function promptReadings(job: WorkloadUsageJob): Readings<PromptKey> {
  const bytes = job.options.workload_prompt_bytes;
  return { primer: usageCount(bytes?.primer), evidence: usageCount(bytes?.evidence),
    discussion: usageCount(bytes?.discussion), total: usageCount(bytes?.total) };
}

function subtotal(values: Iterable<number | null>): Subtotal {
  let total = 0, recorded = 0;
  for (const value of values) {
    if (value === null) continue;
    total += value;
    recorded++;
  }
  return { total: recorded ? total : null, recorded };
}

function groupTotals(attempts: UsageAttempt[]) {
  const charges = attempts.flatMap(attempt => attempt.charge ? [attempt.charge] : []);
  const known = charges.flatMap(charge => charge.known === null ? [] : [charge.known]);
  return {
    attempts: attempts.length,
    tokens: WORKLOAD_TOKEN_COLUMNS.map(([key]) => subtotal(attempts.map(attempt => attempt.tokens[key]))),
    prompt: {
      primer: subtotal(attempts.map(attempt => attempt.promptBytes.primer)),
      evidence: subtotal(attempts.map(attempt => attempt.promptBytes.evidence)),
      discussion: subtotal(attempts.map(attempt => attempt.promptBytes.discussion)),
      total: subtotal(attempts.map(attempt => attempt.promptBytes.total)),
    },
    paid: charges.length,
    cost: known.length ? recordedUsd(known.reduce((total, amount) => total + amount, 0n)) : null,
    unresolved: charges.filter(charge => charge.unresolved).length,
  };
}

interface UsageAttempt {
  handle: string;
  seat: string | null;
  route: string;
  status: string;
  stage: string;
  tokens: Readings<TokenKey>;
  promptBytes: Readings<PromptKey>;
  charge: ReturnType<typeof paidAttemptBilling>;
  chargedWithoutReview: boolean;
}

export function summarizeWorkloadUsage(jobs: WorkloadUsageJob[]) {
  const seenEvidence = new Set<string>(), seenDiscussion = new Set<string>();
  let repeatedEvidence = 0, repeatedDiscussion = 0;
  const byStage = new Map<string, UsageAttempt[]>();
  const attempts = jobs.map(job => {
    const promptBytes = promptReadings(job);
    const evidence = job.options.ctx_artifact;
    if (promptBytes.evidence && typeof evidence === 'string') {
      if (seenEvidence.has(evidence)) repeatedEvidence += promptBytes.evidence;
      seenEvidence.add(evidence);
    }
    const range = roomTranscriptRange(job.prompt, job.options.room_transcript_range);
    if (promptBytes.discussion && range) {
      const discussion = job.prompt.slice(...range);
      if (Buffer.byteLength(discussion) === promptBytes.discussion) {
        if (seenDiscussion.has(discussion)) repeatedDiscussion += promptBytes.discussion;
        seenDiscussion.add(discussion);
      }
    }
    const charge = paidAttemptBilling(job);
    const stage = stageLabel(job.options);
    const attempt: UsageAttempt = {
      handle: job.handle, route: job.route, seat: job.seat, status: job.status, stage,
      tokens: tokenReadings(job), promptBytes, charge,
      chargedWithoutReview: charge?.known != null && charge.known > 0n && !job.usableReview,
    };
    const previous = byStage.get(stage);
    if (previous) previous.push(attempt);
    else byStage.set(stage, [attempt]);
    return attempt;
  });
  return {
    totals: groupTotals(attempts),
    stages: Array.from(byStage, ([stage, stageAttempts]) => ({ stage, ...groupTotals(stageAttempts) })),
    repeatedEvidence, repeatedDiscussion,
    attempts: attempts.map(({ charge, ...attempt }) => ({ ...attempt,
      paid: charge !== null, cost: charge?.known != null ? recordedUsd(charge.known) : null, unresolved: charge?.unresolved ?? false,
    })),
  };
}

export type WorkloadUsageReport = ReturnType<typeof summarizeWorkloadUsage>;
