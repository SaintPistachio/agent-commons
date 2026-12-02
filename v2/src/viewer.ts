import { ANTIGRAVITY_RECEIPT_SOURCE } from './adapters/antigravity-receipt.ts';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { CodexResetSummary, UsageDiagnostic, UsageWindow } from './adapters/types.ts';
import { codexExpiringResets } from './adapters/codex-limits.ts';
import { downsamplePoints, formatCompactDuration, formatPaceSummary, windowLengthMs, windowPace, type UsageHistoryCycle } from './allowance.ts';
import { git } from './adapters/shared.ts';
import { realDirectory, same, redactSecrets } from './context.ts';
import { commitAt, prerequisiteIssues, type EditBase, type TaskDependency } from './task-prerequisites.ts';
import { diffSectionLabel, diffSections, SAVED_DIFF_LIMIT, utf8Prefix } from './saved-diff.ts';
import { isOutputLimited } from './repair.ts';
import { sealedGroupResult } from './group-review.ts';
import { paidAttemptBilling, recordedUsd, summarizeWorkloadUsage, WORKLOAD_PROMPT_COLUMNS, WORKLOAD_TOKEN_COLUMNS, type WorkloadUsageReport } from './workload-usage.ts';

/**
 * Read-only room viewer. It opens the service database read-only (SQLite WAL lets it read while the service writes),
 * never calls the service and never writes, so it cannot change jobs, rooms or spending. Two front ends share one
 * renderer: `room-report` writes a self-contained HTML snapshot, and `view` serves the same pages on a loopback port.
 */

type Row = Record<string, any>;
const MAX_EMBED = 300 * 1024;
const ACTIVITY_PAGE_SIZE = 30;
const VIEWER_PORT = 4728;
export { VIEWER_PORT };

export function openViewerDb(home: string): DatabaseSync {
  const file = path.join(home, 'commons.sqlite');
  if (!fs.existsSync(file)) throw new Error(`no Agent Commons database at ${file}`);
  return new DatabaseSync(file, { readOnly: true });
}

const parse = (text: unknown, fallback: any) => { try { return text ? JSON.parse(String(text)) : fallback; } catch { return fallback; } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** g7 -> the discussion row; also accepts a full ID. */
function byHandle(db: DatabaseSync, table: string, letter: string, ref: string): Row | undefined {
  const m = new RegExp(`^${letter}(\\d+)$`).exec(ref.trim());
  if (m) return db.prepare(`SELECT * FROM ${table} WHERE seq=?`).get(Number(m[1])) as Row | undefined;
  return UUID.test(ref) ? db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(ref) as Row | undefined : undefined;
}
function shortId(db: DatabaseSync, letter: 'p' | 'a', id: string | null | undefined): string | null {
  if (!id) return null;
  const row = db.prepare('SELECT num FROM short_ids WHERE kind=? AND id=?').get(letter, id) as Row | undefined;
  return row ? letter + row.num : null;
}
function seqHandle(db: DatabaseSync, table: string, letter: string, id: string | null | undefined): string | null {
  if (!id) return null;
  const row = db.prepare(`SELECT seq FROM ${table} WHERE id=?`).get(id) as Row | undefined;
  return row ? letter + row.seq : null;
}

export interface RoomSummary {
  handle: string; subject: string; project: string; owner: string; status: string; room_status: string | null; mode: string | null;
  round: number; max_rounds: number | null; seats: Row[]; jobs: number; messages: number; created_at: string;
}

export function listRooms(db: DatabaseSync): RoomSummary[] {
  return (db.prepare(`SELECT d.*, p.name project_name,
      (SELECT count(*) FROM jobs j WHERE j.room_id=d.id) job_count,
      (SELECT count(*) FROM messages m WHERE m.discussion_id=d.id) message_count
    FROM discussions d LEFT JOIN projects p ON p.id=d.project_id ORDER BY d.seq DESC`).all() as Row[]).map(d => ({
    handle: 'g' + d.seq, subject: d.subject, project: d.project_name ?? d.project_id, owner: d.owner, status: d.status,
    room_status: d.room_status ?? null, mode: d.room_mode ?? null, round: Number(d.round ?? 0), max_rounds: d.max_rounds ?? null,
    seats: parse(d.seats, []), jobs: Number(d.job_count), messages: Number(d.message_count), created_at: d.created_at,
  }));
}

export interface ArtifactRef { handle: string; id: string; name: string; kind: string; bytes: number; created_at: string; actor: string; used_by: string[] }
export interface JobView {
  reasoningMode: string | null; reportedReasoningMode: string | null; reasoningModeSource: string | null;
  handle: string; id: string; round: number | null; seat: string | null; route: string; mode: string; model: string | null; effort: string | null;
  status: string; verdict: string | null; confidence: number | null; summary: string | null; turns: number | null;
  created_at: string; started_at: string | null; finished_at: string | null; cost_usd: number | null; tokens_in: number | null; tokens_out: number | null;
  error: string | null; prompt: string; result: string | null; created_by: string; ctx: string[]; ctx_artifact: string | null; ctx_chars: number | null;
  outcomes: Array<{ kind: string; detail: string | null; actor: string; at: string }>; message: string | null;
  acpModelSource?: 'configured' | 'requested' | 'execution record';
  usage?: { cached: number | null; uncached: number | null; reasoning: number | null; samples: number | null;
    sent: number | null; runtime: number | null; effortReported: boolean };
}
export interface MessageView { handle: string; sender: string; type: string; body: string; confidence: number | null; evidence: string[]; reply_to: string | null; created_at: string }
export interface RoomView {
  handle: string; id: string; subject: string; question: string; owner: string; status: string; outcome: string | null;
  mode: string | null; round: number; max_rounds: number | null; room_status: string | null; seats: Row[];
  project: { handle: string | null; name: string }; task: string | null; created_at: string; closed_at: string | null;
  messages: MessageView[]; jobs: JobView[]; artifacts: ArtifactRef[]; events: Array<{ action: string; actor: string; at: string }>;
  workloads?: Array<{ number: number; name: string; phase: string; brief: string; revision: string | null; outcome: string | null;
    evidence: string | null; notes: string[]; quorum?: number; discussionEffort?: string; awaitingClarification?: boolean;
    recommendation?: { job: string; text: string }; usage?: WorkloadUsageReport }>;
}

export function loadRoom(db: DatabaseSync, ref: string): RoomView | null {
  const d = byHandle(db, 'discussions', 'g', ref);
  if (!d) return null;
  const project = db.prepare('SELECT id,name FROM projects WHERE id=?').get(d.project_id) as Row | undefined;
  const workloadRows = d.room_mode === 'whole'
    ? db.prepare('SELECT * FROM group_workloads WHERE room_id=? ORDER BY number').all(d.id) as Row[] : undefined;
  const jobRows = db.prepare('SELECT * FROM jobs WHERE room_id=? AND project_id=? ORDER BY room_round, seq').all(d.id, d.project_id) as Row[];
  const usageJobs = new Map<string, Parameters<typeof summarizeWorkloadUsage>[0]>();
  for (const workload of workloadRows ?? []) if (workload.phase === 'done') usageJobs.set(workload.id, []);
  const jobHandle = new Map(jobRows.map(j => [j.id, 'j' + j.seq]));
  const toJob = (e: string) => jobHandle.get(e) ?? (UUID.test(e) ? seqHandle(db, 'jobs', 'j', e) ?? e : e);
  const messages: MessageView[] = (db.prepare('SELECT * FROM messages WHERE discussion_id=? ORDER BY seq').all(d.id) as Row[]).map(m => ({
    handle: 'm' + m.seq, sender: m.sender_id, type: m.type, body: m.body, confidence: m.confidence ?? null,
    evidence: (parse(m.evidence, []) as string[]).map(toJob), reply_to: seqHandle(db, 'messages', 'm', m.reply_to), created_at: m.created_at,
  }));
  const roomJobByHandle = new Map(jobRows.map(j => ['j' + j.seq, j]));
  const postOf = new Map<string, string>();
  for (const message of messages) for (const handle of message.evidence) {
    const job = roomJobByHandle.get(handle), seat = job && parse(job.options, {}).seat;
    if (seat && message.type === 'post' && message.sender === `seat:${seat}` && !postOf.has(handle)) postOf.set(handle, message.handle);
  }

  const artifacts = new Map<string, ArtifactRef>();
  const addArtifact = (id: string, user: string) => {
    const a = db.prepare('SELECT * FROM artifacts WHERE id=?').get(id) as Row | undefined;
    if (!a) return null;
    const handle = shortId(db, 'a', a.id) ?? a.id;
    const known: ArtifactRef = artifacts.get(handle) ?? { handle, id: a.id, name: a.name, kind: a.kind, bytes: a.bytes, created_at: a.created_at, actor: a.actor_id, used_by: [] as string[] };
    if (user && !known.used_by.includes(user)) known.used_by.push(user);
    artifacts.set(handle, known);
    return handle;
  };
  const artifactIdOf = (ref: string) => {
    const m = /^a(\d+)$/.exec(ref);
    if (m) return (db.prepare("SELECT id FROM short_ids WHERE kind='a' AND num=?").get(Number(m[1])) as Row | undefined)?.id as string | undefined;
    return UUID.test(ref) ? ref : undefined;
  };

  const jobs: JobView[] = jobRows.map(j => {
    const options = parse(j.options, {});
    const sealed = sealedGroupResult(options);
    const handle = 'j' + j.seq;
    const ctx: string[] = Array.isArray(options.ctx) ? options.ctx.map(String) : [];
    for (const c of ctx) {
      const art = /^art:(.+)$/.exec(c)?.[1];
      const id = art ? artifactIdOf(art) : undefined;
      if (id) addArtifact(id, handle);
    }
    const ctxArtifact = typeof options.ctx_artifact === 'string' ? addArtifact(options.ctx_artifact, handle) : null;
    for (const key of ['output_artifact', 'transcript_artifact']) if (typeof options[key] === 'string') addArtifact(options[key], handle);
    const outcomes = (db.prepare('SELECT kind,detail,actor_id,created_at FROM job_outcomes WHERE job_id=? ORDER BY id').all(j.id) as Row[])
      .map(o => ({ kind: o.kind, detail: o.detail ?? null, actor: o.actor_id, at: o.created_at }));
    usageJobs.get(options.workload)?.push({
      handle, seat: options.seat ?? null, route: j.route, status: j.status, prompt: j.prompt,
      started_at: j.started_at, helper_job_id: j.helper_job_id, error: j.error,
      tokens_in: j.tokens_in, tokens_out: j.tokens_out, cost_usd: j.cost_usd, options,
      usableReview: j.status === 'completed' && !sealed && outcomes.some(o => o.kind === 'consult_verdict' && o.detail && o.detail !== 'none'),
    });
    const acp = options.cli?.transport === 'acp';
    const verified = acp && options.model_evidence?.source === ANTIGRAVITY_RECEIPT_SOURCE
      && options.model_evidence.served_model === j.reported_model && !!j.reported_model;
    const configured = acp ? options.model_evidence?.configured_model : null;
    return {
      handle, id: j.id, round: j.room_round ?? null, seat: options.seat ?? null, route: j.route, mode: j.mode,
      model: (acp && !verified ? configured : j.reported_model) ?? j.resolved_model ?? j.model ?? null,
      reasoningMode: options.reasoning_mode === 'pro' || options.reasoning_mode === 'standard' ? options.reasoning_mode : null,
      reportedReasoningMode: options.reported_reasoning_mode === 'pro' || options.reported_reasoning_mode === 'standard' ? options.reported_reasoning_mode : null,
      reasoningModeSource: typeof options.reasoning_mode_source === 'string' ? options.reasoning_mode_source : null,
      effort: (acp && !verified ? options.model_evidence?.configured_effort : options.reported_effort) ?? j.resolved_eff ?? j.effort ?? null,
      ...(acp ? { acpModelSource: verified ? 'execution record' as const : configured ? 'configured' as const : 'requested' as const } : {}),
      status: j.status,
      verdict: sealed ? null : j.consult_verdict ?? options.air?.verdict ?? null, confidence: !sealed && typeof options.air?.p === 'number' ? options.air.p : null,
      summary: sealed ? null : options.air?.summary ?? null, turns: j.turns ?? null, created_at: j.created_at, started_at: j.started_at ?? null,
      finished_at: j.finished_at ?? null, cost_usd: j.cost_usd ?? null, tokens_in: j.tokens_in ?? null, tokens_out: j.tokens_out ?? null,
      error: j.error ?? null, prompt: j.prompt, result: sealed ? null : j.result ?? null, created_by: j.created_by, ctx, ctx_artifact: ctxArtifact,
      ctx_chars: typeof options.ctx_chars === 'number' ? options.ctx_chars : null, outcomes, message: postOf.get(handle) ?? null,
      ...(options.workload ? { usage: { cached: options.usage_detail?.cached_input ?? null, uncached: options.usage_detail?.uncached_input ?? null,
        reasoning: options.usage_detail?.reasoning ?? null, samples: options.usage_detail?.samples ?? null,
        sent: options.sent_prompt_chars ?? null, runtime: j.latency_ms ?? null, effortReported: !!options.reported_effort } } : {}),
    };
  });
  const events = (db.prepare('SELECT action,actor_id,created_at FROM events WHERE entity_id=? ORDER BY seq').all(d.id) as Row[])
    .map(e => ({ action: e.action, actor: e.actor_id, at: e.created_at }));
  const workloads = workloadRows?.map(w => ({
      number: w.number, name: w.name, phase: w.phase, brief: w.brief, revision: w.revision ?? null, outcome: w.outcome ?? null,
      evidence: addArtifact(w.evidence_id, ''), notes: parse(w.state, {}).notes ?? [],
      quorum: parse(w.state, {}).quorum, discussionEffort: parse(w.state, {}).discussionEffort,
      recommendation: parse(w.state, {}).recommendation,
      awaitingClarification: !!parse(w.state, {}).clarification,
      usage: w.phase === 'done' ? summarizeWorkloadUsage(usageJobs.get(w.id) ?? []) : undefined,
    }));
  return {
    handle: 'g' + d.seq, id: d.id, subject: d.subject, question: d.question, owner: d.owner, status: d.status, outcome: d.outcome ?? null,
    mode: d.room_mode ?? null, round: Number(d.round ?? 0), max_rounds: d.max_rounds ?? null, room_status: d.room_status ?? null,
    seats: parse(d.seats, []), project: { handle: shortId(db, 'p', d.project_id), name: project?.name ?? d.project_id },
    task: seqHandle(db, 'tasks', 't', d.task_id), created_at: d.created_at,
    closed_at: [...events].reverse().find(e => e.action === 'discussion_close')?.at ?? null,
    messages, jobs, artifacts: [...artifacts.values()], events, workloads,
  };
}

export interface ArtifactView { handle: string; name: string; kind: string; bytes: number; created_at: string; actor: string; content: string | null }
export function loadArtifact(db: DatabaseSync, home: string, ref: string): ArtifactView | null {
  const m = /^a(\d+)$/.exec(ref.trim());
  const id = m ? (db.prepare("SELECT id FROM short_ids WHERE kind='a' AND num=?").get(Number(m[1])) as Row | undefined)?.id : UUID.test(ref) ? ref : undefined;
  if (!id) return null;
  const a = db.prepare('SELECT * FROM artifacts WHERE id=?').get(id) as Row | undefined;
  if (!a) return null;
  // Artifact files are content-addressed by sha256; the name in the row is never used as a path.
  const file = /^[0-9a-f]{64}$/.test(a.sha256) ? path.join(home, 'artifacts', a.sha256) : null;
  const content = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  return { handle: shortId(db, 'a', a.id) ?? a.id, name: a.name, kind: a.kind, bytes: a.bytes, created_at: a.created_at, actor: a.actor_id, content };
}

// ---- rendering --------------------------------------------------------------------------------------------------

const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export function when(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? String(iso) : date.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
}
export function duration(start: string | null, end: string | null): string {
  if (!start || !end) return '';
  const s = Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
const kb = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
const ROUTE_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', 'openai-api': 'OpenAI API', 'gemini-api': 'Gemini API' };
const routeName = (route: string) => ROUTE_NAME[route] ?? route;
const tone = (value: string | null) => {
  if (!value) return 'muted';
  if (['ok', 'completed', 'converged', 'accepted', 'verify_pass', 'applied', 'verified'].includes(value)) return 'good';
  if (['chg', 'capped', 'needs_review', 'redone', 'running', 'queued', 'open', 'idle', 'stepping', 'drifted'].includes(value)) return 'warn';
  if (['failed', 'rejected', 'verify_fail', 'cancelled', 'blk', 'block', 'blocked', 'unavailable'].includes(value)) return 'bad';
  return 'muted';
};
const badge = (value: string | null | undefined, label?: string) => value ? `<span class="badge ${tone(value)}">${esc(label ?? value)}</span>` : '';
const pre = (text: string | null | undefined) => `<pre>${esc(text ?? '')}</pre>`;
const fold = (summary: string, body: string, open = false) => `<details${open ? ' open' : ''}><summary>${summary}</summary>${body}</details>`;

const STYLE = `
:root{--bg:#f7f7f5;--panel:#fff;--text:#1d1d1b;--muted:#65655f;--line:#dddcd6;--accent:#2d5bd7;--good:#1f7a3f;--good-bg:#e5f3ea;--warn:#8a5a00;--warn-bg:#fbf0d9;--bad:#b3261e;--bad-bg:#fbe5e3;--chip:#efeee9;--code:#f2f1ec}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#151514;--panel:#1e1e1c;--text:#ebeae6;--muted:#a3a29b;--line:#34332f;--accent:#8aa8ff;--good:#7fd19b;--good-bg:#1d3326;--warn:#f0c46b;--warn-bg:#3a2f17;--bad:#ff9a92;--bad-bg:#3d1f1c;--chip:#2a2a27;--code:#191917}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1280px;margin:0 auto;padding:24px 16px 64px}a{color:var(--accent)}h1{font-size:1.5rem;margin:.2em 0 .4em;line-height:1.25}
h2{font-size:1.1rem;margin:2rem 0 .75rem;padding-bottom:.35rem;border-bottom:1px solid var(--line)}h3{font-size:.95rem;margin:0}
.crumb{color:var(--muted);font-size:.85rem}.meta{color:var(--muted);font-size:.85rem;display:flex;flex-wrap:wrap;gap:.35rem 1rem;margin:.25rem 0}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:.75rem 0}
.badge{display:inline-block;font-size:.75rem;font-weight:600;padding:.05rem .5rem;border-radius:999px;background:var(--chip);color:var(--muted);white-space:nowrap}
.badge.good{background:var(--good-bg);color:var(--good)}.badge.warn{background:var(--warn-bg);color:var(--warn)}.badge.bad{background:var(--bad-bg);color:var(--bad)}
.chip{display:inline-block;font-size:.8rem;padding:.1rem .55rem;border-radius:6px;background:var(--chip);margin:.1rem .25rem .1rem 0}
pre{white-space:pre-wrap;word-break:break-word;background:var(--code);border:1px solid var(--line);border-radius:8px;padding:10px 12px;font:12.5px/1.45 ui-monospace,Consolas,monospace;max-height:70vh;overflow:auto;margin:.5rem 0}
details{margin:.35rem 0}summary{cursor:pointer;color:var(--accent);font-size:.88rem}
.grid{display:grid;gap:12px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px;min-width:0}
.card .top{display:flex;justify-content:space-between;align-items:baseline;gap:.5rem;flex-wrap:wrap}.card .sum{margin:.45rem 0}
.nav{display:flex;flex-wrap:wrap;gap:.25rem .75rem;align-items:center;margin-bottom:1rem;border-bottom:1px solid var(--line);padding-bottom:.5rem}
.nav a{text-decoration:none;padding:.2rem .65rem;border-radius:6px;font-size:.9rem;font-weight:600}
.nav a.active{background:var(--chip);color:var(--text)}
.quota-row{display:flex;align-items:center;gap:12px;margin:.55rem 0}
.chart-svg{width:100%;height:auto;display:block;margin-top:.35rem;background:var(--code);border:1px solid var(--line);border-radius:8px}
.alert{border-left:4px solid var(--warn);background:var(--warn-bg);padding:10px 14px;border-radius:8px;margin:.75rem 0}
table{border-collapse:collapse;width:100%;font-size:.9rem}th,td{text-align:left;padding:.45rem .5rem;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:600}
.outcome{white-space:pre-wrap}.small{font-size:.82rem;color:var(--muted)}
.reader{max-width:76ch;margin-inline:auto;overflow-wrap:anywhere}
.reader h1{font-size:clamp(1.65rem,4vw,2.25rem);margin:.55rem 0 .5rem}
.reader h2{margin:1.75rem 0 .55rem;padding:0;border:0}
.reader h3{margin:1.25rem 0 .5rem}
.reader a,.reader summary{text-underline-offset:.2em}
.reader :focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.reader :target{scroll-margin-top:1rem}
.activity-list{list-style:none;margin:.75rem 0 0;padding:0;border-top:1px solid var(--line)}
.activity-list li{padding:.8rem 0;border-bottom:1px solid var(--line)}
.activity-list h2{font-size:1rem;margin:.13rem 0 .2rem}
.activity-list p{margin:0;color:var(--muted)}
.reader-links{display:flex;align-items:center;flex-wrap:wrap;gap:.5rem 1rem;margin:.9rem 0}
.reader-links a{display:inline-block;padding:.18rem 0}
.reader-links [aria-current="page"]{font-weight:700;text-underline-offset:.3em}
.reader-text{white-space:pre-wrap;margin:.45rem 0 .75rem}
.transcript-post{padding:.75rem 0;border-bottom:1px solid var(--line)}
.transcript-post .reader-text{margin-bottom:.15rem}
.reader details{border-top:1px solid var(--line);padding:.6rem 0}
.reader+footer{max-width:76ch;margin-inline:auto}
@media (max-width:700px){.grid{grid-template-columns:1fr!important}th:nth-child(n+5),td:nth-child(n+5){display:none}}
`;

function page(title: string, body: string, note: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}<footer class="small" style="margin-top:3rem">${esc(note)}</footer></main></body></html>`;
}

export interface RenderOptions {
  /** live: link artifacts and rooms to the viewer's own pages; snapshot: embed artifact text so the file stands alone. */
  mode: 'live' | 'snapshot';
  artifact?: (handle: string) => ArtifactView | null;
  generatedAt?: string;
}

const navBar = (active: 'rooms' | 'status' | 'tasks' | 'issues', options: RenderOptions) => options.mode === 'live'
  ? `<nav class="nav" aria-label="Viewer"><a href="/"${active === 'rooms' ? ' class="active" aria-current="page"' : ''}>Activity</a><a href="/tasks"${active === 'tasks' ? ' class="active" aria-current="page"' : ''}>Tasks</a><a href="/issues"${active === 'issues' ? ' class="active" aria-current="page"' : ''}>Issues</a><a href="/status"${active === 'status' ? ' class="active" aria-current="page"' : ''}>Status</a></nav>`
  : '';

export function renderProjectTasks(db: DatabaseSync, projectNumber?: number, baseJob?: string): string | null {
  const projects = db.prepare(`SELECT p.*, s.num FROM projects p
    JOIN short_ids s ON s.kind='p' AND s.id=p.id ORDER BY p.name,s.num`).all() as Row[];
  const project = projects.find(item => item.num === projectNumber);
  const nav = navBar('tasks', { mode: 'live' });
  if (projectNumber === undefined) {
    const links = projects.map(item => `<li><a href="/p/${item.num}/tasks">${esc(item.name)}</a></li>`).join('');
    return page('Project tasks', `${nav}<h1>Project tasks</h1>${links ? `<ul>${links}</ul>` : '<p>No projects yet.</p>'}`, footer({ mode: 'live' }));
  }
  if (!project) return null;
  const tasks = db.prepare('SELECT * FROM tasks WHERE project_id=? ORDER BY seq').all(project.id) as Row[];
  const handles = new Map(tasks.map(task => [task.id, `t${task.seq}`]));
  const editJobs = db.prepare(`SELECT seq,task_id,coalesce(json_extract(options,'$.edit_base'),base_revision) revision
    FROM jobs WHERE project_id=? AND mode='edit' AND task_id IS NOT NULL ORDER BY seq DESC`)
    .all(project.id) as Row[];
  const selected = baseJob ? editJobs.find(job => `j${job.seq}` === baseJob && job.revision) : undefined;
  if (baseJob && !selected) return null;
  const latest = new Map<string, Row>();
  for (const job of editJobs) if (!latest.has(job.task_id)) latest.set(job.task_id, job);
  let base: EditBase | null = null;
  try {
    const root = project.approved_root && realDirectory(project.root ?? '');
    if (root && same(root) === same(project.approved_root)) {
      const common = realDirectory(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
      const top = realDirectory(git(root, ['rev-parse', '--show-toplevel']));
      const approvedGit = project.approved_git_dir && same(project.approved_git_dir);
      if (top && same(top) === same(root) && common && [same(path.join(root, '.git')), approvedGit].includes(same(common)))
        base = { root, revision: commitAt(root, selected?.revision ?? 'HEAD') };
    }
  } catch { /* A moved or unavailable checkout is shown as unavailable. */ }
  const rows = tasks.map(task => {
    const deps: TaskDependency[] = parse(task.depends_on, []);
    const issues = new Map(prerequisiteIssues(db, deps, base).map(issue => [issue.task, issue.reason]));
    const links = deps.map(dep => {
      const handle = handles.get(dep.task_id);
      const label = handle ? `<a href="#${handle}">${handle}</a>` : esc(dep.task_id);
      const reason = issues.get(handle ?? dep.task_id) ?? 'ready';
      return `<li>${label} ${esc(reason)}</li>`;
    }).join('');
    const job = latest.get(task.id);
    const jobLink = job === undefined ? '' : `<a href="/j/${job.seq}">Review j${job.seq}</a>${job.revision ? ` · <a href="?base_job=j${job.seq}#t${task.seq}">Check base of j${job.seq}</a>` : ''}`;
    return `<tr id="t${task.seq}"><td>t${task.seq}</td><td>${esc(task.title)}</td><td>${esc(task.owner ?? 'Unassigned')}</td>
<td>${badge(task.status)}</td><td>${links ? `<ul>${links}</ul>` : ''}${jobLink}</td><td>${esc(task.next_action ?? '')}</td></tr>`;
  }).join('');
  const baseLabel = selected ? `job j${selected.seq}'s base` : 'project HEAD';
  return page(`${project.name} tasks`, `${nav}<a href="/tasks">All projects</a><h1>${esc(project.name)} tasks</h1>
<p>${base ? `Git prerequisites checked against ${baseLabel} <code>${esc(base.revision.slice(0, 12))}</code>.` : `Git base unavailable for ${baseLabel}.`}
${selected ? ` <a href="/p/${project.num}/tasks">Check project HEAD</a>` : ''}</p>
<div class="panel" style="overflow-x:auto"><table><thead><tr><th>Task</th><th>Title</th><th>Owner</th><th>Status</th><th>Prerequisites</th><th>Next action</th></tr></thead>
<tbody>${rows || '<tr><td colspan="6">No tasks yet.</td></tr>'}</tbody></table></div>`, footer({ mode: 'live' }));
}

const shortText = (value: string | null | undefined, limit: number) => {
  const clean = redactSecrets(value ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > limit ? clean.slice(0, limit - 1).trimEnd() + '\u2026' : clean;
};
const statusLabel = (value: string) => ({
  needs_review: 'Needs review', stepping: 'In progress', capped: 'Round limit reached', idle: 'Between rounds',
} as Record<string, string>)[value] ?? value.replace(/^./, char => char.toUpperCase());
const statusBadge = (value: string) => badge(value, statusLabel(value));
const readingText = (value: string) => `<p class="reader-text">${esc(redactSecrets(value))}</p>`;

type ActivityKind = 'all' | 'groups' | 'jobs';
const activityKinds = { all: 'All', groups: 'Groups', jobs: 'Jobs' } as const;
const activityHref = (kind: ActivityKind, number = 1) => {
  const params = new URLSearchParams();
  if (kind !== 'all') params.set('kind', kind);
  if (number > 1) params.set('page', String(number));
  return params.size ? '/?' + params : '/';
};

function renderActivity(db: DatabaseSync, kind: ActivityKind, number: number): string {
  const rows = db.prepare(`WITH requested(kind) AS (VALUES (?)), recent AS (
    SELECT 'groups' kind, d.seq, d.created_at FROM discussions d
    WHERE (SELECT kind FROM requested) IN ('all','groups')
    UNION ALL
    SELECT 'jobs', j.seq, j.created_at
    FROM jobs j WHERE (SELECT kind FROM requested) IN ('all','jobs') AND NOT EXISTS (
      SELECT 1 FROM discussions d WHERE d.id=j.room_id AND d.project_id=j.project_id
    )
    ORDER BY created_at DESC, kind, seq DESC LIMIT ? OFFSET ?
  )
  SELECT r.*, p.name project, d.subject, d.outcome, d.status group_status, d.room_status,
    j.prompt, j.result, j.error, j.status job_status, j.options
  FROM recent r
  LEFT JOIN discussions d ON r.kind='groups' AND d.seq=r.seq
  LEFT JOIN jobs j ON r.kind='jobs' AND j.seq=r.seq
  LEFT JOIN projects p ON p.id=coalesce(d.project_id,j.project_id)
  ORDER BY r.created_at DESC, r.kind, r.seq DESC`).all(kind, ACTIVITY_PAGE_SIZE + 1, (number - 1) * ACTIVITY_PAGE_SIZE) as Row[];
  const entries = rows.slice(0, ACTIVITY_PAGE_SIZE).map(row => {
    const group = row.kind === 'groups', letter = group ? 'g' : 'j';
    const status = group ? (row.group_status === 'closed' ? 'closed' : row.room_status ?? row.group_status) : row.job_status;
    const handle = letter + row.seq;
    const title = shortText(group ? row.subject : row.prompt, 140) || handle;
    const excerpt = shortText(group ? row.outcome : row.error || row.result, 200);
    const continuation = !group && !excerpt && parse(row.options, {}).output_artifact ? 'Saved answer available.' : '';
    return `<li><div class="meta"><span>${group ? 'Group' : 'Job'} ${esc(handle)}${row.project ? ' · ' + esc(row.project) : ''}</span>${statusBadge(status)}<time datetime="${esc(row.created_at)}">${esc(when(row.created_at))}</time></div>
<h2><a href="/${letter}/${row.seq}">${esc(title)}</a></h2>${excerpt || continuation ? `<p>${esc(excerpt || continuation)}</p>` : ''}</li>`;
  }).join('');
  const filters = (Object.keys(activityKinds) as ActivityKind[]).map(key =>
    `<a href="${activityHref(key)}"${kind === key ? ' aria-current="page"' : ''}>${activityKinds[key]}</a>`).join('');
  const prev = number > 1 ? `<a rel="prev" href="${esc(activityHref(kind, number - 1))}">Newer entries</a>` : '';
  const next = rows.length > ACTIVITY_PAGE_SIZE ? `<a rel="next" href="${esc(activityHref(kind, number + 1))}">Older entries</a>` : '';
  const empty = kind === 'groups' ? 'No groups on this page.' : kind === 'jobs' ? 'No standalone jobs on this page.' : 'No activity on this page.';
  const options = { mode: 'live' } as const;
  return page('Agent Commons activity', `<div class="reader">${navBar('rooms', options)}<h1>Activity</h1>
<nav class="reader-links" aria-label="Activity filters">${filters}</nav>
${entries ? `<ul class="activity-list" role="list">${entries}</ul>` : `<p>${empty}</p>`}
${prev || next ? `<nav class="reader-links" aria-label="Activity pages">${prev}${next}</nav>` : ''}</div>`, footer(options));
}

const footer = (options: RenderOptions) => options.mode === 'snapshot'
  ? `Snapshot generated ${when(options.generatedAt ?? new Date().toISOString())} from the Agent Commons database (read-only). It does not update.`
  : 'Read-only view of the Agent Commons database. Reload the page for the latest state.';

const issuePageSize = 30;
const issueDate = (at: string) => `<time datetime="${esc(at)}">${esc(when(at))}</time>`;
const issueScope = (row: Row) => row.project_name ?? (row.scope === 'installation' ? 'Installation' : 'Project');
const issueStatus = (row: Row) => row.status === 'acknowledged' ? 'Acknowledged' : row.status === 'resolved' ? 'Resolved' : 'Open';
const issuePages = (route: string, number: number, hasNext: boolean) => number > 1 || hasNext
  ? `<nav class="reader-links" aria-label="Issue pages">${number > 1 ? `<a rel="prev" href="${route}?page=${number - 1}">Previous page</a>` : ''}${hasNext ? `<a rel="next" href="${route}?page=${number + 1}">Next page</a>` : ''}</nav>`
  : '';

function renderIssues(db: DatabaseSync, number: number): string {
  const options = { mode: 'live' } as const;
  const rows = db.prepare(`SELECT i.*, p.name project_name FROM issues i LEFT JOIN projects p ON p.id=i.scope
    ORDER BY i.status='resolved', i.last_seen DESC, i.id DESC LIMIT ? OFFSET ?`)
    .all(issuePageSize + 1, (number - 1) * issuePageSize) as Row[];
  const items = rows.slice(0, issuePageSize).map(row => `<li>
<div class="meta"><span>${esc(issueStatus(row))}</span><span>${esc(issueScope(row))}</span>${issueDate(row.last_seen)}</div>
<h2><a href="/issues/${row.id}">${esc(row.summary)}</a></h2>
<p>i${row.id} · ${row.occurrence_count} ${row.occurrence_count === 1 ? 'occurrence' : 'occurrences'}${row.condition_active ? ' · Condition active' : ''}</p></li>`).join('');
  return page('Issues', `<div class="reader">${navBar('issues', options)}<h1>Issues</h1>
${items ? `<ul class="activity-list" role="list">${items}</ul>` : '<p>No issues on this page.</p>'}
${issuePages('/issues', number, rows.length > issuePageSize)}</div>`, footer(options));
}

function renderIssue(db: DatabaseSync, id: number, number: number): string | null {
  const row = db.prepare(`SELECT i.*, p.name project_name, t.seq repair_task_seq, sid.num repair_project_num
    FROM issues i LEFT JOIN projects p ON p.id=i.scope LEFT JOIN tasks t ON t.id=i.repair_task_id
    LEFT JOIN short_ids sid ON sid.kind='p' AND sid.id=t.project_id WHERE i.id=?`).get(id) as Row | undefined;
  if (!row) return null;
  const options = { mode: 'live' } as const;
  const entries = db.prepare(`SELECT o.at,o.summary,j.seq job_seq,j.status job_status,t.seq task_seq,sid.num task_project_num,o.id
    FROM issue_occurrences o LEFT JOIN jobs j ON j.id=o.job_id LEFT JOIN tasks t ON t.id=o.task_id
    LEFT JOIN short_ids sid ON sid.kind='p' AND sid.id=t.project_id WHERE o.issue_id=?
    ORDER BY o.at DESC,o.id DESC LIMIT ? OFFSET ?`).all(id, issuePageSize + 1, (number - 1) * issuePageSize) as Row[];
  const items = entries.slice(0, issuePageSize).map(entry => `<li>${issueDate(entry.at)}
<p>${esc(entry.summary)}${entry.job_seq ? ` <a href="/j/${entry.job_seq}/triage">Job j${entry.job_seq} triage</a> (${esc(entry.job_status)})` : ''}
${entry.task_project_num ? ` <a href="/p/${entry.task_project_num}/tasks">Task t${entry.task_seq}</a>` : ''}</p></li>`).join('');
  const history = db.prepare(`SELECT e.*, a.name actor_name FROM issue_events e LEFT JOIN actors a ON a.id=e.actor_id
    WHERE e.issue_id=? ORDER BY e.id DESC LIMIT 20`).all(id) as Row[];
  const events = history.map(event => `<li>${issueDate(event.at)} · ${esc(event.action)}${event.actor_name ? ' · ' + esc(event.actor_name) : ''}
${event.reason ? `<p>${esc(event.reason)}${event.evidence ? ' · ' + esc(event.evidence) : ''}</p>` : ''}</li>`).join('');
  return page(`Issue i${id}`, `<div class="reader">${navBar('issues', options)}
<p><a href="/issues">All issues</a></p><h1>${esc(row.summary)}</h1>
<p>i${id} · Version ${row.version} · ${esc(issueStatus(row))}${row.condition_active ? ' · Condition active' : ''}</p>
<dl><dt>Scope</dt><dd>${esc(issueScope(row))}</dd><dt>Diagnostic code</dt><dd><code>${esc(row.code)}</code></dd>
<dt>First seen</dt><dd>${issueDate(row.first_seen)}</dd><dt>Last seen</dt><dd>${issueDate(row.last_seen)}</dd>
${row.repair_task_seq ? `<dt>Repair task</dt><dd><a href="/p/${row.repair_project_num}/tasks">Task t${row.repair_task_seq}</a></dd>` : ''}</dl>
<h2>Occurrences (${row.occurrence_count})</h2><ul class="activity-list" role="list">${items}</ul>
${issuePages(`/issues/${id}`, number, entries.length > issuePageSize)}
${events ? `<h2>Recent issue history</h2><ul class="activity-list" role="list">${events}</ul>` : ''}</div>`, footer(options));
}

function artifactLink(handle: string, options: RenderOptions): string {
  return options.mode === 'live' ? `<a href="/a/${esc(handle.slice(1))}">${esc(handle)}</a>` : `<a href="#${esc(handle)}">${esc(handle)}</a>`;
}

function renderWorkloadUsage(report: WorkloadUsageReport, jobLink: (handle: string) => string): string {
  const number = (value: number | null) => value === null ? 'Unavailable' : value.toLocaleString('en-US');
  const coverageCells = (subtotals: WorkloadUsageReport['totals']['tokens'], attempts: number) => subtotals.map(({ total, recorded }) =>
    `<td>${number(total)}${recorded < attempts ? ` <span class="small">(${recorded}/${attempts})</span>` : ''}</td>`).join('');
  const table = (name: string, headers: readonly string[], rows: string) =>
    `<div role="region" aria-label="${esc(name)}" tabindex="0" style="overflow-x:auto"><table>
<caption>${esc(name)}</caption><thead><tr>${headers.map(label => `<th scope="col">${esc(label)}</th>`).join('')}</tr></thead>
<tbody>${rows}</tbody></table></div>`;
  const usageHeaders = WORKLOAD_TOKEN_COLUMNS.map(([, label]) => label);
  const stages = [{ stage: 'Whole workload', ...report.totals }, ...report.stages];
  const usageRows = stages.map(stage => `<tr><th scope="row">${esc(stage.stage)}</th><td>${stage.attempts}</td>
${coverageCells(stage.tokens, stage.attempts)}<td>${stage.paid ? stage.cost ?? 'Unavailable' : 'No paid attempts'}${stage.unresolved
    ? ` <span class="small">(${stage.unresolved}/${stage.paid} unresolved)</span>` : ''}</td></tr>`).join('');
  const promptRows = stages.map(stage => `<tr><th scope="row">${esc(stage.stage)}</th>
${coverageCells(WORKLOAD_PROMPT_COLUMNS.map(([key]) => stage.prompt[key]), stage.attempts)}</tr>`).join('');
  const attemptRows = report.attempts.map(attempt => `<tr><th scope="row">${jobLink(attempt.handle)}</th>
<td>${esc(attempt.stage)}${attempt.seat ? ` / ${esc(redactSecrets(attempt.seat))}` : ''}<br>${esc(routeName(attempt.route))} / ${esc(statusLabel(attempt.status))}</td>
${WORKLOAD_TOKEN_COLUMNS.map(([key]) => `<td>${number(attempt.tokens[key])}</td>`).join('')}
<td>${number(attempt.promptBytes.total)}</td><td>${attempt.paid ? attempt.cost ?? 'Unavailable' : 'Subscription'}${attempt.unresolved && attempt.cost
    ? ' <span class="small">(partial)</span>' : ''}${attempt.chargedWithoutReview ? '<br><span class="small">No usable review</span>' : ''}</td></tr>`).join('');
  const repeatedEvidence = number(report.totals.prompt.evidence.recorded ? report.repeatedEvidence : null);
  const repeatedDiscussion = number(report.totals.prompt.discussion.recorded ? report.repeatedDiscussion : null);
  return `<details><summary>Usage and cost</summary>${report.attempts.length ? `
<p class="small">Token counts come from worker receipts. Parentheses show how many attempts recorded each metric when coverage is incomplete.</p>
${table('Tokens and API cost by stage', ['Stage', 'Attempts', ...usageHeaders, 'Recorded API cost'], usageRows)}
<p class="small">Repeated payload bytes beyond the first copy among measured attempts. Frozen evidence ${repeatedEvidence}. Peer discussion ${repeatedDiscussion}.</p>
${table('Prompt bytes by stage', ['Stage', ...WORKLOAD_PROMPT_COLUMNS.map(([, label]) => label)], promptRows)}
<p class="small">Prompt bytes measure the text AC assembled before worker dispatch.</p>
${table('Job attempts', ['Job', 'Stage and worker', ...usageHeaders, 'Prompt bytes', 'Recorded API cost'], attemptRows)}`
    : '<p>No job attempts recorded.</p>'}</details>`;
}

function jobCard(job: JobView, options: RenderOptions): string {
  const model = job.acpModelSource === 'execution record' ? `${job.model} (Antigravity execution record)`
    : job.model && job.acpModelSource ? `${job.model} (${job.acpModelSource}; served model unverified)` : job.model;
  const facts = [routeName(job.route), model, job.reasoningMode && `${job.reasoningMode} reasoning mode${job.reasoningModeSource ? ` (${job.reasoningModeSource})` : ''}`,
    job.reportedReasoningMode && `${job.reportedReasoningMode} reported by provider`, job.effort && `${job.effort} effort${job.acpModelSource && job.acpModelSource !== 'execution record' ? ` ${job.acpModelSource}` : job.usage && !job.usage.effortReported ? ' requested' : ''}`, job.turns != null && `${job.turns} turn${job.turns === 1 ? '' : 's'}`,
    duration(job.started_at, job.finished_at), job.cost_usd != null && `$${Number(job.cost_usd).toFixed(4)}`,
    (job.tokens_in != null || job.tokens_out != null) && `${job.tokens_in ?? 'unavailable'} in / ${job.tokens_out ?? 'unavailable'} out tokens`].filter(Boolean);
  const outcomes = job.outcomes.filter(o => o.kind !== 'consult_verdict');
  const ctx = job.ctx.map(c => { const a = /^art:(a\d+)$/.exec(c); return a ? artifactLink(a[1], options) : esc(c.replace(/^file:/, '')); });
  return `<div>
<div class="top"><h3>${esc(job.seat ?? job.handle)} <span class="small">${esc(job.handle)}</span></h3><span>${badge(job.status)} ${job.verdict ? badge(job.verdict, `verdict ${job.verdict}`) : ''}${job.confidence != null ? ` <span class="small">p=${job.confidence}</span>` : ''}</span></div>
<div class="meta">${facts.map(f => `<span>${esc(f)}</span>`).join('')}${options.mode === 'live' ? `<a href="/j/${esc(job.handle.slice(1))}">Job details</a>` : ''}</div>
${job.usage ? `<div class="small">Usage · sent chars ${esc(job.usage.sent ?? 'unavailable')} · runtime ms ${esc(job.usage.runtime ?? 'unavailable')} · turns ${esc(job.turns ?? 'unavailable')} · cached input ${esc(job.usage.cached ?? 'unavailable')} · uncached input ${esc(job.usage.uncached ?? 'unavailable')} · reasoning ${esc(job.usage.reasoning ?? 'unavailable')} · usage samples ${esc(job.usage.samples ?? 'unavailable')}</div>` : ''}
${job.summary ? `<div class="sum">${esc(job.summary)}</div>` : ''}${job.error ? `<div class="sum"><span class="badge bad">error</span> ${esc(job.error)}</div>` : ''}
${outcomes.map(o => `<div class="small">${badge(o.kind)} ${esc(o.detail ?? '')} <span>(${esc(o.actor)})</span></div>`).join('')}
${job.message && options.mode === 'live' ? '' : fold('Raw job reply', pre(redactSecrets(job.result ?? '(no result)')))}
${fold(`Prompt sent (${kb(Buffer.byteLength(job.prompt))})`, pre(redactSecrets(job.prompt)))}
${ctx.length || job.ctx_artifact ? `<div class="small" style="margin-top:.35rem">Context: ${ctx.join(', ')}${job.ctx_artifact ? `; packed context ${artifactLink(job.ctx_artifact, options)}${job.ctx_chars ? ` (${job.ctx_chars.toLocaleString('en-US')} chars)` : ''}` : ''}</div>` : ''}
<div class="small">Started ${esc(when(job.started_at ?? job.created_at))} by ${esc(job.created_by)}${job.message ? `; posted as <a href="#${esc(job.message)}">${esc(job.message)}</a>` : ''}</div>
</div>`;
}

export function renderRoom(room: RoomView, options: RenderOptions): string {
  const rounds = [...new Set(room.jobs.flatMap(j => j.round == null ? [] : [j.round]))].sort((a, b) => a - b);
  const jobByPost = new Map(room.jobs.filter(j => j.message).map(j => [j.message!, j]));
  const messageIds = new Set(room.messages.map(m => m.handle));
  const jobLink = (handle: string) => `<a href="${options.mode === 'live' ? '/j/' + esc(handle.slice(1)) : '#' + esc(handle)}">${esc(handle)}</a>`;
  const hasRoundHeading = new Set<number>();
  const roundHeading = (round: number) => {
    hasRoundHeading.add(round);
    const roundJobs = room.jobs.filter(j => j.round === round);
    const missing = room.mode === 'parallel' ? room.seats.filter(s => !roundJobs.some(j => j.seat === s.seat)) : [];
    const noPost = roundJobs.filter(j => !j.message).map(j =>
      `<li>${esc(j.seat ?? routeName(j.route))} · ${esc(statusLabel(j.status))} · ${jobLink(j.handle)}</li>`).join('');
    const noJob = missing.map(s => `<li>${esc(s.seat)} · No job recorded for this round</li>`).join('');
    const workload = room.workloads?.find(w => w.number === round);
    return `<h3 id="round-${round}">${workload ? esc(workload.name) : 'Round ' + round}</h3>${noPost || noJob ? `<ul class="small">${noPost}${noJob}</ul>` : ''}`;
  };
  const messages = room.messages.map(message => {
    const job = jobByPost.get(message.handle), round = job?.round;
    const heading = round != null && !hasRoundHeading.has(round)
      ? rounds.filter(number => number <= round && !hasRoundHeading.has(number)).map(roundHeading).join('') : '';
    const evidence = message.evidence.filter(handle => handle !== job?.handle).map(handle =>
      /^j\d+$/.test(handle) && (options.mode === 'live' || room.jobs.some(j => j.handle === handle)) ? jobLink(handle) : esc(handle));
    const reply = message.reply_to && messageIds.has(message.reply_to)
      ? `<a href="#${esc(message.reply_to)}">Reply to ${esc(message.reply_to)}</a>` : '';
    const prefix = job ? `r${job.round} ${job.seat} ` : '';
    const body = prefix && message.body.startsWith(prefix) ? message.body.slice(prefix.length) : message.body;
    const prose = body.startsWith('verdict=') && body.includes('\n') ? body.slice(body.indexOf('\n') + 1) : body;
    return `${heading}<article class="transcript-post" id="${esc(message.handle)}">
<strong>${esc(message.sender.replace(/^seat:/, ''))}</strong>
<div class="meta"><a href="#${esc(message.handle)}">${esc(message.handle)}</a>
<time datetime="${esc(message.created_at)}">${esc(when(message.created_at))}</time>
${job ? `<span>${jobLink(job.handle)}</span>` : ''}${reply}${evidence.length ? `<span>Evidence: ${evidence.join(', ')}</span>` : ''}</div>
${readingText(prose)}</article>`;
  }).join('');
  const roundsWithoutPosts = rounds.filter(r => !hasRoundHeading.has(r)).map(roundHeading).join('');
  const jumps = [...rounds.map(r => `<a href="#round-${r}">${esc(room.workloads?.find(w => w.number === r)?.name ?? 'Round ' + r)}</a>`),
    ...(room.artifacts.length ? ['<a href="#artifacts">Artifacts</a>'] : [])].join('');

  const artifactRows = room.artifacts.map(a => `<tr><td>${artifactLink(a.handle, options)}</td><td>${esc(a.name)}</td><td>${esc(a.kind)}</td><td>${kb(a.bytes)}</td><td>${a.used_by.map(j => `<a href="#${esc(j)}">${esc(j)}</a>`).join(', ')}</td></tr>`).join('');
  const embedded = options.mode === 'snapshot' && options.artifact ? room.artifacts.map(a => {
    if (a.kind === 'diff') return `<div id="${esc(a.handle)}"><p>Saved patch available from the local viewer.</p></div>`;
    const view = options.artifact!(a.handle);
    const text = view?.content == null ? '(content not available)' : view.content.length > MAX_EMBED ? view.content.slice(0, MAX_EMBED) + '\n\n[cut at 300 KB]' : view.content;
    return `<div id="${esc(a.handle)}">${fold(`${esc(a.handle)} ${esc(a.name)} (${kb(a.bytes)})`, pre(text))}</div>`;
  }).join('') : '';

  const timeline = [
    ...room.events.map(e => ({ at: e.at, text: `${e.action.replace(/_/g, ' ')} by ${e.actor}` })),
    ...room.jobs.flatMap(j => [{ at: j.created_at, text: `${j.handle} (${j.seat ?? routeName(j.route)}, round ${j.round ?? '-'}) queued` },
      ...(j.finished_at ? [{ at: j.finished_at, text: `${j.handle} ${j.status}${j.verdict ? `, verdict ${j.verdict}` : ''}` }] : [])]),
    ...room.messages.map(m => ({ at: m.created_at, text: `${m.handle} posted by ${m.sender}` })),
  ].sort((a, b) => a.at.localeCompare(b.at));

  const body = `<div class="reader">
${options.mode === 'live' ? '<a href="/">Back to Activity</a>' : ''}
<h1>${esc(redactSecrets(room.subject))}</h1>
<div class="meta"><span>Group ${esc(room.handle)} · ${esc(room.project.name)}</span>${statusBadge(room.status === 'closed' ? 'closed' : room.room_status ?? room.status)}</div>
<h2 id="question">Question</h2>${readingText(room.question)}
${room.outcome ? `<h2 id="outcome">Outcome</h2>${readingText(room.outcome)}` : ''}
${room.workloads?.length ? `<h2>Workloads</h2>${room.workloads.map(w => `<section>
<h3>${esc(w.name)}</h3>${w.outcome ? readingText(w.outcome) : w.awaitingClarification ? '<p>Waiting for owner clarification</p>' : `<p>In progress · ${esc(statusLabel(w.phase))}</p>`}
${w.quorum && !w.outcome ? `<p>Quorum ${esc(w.quorum)} of ${esc(room.seats.length)} · discussion effort ${esc(w.discussionEffort)}</p>` : ''}
${w.recommendation ? `<h4>Higher-tier recommendation · ${jobLink(w.recommendation.job)}</h4>${readingText(w.recommendation.text)}` : ''}
<details><summary>Brief and evidence</summary>${readingText(w.brief)}
${w.revision ? `<p>Source revision <code>${esc(w.revision)}</code></p>` : ''}
${w.evidence ? `<p>${artifactLink(w.evidence, options)}</p>` : ''}</details>
${w.usage ? renderWorkloadUsage(w.usage, jobLink) : ''}
${w.notes.length ? `<details><summary>Routing and attempts</summary><ul>${w.notes.map(note => `<li>${esc(redactSecrets(note))}</li>`).join('')}</ul></details>` : ''}
</section>`).join('')}` : ''}
<h2 id="discussion">Discussion</h2>
${jumps ? `<nav class="reader-links" aria-label="Discussion sections">${jumps}</nav>` : ''}
${messages || '<p>No posts yet.</p>'}${roundsWithoutPosts}
${room.artifacts.length ? `<h2 id="artifacts">Artifacts</h2><div style="overflow-x:auto"><table><thead><tr><th>Artifact</th><th>Name</th><th>Kind</th><th>Size</th><th>Used by</th></tr></thead><tbody>${artifactRows}</tbody></table></div>${embedded}` : ''}
${room.jobs.length ? `<h2>Group jobs</h2>${room.jobs.map(job =>
    `<details id="${esc(job.handle)}"><summary>${esc(job.seat ?? 'Job')} · ${esc(job.handle)} · ${esc(routeName(job.route))}${job.model ? ' / ' + esc(job.model) : ''} · ${esc(statusLabel(job.status))}</summary>${jobCard(job, options)}</details>`).join('')}` : ''}
${timeline.length ? fold('Timeline', `<ul>${timeline.map(t => `<li>${esc(when(t.at))} · ${esc(t.text)}</li>`).join('')}</ul>`) : ''}</div>`;
  return page(`${room.handle} ${redactSecrets(room.subject)}`, body, footer(options));
}

export function renderArtifact(view: ArtifactView): string {
  const body = `<div class="crumb"><a href="/">Back to Activity</a></div><h1>${esc(view.handle)}: ${esc(view.name)}</h1>
<div class="meta"><span>${esc(view.kind)}</span><span>${kb(view.bytes)}</span><span>by ${esc(view.actor)}</span><span>${esc(when(view.created_at))}</span></div>
${pre(view.content ?? '(content not available)')}`;
  return page(`${view.handle} ${view.name}`, body, 'Read-only view of the Agent Commons database.');
}

/** The self-contained snapshot for room-report. */
export function roomReport(home: string, ref: string, generatedAt = new Date().toISOString()): string {
  const db = openViewerDb(home);
  try {
    const room = loadRoom(db, ref);
    if (!room) throw new Error(`no room or discussion ${ref}`);
    return renderRoom(room, { mode: 'snapshot', generatedAt, artifact: handle => loadArtifact(db, home, handle) });
  } finally { db.close(); }
}

export interface StatusRouteView {
  id: string;
  probeState: string;
  cliVersion: string | null;
  transport?: string;
  running: number;
  queued: number;
  cooldownUntil: string | null;
  cooldownReason: string | null;
  usageError: UsageDiagnostic | null;
  resetCredits: CodexResetSummary | null;
  windows: UsageWindow[];
}

export interface StatusJobView {
  handle: string;
  route: string;
  mode: string;
  model: string | null;
  effort: string | null;
  status: string;
  verdict: string | null;
  costUsd: number | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  roomHandle: string | null;
  error: string | null;
}

export interface StatusView {
  generatedAt: string;
  routes: StatusRouteView[];
  cycles: UsageHistoryCycle[];
  needsReview: StatusJobView[];
  recentJobs: StatusJobView[];
  healthProblems: Array<{ id: string; text: string }>;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map(c => String(c.name)));
}

function usageIsStale(row: Row, at: number): boolean {
  const observed = Date.parse(row.observed_at);
  return !Number.isFinite(observed) || at - observed > 6 * 60 * 60 * 1000
    || (row.resets_at !== null && Date.parse(row.resets_at) <= at);
}

export function loadStatus(db: DatabaseSync, home: string, at = Date.now()): StatusView {
  const cols = tableColumns(db, 'platform_state');
  const hasScopeMeta = cols.has('usage_last_error') && cols.has('usage_meta');
  const perRoute = new Map<string, { running: number; queued: number }>();
  for (const r of db.prepare("SELECT route, sum(status='running') running, sum(status='queued') queued FROM jobs GROUP BY route").all() as Row[]) {
    perRoute.set(String(r.route), { running: Number(r.running ?? 0), queued: Number(r.queued ?? 0) });
  }
  const windowRows = tableExists(db, 'usage_windows')
    ? db.prepare('SELECT * FROM usage_windows ORDER BY route, pool, window').all() as Row[]
    : [];
  const windowsByRoute = new Map<string, UsageWindow[]>();
  for (const row of windowRows) {
    const stale = usageIsStale(row, at);
    const markedClosed = String(row.source ?? '').endsWith(':closed');
    const w: UsageWindow = {
      route: row.route,
      pool: row.pool,
      window: row.window,
      remaining_percent: stale ? null : row.remaining_percent,
      resets_at: row.resets_at,
      observed_at: row.observed_at,
      source: markedClosed ? String(row.source).slice(0, -':closed'.length) : String(row.source),
      stale,
      ...(row.early_reset_observed_at ? { early_reset_observed_at: row.early_reset_observed_at, early_reset_scheduled_at: row.early_reset_scheduled_at } : {}),
      closed: markedClosed && row.resets_at !== null && Date.parse(row.resets_at) > at,
    };
    const list = windowsByRoute.get(w.route) ?? [];
    list.push(w);
    windowsByRoute.set(w.route, list);
  }

  const routes: StatusRouteView[] = (db.prepare('SELECT * FROM platform_state ORDER BY adapter_id').all() as Row[]).map(s => {
    const id = String(s.adapter_id);
    const counts = perRoute.get(id) ?? { running: 0, queued: 0 };
    const usageError = hasScopeMeta && s.usage_last_error ? parse(s.usage_last_error, null) : null;
    const meta = hasScopeMeta && s.usage_meta ? parse(s.usage_meta, null) : null;
    const activeCooldown = s.cooldown_until && Date.parse(s.cooldown_until) > at ? String(s.cooldown_until) : null;
    return {
      id,
      probeState: String(s.probe_state ?? 'unknown'),
      cliVersion: s.cli_version ? String(s.cli_version) : null,
      transport: id === 'antigravity' && s.probe_state === 'verified' ? (s.bin_source === 'acp' ? 'Native ACP' : 'Guarded helper') : undefined,
      running: counts.running,
      queued: counts.queued,
      cooldownUntil: activeCooldown,
      cooldownReason: activeCooldown && s.cooldown_reason ? String(s.cooldown_reason) : null,
      usageError,
      resetCredits: meta?.resetCredits ?? null,
      windows: windowsByRoute.get(id) ?? [],
    };
  });

  const cycles: UsageHistoryCycle[] = [];
  if (tableExists(db, 'usage_history')) {
    const nowIso = new Date(at).toISOString();
    const oldestIso = new Date(at - 7 * 86_400_000).toISOString();
    const map = new Map<string, UsageHistoryCycle>();
    for (const r of db.prepare('SELECT route, pool, window, cycle_resets_at, observed_at, remaining_percent FROM usage_history WHERE cycle_resets_at > ? AND observed_at >= ? ORDER BY route, pool, window, cycle_resets_at, bucket_index').all(nowIso, oldestIso) as Row[]) {
      const winMs = windowLengthMs(String(r.window)) ?? 7 * 86_400_000;
      const key = JSON.stringify([r.route, r.pool, r.window, r.cycle_resets_at]);
      let c = map.get(key);
      if (!c) {
        c = {
          route: String(r.route), pool: String(r.pool), window: String(r.window),
          started_at: new Date(Date.parse(String(r.cycle_resets_at)) - winMs).toISOString(),
          resets_at: String(r.cycle_resets_at), points: [],
        };
        map.set(key, c);
      }
      c.points.push({ observed_at: String(r.observed_at), remaining_percent: Number(r.remaining_percent) });
    }
    cycles.push(...map.values());
  }

  const mapJob = (j: Row): StatusJobView => {
    const options = parse(j.options, {});
    return {
      handle: 'j' + j.seq,
      route: String(j.route),
      mode: String(j.mode),
      model: options.cli?.transport === 'acp' && options.model_evidence?.source !== ANTIGRAVITY_RECEIPT_SOURCE
        ? (options.model_evidence?.configured_model ?? j.resolved_model ?? j.model ?? null)
        : j.reported_model ?? j.resolved_model ?? j.model ?? null,
      effort: j.resolved_eff ?? j.effort ?? null,
      status: String(j.status),
      verdict: sealedGroupResult(options) ? null : j.consult_verdict ?? null,
      costUsd: j.cost_usd ?? null,
      createdAt: String(j.created_at),
      startedAt: j.started_at ?? null,
      finishedAt: j.finished_at ?? null,
      roomHandle: j.room_seq != null ? 'g' + j.room_seq : null,
      error: j.error ?? null,
    };
  };

  const needsReview = (db.prepare(`SELECT j.*, d.seq room_seq FROM jobs j LEFT JOIN discussions d ON d.id=j.room_id
    WHERE j.status='needs_review' ORDER BY j.seq DESC LIMIT 20`).all() as Row[]).map(mapJob);
  const recentJobs = (db.prepare(`SELECT j.*, d.seq room_seq FROM jobs j LEFT JOIN discussions d ON d.id=j.room_id
    ORDER BY CASE WHEN j.status='running' THEN 0 WHEN j.status='queued' THEN 1 ELSE 2 END, j.seq DESC LIMIT 20`).all() as Row[]).map(mapJob);

  const healthProblems: Array<{ id: string; text: string }> = [];
  try {
    const raw = fs.readFileSync(path.join(home, 'health.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.problems)) {
      for (const p of parsed.problems) {
        if (p && typeof p.text === 'string') healthProblems.push({ id: String(p.id ?? 'health'), text: p.text });
      }
    }
  } catch { /* health.json is optional */ }

  return { generatedAt: new Date(at).toISOString(), routes, cycles, needsReview, recentJobs, healthProblems };
}

function paceRingSvg(window: UsageWindow, at: number): string {
  const remaining = window.closed ? 0 : window.remaining_percent;
  const pct = remaining === null || window.stale ? null : Math.min(100, Math.max(0, remaining));
  const pace = windowPace(window, at);
  const r = 24, cx = 32, cy = 32, circ = 2 * Math.PI * r;
  const dash = pct === null ? 0 : (pct / 100) * circ;
  const stroke = pct === null ? 'var(--muted)' : pct <= 15 || (pace && pace.pacePercent < 75) ? 'var(--warn)' : 'var(--good)';
  let tick = '';
  if (pace) {
    const angle = (-90 + (pace.remainingTimePercent / 100) * 360) * (Math.PI / 180);
    const x1 = (cx + (r - 5) * Math.cos(angle)).toFixed(1), y1 = (cy + (r - 5) * Math.sin(angle)).toFixed(1);
    const x2 = (cx + (r + 5) * Math.cos(angle)).toFixed(1), y2 = (cy + (r + 5) * Math.sin(angle)).toFixed(1);
    tick = `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="var(--text)" stroke-width="2" stroke-linecap="round"/>`;
  }
  const label = pct === null ? '?' : `${Math.round(pct)}%`;
  return `<svg viewBox="0 0 64 64" width="56" height="56" aria-hidden="true">
<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--line)" stroke-width="6"/>
${pct !== null ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${stroke}" stroke-width="6" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 ${cx} ${cy})"/>` : ''}
${tick}
<text x="${cx}" y="${cy + 4}" text-anchor="middle" font-size="12" font-weight="700" fill="var(--text)">${esc(label)}</text>
</svg>`;
}

function cycleChartSvg(cycle: UsageHistoryCycle): string {
  const startMs = Date.parse(cycle.started_at), resetMs = Date.parse(cycle.resets_at), span = Math.max(1, resetMs - startMs);
  const pts = downsamplePoints(cycle.points, 240);
  const w = 420, h = 110, padL = 28, padR = 10, padT = 10, padB = 18;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const coords = pts.map(pt => {
    const t = Math.min(1, Math.max(0, (Date.parse(pt.observed_at) - startMs) / span));
    const yVal = Math.min(100, Math.max(0, pt.remaining_percent));
    const x = padL + t * plotW;
    const y = padT + (1 - yVal / 100) * plotH;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const last = coords[coords.length - 1].split(',');
  return `<svg class="chart-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(cycle.route)} ${esc(cycle.pool)} ${esc(cycle.window)} cycle">
<line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" stroke="var(--line)" stroke-width="1"/>
<line x1="${padL}" y1="${padT + plotH / 2}" x2="${w - padR}" y2="${padT + plotH / 2}" stroke="var(--line)" stroke-width="1" stroke-dasharray="2,3"/>
<line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" stroke="var(--line)" stroke-width="1"/>
<line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT + plotH}" stroke="var(--muted)" stroke-width="1" stroke-dasharray="4,4"/>
<polyline fill="none" stroke="var(--accent)" stroke-width="2" points="${coords.join(' ')}"/>
<circle cx="${last[0]}" cy="${last[1]}" r="3" fill="var(--accent)"/>
<text x="4" y="${padT + 4}" font-size="9" fill="var(--muted)">100%</text>
<text x="8" y="${padT + plotH / 2 + 3}" font-size="9" fill="var(--muted)">50%</text>
<text x="12" y="${padT + plotH}" font-size="9" fill="var(--muted)">0%</text>
<text x="${padL}" y="${h - 4}" font-size="9" fill="var(--muted)">Cycle start</text>
<text x="${w - padR}" y="${h - 4}" text-anchor="end" font-size="9" fill="var(--muted)">Reset</text>
</svg>`;
}

export function renderStatus(view: StatusView, options: RenderOptions): string {
  const at = Date.parse(view.generatedAt) || Date.now();
  const alerts: string[] = [];
  if (view.needsReview.length) alerts.push(`${view.needsReview.length} job(s) need review (${view.needsReview.map(j => j.handle).join(', ')}).`);
  for (const r of view.routes) {
    if (r.cooldownUntil) alerts.push(`${routeName(r.id)} in cooldown until ${when(r.cooldownUntil)}${r.cooldownReason ? ` (${r.cooldownReason})` : ''}.`);
    if (r.usageError) alerts.push(`${routeName(r.id)} last usage read failed: ${r.usageError.kind}${r.usageError.method ? ` (${r.usageError.method})` : ''}.`);
    if (r.resetCredits) {
      const rep = codexExpiringResets(r.resetCredits, 3, at);
      for (const exp of rep.expiring) {
        alerts.push(`${exp.count} Codex banked reset(s) expire in ${formatCompactDuration(exp.remainingMs)} (${when(exp.expiresAt)}).`);
      }
    }
  }
  for (const p of view.healthProblems) alerts.push(`${p.id}: ${p.text}`);

  const routeCards = view.routes.map(r => {
    const resetsReport = r.resetCredits ? codexExpiringResets(r.resetCredits, 3, at) : null;
    const winRows = r.windows.map(w => {
      const pace = formatPaceSummary(w, at);
      const resetIn = w.resets_at && Date.parse(w.resets_at) > at ? `resets in ${formatCompactDuration(Date.parse(w.resets_at) - at)}` : w.resets_at ? `reset ${when(w.resets_at)}` : 'no reset';
      return `<div class="quota-row">${paceRingSvg(w, at)}<div><div><strong>${esc(w.pool)} / ${esc(w.window)}</strong>${w.closed ? ` ${badge('failed', 'closed')}` : ''}</div>
<div class="small">${esc(resetIn)}${pace ? ` · ${esc(pace)}` : ''}</div>
<div class="small">Source: ${esc(w.source)} · ${esc(when(w.observed_at))}${w.stale ? ' · stale observation' : ''}</div></div></div>`;
    }).join('');
    return `<div class="card"><div class="top"><h3>${esc(routeName(r.id))}</h3><span>${badge(r.probeState)}</span></div>
<div class="meta">${r.transport ? `<span>${esc(r.transport)}</span>` : ''}${r.cliVersion ? `<span>${esc(r.cliVersion)}</span>` : ''}<span>running ${r.running}, queued ${r.queued}</span></div>
${r.cooldownUntil ? `<div class="small" style="margin:.35rem 0">${badge('needs_review', 'cooldown')} until ${esc(when(r.cooldownUntil))}</div>` : ''}
${resetsReport && resetsReport.remainingCount > 0 ? `<div class="small" style="margin:.35rem 0">${badge(resetsReport.expiring.length ? 'needs_review' : 'ok', `${resetsReport.remainingCount} banked reset(s)`)}${resetsReport.nextExpiry ? ` next expires ${esc(when(resetsReport.nextExpiry))}` : ''}</div>` : ''}
${r.usageError ? `<div class="small" style="margin:.35rem 0">${badge('failed', 'usage error')} ${esc(r.usageError.kind)}${r.usageError.method ? ` (${esc(r.usageError.method)})` : ''} at ${esc(when(r.usageError.at))}</div>` : ''}
${winRows || '<p class="small">No usage windows recorded.</p>'}</div>`;
  }).join('');

  const weeklyCycles = view.cycles.filter(c => c.points.length >= 2 && (windowLengthMs(c.window) ?? 0) >= 24 * 3600_000);
  const cycleCards = weeklyCycles.map(c => `<div class="card"><div class="top"><h3>${esc(routeName(c.route))}: ${esc(c.pool)} / ${esc(c.window)}</h3><span class="small">${c.points.length} pts</span></div>
<div class="small">Resets ${esc(when(c.resets_at))}</div>${cycleChartSvg(c)}</div>`).join('');

  const jobRows = view.recentJobs.map(j => {
    const room = j.roomHandle ? (options.mode === 'live' ? `<a href="/g/${esc(j.roomHandle.slice(1))}">${esc(j.roomHandle)}</a>` : esc(j.roomHandle)) : '<span class="small">-</span>';
    const job = options.mode === 'live' ? `<a href="/j/${esc(j.handle.slice(1))}">${esc(j.handle)}</a>` : esc(j.handle);
    return `<tr><td>${job}</td><td>${esc(routeName(j.route))}</td><td>${esc(j.model ?? '-')}${j.effort ? ` <span class="small">${esc(j.effort)}</span>` : ''}</td>
<td>${badge(j.status)}${j.verdict ? ` ${badge(j.verdict)}` : ''}</td><td>${esc(duration(j.startedAt, j.finishedAt) || '-')}</td>
<td>${j.costUsd != null ? `$${Number(j.costUsd).toFixed(4)}` : '-'}</td><td>${room}</td><td class="small">${esc(when(j.createdAt))}</td></tr>`;
  }).join('\n');

  const body = `${navBar('status', options)}<div class="crumb">Agent Commons</div><h1>Status and quota</h1>
${alerts.length ? `<div class="alert"><strong>Needs attention</strong><ul>${alerts.map(a => `<li>${esc(a)}</li>`).join('')}</ul></div>` : ''}
<h2>Routes and quota pace</h2>
<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(300px,1fr))">${routeCards || '<p class="small">No routes recorded.</p>'}</div>
${cycleCards ? `<h2>Quota cycle curves</h2><div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(360px,1fr))">${cycleCards}</div>` : ''}
<h2>Active and recent jobs</h2>
<div class="panel" style="overflow-x:auto"><table><thead><tr><th>Job</th><th>Route</th><th>Model</th><th>Status</th><th>Duration</th><th>Cost</th><th>Room</th><th>Created</th></tr></thead>
<tbody>${jobRows || '<tr><td colspan="8">No jobs yet.</td></tr>'}</tbody></table></div>`;
  return page('Agent Commons status', body, footer(options));
}

/** The self-contained snapshot for status-report. */
export function statusReport(home: string, generatedAt = new Date().toISOString()): string {
  const db = openViewerDb(home);
  try {
    return renderStatus(loadStatus(db, home, Date.parse(generatedAt) || Date.now()), { mode: 'snapshot', generatedAt });
  } finally { db.close(); }
}

// ---- live viewer ------------------------------------------------------------------------------------------------

export interface Viewer { url: string; token: string; close(): Promise<void> }

function loadSavedJobRecords(db: DatabaseSync, seq: number) {
  if (!Number.isSafeInteger(seq)) return null;
  const job = db.prepare(`SELECT id,project_id,task_id,room_id,room_round,route,mode,status,prompt,result,base_revision,error,created_at,started_at,
    finished_at,cancel_requested,exit_code,helper_job_id,adapter_version,cost_usd,options FROM jobs WHERE seq=?`).get(seq) as Row | undefined;
  if (!job) return null;
  const options = parse(job.options, {});
  if (sealedGroupResult(options)) {
    job.result = null;
    delete options.air;
  }
  const handle = `j${seq}`;
  const artifact = db.prepare("SELECT id,bytes,sha256 FROM artifacts WHERE id=? AND project_id=? AND kind='diff'")
    .get(options.diff_artifact ?? '', job.project_id) as Row | undefined;
  const task = job.task_id ? db.prepare('SELECT seq,title,next_action FROM tasks WHERE id=? AND project_id=?').get(job.task_id, job.project_id) as Row | undefined : undefined;
  const reviews = db.prepare("SELECT seq,status,consult_verdict,json_extract(options,'$.review_evidence.state') evidence FROM jobs WHERE project_id=? AND trigger='auto_review' AND json_extract(options,'$.review_source_seq')=? ORDER BY seq DESC LIMIT 10").all(job.project_id, seq) as Row[];
  const attempts = Array.isArray(options.patch_attempts) ? options.patch_attempts.slice(0, 10) : [];
  const contextIds = [options.ctx_artifact, options.need_ctx_artifact, ...(Array.isArray(options.patch_contexts) ? options.patch_contexts.slice(0, 10) : [])];
  const contexts = contextIds.flatMap((id, i) => {
    if (typeof id !== 'string') return [];
    const row = db.prepare("SELECT id,name FROM artifacts WHERE id=? AND project_id=? AND kind IN ('job_context','group_evidence')").get(id, job.project_id) as Row | undefined;
    return row ? [{ id: String(row.id), name: String(row.name),
      phase: i === 0 ? 'Initial context' : i === 1 ? 'Context continuation' : `Patch turn evidence ${i - 1}` }] : [];
  });
  const coverageFor = (id: string) => id === options.ctx_artifact ? options.ctx_coverage :
    id === options.need_ctx_artifact ? options.need_ctx_coverage : options.patch_ctx_coverage?.[id];
  return { job, options, handle, artifact, task, reviews, attempts, contexts, coverageFor };
}

const evidenceWord = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/.test(value)
  && redactSecrets(value) === value ? value : null;
const evidenceDate = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;
const errorCode = (value: unknown) => typeof value === 'string' ? evidenceWord(/^[A-Z][A-Z0-9_]{2,79}(?=[:; ]|$)/.exec(value)?.[0]) : null;
const briefText = (value: unknown) => typeof value === 'string'
  ? redactSecrets(value.replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')).trim().slice(0, 240) : '';

function jobBrief(db: DatabaseSync, detail: NonNullable<ReturnType<typeof loadSavedJobRecords>>): string[] {
  const { job, options, handle, artifact, task, reviews, attempts, contexts, coverageFor } = detail;
  const base = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(job.base_revision ?? '') ? job.base_revision : 'Unrecorded';
  const project = shortId(db, 'p', job.project_id);
  const diffHandle = artifact && shortId(db, 'a', artifact.id);
  const checks = attempts.flatMap((attempt: Row) => {
    if (!Number.isSafeInteger(attempt?.turn) || !attempt.check) return [];
    return [`Turn ${attempt.turn} check: ${errorCode(attempt.check.error) ?? (attempt.check.exit_code === 0 ? 'passed' :
      Number.isSafeInteger(attempt.check.exit_code) ? `exit ${attempt.check.exit_code}` : 'status unavailable')}`];
  });
  const next = options.startup_worker?.state === 'unverified'
    ? job.status === 'needs_review' ? 'Verify worker cleanup before considering job settlement.'
      : 'Verify worker cleanup separately. job-settle requires needs_review and cannot clear this job.'
    : briefText(task?.next_action);
  return [
    `Agent Commons handoff ${handle}`,
    `Project: ${project ?? 'Unrecorded'}`, `Task: ${task ? `t${task.seq}` : 'Unlinked'}`,
    `State: ${evidenceWord(job.status) ?? 'unknown'}`, `Route: ${evidenceWord(job.route) ?? 'unknown'}`, `Base revision: ${base}`,
    ...(errorCode(job.error) ? [`Outcome code: ${errorCode(job.error)}`] : []),
    `Saved patch reference: ${diffHandle ?? 'Unavailable'}${diffHandle && options.diff_truncated === true ? ' (partial)' :
      diffHandle && options.diff_truncated === undefined && artifact!.bytes >= SAVED_DIFF_LIMIT ? ' (possibly partial)' : ''}`,
    ...(Number.isSafeInteger(options.diff_omitted_count) && options.diff_omitted_count > 0 ? [`Omitted or partial sections: ${options.diff_omitted_count}`] : []),
    ...checks,
    ...reviews.map(review => `Review j${review.seq}: ${evidenceWord(review.consult_verdict) ?? evidenceWord(review.status) ?? 'unknown'}${evidenceWord(review.evidence) ? ` (patch evidence ${review.evidence})` : ''}`),
    ...contexts.flatMap(context => {
      const ref = shortId(db, 'a', context.id);
      if (!ref) return [];
      const entries = coverageFor(context.id);
      const counts = Array.isArray(entries) ? ['included', 'omitted', 'clipped'].map(state =>
        `${entries.filter(item => item?.state === state).length} ${state}`).join(', ') : 'coverage unavailable';
      return [`${context.phase}: ${ref} (${counts})`];
    }),
    ...(next ? [`Next action: ${next}`] : []),
  ];
}

function jobTriage(db: DatabaseSync, detail: NonNullable<ReturnType<typeof loadSavedJobRecords>>, home: string): string[] {
  const { job, options } = detail;
  const route = db.prepare('SELECT * FROM platform_state WHERE adapter_id=?').get(job.route) as Row | undefined;
  const latest = tableExists(db, 'usage_windows') ? db.prepare(`SELECT observed_at,resets_at,source FROM usage_windows
    WHERE route=? ORDER BY observed_at DESC LIMIT 1`).get(job.route) as Row | undefined : undefined;
  const revision = (() => {
    try { const value = parse(fs.readFileSync(path.join(home, 'current', 'release.json'), 'utf8'), {}).commit;
      return typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value) ? value : 'Unverified'; }
    catch { return 'Unverified'; }
  })();
  const at = Date.now();
  const observed = evidenceDate(latest?.observed_at);
  const transport = job.route === 'antigravity' && route?.probe_state === 'verified'
    ? (route.bin_source === 'acp' ? 'native ACP' : 'guarded helper') : null;
  const usageError = evidenceWord(parse(route?.usage_last_error, {})?.kind);
  const last = evidenceDate(job.finished_at) ? [job.status, evidenceDate(job.finished_at)] :
    evidenceDate(job.started_at) ? ['started', evidenceDate(job.started_at)] : ['queued', evidenceDate(job.created_at)];
  const wait = options.queue_wait;
  const waitTotals = Object.entries(wait?.elapsed_ms ?? {}).flatMap(([reason, elapsed]) =>
    evidenceWord(reason) && typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed >= 0
      ? [`${reason.replaceAll('_', ' ')} ${Math.round(elapsed / 1000)}s`] : []);
  const activeWait = job.status === 'queued' && evidenceWord(wait?.reason) && evidenceDate(wait?.since);
  const execution = options.acp_execution;
  const quota = options.ag_quota_probe;
  const durationLine = (label: string, ms: unknown) =>
    typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? [`${label}: ${(ms / 1000).toFixed(2)}s`] : [];
  return [
    ...jobBrief(db, detail), '', 'Recorded diagnostics',
    `Installed revision: ${revision}`,
    `Last recorded transition: ${evidenceWord(last[0]) ?? 'unknown'} at ${last[1] ?? 'an unknown time'}`,
    ...(activeWait ? [`Current queue gate: ${wait.reason.replaceAll('_', ' ')} since ${activeWait}`] : []),
    ...(waitTotals.length ? [`Observed queue time by gate: ${waitTotals.join(', ')}`] : []),
    ...durationLine('Antigravity quota lookup', quota?.elapsed_ms),
    ...(evidenceWord(quota?.outcome) ? [`Quota outcome: ${evidenceWord(quota.outcome)}`] : []),
    ...durationLine('ACP startup to prompt dispatch', execution?.dispatch_ms),
    ...durationLine('Time from dispatch to first thought', execution?.first_thought_ms),
    ...durationLine('Time from dispatch to first text', execution?.first_text_ms),
    ...durationLine('Time from dispatch to terminal reply', execution?.terminal_reply_ms),
    `Route probe: ${evidenceWord(route?.probe_state) ?? 'unavailable'}${transport ? ` (${transport})` : ''}`,
    `Last recorded CLI version: ${evidenceWord(route?.bin_version ?? route?.cli_version) ?? 'unrecorded'}`,
    ...(/^[a-f0-9]{64}$/.test(route?.binary_sha256 ?? '') ? [`Recorded route fingerprint: ${route?.binary_sha256}`] : []),
    ...(evidenceWord(job.adapter_version) ? [`Job adapter version: ${job.adapter_version}`] : []),
    ...(route && evidenceDate(route.cooldown_until) && Date.parse(route.cooldown_until) > at ? [`Route cooldown until: ${evidenceDate(route.cooldown_until)}`] : []),
    `Latest quota observation: ${latest && observed ? `${observed} (${usageIsStale(latest, at) ? 'stale' : 'recent'}, source ${evidenceWord(latest.source) ?? 'unrecorded'})` : 'unavailable'}`,
    ...(usageError ? [`Quota read diagnostic: ${usageError}`] : []),
    ...(evidenceWord(options.patch_state?.phase) ? [`Recorded patch phase: ${options.patch_state.phase}`] : []),
    ...(job.cancel_requested ? ['Cancellation was requested.'] : []),
    ...(Number.isSafeInteger(job.exit_code) ? [`Recorded exit code: ${job.exit_code}`] : []),
    `Worker cleanup: ${evidenceWord(options.startup_worker?.state) ?? 'unrecorded'}`,
    ...(options.startup_worker?.state === 'unverified' ? ['Cleanup is blocked. A recorded PID is historical evidence.'] : []),
    ...(evidenceWord(options.patch_reconciled_turn?.status) ? [`Recorded helper turn status: ${options.patch_reconciled_turn.status}`] : []),
    ...(job.helper_job_id ? ['A helper job reference was recorded. Current ledger status was not queried.'] : []),
  ];
}

export function renderSavedJob(db: DatabaseSync, home: string, seq: number, file: number | null): string | null {
  const detail = loadSavedJobRecords(db, seq);
  if (!detail) return null;
  const { job, options, handle, artifact, task, reviews, attempts, contexts, coverageFor } = detail;
  let patch: string | null = null;
  if (artifact && artifact.bytes >= 0 && artifact.bytes <= SAVED_DIFF_LIMIT && /^[0-9a-f]{64}$/.test(artifact.sha256)) {
    const file = path.join(home, 'artifacts', artifact.sha256);
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const bytes = Buffer.alloc(artifact.bytes + 1);
        let read = 0;
        while (read < bytes.length) {
          const count = fs.readSync(fd, bytes, read, bytes.length - read, null);
          if (!count) break;
          read += count;
        }
        const content = bytes.subarray(0, read);
        if (read === artifact.bytes && createHash('sha256').update(content).digest('hex') === artifact.sha256)
          patch = content.toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch { /* Missing or unreadable evidence is shown in the review state below. */ }
  }
  const sections = patch === null ? [] : diffSections(patch);
  if (file !== null && (!Number.isSafeInteger(file) || file < 0 || file >= sections.length)) return null;
  const first = file === null ? 0 : Math.floor(file / 100) * 100;
  const index = sections.slice(first, first + 100).map((section, offset) => {
    const i = first + offset;
    return `<li><a href="/j/${seq}?file=${i}#patch">${esc(diffSectionLabel(section))}</a></li>`;
  }).join('');
  const selected = file === null ? patch : sections[file];
  const excerpt = selected === null ? null : Buffer.from(selected);
  const evidence = !options.diff_artifact ? (options.git_diff_error ? 'Patch capture failed.'
    : job.status === 'needs_review' ? 'Interrupted job without a saved patch.' : 'No saved patch was captured.')
    : patch === null ? 'Saved patch artifact is unavailable.'
    : options.diff_truncated === true ? `Partial saved patch.${typeof options.diff_bytes === 'number' ? ` Original size ${options.diff_bytes} bytes.` : ''}`
    : options.diff_truncated === undefined && artifact!.bytes >= SAVED_DIFF_LIMIT ? 'Legacy saved patch may be incomplete.' : 'Saved patch.';
  const outcomes = db.prepare('SELECT kind,detail,created_at FROM job_outcomes WHERE job_id=? ORDER BY id DESC LIMIT 30').all(job.id) as Row[];
  const timeline = [
    ['Queued', job.created_at], ['Started', job.started_at], ['Finished or moved to review', job.finished_at],
    ...(job.cancel_requested ? [['Cancellation requested', (db.prepare("SELECT created_at FROM events WHERE project_id=? AND entity_id=? AND action='job_cancel' ORDER BY seq DESC LIMIT 1").get(job.project_id, job.id) as Row | undefined)?.created_at]] : []),
    ...attempts.map((attempt: Row) => [`Patch turn ${attempt.turn ?? '?'}${attempt.check ? ' recorded a check' : ''}`, null]),
    ...(options.startup_worker ? [[`Startup cleanup: ${options.startup_worker.state}`, options.startup_worker.at]] : []),
    ...outcomes.map(outcome => [`${outcome.kind}${outcome.detail ? ': ' + String(outcome.detail).slice(0, 300) : ''}`, outcome.created_at]),
  ].filter(([, at], i) => at || i > 2).sort((left, right) => (left[1] ?? '\uffff').localeCompare(right[1] ?? '\uffff'));
  const room = job.room_id ? db.prepare('SELECT seq,subject FROM discussions WHERE id=? AND project_id=?').get(job.room_id, job.project_id) as Row | undefined : undefined;
  const post = room && typeof options.seat === 'string' ? db.prepare(`SELECT m.seq FROM messages m, json_each(CASE WHEN json_valid(m.evidence) THEN m.evidence ELSE '[]' END) e
    WHERE m.discussion_id=? AND m.sender_id=? AND m.type='post' AND e.value IN (?,?) ORDER BY m.seq LIMIT 1`)
    .get(job.room_id, 'seat:' + options.seat, handle, job.id) as Row | undefined : undefined;
  const output = typeof options.output_artifact === 'string' ? db.prepare("SELECT id FROM artifacts WHERE id=? AND project_id=? AND kind='job_output'")
    .get(options.output_artifact, job.project_id) as Row | undefined : undefined;
  const outputHandle = output ? shortId(db, 'a', output.id) : null;
  const title = shortText(job.prompt, 145) || handle;
  const request = typeof job.prompt === 'string' && redactSecrets(job.prompt).trim() !== title ? job.prompt : '';
  const showFullRequest = request && !room && request.length <= 700;
  const showPatch = job.mode === 'edit' || !!options.diff_artifact || !!options.git_diff_error;
  const showChecks = attempts.length > 0 || reviews.length > 0 || ![undefined, 'not_applicable'].includes(options.review_evidence?.state);
  const modelEvidence = options.model_evidence;
  const modelSource = modelEvidence?.source === ANTIGRAVITY_RECEIPT_SOURCE
    ? '<p>Model source: Antigravity execution record</p>'
    : modelEvidence?.reason ? `<p>Model verification: ${esc(evidenceWord(modelEvidence.reason))}</p>` : '';
  const modelDetails = modelEvidence ? [
    ['Selected', modelEvidence.selected_model, modelEvidence.selected_effort],
    ['Configured', modelEvidence.configured_model, modelEvidence.configured_effort],
    ['Served', modelEvidence.served_model, modelEvidence.served_effort],
  ].map(([label, model, effort]) =>
    `<p>${label} model: ${esc(evidenceWord(model) ?? 'Unverified')} · Effort: ${esc(evidenceWord(effort) ?? 'Unverified')}</p>`).join('') : '';
  const timing = options.dispatch_timing;
  const timingRows = [
    ['Queued', job.created_at], ['Dispatch claimed', job.started_at],
    ['Local admission finished', timing?.local_admission_finished_at],
    ['Quota lookup started', timing?.quota_lookup_started_at], ['Quota lookup finished', timing?.quota_lookup_finished_at],
    ['Worker started', timing?.worker_started_at], ['Worker request handed off', timing?.worker_handoff_at],
    ['Provider session ready', timing?.session_ready_at], ['Provider request sent', timing?.provider_request_at],
    ['First streamed answer text', timing?.first_output_at], ['Reply received', timing?.provider_reply_at],
    ['Job finished', job.finished_at],
  ];
  const queueDwell = (Object.entries(options.queue_wait?.elapsed_ms ?? {}) as [string, number][])
    .filter(([, ms]) => Number.isFinite(ms))
    .map(([reason, ms]) => `<li>${esc(evidenceWord(reason))} - ${esc(ms)} ms</li>`).join('');
  const timingDetails = timing
    ? fold('Dispatch timing', `<ul>${timingRows.map(([label, at]) => `<li>${esc(label)} - ${esc(at ?? 'Unavailable')}</li>`).join('')}</ul>${queueDwell ? `<p>Observed gate wait</p><ul>${queueDwell}</ul>` : ''}`)
    : '';
  const charge = paidAttemptBilling({ route: job.route, status: job.status, started_at: job.started_at,
    helper_job_id: job.helper_job_id, error: job.error, cost_usd: job.cost_usd, options });
  const known = charge?.known ?? null;
  const charged = known !== null && known > 0n;
  const billing = charge?.unresolved
    ? (known === null ? 'Unknown' : `${recordedUsd(known)} recorded - total unresolved`)
    : charged ? `${recordedUsd(known)} confirmed` : 'No charge';
  const noAnswer = charged && !sealedGroupResult(options) && !job.result && !outputHandle;
  const billingDetails = charge && job.status !== 'completed'
    ? `<p>Billing: ${billing}${noAnswer ? ' - no usable answer recorded' : ''}</p>` : '';
  const quota = options.ag_quota_probe;
  const quotaDetails = quota && Number.isFinite(quota.elapsed_ms)
    ? `<p>Quota lookup: ${esc(quota.elapsed_ms)} ms · ${esc(evidenceWord(quota.outcome) ?? 'Unknown')}${quota.auth_scope === 'local-sign-in' ? ' · Local Antigravity sign-in' : ` · Account binding: ${esc(evidenceWord(quota.account_binding) ?? 'Unverified')}`}${quota.shared === true ? ' · Shared lookup' : ''}</p>` : '';
  const actions = [
    ...(showPatch ? ['<a href="#patch">Saved changes</a>'] : []),
    ...(reviews.length ? [`<a href="/j/${reviews[0].seq}">Review j${reviews[0].seq}</a>`] : []),
    `<a href="/j/${seq}/triage">Job triage</a>`, `<a href="/j/${seq}/handoff.txt">Copyable handoff</a>`,
  ].join('');
  const patchSection = showPatch ? `<section id="patch"><h2>Saved changes</h2><p>${esc(evidence)} ${esc(options.diff_stat ?? '')}</p>
${Array.isArray(options.diff_omitted_files) && options.diff_omitted_files.length ? `<p>Omitted or partial sections (${esc(options.diff_omitted_count ?? options.diff_omitted_files.length)} total):</p><ul>${options.diff_omitted_files.slice(0, 8).map((name: string) => `<li>${esc(name)}</li>`).join('')}</ul>` : ''}
${index ? `<ol start="${first + 1}">${index}</ol>` : ''}
${first > 0 ? `<a href="/j/${seq}?file=${first - 100}#patch">Previous files</a> ` : ''}
${first + 100 < sections.length ? `<a href="/j/${seq}?file=${first + 100}#patch">More files</a>` : ''}
${excerpt ? fold('Patch content', pre(utf8Prefix(excerpt, MAX_EMBED)) + (excerpt.length > MAX_EMBED ? '<p>Display excerpt capped at 300 KiB.</p>' : ''), file !== null) : ''}</section>` : '';
  const checks = showChecks ? fold('Checks and reviews', `
${attempts.map((attempt: Row) => `<p>Turn ${esc(attempt.turn)} check: ${attempt.check ? esc(`${attempt.check.name ?? 'Approved check'} · ${attempt.check.error ?? (attempt.check.exit_code === 0 ? 'passed' : `exit ${attempt.check.exit_code ?? 'unknown'}`)}`) : 'No check result recorded'}</p>`).join('')}
${reviews.map(review => `<p><a href="/j/${review.seq}">Review j${review.seq}</a> ${badge(review.status)} ${esc(review.consult_verdict ?? '')}${review.evidence ? ` · patch evidence ${esc(review.evidence)}` : ''}</p>`).join('')}
${options.review_evidence && options.review_evidence.state !== 'not_applicable' ? `<p>Patch evidence supplied to this review: ${esc(options.review_evidence.state)}.</p>` : ''}`) : '';
  const context = fold('Worker context', `
${Array.isArray(options.ctx) && options.ctx.length ? `<p>Requested: ${esc(options.ctx.slice(0, 30).join(', '))}</p>` : ''}
${Array.isArray(options.need_ctx_added) && options.need_ctx_added.length ? `<p>Added on continuation: ${esc(options.need_ctx_added.slice(0, 30).join(', '))}</p>` : ''}
${contexts.length ? `<ul>${contexts.map(row => {
    const coverage = coverageFor(row.id);
    const source = Array.isArray(coverage) && coverage.length
      ? `<ul>${coverage.slice(0, 30).map((item: Row) => `<li>${esc(item.ref)}${item.lines ? ` · lines ${esc(item.lines)}` : ''} · ${esc(item.state)}${item.reason ? ` · ${esc(item.reason)}` : ''}</li>`).join('')}${coverage.length > 30 ? `<li>${coverage.length - 30} additional entries</li>` : ''}</ul>`
      : ' · Source coverage unavailable';
    return `<li>${esc(row.phase)} · ${artifactLink(shortId(db, 'a', row.id) ?? row.id, { mode: 'live' })} ${esc(row.name)}${source}</li>`;
  }).join('')}</ul>` : '<p>No context artifacts recorded.</p>'}`);
  return page(`${handle} · ${title}`, `<div class="reader">
<a href="/">Back to Activity</a>
<h1 id="request">${esc(title)}</h1>
<div class="meta"><span>Job ${handle} · ${esc(routeName(job.route))}</span>${statusBadge(job.status)}${task ? `<span>t${task.seq} ${esc(task.title)}</span>` : ''}</div>
${room ? `<p><a href="/g/${room.seq}${post ? '#m' + post.seq : ''}">${post ? 'Read post in' : 'Open'} group g${room.seq}: ${esc(shortText(room.subject, 100))}</a></p>` : ''}
${showFullRequest ? `<h2>Full request</h2>${readingText(request)}` : ''}
${job.error ? `<h2 id="error">Saved error</h2>${readingText(job.error)}` : ''}
${job.result ? `<h2 id="answer">${isOutputLimited(job.error) ? 'Saved partial answer' : 'Saved answer'}</h2>${readingText(job.result)}` : (!job.error ? '<p>No saved answer yet.</p>' : '')}
${outputHandle ? `<p><a href="/a/${esc(outputHandle.slice(1))}">Read full saved output</a></p>` : ''}
<nav class="reader-links" aria-label="Job evidence">${actions}</nav>
${request && !showFullRequest ? fold('Full request', readingText(request)) : ''}
${patchSection}${checks}${context}
${fold('Job activity and metadata', `${modelDetails}${modelSource}${quotaDetails}${billingDetails}${timingDetails}<p>Base revision <code>${esc(job.base_revision ?? 'Unavailable')}</code></p><ul>${timeline.map(([label, at]) => `<li>${esc(label)} · ${esc(at ? when(at) : 'Time unavailable')}</li>`).join('')}</ul>`)}
</div>`, footer({ mode: 'live' }));
}

/**
 * Serves the read-only pages on 127.0.0.1. A per-start token (in the printed URL, then an HttpOnly SameSite=Strict
 * cookie) keeps other local pages and processes out, and the Host check blocks DNS rebinding. GET and HEAD only.
 */
export async function startViewer(home: string, port = VIEWER_PORT): Promise<Viewer> {
  const db = openViewerDb(home);
  const token = randomBytes(24).toString('hex');
  const same = (value: string | undefined) => !!value && /^[0-9a-f]{48}$/.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(token));
  const server = http.createServer((request, response) => {
    const send = (status: number, body: string, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", ...headers });
      response.end(request.method === 'HEAD' ? undefined : body);
    };
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    if (![`127.0.0.1:${actualPort}`, `localhost:${actualPort}`].includes(String(request.headers.host ?? ''))) return send(421, 'Wrong host');
    if (request.method !== 'GET' && request.method !== 'HEAD') return send(405, 'Read-only', { allow: 'GET, HEAD' });
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${actualPort}`);
    const key = url.searchParams.get('k') ?? undefined;
    if (same(key)) {
      url.searchParams.delete('k');
      return send(303, '', { location: url.pathname + url.search, 'set-cookie': `acv=${token}; HttpOnly; SameSite=Strict; Path=/` });
    }
    const cookie = /(?:^|;\s*)acv=([0-9a-f]+)/.exec(String(request.headers.cookie ?? ''))?.[1];
    if (!same(cookie)) return send(401, page('Sign-in needed', '<h1>Open the link the viewer printed</h1><p>This viewer only accepts the link with its start key, which the <code>view</code> command printed.</p>', ''));
    try {
      let m: RegExpExecArray | null;
      if (url.pathname === '/') {
        const requestedKind = url.searchParams.get('kind'), number = Number(url.searchParams.get('page'));
        const kind = requestedKind === 'groups' || requestedKind === 'jobs' ? requestedKind : 'all';
        const page = Number.isSafeInteger(number) && number > 0 && number <= Math.floor(Number.MAX_SAFE_INTEGER / ACTIVITY_PAGE_SIZE) ? number : 1;
        return send(200, renderActivity(db, kind, page));
      }
      if (url.pathname === '/status') return send(200, renderStatus(loadStatus(db, home), { mode: 'live' }));
      if (url.pathname === '/tasks') return send(200, renderProjectTasks(db)!);
      if (url.pathname === '/issues' || /^\/issues\/[1-9]\d*$/u.test(url.pathname)) {
        const requested = Number(url.searchParams.get('page'));
        const number = Number.isSafeInteger(requested) && requested > 0 && requested <= Math.floor(Number.MAX_SAFE_INTEGER / issuePageSize) ? requested : 1;
        if (url.pathname === '/issues') return send(200, renderIssues(db, number));
        const id = Number(url.pathname.slice('/issues/'.length));
        const detail = Number.isSafeInteger(id) ? renderIssue(db, id, number) : null;
        return detail ? send(200, detail) : send(404, page('Not found', '<h1>No such issue</h1><p><a href="/issues">All issues</a></p>', ''));
      }
      if ((m = /^\/j\/([1-9]\d*)\/(handoff\.txt|triage)$/.exec(url.pathname))) {
        const detail = loadSavedJobRecords(db, Number(m[1]));
        if (!detail) return send(404, page('Not found', '<h1>No such job</h1>', ''));
        if (m[2] === 'handoff.txt') {
          return send(200, jobBrief(db, detail).join('\n') + '\n', { 'content-type': 'text/plain; charset=utf-8' });
        }
        const lines = jobTriage(db, detail, home);
        return send(200, page(`Triage ${detail.handle}`, `<p><a href="/j/${m[1]}">Job detail</a></p><h1>Triage ${detail.handle}</h1>${pre(lines.join('\n'))}`, footer({ mode: 'live' })));
      }
      if ((m = /^\/j\/([1-9]\d*)$/.exec(url.pathname))) {
        const file = url.searchParams.get('file');
        const detail = renderSavedJob(db, home, Number(m[1]), file === null ? null : /^\d+$/.test(file) ? Number(file) : -1);
        return detail ? send(200, detail) : send(404, page('Not found', '<h1>No such job or file</h1>', ''));
      }
      if ((m = /^\/p\/(\d+)\/tasks$/.exec(url.pathname))) {
        const tasks = renderProjectTasks(db, Number(m[1]), url.searchParams.get('base_job') ?? undefined);
        return tasks ? send(200, tasks) : send(404, page('Not found', '<h1>Project or edit base unavailable</h1><p><a href="/tasks">All projects</a></p>', ''));
      }
      if ((m = /^\/g\/(\d+)$/.exec(url.pathname))) {
        const room = loadRoom(db, 'g' + m[1]);
        return room ? send(200, renderRoom(room, { mode: 'live' })) : send(404, page('Not found', '<h1>No such room</h1><p><a href="/">All rooms</a></p>', ''));
      }
      if ((m = /^\/a\/(\d+)$/.exec(url.pathname))) {
        const view = loadArtifact(db, home, 'a' + m[1]);
        return view ? send(200, renderArtifact(view)) : send(404, page('Not found', '<h1>No such artifact</h1><p><a href="/">All rooms</a></p>', ''));
      }
      return send(404, page('Not found', '<h1>Not found</h1><p><a href="/">All rooms</a></p>', ''));
    } catch (error) {
      return send(500, page('Error', `<h1>Could not read the database</h1>${pre((error as Error).message)}`, ''));
    }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve()); });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return {
    url: `http://127.0.0.1:${actualPort}/?k=${token}`, token,
    close: () => new Promise<void>(resolve => { server.close(() => { try { db.close(); } catch {} resolve(); }); server.closeAllConnections(); }),
  };
}
