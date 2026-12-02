import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { checkSecrets } from './context.ts';
import { fail } from './errors.ts';

export const ISSUE_INBOX = 'issue-inbox';
export const ISSUE_INBOX_FILE = /^\d{4}-\d{2}-\d{2}T\d{9}Z-[a-f0-9]{32}\.json$/u;
const INSTALLATION = 'installation';
const BATCH_SIZE = 100;
const jobCodes = {
  ROUTE_UNAVAILABLE: 'The worker route was unavailable.',
  ROUTE_EXECUTABLE_NOT_FOUND: 'The worker executable could not be found.',
  ACP_BINARY_UNAVAILABLE: 'The Antigravity executable was unavailable.',
  SERVICE_UNCLEAN_STOP: 'Agent Commons restarted with the job still running.',
  HELPER_OUTCOME_UNCLEAR: 'The worker could not confirm the submission outcome.',
  AG_OUTCOME_UNCLEAR: 'Antigravity could not confirm the submission outcome.',
  HELPER_LAUNCH_FAILED: 'The worker helper failed after the request may have been submitted.',
  TOOL_LOOP_FAILED_DURING_REQUEST: 'The worker stopped during an active tool-loop request.',
  UNKNOWN_SPEND: 'The worker could not record the cost of an API request.',
  CONTEXT_FAILED: 'Agent Commons could not prepare the job context.',
  PATCH_EDIT_DIFF_UNAVAILABLE: 'Agent Commons could not collect the edit diff.',
  RESULT_RECORDING_FAILED: 'Agent Commons could not record the job result.',
  JOB_ACCOUNTING_FAILED: 'Agent Commons could not record job accounting.',
} as const;
type JobCode = keyof typeof jobCodes;
const projectJobCodes = new Set<JobCode>(['CONTEXT_FAILED', 'PATCH_EDIT_DIFF_UNAVAILABLE']);
const watchdogChecks = {
  service: ['SERVICE_UNAVAILABLE', 'The watchdog could not reach a ready Agent Commons service.'],
  'service-task': ['SERVICE_TASK_UNAVAILABLE', 'The Agent Commons service task was missing or stopped.'],
  backup: ['OFF_DRIVE_BACKUP_UNHEALTHY', 'The off-drive database backup check failed.'],
  'cloud-backup': ['CLOUD_BACKUP_UNHEALTHY', 'The cloud backup check failed.'],
  'backup-inspection': ['OFF_DRIVE_BACKUP_CHECK_FAILED', 'The watchdog could not complete the off-drive backup check.'],
  'cloud-backup-inspection': ['CLOUD_BACKUP_CHECK_FAILED', 'The watchdog could not complete the cloud backup check.'],
} as const;
type CheckId = keyof typeof watchdogChecks;

export function jobIssueSignal(error: unknown, at: string) {
  const code = typeof error === 'string' ? /^[A-Z][A-Z0-9_]*(?=$|[:; ])/u.exec(error)?.[0] : undefined;
  return code && Object.hasOwn(jobCodes, code) ? JSON.stringify({ code, at }) : undefined;
}

type IssueReport = {
  scope: string;
  source: 'job' | 'watchdog' | 'backup' | 'manual';
  component: string;
  code: string;
  summary: string;
  key: string;
  at: string;
  actorId?: string;
  jobId?: string;
  taskId?: string;
};

export function issueNote(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 300 || /[\x00-\x1f\x7f]/u.test(value))
    return fail('INVALID_ISSUE_NOTE', 400, `${label} must be one line of 1 to 300 characters`);
  checkSecrets(label, value);
  if (/\b(?:authorization\s*:\s*)?(?:bearer|basic)\s+[a-z0-9+/_=.~-]{12,}/iu.test(value))
    return fail('CTX_SECRET', 400, `${label} appears to contain a credential.`);
  if (/(?:\b[a-z]:[\\/]|\S+\\\S+|(?:^|\s)(?:~|\.{1,2})?\/\S+|https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,})/iu.test(value))
    return fail('INVALID_ISSUE_NOTE', 400, `${label} must use a short description and opaque evidence handles`);
  return value.trim();
}

/** Call within the same transaction as the source receipt or import checkpoint. */
function recordIssue(db: DatabaseSync, report: IssueReport): number {
  const { key, scope, source, component, code, summary, at, actorId, jobId, taskId } = report;
  const prior = db.prepare(`SELECT o.issue_id, o.summary, o.job_id, o.task_id, i.code
    FROM issue_occurrences o JOIN issues i ON i.id=o.issue_id WHERE o.source_key=?`).get(key);
  if (prior) {
    if (source === 'manual' && (prior.code !== code || prior.summary !== summary ||
      prior.job_id !== (jobId ?? null) || prior.task_id !== (taskId ?? null)))
      fail('ISSUE_REPORT_CONFLICT', 409, 'This report key was already used with different content.');
    return Number(prior.issue_id);
  }
  const issue = db.prepare(`INSERT INTO issues(scope,source,component,code,summary,first_seen,last_seen)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(scope,source,component,code) DO UPDATE SET last_seen=max(last_seen,excluded.last_seen)
    RETURNING id,status,resolved_at`).get(scope, source, component, code, summary, at, at)!;
  const id = Number(issue.id);
  db.prepare(`INSERT INTO issue_occurrences(issue_id,source_key,at,summary,actor_id,job_id,task_id)
    VALUES(?,?,?,?,?,?,?)`).run(id, key, at, summary, actorId ?? null, jobId ?? null, taskId ?? null);
  const reopen = issue.status === 'resolved' && at > String(issue.resolved_at);
  db.prepare(`UPDATE issues SET first_seen=min(first_seen,?), occurrence_count=occurrence_count+1, version=version+1,
    status=CASE WHEN ? THEN 'open' ELSE status END WHERE id=?`).run(at, Number(reopen), id);
  if (reopen) db.prepare("INSERT INTO issue_events(issue_id,at,action) VALUES(?,?,'reopened')").run(id, at);
  return id;
}

export function reportManualIssue(db: DatabaseSync, scope: string, actorId: string, code: unknown, key: unknown,
  note: unknown, jobId?: string, taskId?: string): number {
  if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{2,63}$/u.test(code))
    return fail('INVALID_ISSUE_CODE', 400, 'Use an uppercase diagnostic code of 3 to 64 characters.');
  checkSecrets('issue code', code);
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/u.test(key))
    return fail('INVALID_ISSUE_KEY', 400, 'Use an opaque report key of up to 80 letters, digits, underscores, or hyphens.');
  checkSecrets('issue key', key);
  // The reporter key is for replay detection only.
  const fingerprint = createHash('sha256').update(JSON.stringify(['manual', scope, actorId, key])).digest('hex');
  return recordIssue(db, { scope, actorId, source: 'manual', component: 'report', code, jobId, taskId,
    key: `manual:${fingerprint}`, at: new Date().toISOString(), summary: issueNote(note, 'Issue summary') });
}

type Transaction = <T>(work: () => T) => T;

export function importJobIssues(db: DatabaseSync, transaction: Transaction): void {
  const jobs = db.prepare(`SELECT id,project_id,route,task_id,issue_signals,issue_imported FROM jobs
    WHERE issue_imported < json_array_length(issue_signals) ORDER BY seq LIMIT ?`).all(BATCH_SIZE);
  for (const job of jobs) {
    try {
      transaction(() => {
        const signals = JSON.parse(String(job.issue_signals)) as ({ code: JobCode; at: string } | null)[];
        for (let index = Number(job.issue_imported); index < signals.length; index++) {
          const signal = signals[index];
          if (!signal || !Object.hasOwn(jobCodes, signal.code) || !Number.isFinite(Date.parse(signal.at))) {
            console.error(JSON.stringify({ event: 'issues.invalid_job_signal', job: job.id, index }));
            continue;
          }
          const { code, at } = signal;
          recordIssue(db, { scope: projectJobCodes.has(code) ? String(job.project_id) : INSTALLATION,
            source: 'job', component: String(job.route), code, summary: jobCodes[code], at,
            key: JSON.stringify(['job', job.id, index]), jobId: String(job.id), taskId: job.task_id ? String(job.task_id) : undefined });
        }
        db.prepare('UPDATE jobs SET issue_imported=? WHERE id=?').run(signals.length, job.id);
      });
    } catch {
      console.error(JSON.stringify({ event: 'issues.job_import_failed', job: job.id }));
    }
  }
}

type JournalEntry = { id: string; at: string } & (
  { kind: 'backup-failed' } | { kind: 'watchdog'; checks: Partial<Record<CheckId, boolean>> }
);

function readJournal(file: string, name: string): JournalEntry | null | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > 4096) return null;
  let entry: JournalEntry;
  try { entry = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!entry || typeof entry.id !== 'string' || !/^[a-f0-9]{32}$/u.test(entry.id) || typeof entry.at !== 'string') return null;
  const time = Date.parse(entry.at);
  if (!Number.isFinite(time) || time > Date.now() + 5 * 60_000) return null;
  const at = new Date(time).toISOString();
  if (name !== `${at.replace(/[:.]/gu, '')}-${entry.id}.json`) return null;
  if (entry.kind === 'backup-failed') return { id: entry.id, at, kind: entry.kind };
  if (entry.kind !== 'watchdog' || !entry.checks || typeof entry.checks !== 'object' || Array.isArray(entry.checks) ||
    Object.entries(entry.checks).some(([key, value]) => !Object.hasOwn(watchdogChecks, key) || typeof value !== 'boolean'))
    return null;
  return { id: entry.id, at, kind: entry.kind, checks: entry.checks };
}

function importWatchdog(db: DatabaseSync, entry: Extract<JournalEntry, { kind: 'watchdog' }>): void {
  const previous = db.prepare('SELECT checked_at, entry_id FROM issue_watchdog_state WHERE id=1').get();
  if (previous && (entry.at < String(previous.checked_at) ||
    (entry.at === previous.checked_at && entry.id <= String(previous.entry_id)))) return;
  for (const [component, unhealthy] of Object.entries(entry.checks)) {
    const [code, summary] = watchdogChecks[component as CheckId];
    const issue = db.prepare("SELECT id,condition_active,status,resolved_at FROM issues WHERE scope=? AND source='watchdog' AND component=? AND code=?")
      .get(INSTALLATION, component, code);
    if (unhealthy && !issue?.condition_active) {
      const id = recordIssue(db, { scope: INSTALLATION, source: 'watchdog', component, code, summary,
        key: JSON.stringify(['watchdog', component, entry.id]), at: entry.at });
      db.prepare('UPDATE issues SET condition_active=1 WHERE id=?').run(id);
    } else if (unhealthy) {
      db.prepare('UPDATE issues SET last_seen=max(last_seen,?) WHERE id=?').run(entry.at, issue!.id);
      // A delayed snapshot can reveal that the condition had already returned at resolution time.
      if (issue!.status === 'resolved' && entry.at > String(issue!.resolved_at)) {
        db.prepare("UPDATE issues SET status='open',version=version+1 WHERE id=?").run(issue!.id);
        db.prepare("INSERT INTO issue_events(issue_id,at,action) VALUES(?,?,'reopened')").run(issue!.id, entry.at);
      }
    } else if (issue?.condition_active) {
      db.prepare('UPDATE issues SET condition_active=0,version=version+1 WHERE id=?').run(issue.id);
      db.prepare("INSERT INTO issue_events(issue_id,at,action) VALUES(?,?,'condition cleared')").run(issue.id, entry.at);
    }
  }
  db.prepare(`INSERT INTO issue_watchdog_state(id,checked_at,entry_id) VALUES(1,?,?)
    ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at,entry_id=excluded.entry_id`).run(entry.at, entry.id);
}

export function importIssueInbox(db: DatabaseSync, transaction: Transaction, home: string): void {
  const dir = path.join(home, ISSUE_INBOX);
  if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) return;
  const names = fs.readdirSync(dir).filter(name => ISSUE_INBOX_FILE.test(name));
  let watchdogBlocked = false;
  for (const name of names.sort().slice(0, BATCH_SIZE)) {
    const file = path.join(dir, name);
    let entry;
    try { entry = readJournal(file, name); }
    catch {
      // The unread entry might precede another watchdog snapshot. Backup runs have independent IDs.
      watchdogBlocked = true;
      console.error(JSON.stringify({ event: 'issues.journal_read_failed', entry: name }));
      continue;
    }
    if (entry === undefined) continue;
    if (!entry) {
      console.error(JSON.stringify({ event: 'issues.invalid_journal_entry', entry: name }));
      try { fs.renameSync(file, `${file}.invalid`); }
      catch { console.error(JSON.stringify({ event: 'issues.journal_quarantine_failed', entry: name })); }
      continue;
    }
    if (entry.kind === 'watchdog' && watchdogBlocked) continue;
    try {
      transaction(() => {
        if (entry.kind === 'watchdog') importWatchdog(db, entry);
        else recordIssue(db, { scope: INSTALLATION, source: 'backup', component: 'scheduled-backup',
          code: 'BACKUP_RUN_FAILED', summary: 'A scheduled backup run failed. See the backup run log.',
          key: JSON.stringify(['backup', entry.id]), at: entry.at });
      });
    } catch {
      if (entry.kind === 'watchdog') watchdogBlocked = true;
      console.error(JSON.stringify({ event: 'issues.journal_import_failed', entry: name }));
      continue;
    }
    try { fs.unlinkSync(file); }
    catch { console.error(JSON.stringify({ event: 'issues.journal_receipt_cleanup_failed', entry: name })); }
  }
}

/** Snapshot pending observations before SQLite, so an entry removed by import is represented in SQLite or here. */
export function snapshotIssueInbox(home: string, payload: string): void {
  const source = path.join(home, ISSUE_INBOX), target = path.join(payload, ISSUE_INBOX);
  if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of fs.readdirSync(source)) {
    if (!ISSUE_INBOX_FILE.test(name)) continue;
    const entry = readJournal(path.join(source, name), name);
    if (!entry) continue;
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, name), JSON.stringify(entry));
  }
}

export function updateIssue(db: DatabaseSync, id: number, version: number, actorId: string,
  update: { status?: unknown; reason?: unknown; evidence?: unknown; taskId?: string }) {
  const issue = db.prepare('SELECT * FROM issues WHERE id=?').get(id);
  if (!issue) return fail('ISSUE_NOT_FOUND', 404);
  if (issue.version !== version) return fail('STALE_ISSUE_VERSION', 409, `Issue i${id} is at version ${issue.version}.`);
  const { status, taskId } = update;
  if (status !== undefined && status !== 'acknowledged' && status !== 'resolved')
    return fail('INVALID_ISSUE_STATUS', 400, 'Use acknowledged or resolved.');
  if ((!status && !taskId) || (status && (issue.status === 'resolved' || status === issue.status)))
    return fail('INVALID_ISSUE_TRANSITION', 409);
  if (status === 'resolved' && issue.condition_active)
    return fail('ISSUE_CONDITION_ACTIVE', 409, 'Wait for a passing watchdog check before resolving this issue.');
  const reason = status === 'resolved' || update.reason !== undefined ? issueNote(update.reason, 'Resolution reason') : null;
  const evidence = status === 'resolved' ? update.evidence : null;
  if (status === 'resolved' && (typeof evidence !== 'string' || !/^(?:[acj][1-9]\d*|(?:rev:)?[0-9a-f]{7,64})$/u.test(evidence)))
    return fail('ISSUE_EVIDENCE_REQUIRED', 400, 'Provide a verification artifact, checkpoint, job handle, or Git revision.');
  if (taskId) {
    const task = db.prepare('SELECT project_id FROM tasks WHERE id=?').get(taskId);
    if (!task || (issue.scope !== INSTALLATION && task.project_id !== issue.scope))
      return fail('ISSUE_TASK_NOT_IN_SCOPE', 400);
  }
  const at = new Date().toISOString();
  db.prepare(`UPDATE issues SET status=coalesce(?,status), version=version+1,
    resolved_at=CASE WHEN ?='resolved' THEN ? ELSE resolved_at END,
    repair_task_id=coalesce(?,repair_task_id) WHERE id=?`).run(status ?? null, status ?? null, at, taskId ?? null, id);
  db.prepare('INSERT INTO issue_events(issue_id,at,action,actor_id,reason,evidence,task_id) VALUES(?,?,?,?,?,?,?)')
    .run(id, at, status ?? 'task linked', actorId, reason, typeof evidence === 'string' ? evidence : null, taskId ?? null);
  return db.prepare('SELECT * FROM issues WHERE id=?').get(id)!;
}
