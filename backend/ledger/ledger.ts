
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Activation, Attempt, EdgeState, EventDraft, Layout, RunDetail, RunEvent, RunState, RunSummary, Usage, Values, WorkflowRevision,
} from '../../contracts/model.ts';
import type { ActivationWait, ScheduleSettings } from '../../contracts/schedule.ts';
import { WorkbenchError } from '../errors.ts';
import { migrate, sqliteCheck, transaction } from './sqlite.ts';

const decode = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const summaryCols = `id, project_id AS projectId, workflow_id AS workflowId, revision_id AS revisionId,
  name, COALESCE(dispatch_state, state) AS state, created_at AS createdAt, model_calls AS modelCalls`;

export class Ledger {
  readonly db: DatabaseSync;
  readonly diagnostics: ReturnType<typeof sqliteCheck>;
  private readonly lock: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.lock = new DatabaseSync(path + '.owner');
    try { this.lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
    catch {
      this.lock.close();
      throw new Error('数据库已经由另一个工作台进程使用。');
    }
    try {
      this.db = new DatabaseSync(path);
      try {
        this.diagnostics = sqliteCheck(this.db);
        migrate(this.db);
      } catch (error) {
        this.db.close();
        throw error;
      }
    } catch (error) {
      this.lock.close();
      throw error;
    }
  }

  close() {
    this.db.close();
    this.lock.close();
  }

  atomic<T>(callback: () => T): T { return transaction(this.db, callback); }

  event(draft: EventDraft) {
    const { lastInsertRowid } = this.db.prepare(
      'INSERT INTO run_events(run_id, activation_id, attempt_id, document) VALUES (?, ?, ?, ?)',
    ).run(draft.runId, draft.activationId ?? null, draft.attemptId ?? null, JSON.stringify(draft));
    return Number(lastInsertRowid);
  }

  events(id: string, after: number): RunEvent[] {
    const rows = this.db.prepare('SELECT seq, document FROM run_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT 100').all(id, after);
    return rows.map((row) => ({ ...decode<EventDraft>(row.document), schemaVersion: 1, seq: Number(row.seq) }));
  }

  create(workflow: WorkflowRevision, layout: Layout, schedule?: ScheduleSettings): RunDetail {
    const createdAt = new Date().toISOString();
    const fixed = { ...workflow, revisionId: randomUUID() };
    const id = randomUUID();
    const activations: Activation[] = fixed.nodes.map((node) => ({
      schemaVersion: 1, id: randomUUID(), runId: id, nodeId: node.id, instancePath: [node.id],
      componentRevision: node.implementation.type === 'component' ? node.implementation.ref : undefined,
      parentInstancePath: [], iteration: 0, state: 'WAITING',
    }));

    this.atomic(() => {
      this.db.prepare('INSERT INTO workflow_revisions VALUES (?, ?, ?, ?)')
        .run(fixed.projectId, fixed.workflowId, fixed.revisionId, JSON.stringify(fixed));
      this.db.prepare(`INSERT INTO runs(id, project_id, workflow_id, revision_id, name, state, created_at, layout)
        VALUES (?, ?, ?, ?, ?, 'CREATED', ?, ?)`)
        .run(id, fixed.projectId, fixed.workflowId, fixed.revisionId, fixed.name, createdAt, JSON.stringify(layout));
      for (const activation of activations) this.addActivation(activation);
      if (schedule) this.saveSchedule(id, schedule);
      this.event({ runId: id, at: createdAt, source: 'system', type: 'run.state', payload: { state: 'CREATED' } });
    });
    return this.get(id);
  }

  saveActivation(activation: Activation) {
    this.db.prepare('UPDATE activations SET document=? WHERE id=?').run(JSON.stringify(activation), activation.id);
  }

  addActivation(activation: Activation) {
    this.db.prepare('INSERT INTO activations VALUES (?, ?, ?, ?, ?, ?)').run(
      activation.id, activation.runId, activation.parentActivationId ?? null,
      JSON.stringify(activation.instancePath), activation.iteration, JSON.stringify(activation),
    );
  }

  startAttempt(attempt: Attempt) {
    this.db.prepare('INSERT INTO attempts VALUES (?, ?, ?, ?, ?)')
      .run(attempt.id, attempt.activationId, attempt.parentAttemptId ?? null, attempt.number, JSON.stringify(attempt));
  }

  saveAttempt(attempt: Attempt) {
    this.db.prepare('UPDATE attempts SET document=? WHERE id=?').run(JSON.stringify(attempt), attempt.id);
  }

  saveUsage(attempt: Attempt, data: Usage) {
    const inserted = this.db.prepare('INSERT OR IGNORE INTO attempt_usage VALUES (?, ?)').run(attempt.id, JSON.stringify(data));
    if (inserted.changes && data.modelCalls) this.db.prepare(`UPDATE runs SET model_calls=model_calls+? WHERE id=(
      SELECT run_id FROM activations WHERE id=?)`).run(data.modelCalls, attempt.activationId);
  }

  schedule(id: string) {
    const row = this.db.prepare('SELECT document FROM run_schedules WHERE run_id=?').get(id);
    return row && decode<ScheduleSettings>(row.document);
  }

  saveSchedule(id: string, schedule: ScheduleSettings) {
    this.db.prepare(`INSERT INTO run_schedules VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET document=excluded.document`)
      .run(id, JSON.stringify(schedule));
  }

  waits(id: string) {
    return this.db.prepare('SELECT document FROM activation_waits WHERE run_id=? ORDER BY rowid').all(id)
      .map(({ document }) => decode<ActivationWait>(document));
  }

  saveWait(runId: string, wait: ActivationWait) {
    this.db.prepare(`INSERT INTO activation_waits VALUES (?, ?, ?, ?) ON CONFLICT(activation_id, kind) DO UPDATE SET document=excluded.document`)
      .run(wait.activationId, runId, wait.kind, JSON.stringify(wait));
  }

  resourceBusy(key: string) {
    return !!this.db.prepare('SELECT 1 FROM resource_leases WHERE resource_key=?').get(key);
  }

  acquire(keys: string[], attemptId: string) {
    for (const key of keys) this.db.prepare('INSERT INTO resource_leases VALUES (?, ?)').run(key, attemptId);
  }

  release(attemptId: string) {
    this.db.prepare('DELETE FROM resource_leases WHERE attempt_id=?').run(attemptId);
  }

  edgeStates(id: string) {
    const rows = this.db.prepare(`WITH edge_events AS (
      SELECT document, row_number() OVER (PARTITION BY coalesce(json_extract(document,'$.instancePath'),'[]'),
        json_extract(document,'$.payload.edgeId') ORDER BY seq DESC) AS rank
      FROM run_events WHERE run_id=? AND json_extract(document,'$.type')='edge.state'
    ) SELECT document FROM edge_events WHERE rank=1`).all(id);
    return new Map(rows.map(({ document }) => {
      const event = decode<Extract<EventDraft, { type: 'edge.state' }>>(document);
      return [edgeKey(event.instancePath ?? [], event.payload.edgeId), event.payload.state as EdgeState] as const;
    }));
  }

  state(id: string): RunState {
    const row = this.db.prepare('SELECT COALESCE(dispatch_state, state) AS state FROM runs WHERE id=?').get(id);
    if (!row) throw new WorkbenchError('RUN_NOT_FOUND', '/runId', '运行不存在', 404);
    return row.state as RunState;
  }

  setState(id: string, state: RunState, result?: Record<string, Values>) {
    const overlay = state.startsWith('PAUSE') || state.startsWith('WAITING') ? state : null;
    this.db.prepare('UPDATE runs SET state=?, dispatch_state=?, result=? WHERE id=?')
      .run(overlay ? 'RUNNING' : state, overlay, result ? JSON.stringify(result) : null, id);
  }

  list(): RunSummary[] {
    return this.db.prepare('SELECT ' + summaryCols + ' FROM runs ORDER BY created_at DESC, rowid DESC LIMIT 100')
      .all() as unknown as RunSummary[];
  }

  interrupted(): string[] {
    return this.db.prepare("SELECT id FROM runs WHERE state IN ('CREATED', 'RUNNING', 'NEEDS_RECONCILIATION')").all().map((row) => String(row.id));
  }

  get(id: string): RunDetail {
    const row = this.db.prepare(`SELECT ${summaryCols}, layout, result FROM runs WHERE id=?`).get(id);
    if (!row) throw new WorkbenchError('RUN_NOT_FOUND', '/runId', '运行不存在', 404);
    const { layout, result, ...summary } = row;
    const workflow = this.db.prepare(
      'SELECT content FROM workflow_revisions WHERE project_id=? AND workflow_id=? AND revision_id=?',
    ).get(String(row.projectId), String(row.workflowId), String(row.revisionId));
    const activations = this.db.prepare('SELECT document FROM activations WHERE run_id=? ORDER BY rowid').all(id);
    const attempts = this.db.prepare(`SELECT attempts.document FROM attempts
      JOIN activations ON activations.id=attempts.activation_id WHERE activations.run_id=? ORDER BY attempts.rowid`).all(id);
    return {
      ...summary as unknown as RunSummary,
      workflow: decode<WorkflowRevision>(workflow?.content), layout: decode<Layout>(layout),
      activations: activations.map((item) => decode<Activation>(item.document)),
      attempts: attempts.map((item) => decode<Attempt>(item.document)),
      schedule: this.schedule(id), waits: this.waits(id),
      resources: this.db.prepare(`SELECT resource_key AS key, attempt_id AS attemptId FROM resource_leases l
        JOIN attempts t ON t.id=l.attempt_id JOIN activations a ON a.id=t.activation_id WHERE a.run_id=?`)
        .all(id).map(({ key, attemptId }) => ({ key: String(key), attemptId: String(attemptId) })),
      ...(result === null ? {} : { result: decode<Record<string, Values>>(result) }),
    };
  }
}

export const edgeKey = (path: string[], id: string) => JSON.stringify([...path, id]);
