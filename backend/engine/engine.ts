
import { randomUUID } from 'node:crypto';
import type { Activation, Attempt, Edge, EdgeState, Issue, Json, RunDetail, RunState, Source, Usage, Values } from '../../contracts/model.ts';
import { issueOf, fail } from '../errors.ts';
import { builtinSpecs } from '../executors/builtins.ts';
import type { ExecutionProvider, ExecutionResult } from '../executors/protocol.ts';
import { resolveInputs, validatePortValue } from '../graph/compile.ts';
import type { Action, Plan } from '../graph/plan.ts';
import type { Ledger } from '../ledger/ledger.ts';

const time = () => new Date().toISOString();
const controlUsage: Usage = {
  source: 'system', modelCalls: 0, inputTokens: null, cachedInputTokens: null,
  outputTokens: null, reasoningTokens: null, reasoningIncludedInOutput: null,
};
type Scope = {
  path: string[]; parent?: Activation; attempt?: Attempt; iteration: number;
  inputs?: Map<string, Values>; config?: Map<string, Values>;
};
type Budget = { count: number };

export class Engine {
  private readonly ledger: Ledger;
  private readonly provider: ExecutionProvider;
  private queue: Promise<void> = Promise.resolve();

  constructor(ledger: Ledger, provider: ExecutionProvider) {
    this.ledger = ledger;
    this.provider = provider;
  }

  enqueue(run: RunDetail, plan: Plan) {
    this.queue = this.queue.then(() => this.execute(run, plan)).catch((error: unknown) => {
      console.error('运行账本更新失败', error);
      this.recover(run.id);
    }).catch((error: unknown) => console.error('无法记录待对账状态', error));
  }

  idle() { return this.queue; }

  private runState(id: string, state: RunState, result?: Record<string, Values>, error?: Issue) {
    this.ledger.setState(id, state, result);
    this.ledger.event({ runId: id, at: time(), source: 'system', type: 'run.state', payload: { state, result, error } });
  }

  private activationState(activation: Activation, state: Activation['state'], source: Source, attempt?: Attempt) {
    activation.state = state;
    this.ledger.saveActivation(activation);
    this.ledger.event({
      runId: activation.runId, activationId: activation.id, attemptId: attempt?.id, instancePath: activation.instancePath,
      at: time(), source, type: 'activation.state', payload: {
        nodeId: activation.nodeId, state, outputs: attempt?.outputs, usage: attempt?.usage, error: attempt?.error,
        inputs: attempt?.inputs, config: attempt?.config,
        elapsedMs: attempt?.endedAt ? Math.max(0, Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt)) : undefined,
      },
    });
  }

  private edgeState(runId: string, edge: Edge, state: EdgeState, source: Source = 'system', scope?: Scope) {
    this.ledger.event({ runId, at: time(), source, type: 'edge.state', instancePath: scope?.path,
      payload: { edgeId: edge.id, state } });
  }

  recover(id: string) {
    const run = this.ledger.get(id);
    if (run.state !== 'CREATED' && run.state !== 'RUNNING') return;
    const issue = { code: 'INTERRUPTED_PROCESS', path: '', message: '服务退出前未记录运行终态，需要核对。' };
    this.ledger.atomic(() => {
      for (const activation of run.activations) {
        if (activation.state !== 'RUNNING') continue;
        const attempt = run.attempts.findLast((item) => item.activationId === activation.id && item.state === 'RUNNING');
        if (attempt) {
          attempt.state = 'UNKNOWN';
          attempt.endedAt = time();
          attempt.error = issue;
          this.ledger.saveAttempt(attempt);
        }
        this.activationState(activation, 'UNKNOWN', attempt?.source ?? 'system', attempt);
      }
      const states = new Map(run.activations.filter((a) => !a.parentActivationId).map((a) => [a.nodeId, a.state]));
      for (const edge of run.workflow.edges) {
        const target = states.get(edge.target.nodeId);
        if (target === 'WAITING' || target === 'READY') this.edgeState(id, edge, 'BLOCKED');
      }
      this.runState(id, 'NEEDS_RECONCILIATION', undefined, issue);
    });
  }

  private async execute(run: RunDetail, plan: Plan) {
    this.ledger.atomic(() => this.runState(run.id, 'RUNNING'));
    try {
      const outputs = await this.executeScope(run.id, plan, { path: [], iteration: 0 }, { count: 0 }, run.activations);
      const result = Object.fromEntries(plan.order.filter((id) => !plan.nodes.get(id)?.outbound.length && outputs.has(id))
        .map((id) => [id, outputs.get(id)!]));
      this.ledger.atomic(() => this.runState(run.id, 'COMPLETED', result));
    } catch (error) {
      this.ledger.atomic(() => this.runState(run.id, 'FAILED', undefined, issueOf(error)));
    }
  }

  private async executeScope(runId: string, plan: Plan, scope: Scope, budget: Budget, existing?: Activation[]) {
    if ((budget.count += plan.nodes.size) > 500) fail('ACTIVATION_LIMIT', '/nodes', '本次预览执行超过 500 个活动');
    const activations = existing ?? plan.graph.nodes.map((node): Activation => ({
      schemaVersion: 1, id: randomUUID(), runId, nodeId: node.id, instancePath: [...scope.path, node.id],
      parentInstancePath: scope.parent?.instancePath ?? [], parentActivationId: scope.parent?.id, iteration: scope.iteration,
      componentRevision: node.implementation.type === 'component' ? node.implementation.ref : undefined, state: 'WAITING',
    }));
    if (!existing) this.ledger.atomic(() => {
      for (const activation of activations) this.ledger.addActivation(activation);
    });
    const byNode = new Map(activations.map((activation) => [activation.nodeId, activation]));
    const outputs = new Map<string, Values>();
    for (const id of plan.order) {
      const activation = byNode.get(id)!;
      const node = plan.nodes.get(id)!;
      const action = plan.actions.get(id)!;
      const source = action.type === 'primitive'
        ? builtinSpecs.find((item) => item.implementation.operation === action.implementation.operation)?.source ?? node.spec.source
        : 'system';
      let attempt: Attempt | undefined;
      try {
        const context = node.instance.disabled ? undefined : resolveInputs(node, outputs, scope.inputs?.get(id), scope.config?.get(id));
        if (!context || context.skipped) {
          this.ledger.atomic(() => {
            this.activationState(activation, 'SKIPPED', source);
            for (const edge of node.inbound) this.edgeState(runId, edge, 'BLOCKED', source, scope);
          });
          continue;
        }
        this.ledger.atomic(() => this.activationState(activation, 'READY', source));
        const started: Attempt = {
          schemaVersion: 1, id: randomUUID(), activationId: activation.id, number: 1, source,
          inputs: context.inputs, config: context.config, parentAttemptId: scope.attempt?.id, state: 'RUNNING', startedAt: time(),
        };
        this.ledger.atomic(() => {
          this.ledger.startAttempt(started);
          this.activationState(activation, 'RUNNING', source, started);
          for (const edge of context.delivered) this.edgeState(runId, edge, 'DELIVERED', plan.nodes.get(edge.source.nodeId)?.spec.source, scope);
          for (const edge of context.blocked) this.edgeState(runId, edge, 'BLOCKED', source, scope);
        });
        attempt = started;
        const result = await this.invoke(action, activation, started, budget);
        for (const port of node.spec.outputs) {
          if (!Object.hasOwn(result.outputs, port.id)) {
            if (port.category === 'control') continue;
            fail('OUTPUT_MISSING', '/outputs/' + port.id, '执行器未返回已登记输出');
          }
          validatePortValue(port, result.outputs[port.id], '/outputs/' + port.id);
        }
        if (Object.keys(result.outputs).some((key) => !node.spec.outputs.some((port) => port.id === key))) {
          fail('OUTPUT_UNDECLARED', '/outputs', '执行器返回未登记输出');
        }
        if (Buffer.byteLength(JSON.stringify(result.outputs)) > 65_536) fail('OUTPUT_LIMIT', '/outputs', '预览输出超过 64 KiB');
        const completed: Attempt = { ...attempt, ...result, endedAt: time(), state: 'COMPLETED' };
        this.ledger.atomic(() => {
          this.ledger.saveAttempt(completed);
          this.activationState(activation, 'COMPLETED', source, completed);
          for (const edge of node.outbound) this.edgeState(runId, edge,
            Object.hasOwn(result.outputs, edge.source.portId) ? 'AVAILABLE' : 'BLOCKED', source, scope);
        });
        outputs.set(id, result.outputs);
      } catch (error) {
        const issue = issueOf(error);
        this.ledger.atomic(() => {
          if (attempt) {
            attempt = { ...attempt, state: 'FAILED', endedAt: time(), error: issue };
            this.ledger.saveAttempt(attempt);
          }
          this.activationState(activation, 'FAILED', source, attempt);
          for (const other of byNode.values()) {
            if (other.state === 'WAITING') this.activationState(other, 'SKIPPED', 'system');
          }
          for (const edge of plan.graph.edges) {
            if ((edge.target.nodeId === id && !attempt) || byNode.get(edge.target.nodeId)?.state === 'SKIPPED') {
              this.edgeState(runId, edge, 'BLOCKED', 'system', scope);
            }
          }
        });
        throw error;
      }
    }
    return outputs;
  }

  private async invoke(action: Action, activation: Activation, attempt: Attempt, budget: Budget): Promise<ExecutionResult> {
    const scope: Scope = { parent: activation, attempt, path: activation.instancePath, iteration: activation.iteration };
    if (action.type === 'primitive') {
      const executor = this.provider.resolve(action.implementation.operation, action.implementation.revisionId);
      if (!executor) fail('EXECUTOR_UNAVAILABLE', '/nodes/' + activation.nodeId, '没有可用的固定版本执行器');
      const prepared = await executor.prepare({ activation, inputs: attempt.inputs, config: attempt.config });
      const handle = await executor.start(prepared, attempt);
      for await (const event of executor.events(handle)) {
        this.ledger.event({
          runId: activation.runId, at: time(), source: attempt.source, activationId: activation.id, attemptId: attempt.id,
          instancePath: activation.instancePath, type: 'executor.progress', payload: { message: event.message },
        });
      }
      return executor.finish(handle);
    }
    if (action.type === 'composite') {
      const inputs = new Map<string, Values>();
      const config = new Map<string, Values>();
      const assign = (map: Map<string, Values>, nodeId: string, key: string, val: Json) =>
        map.set(nodeId, { ...map.get(nodeId), [key]: val });
      for (const { portId, target } of action.revision.boundaryInputs) {
        if (Object.hasOwn(attempt.inputs, portId)) assign(inputs, target.nodeId, target.portId, attempt.inputs[portId]);
      }
      for (const { fieldId, targets } of action.revision.exposedParamBindings) {
        if (!Object.hasOwn(attempt.config, fieldId)) continue;
        for (const target of targets) assign(config, target.nodeId, target.fieldId, attempt.config[fieldId]);
      }
      const inner = await this.executeScope(activation.runId, action.graph, { ...scope, inputs, config }, budget);
      const outputs = Object.fromEntries(action.revision.boundaryOutputs.flatMap(({ portId, source }) => {
        const record = inner.get(source.nodeId);
        return record && Object.hasOwn(record, source.portId) ? [[portId, record[source.portId]]] : [];
      }));
      return { outputs, usage: controlUsage };
    }
    const inputList = action.mode === 'map' ? attempt.inputs.items as Json[] : undefined;
    const iterations = inputList?.length ?? Number(attempt.config.iterations);
    const results: Json[] = [];
    let value = attempt.inputs.value;
    for (let index = 0; index < iterations; index++) {
      const iteration = index + 1;
      const body = await this.executeScope(activation.runId, action.graph, {
        ...scope, iteration, path: [...scope.path, 'iteration-' + iteration],
        inputs: new Map([['body', { value: inputList ? inputList[index] : value }]]),
      }, budget);
      const output = body.get('body');
      if (!output || !Object.hasOwn(output, 'value')) fail('CONTAINER_OUTPUT', '/outputs/value', '循环体未交付 value');
      value = output.value;
      if (inputList) results.push(value);
    }
    return { outputs: inputList ? { items: results } : { value }, usage: controlUsage };
  }
}
