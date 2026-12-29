
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Activation, Attempt, EventDraft, Layout, RunDetail, RunEvent, RunState, RunSummary, Values, WorkflowRevision,
} from '../../contracts/model.ts';
import { WorkbenchError } from '../errors.ts';
import { migrate, sqliteCheck, transaction } from './sqlite.ts';

const decode = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const summaryCols = `id, project_id AS projectId, workflow_id AS workflowId, revision_id AS revisionId,
  name, state, created_at AS createdAt, model_calls AS modelCalls`;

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

  create(workflow: WorkflowRevision, layout: Layout): RunDetail {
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

  state(id: string): RunState {
    const row = this.db.prepare('SELECT state FROM runs WHERE id=?').get(id);
    if (!row) throw new WorkbenchError('RUN_NOT_FOUND', '/runId', '运行不存在', 404);
    return row.state as RunState;
  }

  setState(id: string, state: RunState, result?: Record<string, Values>) {
    this.db.prepare('UPDATE runs SET state=?, result=? WHERE id=?')
      .run(state, result ? JSON.stringify(result) : null, id);
  }

  list(): RunSummary[] {
    return this.db.prepare('SELECT ' + summaryCols + ' FROM runs ORDER BY created_at DESC, rowid DESC LIMIT 100')
      .all() as unknown as RunSummary[];
  }

  interrupted(): string[] {
    return this.db.prepare("SELECT id FROM runs WHERE state IN ('CREATED', 'RUNNING')").all().map((row) => String(row.id));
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
      ...(result === null ? {} : { result: decode<Record<string, Values>>(result) }),
    };
  }
}
