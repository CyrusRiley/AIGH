import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { Attempt, ComponentEntry, DataRef, Edge, Json, NodeInstance, RunDetail, RunEvent, RunState, Values } from '../contracts/model.ts';
import type { DataRevision, ToolEntry } from '../contracts/local.ts';
import { defaultSchedule } from '../contracts/schedule.ts';
import { validators } from '../contracts/schemas.ts';
import { builtinProvider, builtinSpecs } from '../backend/executors/builtins.ts';
import type { ExecutionProvider } from '../backend/executors/protocol.ts';
import { Ledger } from '../backend/ledger/ledger.ts';
import { DataStore } from '../backend/local/data.ts';
import { Programs } from '../backend/local/programs.ts';
import { csvToolId, ToolStore } from '../backend/local/tools.ts';
import { createApp } from '../backend/server.ts';
import { root } from '../backend/settings.ts';
import { agentExample } from '../frontend/editor.ts';
import { starter } from '../node_templates/starter.ts';

const scratch = join(root, '.local');
function isolate() {
  mkdirSync(scratch, { recursive: true });
  const folder = mkdtempSync(join(scratch, 'phase4-'));
  return { folder, database: join(folder, 'workbench.sqlite'), clean() {
    if (dirname(realpathSync(folder)) !== realpathSync(scratch)) throw new Error('验收目录越界');
    rmSync(folder, { recursive: true, force: true });
  } };
}

const native = (id: string, operation: string, config: Values = {}, priority?: number): NodeInstance => {
  const spec = builtinSpecs.find((item) => item.implementation.operation === operation)!;
  return { id, label: spec.name, kind: spec.kind, implementation: spec.implementation, config, priority };
};
const connected = (from: string, out: string, to: string, input: string, mode = 'value'): Edge => ({
  id: [from, out, to, input].join('-'), source: { nodeId: from, portId: out }, target: { nodeId: to, portId: input },
  kind: mode === 'control' ? 'control' : 'data',
  transfer: mode === 'ref' ? { mode: 'reference', version: 'pinned' } : { mode: 'value' },
});
const artifactSource = (ref: DataRef) => native('asset', 'artifact-ref', { reference: JSON.parse(JSON.stringify(ref)) as Json });
const program = (tool: ToolEntry): NodeInstance => ({ id: 'program', label: tool.manifest.name, kind: 'program', config: {},
  implementation: { type: 'primitive', operation: 'tool.' + tool.manifest.toolId, revisionId: tool.manifest.revisionId } });
const at = (run: RunDetail, path: string) => run.activations.find((item) => item.instancePath.join('/') === path)!;
const attempts = (run: RunDetail, path: string) => run.attempts.filter((item) => item.activationId === at(run, path)?.id);

async function connect(url: string) {
  const home = await fetch(url);
  const cookie = home.headers.getSetCookie()[0].split(';')[0];
  await home.text();
  const request = (path: string, body?: unknown) => fetch(url + '/api/' + path, {
    headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  async function api<T>(path: string, body?: unknown, status = 200) {
    const response = await request(path, body);
    const json = await response.json();
    assert.equal(response.status, status, path + ': ' + JSON.stringify(json));
    return json as T;
  }
  const get = (id: string) => api<RunDetail>('runs/' + id);
  async function state(id: string, expected: RunState) {
    let run = await get(id);
    for (let attempt = 0; attempt < 240 && run.state !== expected; attempt++) {
      await delay(25);
      run = await get(id);
    }
    assert.equal(run.state, expected, JSON.stringify(run.attempts.filter((item) => item.error)));
    return run;
  }
  const control = (id: string, body: Record<string, unknown>, status = 200) => api<RunDetail>('runs/' + id + '/control', body, status);
  async function events(id: string) {
    const response = await request('runs/' + id + '/events');
    const decoded = (await response.text()).split('\n').filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as RunEvent);
    assert.ok(decoded.every((event) => validators.runEvent(event)));
    return decoded;
  }
  return { api, state, get, control, events };
}

async function service(database: string, provider?: ExecutionProvider) {
  const { app, host } = await createApp({ database, provider, quiet: true });
  const client = await connect(await app.listen({ host, port: 0 }));
  return { ...client, async close() { await app.close(); } };
}

async function restartedProcess(database: string) {
  const script = [
    'import { createApp } from "./backend/server.ts";',
    'const { app, host } = await createApp({ database: process.argv[1], quiet: true });',
    'process.on("message", async () => { await app.close(); process.disconnect(); });',
    'process.send(await app.listen({ host, port: 0 }));',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, database],
    { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const [url] = await once(child, 'message', { signal: AbortSignal.timeout(8000) });
  return { ...await connect(String(url)), async close() {
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(8000) });
    child.send('stop');
    assert.equal((await exited)[0], 0);
  } };
}

test('safe pause and a fresh Node process resume a nested run from committed program and Agent attempts', async () => {
  const fixture = isolate();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let workbench = await service(fixture.database, { ...builtinProvider, resolve(operation, version) {
    const base = builtinProvider.resolve(operation, version);
    if (operation !== 'mock-agent' || !base) return base;
    return { ...base, async *events() {}, async finish(context) {
      if (context.activation.nodeId === 'review') { started.resolve(); await release.promise; }
      return base.finish(context);
    } };
  } });
  try {
    const { tool, input } = await workbench.api<{ tool: ToolEntry; input: DataRevision }>('local/example', {});
    const component = await workbench.api<ComponentEntry>('components', agentExample(builtinSpecs), 201);
    const composite: NodeInstance = { id: 'composite', label: '复合 Agent', kind: 'agent', config: {},
      implementation: { type: 'component', ref: { id: component.definition.componentId, revisionId: component.revision.revisionId } } };
    const workflow = { ...starter, name: '安全暂停', nodes: [artifactSource(input.ref), program(tool), composite, native('out', 'output')],
      edges: [connected('asset', 'ref', 'program', 'ref', 'ref'), connected('program', 'summary', 'composite', 'value'),
        connected('composite', 'value', 'out', 'value')] };
    const run = await workbench.api<RunDetail>('runs', { workflow, schedule: { concurrency: 1 } }, 202);
    await Promise.race([started.promise, delay(7000, undefined, { ref: false }).then(() => { throw new Error('模拟活动未启动'); })]);
    const initial = await workbench.get(run.id);
    const programAttempt = attempts(initial, 'program')[0];
    const reviewAttempt = attempts(initial, 'composite/review')[0];
    assert.equal(programAttempt.state, 'COMPLETED');
    assert.equal(attempts(initial, 'composite/verify').length, 0);
    const request = await workbench.control(run.id, { action: 'pause' });
    assert.equal(request.state, 'PAUSE_REQUESTED');
    await workbench.control(run.id, { action: 'pause' });
    release.resolve();
    const paused = await workbench.state(run.id, 'PAUSED_MANUAL');
    assert.equal(attempts(paused, 'composite/review')[0].state, 'COMPLETED');
    assert.equal(at(paused, 'composite').state, 'PAUSED');
    assert.equal(attempts(paused, 'composite/verify').length, 0);
    await workbench.close();

    workbench = await restartedProcess(fixture.database);
    assert.equal((await workbench.get(run.id)).state, 'PAUSED_MANUAL');
    await workbench.control(run.id, { action: 'resume' });
    await workbench.control(run.id, { action: 'resume' });
    const final = await workbench.state(run.id, 'COMPLETED');
    assert.deepEqual(attempts(final, 'program').map(({ id }) => id), [programAttempt.id]);
    assert.deepEqual(attempts(final, 'composite/review').map(({ id }) => id), [reviewAttempt.id]);
    assert.equal(attempts(final, 'composite/verify').length, 1);
    assert.equal(attempts(final, 'composite').length, 1);
    assert.equal(final.resources?.length, 0);
    assert.equal(final.modelCalls, 0);
    const events = await workbench.events(run.id);
    assert.equal(events.filter((event) => event.type === 'activation.state' &&
      event.attemptId === programAttempt.id && event.payload.state === 'COMPLETED').length, 1);

    const force = await workbench.api<RunDetail>('runs/' + run.id + '/force', { targets: ['program'] }, 202);
    const forced = await workbench.state(force.id, 'COMPLETED');
    assert.notEqual(forced.revisionId, run.revisionId);
    const evidence = await workbench.api<{ state: string }>('programs/' + attempts(forced, 'program')[0].id);
    assert.equal(evidence.state, 'executed');
  } finally { release.resolve(); await workbench.close(); fixture.clean(); }
});

test('branch join, durable approval, breakpoints, mock quota and priority-limited concurrency', async () => {
  const fixture = isolate();
  let active = 0, peak = 0;
  const admitted: string[] = [];
  const provider: ExecutionProvider = { ...builtinProvider, resolve(operation, version) {
    const base = builtinProvider.resolve(operation, version);
    if (operation !== 'mock-agent' || !base) return base;
    return { ...base,
      start(context, attempt) { active++; peak = Math.max(active, peak); admitted.push(context.activation.nodeId); return base.start(context, attempt); },
      async *events() {},
      async finish(context) { await delay(100); active--; return base.finish(context); },
    };
  } };
  let workbench = await service(fixture.database, provider);
  try {
    const workflow = { ...starter, name: '人工审批和模拟额度', nodes: [
      native('source', 'input', { value: { nested: { number: 9 } } }),
      native('branch', 'branch', { all: [{ pointer: '/nested/number', operator: 'gte', compare: 9 },
        { pointer: '/nested/number', operator: 'lt', compare: 10 }] }),
      native('other', 'fork'), native('approval', 'human-approval'), native('join', 'join'),
      native('low', 'mock-agent', {}, -3), native('high', 'mock-agent', {}, 4), native('middle', 'mock-agent', {}, 2),
    ], edges: [connected('source', 'value', 'branch', 'value'), connected('branch', 'yes', 'approval', 'when', 'control'),
      connected('branch', 'no', 'other', 'when', 'control'), connected('other', 'left', 'join', 'when', 'control'),
      connected('approval', 'go', 'join', 'when', 'control'),
      ...['low', 'high', 'middle'].flatMap((id) => [connected('source', 'value', id, 'value'), connected('join', 'go', id, 'when', 'control')]),
    ] };
    const reading = (remaining: number | null) => ({ windows: [{ id: 'day', capacity: 100, remaining },
      { id: 'period', capacity: 100, remaining: 88 }], thresholdPercent: 5 });
    const run = await workbench.api<RunDetail>('runs', { workflow, schedule: {
      concurrency: 2, breakpoints: [['approval']], quota: reading(5),
    } }, 202);
    await workbench.state(run.id, 'WAITING_BREAKPOINT');
    await workbench.control(run.id, { action: 'resume' });
    const waiting = await workbench.state(run.id, 'WAITING_HUMAN');
    assert.equal(at(waiting, 'other').state, 'SKIPPED');
    assert.equal(attempts(waiting, 'join').length, 0);
    const approval = waiting.waits?.find((item) => item.kind === 'approval')!;
    await workbench.close();
    workbench = await service(fixture.database, provider);
    await workbench.state(run.id, 'WAITING_HUMAN');
    await workbench.control(run.id, { action: 'approval', activationId: approval.activationId, decision: 'approve', response: { note: '已核验' } });
    await workbench.control(run.id, { action: 'approval', activationId: approval.activationId, decision: 'approve' });
    const quotaHold = await workbench.state(run.id, 'PAUSED_QUOTA');
    assert.equal(attempts(quotaHold, 'join').length, 1);
    assert.deepEqual(attempts(quotaHold, 'approval')[0].outputs?.review, { approved: true, source: 'operator', response: { note: '已核验' } });
    assert.deepEqual(admitted, []);
    await workbench.control(run.id, { action: 'quota', quota: reading(null) });
    await workbench.control(run.id, { action: 'resume' }, 422);
    await workbench.control(run.id, { action: 'quota', quota: reading(80) });
    await workbench.control(run.id, { action: 'resume' });
    const completed = await workbench.state(run.id, 'COMPLETED');
    assert.deepEqual(admitted, ['high', 'middle', 'low']);
    assert.equal(peak, 2);
    assert.equal(completed.schedule?.quota?.windows[0].remaining, 77);
    assert.equal(completed.modelCalls, 0);
    assert.equal((await workbench.events(run.id)).filter((event) => event.type === 'activation.state' &&
      event.payload.nodeId === 'approval' && event.payload.state === 'COMPLETED').length, 1);
  } finally { await workbench.close(); fixture.clean(); }
});

test('startup reconciles a real program receipt and holds a submitted invocation with no result', async () => {
  const fixture = isolate();
  const ledger = new Ledger(fixture.database);
  const data = new DataStore(ledger.db, fixture.database);
  const tools = new ToolStore(ledger.db);
  const programs = new Programs(data, tools);
  const tool = await tools.publish(csvToolId, 'strict');
  const input = await data.register({ rootId: 'examples', path: 'numbers.csv' });
  const workflow = { ...starter, nodes: [artifactSource(input.ref), program(tool), native('result', 'artifact-output')],
    edges: [connected('asset', 'ref', 'program', 'ref', 'ref'), connected('program', 'ref', 'result', 'ref', 'ref')] };
  const seed = (name: string) => {
    const run = ledger.create({ ...workflow, name }, { positions: {} }, defaultSchedule());
    const source = at(run, 'asset');
    const target = at(run, 'program');
    const refValue = JSON.parse(JSON.stringify(input.ref)) as Json;
    const now = new Date().toISOString();
    ledger.setState(run.id, 'RUNNING');
    ledger.saveActivation({ ...source, state: 'COMPLETED' });
    ledger.startAttempt({ schemaVersion: 1, id: name + '-source', activationId: source.id, number: 1, source: 'deterministic',
      state: 'COMPLETED', phase: 'submitted', inputs: {}, config: {}, outputs: { ref: refValue }, startedAt: now, endedAt: now });
    ledger.saveActivation({ ...target, state: 'RUNNING' });
    const attempt: Attempt = { schemaVersion: 1, id: name + '-tool', activationId: target.id, number: 1, source: 'deterministic',
      state: 'RUNNING', phase: 'submitted', executor: program(tool).implementation as Attempt['executor'],
      requestId: name + '-tool', inputs: { ref: refValue }, config: { column: 'amount', multiplier: 1 }, startedAt: now };
    ledger.startAttempt(attempt);
    return { run, target, attempt };
  };
  const confirmed = seed('receipt');
  const unknown = seed('orphan');
  const prepared = seed('prepared');
  ledger.saveAttempt({ ...prepared.attempt, phase: 'prepared' });
  try {
    const executor = programs.resolve('tool.' + csvToolId, tool.manifest.revisionId)!;
    const prepared = await executor.prepare({ activation: confirmed.target, inputs: confirmed.attempt.inputs, config: confirmed.attempt.config });
    const handle = await executor.start(prepared, confirmed.attempt);
    const result = await executor.finish(handle);
    assert.ok(result.commit);
    const manifest = join(data.managed, 'receipts', confirmed.attempt.id + '.json');
    assert.equal(existsSync(manifest), true);
    assert.equal(data.list().filter((item) => item.asset.role === 'result').length, 0);
    const orphan = join(data.managed, 'stage', 'job-orphan');
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, 'result.csv'), 'rows,total\n999,999\n');
    ledger.acquire(['local-program'], unknown.attempt.id);
  } finally { ledger.close(); }

  const workbench = await restartedProcess(fixture.database);
  try {
    const recovered = await workbench.state(confirmed.run.id, 'COMPLETED');
    assert.equal(attempts(recovered, 'program')[0].id, confirmed.attempt.id);
    assert.deepEqual(attempts(recovered, 'program')[0].outputs?.summary, { rows: 3, total: 9 });
    assert.ok(attempts(recovered, 'result')[0].outputs?.ref);
    const pending = await workbench.state(unknown.run.id, 'NEEDS_RECONCILIATION');
    assert.equal(attempts(pending, 'program')[0].state, 'UNKNOWN');
    assert.equal(attempts(pending, 'result').length, 0);
    assert.equal(pending.resources?.length, 1);
    assert.equal(attempts(await workbench.get(prepared.run.id), 'program')[0].phase, 'prepared');
    await workbench.control(unknown.run.id, { action: 'recheck' });
    await workbench.control(unknown.run.id, { action: 'retry', activationId: unknown.target.id }, 422);
    await workbench.control(unknown.run.id, { action: 'skip', activationId: unknown.target.id, confirmed: true });
    const skipped = await workbench.state(unknown.run.id, 'COMPLETED');
    assert.equal(attempts(skipped, 'program').length, 1);
    assert.equal(at(skipped, 'result').state, 'SKIPPED');
    assert.equal(skipped.resources?.length, 0);
    const continued = await workbench.state(prepared.run.id, 'COMPLETED');
    assert.deepEqual(attempts(continued, 'program').map(({ id }) => id), [prepared.attempt.id]);
    assert.equal((await workbench.api<DataRevision[]>('data')).filter((item) => item.asset.role === 'result').length, 1);
  } finally { await workbench.close(); fixture.clean(); }
});

test('explicit retry of a failed nested attempt preserves its successful siblings and requires confirmation for writes', async () => {
  const fixture = isolate();
  let executions = 0;
  const workbench = await service(fixture.database, {
    ...builtinProvider,
    scheduling(operation) { return { resources: [], idempotent: operation !== 'mock-agent' }; },
    resolve(operation, version) {
      const base = builtinProvider.resolve(operation, version);
      if (operation !== 'mock-agent' || !base) return base;
      return { ...base, async *events() {}, finish(context) {
        if (context.activation.nodeId === 'verify' && executions++ === 0) throw new Error('known test failure');
        return base.finish(context);
      } };
    },
  });
  try {
    const component = await workbench.api<ComponentEntry>('components', agentExample(builtinSpecs), 201);
    const review: NodeInstance = { id: 'parent', label: '复合', kind: 'agent', config: {},
      implementation: { type: 'component', ref: { id: component.revision.componentId, revisionId: component.revision.revisionId } } };
    const workflow = { ...starter, nodes: [native('input', 'input', { value: { check: 1 } }), review, native('out', 'output')],
      edges: [connected('input', 'value', 'parent', 'value'), connected('parent', 'value', 'out', 'value')] };
    const run = await workbench.api<RunDetail>('runs', { workflow }, 202);
    const failed = await workbench.state(run.id, 'FAILED');
    assert.equal(at(failed, 'parent').state, 'FAILED');
    const child = at(failed, 'parent/verify');
    await workbench.control(run.id, { action: 'retry', activationId: child.id }, 422);
    await workbench.control(run.id, { action: 'retry', activationId: child.id, confirmed: true });
    const result = await workbench.state(run.id, 'COMPLETED');
    const retried = attempts(result, 'parent/verify');
    assert.deepEqual(retried.map(({ number, state }) => [number, state]), [[1, 'FAILED'], [2, 'COMPLETED']]);
    assert.equal(retried[0].parentAttemptId, retried[1].parentAttemptId);
    assert.deepEqual(attempts(result, 'parent/review').map(({ id }) => id), attempts(failed, 'parent/review').map(({ id }) => id));
    assert.equal(result.modelCalls, 0);
  } finally { await workbench.close(); fixture.clean(); }
});
