
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type {
  ComponentEntry, Contract, Edge, EdgeState, IdentityTemplate, Layout, NodeInstance, Ref, RunDetail, RunEvent, WorkflowRevision,
} from '../contracts/model.ts';
import { validators } from '../contracts/schemas.ts';
import { builtinProvider, builtinSpecs } from '../backend/executors/builtins.ts';
import { createApp } from '../backend/server.ts';
import { Ledger } from '../backend/ledger/ledger.ts';
import { root } from '../backend/settings.ts';
import { agentExample, mergeExample } from '../frontend/editor.ts';
import { starter, starterLayout } from '../node_templates/starter.ts';

const scratch = join(root, '.local');
const ref = ({ revision }: ComponentEntry): Ref => ({ id: revision.componentId, revisionId: revision.revisionId });
const native = (id: string, operation: string, config: NodeInstance['config'] = {}): NodeInstance => {
  const item = builtinSpecs.find((entry) => entry.implementation.operation === operation)!;
  return { id, label: item.name, kind: item.kind, implementation: item.implementation, config };
};
const install = (id: string, entry: ComponentEntry): NodeInstance => ({
  id, label: entry.definition.name, kind: entry.definition.kind, implementation: { type: 'component', ref: ref(entry) }, config: {},
});
const link = (id: string, from: string, output: string, to: string, input: string, kind: Edge['kind'] = 'data'): Edge => ({
  id, source: { nodeId: from, portId: output }, target: { nodeId: to, portId: input }, kind, transfer: { mode: 'value' },
});
const transformSpec = builtinSpecs.find((item) => item.implementation.operation === 'transform')!;
const agentSpec = builtinSpecs.find((item) => item.implementation.operation === 'mock-agent')!;
const contract = ({ semantic, inputs, outputs, configFields, permissionsCeiling }: Contract) => ({
  semantic, inputs, outputs, configFields, permissionsCeiling,
});

test('phase two migration preserves a stage-one run and adds the immutable library', () => {
  mkdirSync(scratch, { recursive: true });
  const folder = mkdtempSync(join(scratch, 'migration-'));
  const file = join(folder, 'db.sqlite');
  try {
    const old = new DatabaseSync(file);
    try {
      old.exec(readFileSync(new URL('../migrations/001_initial.sql', import.meta.url), 'utf8'));
      old.exec('PRAGMA user_version=1');
      old.prepare('INSERT INTO workflow_revisions VALUES (?, ?, ?, ?)')
        .run(starter.projectId, starter.workflowId, starter.revisionId, JSON.stringify(starter));
      old.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'old-run', starter.projectId, starter.workflowId, starter.revisionId, starter.name, 'COMPLETED',
        new Date().toISOString(), JSON.stringify(starterLayout), JSON.stringify({ output: { value: { retained: true } } }), 0,
      );
    } finally { old.close(); }
    const updated = new Ledger(file);
    try {
      assert.equal(updated.db.prepare('PRAGMA user_version').get()?.user_version, 4);
      assert.equal(updated.db.prepare('SELECT COUNT(*) AS n FROM component_revisions').get()?.n, 0);
      assert.deepEqual(updated.get('old-run').result, { output: { value: { retained: true } } });
    } finally { updated.close(); }
  } finally {
    if (dirname(realpathSync(folder)) !== realpathSync(scratch)) throw new Error('测试目录越界');
    rmSync(folder, { recursive: true, force: true });
  }
});

test('component revisions, recursive attempts, configuration fan-out, identity isolation and control preview', async () => {
  mkdirSync(scratch, { recursive: true });
  const folder = mkdtempSync(join(scratch, 'phase2-'));
  const { app } = await createApp({
    database: join(folder, 'db.sqlite'), quiet: true, provider: {
      ...builtinProvider,
      resolve(operation, version) {
        const executor = builtinProvider.resolve(operation, version);
        if (!executor || operation !== 'mock-agent') return executor;
        return { ...executor, async *events() { yield { type: 'progress', message: '阶段二验收模拟事件' }; } };
      },
    },
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const page = await fetch(url);
  const cookie = page.headers.getSetCookie()[0].split(';')[0];
  await page.text();
  const request = (path: string, body?: unknown) => fetch(url + '/api/' + path, {
    headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  async function publish(entry: ComponentEntry) {
    const response = await request('components', entry);
    const json = await response.json();
    assert.equal(response.status, 201, JSON.stringify(json));
    return json as ComponentEntry;
  }
  async function run(workflow: WorkflowRevision, targets?: string[], layout: Layout = starterLayout, terminal = 'COMPLETED') {
    const response = await request('runs', { workflow, layout, targets });
    const json = await response.json();
    assert.equal(response.status, 202, JSON.stringify(json));
    const feed = await (await request('runs/' + json.id + '/events')).text();
    const events = feed.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as RunEvent);
    assert.ok(events.every((event) => validators.runEvent(event)), JSON.stringify(validators.runEvent.errors));
    const detail = await (await request('runs/' + json.id)).json() as RunDetail;
    assert.equal(detail.state, terminal, feed);
    assert.equal(detail.modelCalls, 0);
    return { detail, events };
  }
  try {
    const authored = agentExample(builtinSpecs);
    const first = await publish(authored);
    const alias = await publish({
      definition: { ...first.definition, componentId: 'alias', name: '固定引用' },
      layout: { positions: {} },
      revision: { ...first.revision, componentId: 'alias', implementation: { type: 'reference', ref: ref(first) },
        dependencies: [ref(first)], boundaryInputs: [], boundaryOutputs: [], exposedParamBindings: [] },
    });
    const replace = install('agent', alias);
    const compare = await request('compatibility', { from: starter.nodes[2], to: replace });
    assert.deepEqual(await compare.json(), { compatible: true });
    const changed = structuredClone(authored);
    changed.revision.semantic.id = 'different';
    const incompatible = await publish(changed);
    assert.deepEqual(await (await request('compatibility', { from: replace, to: install('agent', incompatible) })).json(), { compatible: false });

    const identity: IdentityTemplate = {
      schemaVersion: 1, templateId: 'reviewer', revisionId: 'draft', name: '独立身份',
      contract: contract(agentSpec), defaults: { label: '身份默认', model: '模板模型' }, permissions: [],
      skillRefs: [], toolRefs: [], sessionPolicy: 'fresh', memoryScopes: [],
    };
    const identityResponse = await request('identities', identity);
    assert.equal(identityResponse.status, 201);
    const saved = await identityResponse.json() as IdentityTemplate;
    replace.identityTemplate = { id: saved.templateId, revisionId: saved.revisionId };
    replace.config = { label: '实例覆盖' };
    const second = { ...replace, id: 'independent', label: '实例二', config: { label: '实例二覆盖' } };
    const work: WorkflowRevision = {
      ...starter, nodes: starter.nodes.map((item) => item.id === 'agent' ? replace : item)
        .concat(second, native('config', 'text-config', { value: '连线覆盖' })),
      edges: starter.edges.concat(
        link('data-to-two', 'transform', 'value', 'independent', 'value'),
        link('config-one', 'config', 'value', 'agent', 'label', 'configuration'),
        link('config-two', 'config', 'value', 'independent', 'label', 'configuration'),
      ),
    };
    const composite = await run(work);
    const inner = composite.detail.activations.filter((a) => a.parentActivationId);
    assert.equal(inner.length, 6);
    assert.ok(inner.some(({ instancePath }) => instancePath.join('/') === 'agent/review'));
    assert.equal(new Set(inner.map(({ id }) => id)).size, 6);
    const mocks = composite.detail.attempts.filter((attempt) => attempt.source === 'simulated');
    assert.equal(mocks.length, 4);
    assert.ok(mocks.every((attempt) => attempt.config.label === '连线覆盖' && attempt.config.model === '模板模型' && !!attempt.parentAttemptId));
    assert.ok(composite.events.some((event) => event.source === 'simulated' && event.instancePath?.join('/') === 'independent/verify'));
    assert.ok(composite.detail.result?.output?.value);
    const path = 'runs/' + composite.detail.id;
    assert.deepEqual((await (await request(path)).json() as RunDetail).workflow.nodes.find(({ id }) => id === 'agent')?.implementation,
      { type: 'component', ref: ref(alias) });
    const local = await run({ ...work, nodes: work.nodes.concat(native('unfinished', 'transform')) }, ['output']);
    assert.ok(local.detail.workflow.nodes.some(({ id }) => id === 'config'));
    assert.ok(!local.detail.workflow.nodes.some(({ id }) => id === 'independent'));
    assert.ok(!local.detail.workflow.nodes.some(({ id }) => id === 'unfinished'));

    const recursive = structuredClone(authored);
    recursive.revision.implementation = { type: 'reference', ref: ref(first) };
    recursive.revision.dependencies = [ref(first)];
    recursive.revision.boundaryInputs = []; recursive.revision.boundaryOutputs = []; recursive.revision.exposedParamBindings = [];
    assert.equal((await (await request('components', recursive)).json()).error.code, 'COMPONENT_RECURSION');

    const recordIn = { ...transformSpec.inputs[0], required: true };
    const recordOut = transformSpec.outputs[0];
    const body = await publish({
      definition: { schemaVersion: 1, componentId: 'loop-body', name: '计数体', kind: 'program' },
      layout: { positions: {} },
      revision: {
        schemaVersion: 1, componentId: 'loop-body', revisionId: 'draft', validationStatus: 'draft',
        semantic: { id: 'count-body', description: '有界循环的记录输入和输出' },
        inputs: [recordIn], outputs: [recordOut], configFields: [], permissionsCeiling: [], dependencies: [],
        implementation: { type: 'subgraph', graph: { nodes: [native('step', 'transform')], edges: [] } },
        boundaryInputs: [{ portId: 'value', target: { nodeId: 'step', portId: 'value' } }],
        boundaryOutputs: [{ portId: 'value', source: { nodeId: 'step', portId: 'value' } }],
        exposedParamBindings: [], runtimePolicy: {},
      },
    });
    const loop = await publish({
      ...body, definition: { ...body.definition, componentId: 'loop-wrapper', name: '循环组件' },
      revision: {
        ...body.revision, componentId: 'loop-wrapper', dependencies: [ref(body)],
        implementation: { type: 'subgraph', graph: { nodes: [{ ...native('loop', 'loop', { iterations: 2 }), container: { body: ref(body) } }], edges: [] } },
        boundaryInputs: [{ portId: 'value', target: { nodeId: 'loop', portId: 'value' } }],
        boundaryOutputs: [{ portId: 'value', source: { nodeId: 'loop', portId: 'value' } }],
      },
    });
    const controls = await run({
      ...starter, nodes: [
        starter.nodes[0], install('wrapper', loop), native('branch', 'branch'), native('gate', 'human-gate', { approved: true }),
        native('fork', 'fork'), native('join', 'join'), native('list', 'list', { items: [{ a: 1 }, { b: 2 }] }),
        { ...native('map', 'map'), container: { body: ref(body) } },
      ],
      edges: [
        link('input-loop', 'input', 'value', 'wrapper', 'value'), link('branch-gate', 'branch', 'yes', 'gate', 'when', 'control'),
        link('branch-fork', 'branch', 'no', 'fork', 'when', 'control'), link('gate-join', 'gate', 'go', 'join', 'when', 'control'),
        link('fork-join', 'fork', 'left', 'join', 'when', 'control'), link('list-map', 'list', 'items', 'map', 'items'),
      ],
    });
    assert.equal(controls.detail.activations.find(({ nodeId }) => nodeId === 'fork')?.state, 'SKIPPED');
    assert.deepEqual(controls.detail.result?.join, { go: true });
    assert.equal((controls.detail.result?.map.items as unknown[]).length, 2);
    assert.ok(controls.detail.activations.some((a) => a.instancePath.join('/') === 'wrapper/loop/iteration-2/body/step' && a.iteration === 2));
    assert.ok(controls.detail.activations.every((a) => validators.activation(a)));
    assert.ok(controls.events.some((event) => event.type === 'executor.progress' && event.instancePath?.join('/') === 'wrapper/loop' &&
      event.payload.completed === 2 && event.payload.total === 2));
    assert.ok(controls.events.some((event) => event.type === 'edge.state' && event.payload.edgeId === 'branch-fork' && event.payload.state === 'SKIPPED'));

    const example = mergeExample(builtinSpecs, starter);
    const inspected = await run(example.workflow, undefined, example.layout);
    assert.deepEqual(inspected.detail.layout.notes, example.layout.notes);
    assert.deepEqual(inspected.detail.workflow.nodes, example.workflow.nodes);
    assert.equal(inspected.detail.result?.preview.value && (inspected.detail.result.preview.value as { label: string }).label, '样本复核');
    const mergeEdges = new Set(example.workflow.edges.filter(({ target }) => target.nodeId === 'merge').map(({ id }) => id));
    const read = new Map<string, EdgeState>();
    let mixed = false;
    for (const event of inspected.events) {
      if (event.type === 'activation.state' && event.payload.nodeId === 'merge' && event.payload.state === 'RUNNING') {
        assert.ok([...mergeEdges].every((edge) => read.get(edge) === 'DELIVERED'));
      }
      if (event.type !== 'edge.state' || !mergeEdges.has(event.payload.edgeId)) continue;
      const { edgeId, state } = event.payload;
      if (state === 'DELIVERED') assert.equal(read.get(edgeId), 'TRANSFERRING');
      read.set(edgeId, state);
      if (state === 'TRANSFERRING' && [...read.values()].includes('DELIVERED') && read.size < mergeEdges.size) mixed = true;
    }
    assert.equal(mixed, true);
    const decodeGraph: WorkflowRevision = {
      ...starter, nodes: [native('text', 'text', { value: '{"a/b":[{"~k":null}],"quantity":3}' }),
        native('decode', 'decode-structure', { fields: [
          { id: 'nil', label: '显式 null', pointer: '/a~1b/0/~0k', kind: 'null' },
          { id: 'quantity', label: '数量', pointer: '/quantity', kind: 'number' },
        ] }), native('number', 'number', { value: 2 }), native('sum', 'add')],
      edges: [link('text-decode', 'text', 'text', 'decode', 'text'), link('decode-sum', 'decode', 'quantity', 'sum', 'value'),
        link('number-sum', 'number', 'value', 'sum', 'right')],
    };
    const decoded = await run(decodeGraph);
    assert.equal(decoded.detail.result?.sum.value, 5);
    const decodeActivation = decoded.detail.activations.find(({ nodeId }) => nodeId === 'decode');
    assert.deepEqual(decoded.detail.attempts.find(({ activationId }) => activationId === decodeActivation?.id)?.outputs, { nil: null, quantity: 3 });
    const badMapping = structuredClone(decodeGraph);
    badMapping.nodes[1].config.fields = [{ id: 'quantity', label: '数量', pointer: '/a~7b', kind: 'number' }];
    assert.equal((await (await request('compile', { workflow: badMapping })).json()).error.code, 'FIELD_MAPPING');
    for (const [value, code] of [['broken', 'DECODE_JSON'], ['{"a/b":[{"~k":null}]}', 'FIELD_MISSING'],
      ['{"a/b":[{"~k":null}],"quantity":"3"}', 'VALUE_TYPE']]) {
      const bad = structuredClone(decodeGraph);
      bad.nodes[0].config.value = value;
      const failed = await run(bad, undefined, starterLayout, 'FAILED');
      assert.ok(failed.detail.attempts.some(({ error }) => error?.code === code));
    }
  } finally {
    await app.close();
    if (dirname(realpathSync(folder)) !== realpathSync(scratch)) throw new Error('测试目录越界');
    rmSync(folder, { recursive: true, force: true });
  }
});
