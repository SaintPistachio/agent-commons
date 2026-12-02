import { modelPricing } from './adapters/model-pricing.ts';
import { PREPAID_ROUTE_PREFERENCE } from './adapters/route-policy.ts';

export type ReviewPhase = 'determination' | 'discussion' | 'escalation' | 'final' | 'done';
export type GroupPromptExperiment = 'stable' | 'compact' | 'combined';
export interface GroupSeat { seat: string; route: string; eff: string; role: string | null }
export interface ReviewModel { route: string; maker: string; model: string; tier: number; effort?: string; task?: string; quotaFallback?: boolean }
export interface ReviewSeat {
  seat: GroupSeat;
  tried: string[];
  model?: ReviewModel;
  determination?: string;
  discussion?: string;
  missing?: string;
  replacedUnverifiedAntigravity?: boolean;
}
export interface WorkloadState {
  seats: ReviewSeat[];
  resume?: 'discussion' | 'final';
  escalation?: string;
  escalationTried?: string[];
  priorDiscussion?: string[];
  notes: string[];
  published: string[];
  hasDiff?: boolean;
  hasProEvidence?: boolean;
  unverifiedRoutes?: string[];
  preferOpenAIApi?: boolean;
  openAIApiExhausted?: boolean;
  quorum?: number;
  protocol?: 'deliberation-v1';
  clarification?: { message: string; questions: string[] };
  finalProposals?: string[];
  followUp?: boolean;
  discussionEffort?: 'med' | 'high';
  proposals?: string[];
  votes?: Array<{ seat: string; proposal: string | null; job?: string; missing?: boolean }>;
  recommendation?: { job: string; text: string };
  experimentalPrompt?: GroupPromptExperiment | true;
}

/** A follow-up blocker can name two competing determinations and the exact frozen evidence packet. */
export function proEscalationReferences(summary: string): { evidence: string; claims: [string, string] } | undefined {
  const match = /^escalate:\s*(.+\?)\s+\[evidence=(a\d+); claims=(j\d+),(j\d+)\]$/i.exec(summary.trim());
  if (match && match[3].toLowerCase() !== match[4].toLowerCase())
    return { evidence: match[2].toLowerCase(), claims: [match[3].toLowerCase(), match[4].toLowerCase()] };
}

export function usageCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export interface WorkloadPromptBytes {
  primer: number;
  evidence: number;
  discussion: number;
  total: number;
}

/** Identify the original peer discussion before the runner adds its fence. */
export function roomTranscriptRange(prompt: string, value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [start, end] = value as [number, number];
  return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start && end <= prompt.length
    ? [start, end] : null;
}

/** An experimental discussion handoff. The full determination remains in the transcript and job artifact. */
export function compactReview(reply: string, summary: string): string {
  const lines = reply.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const findings = lines.filter(line => /^(?:[-*]\s|\d+\.\s|#{1,6}\s)/.test(line));
  return [
    `Determination: ${summary.slice(0, 400) || 'See excerpts'}`,
    `Opening: ${(lines[0] ?? '').slice(0, 300)}`,
    'Finding excerpts:',
    ...findings.slice(0, 8).map(line => line.slice(0, 200)),
    '[Experimental excerpts. The original peer determination is in the group transcript.]',
  ].join('\n');
}
export interface GroupWorkload {
  id: string; room_id: string; number: number; name: string; brief: string;
  evidence_id: string; revision: string | null; cwd: string | null; phase: ReviewPhase;
  state: string; outcome: string | null; created_at: string; finished_at: string | null;
}

export const modelKey = (model: ReviewModel): string => model.route + ':' + (modelPricing(model.model)?.line ?? model.model);

/** Give the API Codex's place in a ranking without reordering other makers. */
export function preferOpenAIApi<T>(ranked: T[], routeOf: (candidate: T) => string,
  equivalent: (api: T, codex: T) => boolean = () => true): T[] {
  const codexIndex = ranked.findIndex(candidate => routeOf(candidate) === PREPAID_ROUTE_PREFERENCE.fallback);
  if (codexIndex === -1) return ranked;
  const apiIndex = ranked.findIndex(candidate => routeOf(candidate) === PREPAID_ROUTE_PREFERENCE.primary && equivalent(candidate, ranked[codexIndex]));
  if (apiIndex > codexIndex) ranked.splice(codexIndex, 0, ...ranked.splice(apiIndex, 1));
  return ranked;
}

export function sealedGroupResult(options: unknown): boolean {
  if (typeof options === 'string') {
    try { options = JSON.parse(options); } catch { return false; }
  }
  if (!options || typeof options !== 'object') return false;
  const record = options as Record<string, unknown>;
  return !!record.workload && (record.group_phase === 'determination' || record.group_quorum != null) && !record.posted;
}

export function matchesReviewModel(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string' || !actual.trim()) return false;
  const clean = (value: string) => value.toLowerCase().replace(/-(?:minimal|low|medium|high|xhigh|max|ultra)$/, '');
  const wanted = clean(expected), reported = clean(actual);
  if (wanted === reported || (reported.startsWith(wanted + '-') && /^\d{4}-\d{2}-\d{2}$/.test(reported.slice(wanted.length + 1)))) return true;
  const line = modelPricing(expected)?.line;
  // Claude CLI accepts family aliases. The provider records the concrete version it used.
  return !!line && clean(expected) === line && modelPricing(actual)?.line === line;
}

export function proposalChoice(summary: unknown, choices: string[]): string | null {
  if (typeof summary !== 'string') return null;
  const choice = /^support=(j[1-9]\d*)$/i.exec(summary.trim())?.[1]?.toLowerCase();
  return choice && choices.includes(choice) ? choice : null;
}
