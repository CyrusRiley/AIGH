
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { ComponentDefinition, ComponentRevision, DataRef, Edge, NodeInstance, Ref, RunEvent } from '../contracts/model.ts';
import { validators } from '../contracts/schemas.ts';
import { WorkbenchError } from '../backend/errors.ts';
import { builtinSpecs } from '../backend/executors/builtins.ts';
import { compileGraph } from '../backend/graph/compile.ts';
import { interchangeable, validateComponent } from '../backend/graph/components.ts';
import { createRegistry } from '../backend/graph/registry.ts';
import { Ledger } from '../backend/ledger/ledger.ts';
import { createApp } from '../backend/server.ts';
import { root } from '../backend/settings.ts';
import { starter, starterLayout } from '../node_templates/starter.ts';

const compiler = createRegistry();
const throwsCode = (code: string) => (error: unknown) => error instanceof WorkbenchError && error.issue.code === code;

test('compiles the starter and rejects missing ports, cycles, incompatible categories and multiple sources', () => {
  assert.deepEqual(compileGraph(starter, compiler).order, ['input', 'transform', 'agent', 'output']);
  const absent = structuredClone(starter);
  absent.edges[0].source.portId = 'missing';
  assert.throws(() => compileGraph(absent, compiler), throwsCode('PORT_NOT_FOUND'));
  const cycle = structuredClone(starter);
  cycle.edges[0].source.nodeId = 'output';
  assert.throws(() => compileGraph(cycle, compiler), throwsCode('CYCLE'));
  const badType = structuredClone(starter);
  badType.edges[1].target.portId = 'label';
  assert.throws(() => compileGraph(badType, compiler), throwsCode('INCOMPATIBLE_PORTS'));
  const multi = structuredClone(starter);
  multi.edges.push({ ...multi.edges[1], id: 'another-source', source: { nodeId: 'input', portId: 'value' } });
  assert.throws(() => compileGraph(multi, compiler), throwsCode('MULTIPLE_SOURCES'));
  const missingInput = structuredClone(starter);
  missingInput.edges.shift();
  assert.throws(() => compileGraph(missingInput, compiler), throwsCode('REQUIRED_INPUT'));
});

test('validates fixed nested component revisions, boundaries, public bindings and interchangeability', () => {
  const spec = builtinSpecs.find((entry) => entry.kind === 'agent')!;
  function entry(id: string, nested?: Ref) {
    const inner: NodeInstance = {
      id: 'inner', kind: 'agent', label: '内部 Agent', config: {},
      implementation: nested ? { type: 'component', ref: nested } : spec.implementation,
    };
    const definition: ComponentDefinition = { schemaVersion: 1, componentId: id, name: id, kind: 'agent' };
    const revision: ComponentRevision = {
      schemaVersion: 1, componentId: id, revisionId: 'r1', validationStatus: 'published',
      semantic: spec.semantic, inputs: spec.inputs, outputs: spec.outputs, configFields: spec.configFields,
      permissionsCeiling: [], dependencies: nested ? [nested] : [], runtimePolicy: {},
      implementation: { type: 'subgraph', graph: { nodes: [inner], edges: [] } },
      boundaryInputs: spec.inputs.map((port) => ({ portId: port.id, target: { nodeId: 'inner', portId: port.id } })),
      boundaryOutputs: [{ portId: 'value', source: { nodeId: 'inner', portId: 'value' } }],
      exposedParamBindings: [{ fieldId: 'label', targets: [{ nodeId: 'inner', fieldId: 'label' }] }],
    };
    return { definition, revision };
  }
  const outer = { id: 'outer', revisionId: 'r1' };
  const leaf = { id: 'leaf', revisionId: 'r1' };
  const entries = new Map([['outer@r1', entry('outer', leaf)], ['leaf@r1', entry('leaf')]]);
  const registry = { resolve: (ref: Ref) => entries.get(ref.id + '@' + ref.revisionId) };
  validateComponent(outer, registry);
  assert.equal(interchangeable(spec, entries.get('outer@r1')!.revision), true);
  assert.equal(interchangeable(spec, { ...spec, semantic: { ...spec.semantic, id: 'different-purpose' } }), false);
  assert.throws(() => validateComponent({ ...outer, revisionId: 'missing' }, registry), throwsCode('COMPONENT_UNAVAILABLE'));
  entries.get('outer@r1')!.revision.exposedParamBindings[0].targets[0].fieldId = 'missing';
  assert.throws(() => validateComponent(outer, registry), throwsCode('PARAM_BINDING'));
  entries.set('leaf@r1', entry('leaf', outer));
  assert.throws(() => validateComponent(outer, registry), throwsCode('COMPONENT_RECURSION'));
});

test('DataRef stores path-relative metadata and requires a fingerprint for a verified version', () => {
  const ref: DataRef = {
    schemaVersion: 1, objectId: 'sample', revisionId: 'r1', kind: 'artifact', schemaId: 'table/csv@1',
    locator: { type: 'external', rootId: 'sample_dir', relativePath: '中文/样本.csv', selector: { table: 'A' } },
    versionStatus: 'verified_external', access: 'read_only', fingerprint: { algorithm: 'sha256', value: 'a'.repeat(64) },
  };
  assert.equal(validators.dataRef(ref), true, JSON.stringify(validators.dataRef.errors));
  for (const invalid of ['../raw.csv', 'folder/../raw.csv', 'a\\..\\raw.csv', 'C:\\raw.csv', '//host/raw.csv']) {
    assert.equal(validators.dataRef({ ...ref, locator: { ...ref.locator, relativePath: invalid } }), false, invalid);
  }
  const { fingerprint: _fingerprint, ...unpinned } = ref;
  assert.equal(validators.dataRef(unpinned), false);
  assert.equal(validators.dataRef({ ...ref, schemaVersion: 2 }), false);
});

const scratch = join(root, '.local');
function isolated() {
  mkdirSync(scratch, { recursive: true });
  const folder = mkdtempSync(join(scratch, '验收-'));
  return { folder, database: join(folder, 'run.sqlite') };
}
function clean(folder: string) {
  if (dirname(realpathSync(folder)) !== realpathSync(scratch)) throw new Error('测试目录越界');
  rmSync(folder, { recursive: true, force: true });
}
const host = '127.0.0.1';

async function withApp(database: string) {
  const { app, diagnostics } = await createApp({ database, quiet: true });
  const url = await app.listen({ host, port: 0 });
  const rootResponse = await fetch(url);
  const cookie = rootResponse.headers.getSetCookie()[0]?.split(';')[0];
  await rootResponse.text();
  assert.ok(cookie);
  const request = (path: string, options?: RequestInit) => fetch(url + path, {
    ...options, headers: { cookie, ...options?.headers },
  });
  return { app, url, request, diagnostics };
}
function post(payload: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) };
}
function parseEvents(text: string): RunEvent[] {
  return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => {
    const event: unknown = JSON.parse(line.slice(6));
    assert.ok(validators.runEvent(event), JSON.stringify(validators.runEvent.errors));
    return event;
  });
}

test('loopback REST, SSE reconnect, fixed SQLite history after restart and zero model calls', async () => {
  const { folder, database } = isolated();
  let service = await withApp(database);
  try {
    assert.equal(service.diagnostics.journal, 'wal');
    assert.equal(service.diagnostics.trigram, true);
    assert.equal((await fetch(service.url + '/api/runs')).status, 401);
    assert.equal((await service.request('/api/runs', { headers: { origin: 'http://outside.example' } })).status, 403);
    const bad = structuredClone(starter);
    bad.edges[0].target.portId = 'missing';
    const invalid = await service.request('/api/compile', post({ workflow: bad }));
    assert.equal(invalid.status, 422);
    assert.equal((await invalid.json()).error.code, 'PORT_NOT_FOUND');
    assert.equal((await service.request('/api/compile', post({ workflow: starter }))).status, 200);

    const workflow = structuredClone(starter);
    workflow.nodes.push({
      id: 'label', label: '配置输入', kind: 'config', implementation: { type: 'primitive', operation: 'text-config', revisionId: 'v1' },
      config: { value: '运行时标签' },
    });
    const wire: Edge = { id: 'label-agent', source: { nodeId: 'label', portId: 'value' }, target: { nodeId: 'agent', portId: 'label' }, kind: 'configuration', transfer: { mode: 'value' } };
    workflow.edges.push(wire);
    const runResponse = await service.request('/api/runs', post({ workflow, layout: starterLayout }));
    assert.equal(runResponse.status, 202);
    const created = await runResponse.json();
    assert.notEqual(created.revisionId, workflow.revisionId);
    const eventsUrl = '/api/runs/' + created.id + '/events';
    const disconnect = new AbortController();
    const first = await service.request(eventsUrl, { signal: disconnect.signal });
    const reader = first.body!.getReader();
    const decoder = new TextDecoder();
    let data = '';
    while (!data.includes('"type":"activation.state"')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      data += decoder.decode(chunk.value);
    }
    const match = [...data.matchAll(/id: (\d+)/g)].at(-1);
    assert.ok(match);
    const cursor = Number(match[1]);
    disconnect.abort();

    const restored = await service.request(eventsUrl + '?after=0', { headers: { 'last-event-id': String(cursor) } });
    const replay = parseEvents(await restored.text());
    assert.ok(replay.length && replay.every((event) => event.seq > cursor));
    assert.equal(replay.at(-1)?.type, 'run.state');
    const all = parseEvents(await (await service.request(eventsUrl)).text());
    assert.deepEqual(replay, all.filter((event) => event.seq > cursor));
    assert.ok(all.some((event) => event.type === 'executor.progress' && event.source === 'simulated'));
    assert.ok(all.some((event) => event.type === 'edge.state' && event.payload.state === 'DELIVERED'));
    const full = await (await service.request('/api/runs/' + created.id)).json();
    assert.equal(full.state, 'COMPLETED');
    assert.equal(full.result.output.value.simulation.label, '运行时标签');
    assert.equal(full.result.output.value.input.fieldCount, 2);
    assert.equal(full.modelCalls, 0);
    assert.equal(full.attempts.filter((attempt: { source: string }) => attempt.source === 'simulated').length, 1);
    assert.equal(full.attempts.every((attempt: unknown) => validators.attempt(attempt)), true);
    assert.equal(full.activations.every((activation: unknown) => validators.activation(activation)), true);
    assert.throws(() => new Ledger(database), /另一个工作台进程/);

    await service.app.close();
    service = await withApp(database);
    const history = await (await service.request('/api/runs')).json();
    assert.equal(history[0].id, created.id);
    assert.deepEqual(await (await service.request('/api/runs/' + created.id)).json(), full);
  } finally {
    await service.app.close();
    clean(folder);
  }
});

test('startup records interrupted work without repeating an existing attempt', async () => {
  const { folder, database } = isolated();
  const ledger = new Ledger(database);
  const run = ledger.create(starter, starterLayout);
  ledger.setState(run.id, 'RUNNING');
  const activation = run.activations[0];
  ledger.saveActivation({ ...activation, state: 'RUNNING' });
  ledger.startAttempt({
    id: 'existing', schemaVersion: 1, activationId: activation.id, number: 1, source: 'deterministic',
    state: 'RUNNING', inputs: {}, config: {}, startedAt: new Date().toISOString(),
  });
  ledger.close();
  const service = await withApp(database);
  try {
    await wait(20);
    const current = await (await service.request('/api/runs/' + run.id)).json();
    assert.equal(current.state, 'NEEDS_RECONCILIATION');
    assert.equal(current.attempts.length, 1);
    assert.equal(current.attempts[0].state, 'UNKNOWN');
  } finally {
    await service.app.close();
    clean(folder);
  }
});
