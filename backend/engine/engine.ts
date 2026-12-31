
import { randomUUID } from 'node:crypto';
import type { Activation, Attempt, Edge, EdgeState, Issue, Json, Ref, RunDetail, RunState, Source, Usage, Values } from '../../contracts/model.ts';
import type { ActivationWait, MockQuota, ScheduleSettings } from '../../contracts/schedule.ts';
import { defaultSchedule, quotaReady } from '../../contracts/schedule.ts';
import { pointerValue } from '../../contracts/structured.ts';
import { canonical, resolveInputs, validatePortValue, validateValue } from '../graph/compile.ts';
import { issueOf, fail } from '../errors.ts';
import { builtinSpecs } from '../executors/builtins.ts';
import type { ExecutionProvider, ExecutionResult } from '../executors/protocol.ts';
import type { CompiledNode } from '../graph/compile.ts';
import type { Action, Plan } from '../graph/plan.ts';
import { edgeKey } from '../ledger/ledger.ts';
import type { Ledger } from '../ledger/ledger.ts';
import { Slots } from './slots.ts';

const time = () => new Date().toISOString();
const pathKey = (path: string[]) => JSON.stringify(path);
const systemUsage: Usage = { source: 'system', modelCalls: 0, inputTokens: null, cachedInputTokens: null,
  outputTokens: null, reasoningTokens: null, reasoningIncludedInOutput: null };
const interrupted: Issue = { code: 'INTERRUPTED_PROCESS', path: '', message: '尝试已登记提交，终态需核对。' };
type Scope = {
  path: string[]; parent?: Activation; attempt?: Attempt; iteration: number;
  inputs?: Map<string, Values>; config?: Map<string, Values>;
};
type Job = {
  id: string; activations: Map<string, Activation>; attempts: Map<string, Attempt>;
  edges: Map<string, EdgeState>; progress: Map<string, number>; failure?: { issue: Issue; path: string[] }; unknown?: boolean;
};
type ScopeOutput = { outputs: Map<string, Values>; done: boolean };
type NodeResult = { state: 'complete'; outputs: Values } | { state: 'skip' | 'wait' };
const isPrefix = (path: string[], candidate: string[]) => path.every((key, index) => candidate[index] === key);

export class Engine {
  private readonly ledger: Ledger;
  private readonly provider: ExecutionProvider;
  private readonly slots: Slots;
  private readonly delta?: (baseline: Ref, value: unknown) => Values;
  private readonly running = new Map<string, Promise<void>>();
  private readonly wakeups = new Map<string, Plan>();
  private readonly cancelers = new Map<string, () => Promise<'unsupported' | 'requested'>>();
  private closing = false;

  constructor(ledger: Ledger, provider: ExecutionProvider, delta?: (baseline: Ref, value: unknown) => Values) {
    this.ledger = ledger;
    this.provider = provider;
    this.delta = delta;
    this.slots = new Slots((key) => this.ledger.resourceBusy(key));
  }

  enqueue(run: RunDetail, plan: Plan) {
    if (this.closing) return;
    if (this.running.has(run.id)) { this.wakeups.set(run.id, plan); return; }
    this.running.set(run.id, Promise.resolve().then(() => this.execute(run.id, plan)).catch((error: unknown) => {
      this.ledger.atomic(() => this.runState(run.id, 'NEEDS_RECONCILIATION', undefined, issueOf(error)));
    }).finally(() => {
      this.running.delete(run.id);
      const next = this.wakeups.get(run.id);
      this.wakeups.delete(run.id);
      const state = this.ledger.state(run.id);
      if (next && (state === 'RUNNING' || state === 'WAITING_HUMAN')) {
        if (state === 'WAITING_HUMAN') this.ledger.atomic(() => this.runState(run.id, 'RUNNING'));
        this.enqueue(this.ledger.get(run.id), next);
      }
    }));
  }

  stopAdmission() { this.closing = true; this.slots.pulse(); }
  async idle() { while (this.running.size) await Promise.all(this.running.values()); }

  pause(id: string) {
    const state = this.ledger.state(id);
    if (state === 'PAUSED_MANUAL' || state === 'PAUSE_REQUESTED') return;
    if (!['CREATED', 'RUNNING', 'WAITING_HUMAN', 'WAITING_BREAKPOINT', 'PAUSED_QUOTA'].includes(state)) {
      fail('RUN_CONTROL_STATE', '/runId', '该运行当前不能暂停');
    }
    this.ledger.atomic(() => this.runState(id, this.running.has(id) ? 'PAUSE_REQUESTED' : 'PAUSED_MANUAL'));
    this.slots.pulse();
  }

  resume(id: string) {
    const state = this.ledger.state(id);
    if (state === 'RUNNING' || state === 'CREATED') return false;
    if (!['PAUSED_MANUAL', 'PAUSED_QUOTA', 'WAITING_BREAKPOINT'].includes(state)) {
      fail('RUN_CONTROL_STATE', '/runId', '请等待安全暂停完成，或处理审批和待核对项');
    }
    if (state === 'PAUSED_QUOTA' && !quotaReady(this.ledger.schedule(id)?.quota)) {
      fail('MOCK_QUOTA_UNAVAILABLE', '/quota', '额度模拟读数仍低于阈值或未知，请更新读数');
    }
    this.ledger.atomic(() => {
      for (const item of this.ledger.waits(id)) {
        if (item.kind === 'breakpoint' && !item.decision) this.ledger.saveWait(id, { ...item, decision: 'continue' });
      }
      this.runState(id, 'RUNNING');
    });
    return true;
  }

  approve(id: string, activationId: string, decision: 'approve' | 'reject', response?: Values) {
    const wait = this.ledger.waits(id).find((item) => item.activationId === activationId && item.kind === 'approval');
    if (!wait) fail('APPROVAL_NOT_FOUND', '/activationId', '找不到正在等待的人工审批');
    if (wait.decision) {
      if (wait.decision !== decision) fail('APPROVAL_DECIDED', '/activationId', '这一轮审批已有记录');
      return false;
    }
    const state = this.ledger.state(id);
    if (!['RUNNING', 'WAITING_HUMAN', 'WAITING_BREAKPOINT', 'PAUSED_MANUAL', 'PAUSE_REQUESTED', 'PAUSED_QUOTA'].includes(state)) {
      fail('RUN_CONTROL_STATE', '/runId', '该运行当前不能接受审批');
    }
    this.ledger.atomic(() => {
      this.ledger.saveWait(id, { ...wait, decision, response });
      if (state === 'WAITING_HUMAN') this.runState(id, 'RUNNING');
    });
    return state === 'RUNNING' || state === 'WAITING_HUMAN';
  }

  quota(id: string, quota: MockQuota) {
    const state = this.ledger.state(id);
    if (['COMPLETED', 'FAILED', 'NEEDS_RECONCILIATION'].includes(state)) fail('RUN_CONTROL_STATE', '/runId', '当前运行已结束或待核对');
    const schedule = this.ledger.schedule(id) ?? defaultSchedule();
    if (!quotaReady(quota) && schedule.quota?.retryAfter && Date.parse(schedule.quota.retryAfter) > Date.now() &&
      canonical(schedule.quota.windows) === canonical(quota.windows) && schedule.quota.thresholdPercent === quota.thresholdPercent) return;
    if (!quotaReady(quota)) quota.retryAfter = new Date(Date.now() + 1000).toISOString();
    this.ledger.atomic(() => {
      this.ledger.saveSchedule(id, { ...schedule, quota });
      this.ledger.event({ runId: id, at: time(), source: 'simulated', type: 'executor.progress',
        payload: { message: quotaReady(quota) ? '额度模拟读数已确认可用' : '额度模拟窗口不足或未知' } });
    });
    this.slots.pulse();
  }

  breakpoints(id: string, paths: string[][]) {
    if (!['CREATED', 'RUNNING', 'PAUSE_REQUESTED', 'PAUSED_MANUAL', 'PAUSED_QUOTA', 'WAITING_HUMAN', 'WAITING_BREAKPOINT']
        .includes(this.ledger.state(id))) fail('RUN_CONTROL_STATE', '/runId', '已结束运行无法更新断点');
    this.ledger.saveSchedule(id, { ...(this.ledger.schedule(id) ?? defaultSchedule()), breakpoints: paths });
  }

  async cancel(id: string, activationId: string) {
    const run = this.ledger.get(id);
    if (!run.activations.some((item) => item.id === activationId)) fail('ACTIVATION_STATE', '/activationId', '找不到该活动');
    const attempt = run.attempts.findLast((item) => item.activationId === activationId);
    const request = attempt && this.cancelers.get(attempt.id);
    if (!request || await request() === 'unsupported') fail('CANCEL_UNAVAILABLE', '/activationId', '当前尝试没有可用的中断能力');
  }

  resolveFailure(id: string, activationId: string, action: 'retry' | 'skip', confirmed: boolean) {
    if (this.running.has(id)) fail('RUN_CONTROL_STATE', '/runId', '请先等待当前活动结算');
    const run = this.ledger.get(id);
    if (run.state !== 'FAILED' && run.state !== 'NEEDS_RECONCILIATION') fail('RUN_CONTROL_STATE', '/runId', '当前运行没有可处理的故障');
    const activation = run.activations.find((item) => item.id === activationId);
    if (!activation || !['FAILED', 'UNKNOWN'].includes(activation.state)) fail('ACTIVATION_STATE', '/activationId', '请选择失败或待核对的活动');
    const attempt = run.attempts.findLast((item) => item.activationId === activation.id);
    const executor = attempt?.executor;
    const idempotent = !executor || this.profile(executor.operation, executor.revisionId).idempotent;
    if ((activation.state === 'UNKNOWN' || (action === 'retry' && !idempotent)) && !confirmed) {
      fail('ATTEMPT_CONFIRMATION', '/confirmed', '核对副作用和外部结果后，请显式确认此操作');
    }
    if (attempt?.phase === 'orchestrating' && run.activations.some((item) =>
      item.id !== activation.id && isPrefix(activation.instancePath, item.instancePath) && ['FAILED', 'UNKNOWN'].includes(item.state))) {
      fail('CHILD_RECONCILIATION_REQUIRED', '/activationId', '请先在内部子图处理失败或待核对的活动');
    }
    const canContinue = !run.activations.some((item) => item.id !== activation.id && item.state === 'UNKNOWN');
    this.ledger.atomic(() => {
      if (attempt) this.ledger.release(attempt.id);
      if (action === 'skip' && attempt?.state === 'RUNNING') {
        attempt.state = 'INTERRUPTED'; attempt.endedAt = time();
        this.ledger.saveAttempt(attempt);
      }
      this.activationState(activation, action === 'skip' ? 'SKIPPED' : 'READY', 'system', action === 'skip' ? attempt : undefined);
      let ancestor = activation.parentActivationId;
      while (ancestor) {
        const parent = run.activations.find((item) => item.id === ancestor)!;
        if (parent.state === 'FAILED') this.activationState(parent, 'PAUSED', 'system', run.attempts.findLast((item) => item.activationId === parent.id));
        ancestor = parent.parentActivationId;
      }
      this.ledger.event({ runId: id, at: time(), activationId, attemptId: attempt?.id, instancePath: activation.instancePath,
        type: 'executor.progress', source: 'system', payload: { message: action === 'retry' ? '操作员确认重试' : '操作员确认跳过' } });
      if (canContinue) this.runState(id, 'RUNNING');
    });
    this.slots.pulse();
    return canContinue;
  }

  async recover(id: string, plan: Plan) {
    const run = this.ledger.get(id);
    const active = run.activations.filter(({ state }) => state === 'RUNNING' || state === 'UNKNOWN');
    for (const activation of active) {
      const attempt = run.attempts.findLast((item) => item.activationId === activation.id && ['RUNNING', 'UNKNOWN'].includes(item.state));
      if (attempt?.phase === 'orchestrating' || attempt?.phase === 'prepared') continue;
      try {
        const implementation = attempt?.executor;
        const node = this.findNode(plan, activation.instancePath);
        if (implementation && attempt && node) {
          const executor = this.provider.resolve(implementation.operation, implementation.revisionId);
          const result = await executor?.reconcile(attempt);
          if (result && typeof result === 'object') {
            this.validateOutput(node, result.outputs);
            this.complete(activation, attempt, result);
            continue;
          }
        }
      } catch { /* Unverifiable receipts keep the attempt in reconciliation. */ }
      if (activation.state === 'UNKNOWN') continue;
      this.ledger.atomic(() => {
        if (attempt) {
          attempt.state = 'UNKNOWN'; attempt.error = interrupted; attempt.endedAt = time();
          this.ledger.saveAttempt(attempt);
        }
        this.activationState(activation, 'UNKNOWN', attempt?.source ?? 'system', attempt);
      });
    }
    if (this.ledger.get(id).activations.some(({ state }) => state === 'UNKNOWN')) {
      this.ledger.atomic(() => this.runState(id, 'NEEDS_RECONCILIATION', undefined, interrupted));
    } else if (run.state === 'PAUSE_REQUESTED' || run.state === 'NEEDS_RECONCILIATION') {
      this.ledger.atomic(() => this.runState(id, 'PAUSED_MANUAL'));
    } else if (run.state === 'CREATED' || run.state === 'RUNNING') this.enqueue(this.ledger.get(id), plan);
  }

  private findNode(plan: Plan, path: string[]): CompiledNode | undefined {
    const [id, ...tail] = path;
    if (!tail.length) return plan.nodes.get(id);
    const action = plan.actions.get(id);
    if (!action || action.type === 'primitive') return;
    return this.findNode(action.graph, action.type === 'container' ? tail.slice(1) : tail);
  }

  private profile(operation: string, revisionId: string) {
    return this.provider.scheduling?.(operation, revisionId) ??
      { resources: [], idempotent: builtinSpecs.some((spec) => spec.implementation.operation === operation) };
  }

  private admitting(job: Job) {
    return !this.closing && !job.failure && !job.unknown && this.ledger.state(job.id) === 'RUNNING';
  }

  private runState(id: string, state: RunState, result?: Record<string, Values>, error?: Issue) {
    if (this.ledger.state(id) === state) return;
    this.ledger.setState(id, state, result);
    this.ledger.event({ runId: id, at: time(), source: 'system', type: 'run.state', payload: { state, result, error } });
  }

  private activationState(activation: Activation, state: Activation['state'], source: Source, attempt?: Attempt) {
    activation.state = state;
    this.ledger.saveActivation(activation);
    this.ledger.event({ runId: activation.runId, activationId: activation.id, attemptId: attempt?.id, instancePath: activation.instancePath,
      at: time(), source, type: 'activation.state', payload: {
        nodeId: activation.nodeId, state, outputs: attempt?.outputs, usage: attempt?.usage, error: attempt?.error,
        inputs: attempt?.inputs, config: attempt?.config,
        elapsedMs: attempt?.endedAt ? Math.max(0, Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt)) : undefined,
      } });
  }

  private edgeState(job: Job, scope: Scope, edge: Edge, state: EdgeState, source: Source = 'system') {
    const key = edgeKey(scope.path, edge.id);
    if (job.edges.get(key) === state) return;
    this.ledger.event({ runId: job.id, at: time(), source, type: 'edge.state', instancePath: scope.path,
      payload: { edgeId: edge.id, state } });
    job.edges.set(key, state);
  }

  private async execute(id: string, plan: Plan) {
    const run = this.ledger.get(id);
    if (run.state === 'CREATED') this.ledger.atomic(() => this.runState(id, 'RUNNING'));
    const progress = new Map(this.ledger.db.prepare(`SELECT attempt_id AS id,
      max(json_extract(document,'$.payload.completed')) AS n FROM run_events WHERE run_id=? AND attempt_id IS NOT NULL
      AND json_extract(document,'$.payload.completed') IS NOT NULL GROUP BY attempt_id`).all(id)
      .map(({ id, n }) => [String(id), Number(n)]));
    const job: Job = { id, activations: new Map(run.activations.map((item) => [pathKey(item.instancePath), item])),
      attempts: new Map(run.attempts.map((item) => [item.activationId, item])), edges: this.ledger.edgeStates(id), progress };
    const { outputs, done } = await this.executeScope(job, plan, { path: [], iteration: 0 });
    this.ledger.atomic(() => {
      if (job.unknown) this.runState(id, 'NEEDS_RECONCILIATION', undefined, interrupted);
      else if (job.failure) this.runState(id, 'FAILED', undefined, job.failure.issue);
      else if (done) {
        const result = Object.fromEntries(plan.order.filter((key) => !plan.nodes.get(key)?.outbound.length && outputs.has(key))
          .map((key) => [key, outputs.get(key)!]));
        this.runState(id, 'COMPLETED', result);
      } else if (this.closing || this.ledger.state(id) === 'PAUSE_REQUESTED') this.runState(id, 'PAUSED_MANUAL');
      else {
        const waits = this.ledger.waits(id).filter((item) => !item.decision);
        if (waits.some((item) => item.kind === 'breakpoint')) this.runState(id, 'WAITING_BREAKPOINT');
        else if (waits.some((item) => item.kind === 'approval')) this.runState(id, 'WAITING_HUMAN');
        else if ([...job.activations.values()].some((item) => item.state === 'WAITING_QUOTA')) this.runState(id, 'PAUSED_QUOTA');
      }
    });
  }

  private scopeActivations(job: Job, plan: Plan, scope: Scope) {
    const created: Activation[] = [];
    const result = new Map(plan.graph.nodes.map((node) => {
      const instancePath = [...scope.path, node.id];
      const key = pathKey(instancePath);
      const saved = job.activations.get(key);
      if (saved) return [node.id, saved];
      const activation: Activation = { schemaVersion: 1, id: randomUUID(), runId: job.id, nodeId: node.id, instancePath,
        parentInstancePath: scope.parent?.instancePath ?? [], parentActivationId: scope.parent?.id, iteration: scope.iteration,
        componentRevision: node.implementation.type === 'component' ? node.implementation.ref : undefined, state: 'WAITING' };
      created.push(activation);
      return [node.id, activation];
    }));
    if (job.activations.size + created.length > 500) fail('ACTIVATION_LIMIT', '/nodes', '运行超过 500 个活动');
    if (created.length) this.ledger.atomic(() => {
      for (const item of created) this.ledger.addActivation(item);
    });
    for (const item of created) job.activations.set(pathKey(item.instancePath), item);
    return result;
  }

  private async executeScope(job: Job, plan: Plan, scope: Scope): Promise<ScopeOutput> {
    const activations = this.scopeActivations(job, plan, scope);
    const outputs = new Map<string, Values>();
    const received = new Map<string, Json>();
    const errors = new Map<string, unknown>();
    const remaining = new Map(plan.order.map((id) => [id, plan.nodes.get(id)!.inbound.length]));
    const ready = plan.order.filter((id) => !remaining.get(id));
    const pending = new Map<string, Promise<{ id: string; result: NodeResult }>>();
    const compare = (a: string, b: string) => (plan.nodes.get(b)!.instance.priority ?? 0) - (plan.nodes.get(a)!.instance.priority ?? 0) ||
      plan.order.indexOf(a) - plan.order.indexOf(b);
    let finished = 0;

    const settle = (id: string, result: NodeResult) => {
      const node = plan.nodes.get(id)!;
      if (result.state === 'wait') {
        if (['FAILED', 'UNKNOWN'].includes(activations.get(id)!.state)) {
          for (const edge of node.outbound) this.edgeState(job, scope, edge, 'BLOCKED');
        }
        return;
      }
      finished++;
      if (result.state === 'complete') outputs.set(id, result.outputs);
      for (const edge of node.outbound) {
        const target = plan.nodes.get(edge.target.nodeId)!;
        if (result.state !== 'complete' || !Object.hasOwn(result.outputs, edge.source.portId) || target.instance.disabled) {
          this.edgeState(job, scope, edge, 'SKIPPED', node.spec.source);
        } else {
          try { received.set(edge.id, this.transfer(job, scope, edge, result.outputs[edge.source.portId], target, node.spec.source)); }
          catch (error) { errors.set(target.instance.id, error); }
        }
        const count = remaining.get(edge.target.nodeId)! - 1;
        remaining.set(edge.target.nodeId, count);
        if (!count) ready.push(edge.target.nodeId);
      }
    };

    while (ready.length || pending.size) {
      while (ready.length) {
        ready.sort(compare);
        const id = ready.shift()!;
        const activation = activations.get(id)!;
        const latest = job.attempts.get(activation.id);
        if (activation.state === 'COMPLETED' && latest?.outputs) settle(id, { state: 'complete', outputs: latest.outputs });
        else if (activation.state === 'SKIPPED') settle(id, { state: 'skip' });
        else if (this.admitting(job)) {
          const node = plan.nodes.get(id)!;
          const invocation = this.executeNode(job, scope, activation, node, plan.actions.get(id)!,
            received, errors.get(id)).then((result) => ({ id, result }));
          pending.set(id, invocation);
        }
      }
      if (pending.size) {
        const { id, result } = await Promise.race(pending.values());
        pending.delete(id);
        settle(id, result);
      }
    }
    return { outputs, done: finished === plan.nodes.size };
  }

  private transfer(job: Job, scope: Scope, edge: Edge, initial: Json, target: CompiledNode, source: Source) {
    const wasDelivered = job.edges.get(edgeKey(scope.path, edge.id)) === 'DELIVERED';
    if (!wasDelivered) {
      this.edgeState(job, scope, edge, 'AVAILABLE', source);
      this.edgeState(job, scope, edge, 'TRANSFERRING', source);
    }
    let value = initial;
    try {
      if (edge.transfer.mode === 'select') value = Object.fromEntries(Object.entries(edge.transfer.fields).map(([key, pointer]) => {
        const field = pointerValue(initial, pointer);
        if (field === undefined) fail('FIELD_MISSING', '/edges/' + edge.id, '选择映射缺少字段 ' + pointer);
        return [key, field];
      }));
      if (edge.transfer.mode === 'delta') {
        if (!this.delta) fail('DELTA_UNAVAILABLE', '/edges/' + edge.id, '数据目录不可用');
        value = this.delta(edge.transfer.baseline, value);
      }
      const input = target.spec.inputs.find(({ id }) => id === edge.target.portId)!;
      if (input.merge === 'list') validateValue(input.schema.items ?? {}, value, '/edges/' + edge.id);
      else validatePortValue(input, value, '/edges/' + edge.id);
    } catch (error) {
      this.edgeState(job, scope, edge, 'BLOCKED', source);
      throw error;
    }
    this.edgeState(job, scope, edge, 'DELIVERED', source);
    return value;
  }

  private waiting(job: Job, activation: Activation, kind: ActivationWait['kind']) {
    let wait = this.ledger.waits(job.id).find((item) => item.activationId === activation.id && item.kind === kind);
    if (!wait) {
      wait = { activationId: activation.id, instancePath: activation.instancePath, kind, createdAt: time() };
      this.ledger.saveWait(job.id, wait);
    }
    if (!wait.decision) {
      const state = kind === 'approval' ? 'WAITING_HUMAN' : 'WAITING_BREAKPOINT';
      if (activation.state !== state) this.activationState(activation, state, 'system');
    }
    return wait;
  }

  private breakpoint(job: Job, activation: Activation, paths: string[][]) {
    if (!paths.some((path) => pathKey(path) === pathKey(activation.instancePath))) return false;
    const stop = this.ledger.atomic(() => {
      if (this.waiting(job, activation, 'breakpoint').decision) return false;
      this.runState(job.id, 'WAITING_BREAKPOINT');
      return true;
    });
    if (stop) this.slots.pulse();
    return stop;
  }

  private async executeNode(job: Job, scope: Scope, activation: Activation, node: CompiledNode, action: Action,
    received: Map<string, Json>, deliveryError: unknown): Promise<NodeResult> {
    const operation = action.type === 'primitive' ? action.implementation.operation : undefined;
    const source = operation ? builtinSpecs.find((item) => item.implementation.operation === operation)?.source ?? node.spec.source : 'system';
    const prior = job.attempts.get(activation.id);
    let attempt: Attempt | undefined;
    let release: (() => void) | undefined;
    const settings = () => this.ledger.schedule(job.id) ?? defaultSchedule();
    const suspend = (): NodeResult => ({ state: 'wait' });
    let finalizing = false;
    try {
      if (activation.state === 'UNKNOWN') { job.unknown = true; return suspend(); }
      if (activation.state === 'FAILED') {
        job.failure ??= { path: activation.instancePath, issue: prior?.error ?? issueOf(undefined) };
        return suspend();
      }
      if (deliveryError) throw deliveryError;
      const context = node.instance.disabled ? undefined : resolveInputs(node, received, scope.inputs?.get(activation.nodeId), scope.config?.get(activation.nodeId));
      if (!context || context.skipped) {
        this.ledger.atomic(() => this.activationState(activation, 'SKIPPED', source));
        return { state: 'skip' };
      }
      const schedule = settings();
      if (this.breakpoint(job, activation, schedule.breakpoints)) return suspend();
      const manual = operation === 'human-approval';
      const decision = manual ? this.ledger.atomic(() => this.waiting(job, activation, 'approval')) : undefined;
      if (decision && !decision.decision) return suspend();
      const quotaApplies = operation === 'mock-agent';
      const quotaBlocked = () => quotaApplies && !quotaReady(settings().quota);
      if (quotaBlocked()) {
        if (activation.state !== 'WAITING_QUOTA') this.ledger.atomic(() => this.activationState(activation, 'WAITING_QUOTA', 'simulated'));
        return suspend();
      }
      const external = action.type === 'primitive' && !manual;
      const resources = external ? this.profile(action.implementation.operation, action.implementation.revisionId).resources : [];
      if (activation.state !== 'READY' && !(prior?.phase === 'orchestrating')) {
        this.ledger.atomic(() => this.activationState(activation, 'READY', source));
      }
      if (external) {
        release = await this.slots.take({ run: job.id, keys: resources, limit: schedule.concurrency,
          priority: node.instance.priority ?? 0, admit: () => this.admitting(job) && !quotaBlocked() });
        if (!release) {
          if (quotaBlocked() && this.admitting(job)) this.ledger.atomic(() => this.activationState(activation, 'WAITING_QUOTA', 'simulated'));
          return suspend();
        }
      }
      if (!this.admitting(job)) return suspend();
      if (external && this.breakpoint(job, activation, settings().breakpoints)) return suspend();
      if (prior?.phase === 'orchestrating' || (prior?.phase === 'prepared' && prior.state === 'RUNNING')) {
        attempt = { ...prior, state: 'RUNNING', error: undefined, endedAt: undefined };
        const reopened = attempt;
        this.ledger.atomic(() => { this.ledger.saveAttempt(reopened); this.activationState(activation, 'RUNNING', source, reopened); });
      } else {
        const id = randomUUID();
        attempt = { schemaVersion: 1, id, activationId: activation.id, number: (prior?.number ?? 0) + 1, source,
          inputs: context.inputs, config: context.config, parentAttemptId: scope.attempt?.id, startedAt: time(), state: 'RUNNING',
          phase: external ? 'prepared' : 'orchestrating', executor: external ? action.implementation : undefined, requestId: external ? id : undefined };
        const started = attempt;
        this.ledger.atomic(() => { this.ledger.startAttempt(started); this.activationState(activation, 'RUNNING', source, started); });
      }
      job.attempts.set(activation.id, attempt);

      let result: ExecutionResult | undefined;
      if (action.type !== 'primitive') result = await this.invokeScope(job, action, activation, attempt);
      else if (manual && decision) {
        const approved = decision.decision === 'approve';
        result = { outputs: { ...(approved ? { go: true } : {}), review: { approved, source: 'operator', response: decision.response ?? {} } },
          usage: systemUsage };
      } else {
        const executor = this.provider.resolve(action.implementation.operation, action.implementation.revisionId);
        if (!executor) fail('EXECUTOR_UNAVAILABLE', '/nodes/' + activation.nodeId, '没有可用的固定版本执行器');
        const prepared = await executor.prepare({ activation, inputs: attempt.inputs, config: attempt.config,
          bypassCache: schedule.bypassCache.includes(activation.instancePath.join('/')) });
        if (this.admitting(job) && !quotaBlocked() && !this.breakpoint(job, activation, settings().breakpoints)) {
          const submitted = attempt;
          this.ledger.atomic(() => {
            const fresh = settings();
            if (quotaApplies && fresh.quota) {
              this.ledger.saveSchedule(job.id, { ...fresh, quota: { ...fresh.quota,
                windows: fresh.quota.windows.map((item) => ({ ...item, remaining: item.remaining! - 1 })) } });
            }
            this.ledger.acquire(resources, submitted.id);
            submitted.phase = 'submitted';
            this.ledger.saveAttempt(submitted);
          });
          const handle = await executor.start(prepared, submitted);
          this.cancelers.set(submitted.id, () => executor.cancel(handle));
          try {
            for await (const event of executor.events(handle)) this.progress(job, activation, submitted, event.message);
            result = await executor.finish(handle);
          } finally {
            this.cancelers.delete(submitted.id);
          }
        }
      }
      if (!result) {
        if (activation.state === 'WAITING_BREAKPOINT') return suspend();
        const ownFailure = job.failure && isPrefix(activation.instancePath, job.failure.path);
        const saved = attempt;
        this.ledger.atomic(() => {
          if (ownFailure && job.failure) {
            saved.state = 'FAILED'; saved.error = job.failure.issue; saved.endedAt = time();
            this.ledger.saveAttempt(saved);
          }
          const state = ownFailure ? 'FAILED' : quotaBlocked() ? 'WAITING_QUOTA' : external ? 'READY' : 'PAUSED';
          this.activationState(activation, state, source, saved);
        });
        return suspend();
      }
      this.validateOutput(node, result.outputs);
      finalizing = true;
      const completed = this.complete(activation, attempt, result);
      job.attempts.set(activation.id, completed);
      return { state: 'complete', outputs: result.outputs };
    } catch (error) {
      const issue = finalizing ? { code: 'PUBLICATION_UNCONFIRMED', path: '', message: '成果发布尚未确认，请核对本次尝试。' } : issueOf(error);
      const uncertain = finalizing || issue.code === 'EXTERNAL_UNKNOWN';
      if (uncertain) job.unknown = true;
      else job.failure ??= { issue, path: activation.instancePath };
      const failed = attempt && { ...attempt, state: uncertain ? 'UNKNOWN' as const : 'FAILED' as const, endedAt: time(), error: issue };
      this.ledger.atomic(() => {
        if (failed) {
          this.ledger.saveAttempt(failed);
          if (!uncertain) this.ledger.release(failed.id);
        }
        this.activationState(activation, uncertain ? 'UNKNOWN' : 'FAILED', source, failed);
      });
      if (failed) job.attempts.set(activation.id, failed);
      this.slots.pulse();
      return suspend();
    } finally { release?.(); }
  }

  private validateOutput(node: CompiledNode, outputs: Values) {
    for (const port of node.spec.outputs) {
      if (!Object.hasOwn(outputs, port.id)) {
        if (port.category === 'control') continue;
        fail('OUTPUT_MISSING', '/outputs/' + port.id, '执行器未返回已登记输出');
      }
      validatePortValue(port, outputs[port.id], '/outputs/' + port.id);
    }
    if (Object.keys(outputs).some((key) => !node.spec.outputs.some((port) => port.id === key))) {
      fail('OUTPUT_UNDECLARED', '/outputs', '执行器返回未登记输出');
    }
    if (Buffer.byteLength(JSON.stringify(outputs)) > 65_536) fail('OUTPUT_LIMIT', '/outputs', '节点输出超过 64 KiB');
  }

  private complete(activation: Activation, attempt: Attempt, result: ExecutionResult): Attempt {
    const completed: Attempt = { ...attempt, outputs: result.outputs, usage: result.usage, endedAt: time(), state: 'COMPLETED' };
    this.ledger.atomic(() => {
      result.commit?.();
      this.ledger.saveAttempt(completed);
      this.ledger.saveUsage(completed, result.usage);
      this.ledger.release(completed.id);
      this.activationState(activation, 'COMPLETED', result.usage.source, completed);
    });
    return completed;
  }

  private progress(job: Job, activation: Activation, attempt: Attempt, message: string, count?: { completed: number; total: number }) {
    this.ledger.event({ runId: job.id, at: time(), source: attempt.source, activationId: activation.id,
      attemptId: attempt.id, instancePath: activation.instancePath, type: 'executor.progress', payload: { message, ...count } });
  }

  private async invokeScope(job: Job, action: Exclude<Action, { type: 'primitive' }>, activation: Activation, attempt: Attempt): Promise<ExecutionResult | undefined> {
    const scope: Scope = { parent: activation, attempt, path: activation.instancePath, iteration: activation.iteration };
    if (action.type === 'composite') {
      const inputs = new Map<string, Values>();
      const config = new Map<string, Values>();
      for (const { portId, target } of action.revision.boundaryInputs) {
        if (Object.hasOwn(attempt.inputs, portId)) inputs.set(target.nodeId, { ...inputs.get(target.nodeId), [target.portId]: attempt.inputs[portId] });
      }
      for (const { fieldId, targets } of action.revision.exposedParamBindings) {
        if (!Object.hasOwn(attempt.config, fieldId)) continue;
        for (const target of targets) config.set(target.nodeId, { ...config.get(target.nodeId), [target.fieldId]: attempt.config[fieldId] });
      }
      const inner = await this.executeScope(job, action.graph, { ...scope, inputs, config });
      if (!inner.done) return;
      const outputs = Object.fromEntries(action.revision.boundaryOutputs.flatMap(({ portId, source }) => {
        const record = inner.outputs.get(source.nodeId);
        return record && Object.hasOwn(record, source.portId) ? [[portId, record[source.portId]]] : [];
      }));
      return { outputs, usage: systemUsage };
    }
    const inputList = action.mode === 'map' ? attempt.inputs.items as Json[] : undefined;
    const total = inputList?.length ?? Number(attempt.config.iterations);
    let count = 0;
    const report = () => {
      if (total && count > (job.progress.get(attempt.id) ?? -1)) {
        this.progress(job, activation, attempt, '已完成 ' + count + ' / ' + total, { completed: count, total });
        job.progress.set(attempt.id, count);
      }
    };
    report();
    const iteration = async (index: number, value: Json) => {
      const round = index + 1;
      const body = await this.executeScope(job, action.graph, { ...scope, iteration: round,
        path: [...scope.path, 'iteration-' + round], inputs: new Map([['body', { value }]]) });
      if (!body.done) return { done: false as const };
      const output = body.outputs.get('body');
      if (!output || !Object.hasOwn(output, 'value')) fail('CONTAINER_OUTPUT', '/outputs/value', '循环体未交付 value');
      count++;
      report();
      return { done: true as const, value: output.value };
    };
    if (inputList) {
      const results = await Promise.allSettled(inputList.map((value, index) => iteration(index, value)));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      const rows = results.flatMap((result) => result.status === 'fulfilled' && result.value.done ? [result.value.value] : []);
      return rows.length === total ? { outputs: { items: rows }, usage: systemUsage } : undefined;
    }
    let value = attempt.inputs.value;
    for (let index = 0; index < total; index++) {
      const step = await iteration(index, value);
      if (!step.done) return;
      value = step.value;
    }
    return { outputs: { value }, usage: systemUsage };
  }
}
