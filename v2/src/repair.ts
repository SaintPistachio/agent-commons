import { EFFORTS, type Eff, type Intent } from './adapters/types.ts';
import { PREPAID_ROUTE_PREFERENCE } from './adapters/route-policy.ts';

/**
 * One automatic repair per root job (j16 sections 3 and 5). Pure planning: which deliverable failure qualifies, and
 * the smallest correction. The store submits the follow-up; the original attempt stays as it was.
 *
 * Qualifying failures carry explicit evidence and a known, terminal outcome:
 * - `truncated`: the API helper reported the response `incomplete` with reason `max_output_tokens` (the provider's
 *   incomplete_details, passed through by the helper). The helper has accounted for that request, so a new request is
 *   not a replay of an uncertain one. Other incomplete reasons (such as a content filter) do not qualify.
 * - `malformed_air`: a completed proto=air or proto=patch answer whose final @air1 block is missing or invalid.
 * - `patch_invalid`: a completed proto=patch answer whose patch blocks cannot be parsed.
 * - `patch_unapplicable`: a completed proto=patch answer whose blocks would not apply (a dry run) in the job's own
 *   workspace when it finished.
 * - `api_credit_refused`: an auto-routed OpenAI API job was definitively refused for prepaid credit or helper
 *   availability. The fallback uses subscription Codex with the original job context.
 * Timeouts, disconnects, cancellations, and `needs_review` never qualify. Edit jobs never qualify: an isolated worktree
 * does not prove the worker had no external effects.
 */
export type RepairKind = 'truncated' | 'malformed_air' | 'patch_invalid' | 'patch_unapplicable' | 'api_credit_refused' | 'api_model_refused';
export interface RepairTrigger { kind: RepairKind; detail: string }

export interface RepairJob {
  status: string; mode: string; error?: string | null; route: string; trigger?: string | null;
  req_intent?: string | null; req_eff?: string | null;
  helper_job_id?: string | null; cost_usd?: string | number | null;
  options?: Record<string, any>;
}

export function openAIPrepaidRefused(job: Partial<RepairJob>): boolean {
  if (job.route !== PREPAID_ROUTE_PREFERENCE.primary || job.status !== 'failed' || (job.cost_usd != null && Number(job.cost_usd) !== 0)) return false;
  const error = job.error ?? '';
  return job.helper_job_id
    ? /^HELPER_FAILED: (?:credit_balance_exhausted|insufficient_quota|project_spend_limit_exceeded|organization_(?:spend|usage)_limit_exceeded)$/.test(error)
    : /^HELPER_BLOCKED: (?:allocation_exhausted|weekly_budget_exhausted|grant_expired|grant_deadline_exceeded|execution_disabled)$/.test(error);
}

export function isOutputLimited(error: unknown): boolean {
  return typeof error === 'string' && /^HELPER_INCOMPLETE: max_output_tokens\b/.test(error);
}

export function repairTrigger(job: RepairJob): RepairTrigger | null {
  const o = job.options ?? {};
  if (o.auto?.openai_credit_fallback && openAIPrepaidRefused(job))
    return { kind: 'api_credit_refused', detail: String(job.error) };
  if (o.advice_model_fallback && job.route === PREPAID_ROUTE_PREFERENCE.primary && job.status === 'failed' &&
      !job.helper_job_id && (job.cost_usd == null || Number(job.cost_usd) === 0) &&
      /^HELPER_BLOCKED: (?:model_not_found|unsupported_model)$/.test(job.error ?? ''))
    return { kind: 'api_model_refused', detail: String(job.error) };
  if (job.status === 'failed' && isOutputLimited(job.error))
    return { kind: 'truncated', detail: String(job.error).slice(0, 200) };
  if (job.status !== 'completed' || (o.proto !== 'air' && o.proto !== 'patch')) return null;
  if (o.air && o.air.ok === false) return { kind: 'malformed_air', detail: `${o.air.code}${o.air.line ? ` line ${o.air.line}` : ''}` };
  if (o.proto === 'patch' && typeof o.patch_error === 'string') return { kind: 'patch_invalid', detail: o.patch_error.slice(0, 200) };
  if (o.proto === 'patch' && o.patch_check && o.patch_check.rejected > 0)
    return { kind: 'patch_unapplicable', detail: `${o.patch_check.rejected} of ${o.patch_check.rejected + o.patch_check.applied} blocks would not apply` };
  return null;
}

/** API output room is bounded by the adapter's own validation (256-65536 tokens). */
export const MAX_OUTPUT_TOKENS = 65536;
const STRONGER: Partial<Record<Intent, Intent>> = { fast: 'code', code: 'deep', review: 'deep', edit: 'deep' };

export type RepairCorrection =
  | { kind: 'api_model'; intent: Intent; eff: Eff }
  | { kind: 'output'; maxOutputTokens: number }
  | { kind: 'effort'; intent: Intent; eff: Eff }
  | { kind: 'capability'; intent: Intent; eff: Eff }
  | { kind: 'route_failover'; from: string; to: string; intent: Intent; eff: Eff };

/**
 * The smallest relevant correction: more output room for truncation (no reasoning change); otherwise one effort step
 * on the same route up to high, or one capability step at medium. Returns a refusal code when no
 * correction exists.
 */
export function planCorrection(trigger: RepairTrigger, job: RepairJob, modelOutputLimit = MAX_OUTPUT_TOKENS): RepairCorrection | { refused: string } {
  if (trigger.kind === 'truncated') {
    const current = Number(job.options?.max_output_tokens);
    if (!Number.isInteger(current)) return { refused: 'NO_OUTPUT_LIMIT' };
    const limit = Math.min(MAX_OUTPUT_TOKENS, modelOutputLimit);
    if (current >= limit) return { refused: 'OUTPUT_AT_MAX' };
    return { kind: 'output', maxOutputTokens: Math.min(limit, current * 2) };
  }
  const intent = (job.req_intent ?? 'code') as Intent, eff = (job.req_eff ?? 'med') as Eff;
  if (trigger.kind === 'api_model_refused') return { kind: 'api_model', intent, eff };
  if (trigger.kind === 'api_credit_refused')
    return { kind: 'route_failover', from: PREPAID_ROUTE_PREFERENCE.primary, to: PREPAID_ROUTE_PREFERENCE.fallback, intent, eff };
  const step = EFFORTS.indexOf(eff);
  if (step < 0) return { refused: 'UNKNOWN_EFFORT' };
  if (step < EFFORTS.indexOf('high')) return { kind: 'effort', intent, eff: EFFORTS[step + 1] };
  const stronger = STRONGER[intent];
  return stronger ? { kind: 'capability', intent: stronger, eff: 'med' } : { refused: 'AT_CEILING' };
}

const INSTRUCTION: Record<RepairKind, string> = {
  api_model_refused: 'was refused before submission because its model was unavailable. Complete the original request from the supplied context.',
  api_credit_refused: 'was refused before producing an answer. Complete the original request from the supplied context.',
  truncated: 'stopped at its output limit before finishing. You have more output room now. Give the complete deliverable; be concise where you can.',
  malformed_air: 'did not end with a valid @air1 block. Give the complete answer again, fixing anything that was incomplete, and end with a valid @air1 block exactly as the primer describes.',
  patch_invalid: 'had patch blocks that could not be parsed. Give the complete change again as well-formed blocks, then the @air1 block.',
  patch_unapplicable: 'had patch blocks that would not apply to the current files (the reasons and current text are in @ctx). Give the complete, corrected set of blocks for the whole change against the current files, then the @air1 block.',
};

export function repairPrompt(originalPrompt: string, trigger: RepairTrigger, previous: string, previousIncluded: boolean): string {
  return `${originalPrompt}\n\n@repair ${trigger.kind} (${trigger.detail}): the previous attempt ${previous}`
    + `${previousIncluded ? (trigger.kind === 'truncated'
      ? ' (its incomplete findings are in @ctx. Verify and build on any usable findings.)' : ' (its answer is in @ctx)') : ''} ${INSTRUCTION[trigger.kind]}`;
}
