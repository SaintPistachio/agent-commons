import fs from 'node:fs';
import path from 'node:path';
import type { Store, Json } from './store.ts';
import type { Active, DispatchPhase, RunContext, RunnerOptions } from './adapters/types.ts';
import { adapter, adapterIds, allAdapters } from './adapters/registry.ts';
import { editDiff, stopChild, worktreeGit, worktreeChangedFiles } from './adapters/shared.ts';
import { CommonsError } from './errors.ts';
import { AIR_WORKER_PRIMER, AIR_PATCH_PRIMER } from './air/primer.ts';
import { fenceUntrustedData, resolveContextRoot } from './context.ts';
import { roomTranscriptRange, type WorkloadPromptBytes } from './group-review.ts';
import { launchPatchEdit } from './patch-edit.ts';
import { removePatchCheck } from './patch-check.ts';

export { fenceUntrustedData } from './context.ts';

// Platform code lives in v2/src/adapters; these names stay exported here for existing callers.
export type { RouteCommand, RunnerOptions } from './adapters/types.ts';
export { resolveClaude } from './adapters/claude.ts';
export { resolveCodex } from './adapters/codex.ts';
export { resolveOpenAIHelper } from './adapters/openai-api.ts';
export { resolveAntigravity } from './adapters/antigravity.ts';

/** Runs queued jobs inside the service (so they outlive the app that submitted them), one platform adapter per route. */
export class Runner {
  private readonly active = new Map<string, Active>();
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private wake?: NodeJS.Immediate;
  private readonly workChanged = (_id: string, action: string, status: string) => {
    const submitted = action === 'job_submit' && status === 'queued';
    const freed = (action === 'job_status' || action === 'job_settle') && ['completed', 'failed', 'cancelled', 'needs_review'].includes(status);
    if ((!submitted && !freed) || !this.timer || this.wake) return;
    this.wake = setImmediate(() => {
      this.wake = undefined;
      try {
        if (this.timer && this.store.hasPendingDispatch()) this.tick();
      } catch (error) {
        // Keep the periodic poll active if this opportunistic wake cannot read the queue.
        console.error(JSON.stringify({ event: 'runner.wake_failed', error: String(error) }));
      }
    });
  };
  private readonly store: Store;
  private readonly home: string;
  private readonly options: RunnerOptions;
  constructor(store: Store, home: string, options: RunnerOptions = {}) {
    this.store = store; this.home = home; this.options = options;
    this.store.experimentalGroupPrompt = options.experimentalGroupPrompt;
  }

  /** Marks jobs left running by a previous service process for review, then starts polling. */
  start(): void {
    const reconciling = allAdapters().filter(a => a.reconcile).map(a => a.capabilities.id);
    // Jobs a graceful stop() recorded for review have not been asked yet (read before the loop below adds more).
    const stopped = this.store.unreconciledJobs(reconciling);
    for (const job of this.store.legacyRecoveryPids()) {
      if (job.options?.patch_state?.phase !== 'check')
        this.store.annotateJob(job.id, { startup_worker: { state: 'unverified', prior_pid: job.pid, at: new Date().toISOString() } });
      this.store.updateJob(job.id, { pid: null });
    }
    for (const job of this.store.runningJobs()) {
      // A PID saved by another service instance is historical evidence, never a termination target.
      if (job.pid && job.options?.patch_state?.phase !== 'check') {
        this.store.annotateJob(job.id, { startup_worker: { state: 'unverified', prior_pid: job.pid, at: new Date().toISOString() } });
      }
      this.store.updateJob(job.id, { status: 'needs_review', error: 'SERVICE_STOPPED_DURING_JOB',
        issue_signal: 'SERVICE_UNCLEAN_STOP', pid: null, finished_at: new Date().toISOString() });
      // The platform may still know the outcome (for the API: ask the helper's ledger; never a resubmission).
      this.reconcile(job);
    }
    for (const job of stopped) this.reconcile(job);
    for (const job of this.store.unresolvedPatchChecks()) this.reconcilePatchCheck(job);
    this.timer = setInterval(() => this.tick(), this.options.tickMs ?? 2000);
    this.timer.unref();
    if (this.options.eventDrivenWake !== false) this.store.jobEvents.on('job', this.workChanged);
    this.tick();
  }
  private reconcile(job: Json): void {
    const route = adapter(job.route);
    if (route?.reconcile) void route.reconcile(job, { store: this.store, options: this.options, home: this.store.home });
  }

  private reconcilePatchCheck(job: Json): void {
    const state = job.options.patch_state;
    const name = `ac-check-${job.id}-${state.turn}`;
    try {
      if (state.container !== name || typeof state.docker !== 'string' || !path.isAbsolute(state.docker)) return;
      if (removePatchCheck(state.docker, path.join(this.home, 'jobs', job.id), name))
        this.store.annotateJob(job.id, { patch_state: { ...state, phase: 'check_stopped' } });
    } catch { /* Leave an unconfirmed check visible in needs_review. */ }
  }

  /** Stops polling and ends running jobs; they are recorded as needs_review, never re-run. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.store.jobEvents.off('job', this.workChanged);
    if (this.wake) clearImmediate(this.wake);
    this.wake = undefined;
    for (const [id, active] of this.active) {
      active.reason = 'SERVICE_STOPPED_DURING_JOB';
      clearTimeout(active.timer);
      if (active.child) stopChild(active.child);
      try { active.cleanup?.(); } catch { /* best effort */ }
      let extra: Json = {};
      try { extra = active.stopFields?.() ?? {}; } catch { /* best effort */ }
      this.finish(id, 'needs_review', { ...extra, error: active.reason });
    }
  }

  tick(): void {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const job of this.store.runningJobs()) {
        const active = this.active.get(job.id);
        if (job.cancel_requested && active && !active.reason) { active.reason = 'CANCELLED'; if (active.child) stopChild(active.child); try { active.cleanup?.(); } catch { /* best effort */ } }
      }
      this.store.progressGroupWorkloads();
      // Read on every pass, so an operator's `limits` change applies without a restart.
      const { routes: limits, global: globalLimit } = this.limits();
      for (let job = this.store.claimQueuedJob(limits, globalLimit); job; job = this.store.claimQueuedJob(limits, globalLimit)) {
        try { this.launch(job); }
        catch (error) {
          // Setup failed before a worker was tracked (nothing was started or submitted): do not leave the job running.
          if (!this.active.has(job.id)) this.finish(job.id, 'failed', { error: 'LAUNCH_FAILED: ' + String((error as Error)?.message ?? error).slice(0, 300) });
        }
      }
    } catch (error) {
      console.error(JSON.stringify({ event: 'runner.tick_failed', error: String((error as Error)?.message ?? error) }));
    } finally { this.ticking = false; }
  }

  /**
   * This pass's limits. Per route: operator override ?? routeLimits (a test seam that replaces the adapter defaults, as
   * before) ?? the adapter default. Global: operator setting ?? globalLimit option ?? 3.
   */
  limits(): { routes: Record<string, number>; global: number } {
    const effective = this.store.effectiveLimits(allAdapters().map(a => a.capabilities.id), this.options.globalLimit);
    return { routes: this.options.routeLimits ? { ...this.options.routeLimits, ...effective.overrides } : effective.routes, global: effective.global };
  }

  private observeWorkerReply(id: string, reply?: Json): void {
    if (reply) {
      try {
        const job = this.store.jobRecord(id);
        const route = job && adapter(job.route);
        if (job && route?.usage) this.store.recordUsage(job.route, route.usage(reply), 'reply');
      } catch (error) {
        console.error(JSON.stringify({ event: 'runner.usage_failed', job: id, error: String((error as Error)?.message ?? error).slice(0, 300) }));
        this.reportJobIssue(id, 'JOB_ACCOUNTING_FAILED');
      }
      try {
        const job = this.store.jobRecord(id);
        const route = job && adapter(job.route);
        const consumption = route?.consumption?.(reply);
        if (job && consumption) this.store.recordConsumption(job.route, consumption.family, consumption.rows, id);
      } catch (error) {
        console.error(JSON.stringify({ event: 'runner.consumption_failed', job: id, error: String((error as Error)?.message ?? error).slice(0, 300) }));
        this.reportJobIssue(id, 'JOB_ACCOUNTING_FAILED');
      }
    }
  }

  private finish(id: string, status: string, fields: Json = {}, reply?: Json): void {
    this.observeWorkerReply(id, reply);
    this.active.delete(id);
    this.attachEditDiff(id);
    const job = this.store.jobRecord(id);
    if (job?.options?.patch_edit && job.workdir) fields = { ...fields, changed_files: this.changedFiles(job, job.workdir) };
    if (status === 'completed' && job?.options?.patch_edit && !job.options.diff_artifact) {
      status = job.options.git_diff_error ? 'needs_review' : 'failed';
      fields = { ...fields, result: null, error: job.options.git_diff_error ? 'PATCH_EDIT_DIFF_UNAVAILABLE' : 'PATCH_EDIT_NO_DIFF' };
    }
    this.store.updateJob(id, { ...fields, status, pid: null, finished_at: new Date().toISOString() });
  }
  /** An edit job's changes against its starting commit (new files included) become a diff artifact with a short stat. */
  private attachEditDiff(id: string): void {
    const job = this.store.jobRecord(id);
    if (!job || job.mode !== 'edit' || !job.workdir || !job.base_revision || !fs.existsSync(job.workdir)) return;
    try {
      const diff = editDiff(job.workdir, job.base_revision, job.options?.git_dir, !!job.options?.patch_edit);
      if (diff) this.store.attachDiff(id, diff.patch, diff.stat);
    } catch (error) {
      const msg = String((error as Error)?.message ?? error).slice(0, 300);
      console.error(JSON.stringify({ event: 'runner.diff_failed', job: id, error: msg }));
      try { this.store.annotateJob(id, { git_diff_error: msg }); } catch { /* best effort */ }
      if (!job.options?.patch_edit) this.reportJobIssue(id, 'PATCH_EDIT_DIFF_UNAVAILABLE');
    }
  }

  private reportJobIssue(id: string, code: string): void {
    try { this.store.recordJobIssue(id, code); }
    catch { console.error(JSON.stringify({ event: 'issues.job_signal_failed', job: id, code })); }
  }
  /** The worker's prompt: the protocol primer, the resolved context (ctx=), then the request. */
  private workerPrompt(job: Json, bytes?: WorkloadPromptBytes): string {
    const o = job.options ?? {}, parts: string[] = [];
    const primer = o.proto === 'air' ? AIR_WORKER_PRIMER : o.proto === 'patch' ? AIR_PATCH_PRIMER : '';
    if (primer) parts.push(primer);
    if (o.ctx_artifact) {
      const ctxText = this.store.artifactContent(o.ctx_artifact) ?? (() => { throw new Error('the job context artifact is missing'); })();
      // Only frozen evidence is stable across jobs. Peer text below always has its own fresh fence.
      parts.push(fenceUntrustedData(ctxText, o.experimental_group_prompt ? o.evidence_nonce : undefined));
      if (bytes) bytes.evidence = Buffer.byteLength(ctxText);
    }
    let reqPrompt = String(job.prompt ?? '');
    const range = roomTranscriptRange(reqPrompt, o.room_transcript_range);
    if (range) {
      const [start, end] = range;
      const discussion = reqPrompt.slice(start, end);
      reqPrompt = reqPrompt.slice(0, start) + fenceUntrustedData(discussion) + reqPrompt.slice(end);
      if (bytes) bytes.discussion = Buffer.byteLength(discussion);
    }
    const prompt = parts.length ? [...parts, '@request\n' + reqPrompt].join('\n\n') : reqPrompt;
    if (bytes) {
      bytes.primer = Buffer.byteLength(primer);
      bytes.total = Buffer.byteLength(prompt);
    }
    return prompt;
  }

  private launch(job: Json): void {
    const refusal = this.store.queuedWorkerRefusal(job) ?? this.store.groupDispatchRefusal(job);
    if (refusal) return this.store.failBeforeDispatch(job.id, refusal);
    try { this.store.workerProjectRoot(job); }
    catch (error) {
      if (error instanceof CommonsError) return this.store.failBeforeDispatch(job.id, error.code);
      throw error;
    }
    const editRefusal = this.store.queuedEditRefusal(job);
    if (editRefusal) return this.store.failBeforeDispatch(job.id, editRefusal);
    const dir = path.join(this.home, 'jobs', job.id);
    fs.mkdirSync(dir, { recursive: true });
    const route = adapter(job.route);
    if (!route) return this.finish(job.id, 'failed', { error: 'ROUTE_UNAVAILABLE: ' + job.route });
    // The CLI version the last probe saw, so results can be compared across CLI updates.
    const version = this.store.platformState(job.route)?.cli_version;
    if (version) this.store.updateJob(job.id, { adapter_version: version });
    // Only the runner can vouch for local admission. Provider admission may happen inside a helper.
    const timings: Partial<Record<DispatchPhase | 'local_admission_finished_at', string>> = {
      local_admission_finished_at: new Date().toISOString(),
    };
    this.store.annotateJob(job.id, { dispatch_timing: timings });
    const markPhase = (phase: DispatchPhase) => {
      if (timings[phase]) return;
      timings[phase] = new Date().toISOString();
      this.store.annotateJob(job.id, { dispatch_timing: timings });
    };
    const ctx: RunContext = {
      store: this.store, home: this.home, options: this.options, dir, markPhase,
      finish: (status, fields, reply) => {
        if (typeof fields?.result === 'string' && fields.result) markPhase('provider_reply_at');
        this.finish(job.id, status, fields, reply);
      },
      usage: () => this.store.usageFor(job.route),
      annotate: options => this.store.annotateJob(job.id, options),
      reviewFamily: () => this.store.reviewFamily(job),
      track: active => {
        this.active.set(job.id, active);
        if (active.child?.pid) markPhase('worker_started_at');
      },
      active: () => this.active.get(job.id),
      prepareWorkdir: () => this.prepareWorkdir(job),
      changedFiles: cwd => this.changedFiles(job, cwd),
    };
    const promptBytes = job.options?.workload ? { primer: 0, evidence: 0, discussion: 0, total: 0 } : undefined;
    let prompt: string;
    try { prompt = this.workerPrompt(job.options?.patch_edit ? { ...job, options: { ...job.options, proto: null } } : job, promptBytes); }
    catch (error) { return this.finish(job.id, 'failed', { error: 'CONTEXT_FAILED: ' + String((error as Error).message).slice(0, 300) }); }
    if (promptBytes) this.store.annotateJob(job.id, { sent_prompt_chars: prompt.length, workload_prompt_bytes: promptBytes });
    if (job.options?.patch_edit) launchPatchEdit(job, route, ctx, { prompt, fence: fenceUntrustedData,
      observe: reply => this.observeWorkerReply(job.id, reply) });
    else route.launch({ ...job, prompt }, ctx);
  }

  /** Advice uses the selected cwd. Edit gets a new, isolated worktree based on that checkout's HEAD. */
  private prepareWorkdir(job: Json): string {
    const projectRoot = this.store.workerProjectRoot(job);
    const root = job.options?.cwd ? resolveContextRoot(projectRoot, job.options.cwd, [this.home]) : projectRoot;
    if (job.mode === 'advice') { this.store.updateJob(job.id, { workdir: root }); return root; }
    const refusal = this.store.queuedEditRefusal(job);
    if (refusal) throw new CommonsError('TASK_PREREQUISITES_BLOCKED', refusal, 409);
    this.store.assertJobRepository(job.project_id, root);
    const base = job.options?.edit_base ?? job.options?.patch_edit?.base ?? worktreeGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) throw new Error('The job base is not a commit ID.');
    const branch = `ac/job-${job.id.slice(0, 8)}`, workdir = path.join(this.home, 'worktrees', job.id);
    fs.mkdirSync(path.dirname(workdir), { recursive: true });
    worktreeGit(root, ['worktree', 'add', '--no-checkout', '--no-track', '-b', branch, workdir, base]);
    this.store.updateJob(job.id, { workdir, branch });
    const gitDir = worktreeGit(workdir, ['rev-parse', '--absolute-git-dir']);
    this.store.annotateJob(job.id, { git_dir: gitDir });
    worktreeGit(workdir, ['reset', '--hard', '--no-recurse-submodules', base], gitDir);
    this.store.updateJob(job.id, { base_revision: base });
    return workdir;
  }

  private changedFiles(job: Json, cwd: string): string[] {
    const latest = this.store.jobRecord(job.id);
    try { return worktreeChangedFiles(cwd, latest?.base_revision, latest?.options?.git_dir, !!latest?.options?.patch_edit); }
    catch (error) {
      const msg = String((error as Error)?.message ?? error).slice(0, 300);
      console.error(JSON.stringify({ event: 'runner.changed_files_failed', job: job.id, error: msg }));
      try { this.store.annotateJob(job.id, { git_inspect_error: msg }); } catch { /* best effort */ }
      return [];
    }
  }
}
