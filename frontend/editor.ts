
import { useState } from 'react';
import type {
  ComponentEntry, ComponentRevision, Contract, Edge, Graph, Implementation, Layout, Library, NodeInstance, NodeSpec, Port, Ref, Values,
} from '../contracts/model.ts';
import { fieldMappings, mappedPort } from '../contracts/structured.ts';

export const uid = () => crypto.randomUUID();
export type Document = { workflow: import('../contracts/model.ts').WorkflowRevision; layout: Layout };
export type ScreenSpec = Contract & { name: string; source: import('../contracts/model.ts').Source; templateDefaults?: Values };
export const refKey = (ref: Ref) => ref.id + '@' + ref.revisionId;
export const implementationKey = (impl: Implementation) =>
  impl.type === 'primitive' ? 'node:' + impl.operation + '@' + impl.revisionId : 'component:' + refKey(impl.ref);
export const edgeKind = (port: Port) => port.category === 'configuration' ? 'configuration'
  : port.category === 'control' ? 'control' : 'data';

export function visibleSpec(node: NodeInstance, specs: NodeSpec[], library: Library): ScreenSpec | undefined {
  const impl = node.implementation;
  const native = impl.type === 'primitive' ? specs.find((spec) => implementationKey(spec.implementation) === implementationKey(impl)) : undefined;
  const published = impl.type === 'component' ? library.components.find(({ revision }) =>
    revision.componentId === impl.ref.id && revision.revisionId === impl.ref.revisionId) : undefined;
  const spec = native ?? (published ? { ...published.revision, source: published.definition.kind === 'agent' ? 'simulated' as const : 'system' as const,
    name: published.definition.name } : undefined);
  if (!spec) return;
  const identity = library.identities.find((item) => item.templateId === node.identityTemplate?.id && item.revisionId === node.identityTemplate.revisionId);
  if (impl.type === 'primitive' && impl.operation === 'decode-structure') {
    const fields = fieldMappings(node.config.fields ?? spec.configFields[0].default);
    return { ...spec, outputs: fields?.map(mappedPort) ?? [] };
  }
  return { ...spec, templateDefaults: identity?.defaults };
}

export function useEdits<T>(initial: T) {
  const [history, set] = useState({ past: [] as T[], current: initial, future: [] as T[] });
  return {
    current: history.current, canUndo: !!history.past.length, canRedo: !!history.future.length,
    edit(update: T | ((old: T) => T)) {
      set(({ past, current }) => {
        const next = typeof update === 'function' ? (update as (old: T) => T)(current) : update;
        return next === current ? { past, current, future: history.future } : { past: [...past.slice(-49), current], current: next, future: [] };
      });
    },
    reset(current: T) { set({ past: [], current, future: [] }); },
    undo() {
      set(({ past, current, future }) => past.length ? { past: past.slice(0, -1), current: past.at(-1)!, future: [current, ...future] }
        : { past, current, future });
    },
    redo() {
      set(({ past, current, future }) => future.length ? { past: [...past, current], current: future[0], future: future.slice(1) }
        : { past, current, future });
    },
  };
}

export function readDraft<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') as T ?? fallback; }
  catch { return fallback; }
}

export function makeNode(spec: NodeSpec): NodeInstance {
  return {
    id: uid(), label: spec.name, kind: spec.kind, implementation: spec.implementation,
    config: Object.fromEntries(spec.configFields.filter((field) => field.default !== undefined || field.required)
      .map((field) => [field.id, field.default ?? (field.schema.type === 'object' ? {} : '')])),
  };
}

export function mergeExample(specs: NodeSpec[], workflow: Document['workflow']): Document {
  const get = (operation: string) => specs.find((spec) => spec.implementation.operation === operation)!;
  const node = (id: string, operation: string, config: Values) => ({ ...makeNode(get(operation)), id, config });
  const nodes = [
    node('sample', 'input', { value: { sample: 'A-01', count: 3 } }),
    node('review', 'mock-agent', { label: '样本复核' }),
    node('gate', 'human-gate', { approved: true }),
    node('merge', 'merge-records', {}),
    node('decode', 'decode-structure', { fields: [
      { id: 'count', label: '样本数', pointer: '/count', kind: 'number' },
      { id: 'review', label: '复核来源', pointer: '/simulation', kind: 'record' },
    ] }),
    node('preview', 'output', {}),
  ];
  const port = (operation: string, id: string) => get(operation).outputs.find((item) => item.id === id)!;
  const wire = (id: string, from: string, to: string, target: string, out: Port): Edge => ({
    ...addEdge({ nodeId: from, portId: out.id }, { nodeId: to, portId: target }, out), id,
  });
  const edges = [
    wire('sample-review', 'sample', 'review', 'value', port('input', 'value')),
    wire('sample-merge', 'sample', 'merge', 'value', port('input', 'value')),
    wire('review-merge', 'review', 'merge', 'right', port('mock-agent', 'value')),
    wire('gate-merge', 'gate', 'merge', 'when', port('human-gate', 'go')),
    wire('merge-decode', 'merge', 'decode', 'value', port('merge-records', 'value')),
    wire('decode-preview', 'decode', 'preview', 'value', mappedPort({ id: 'review', label: '复核来源', pointer: '/simulation', kind: 'record' })),
  ];
  return { workflow: { ...workflow, name: '多输入汇合验收', workflowId: 'merge-review', revisionId: 'draft', nodes, edges }, layout: {
    positions: { sample: { x: 0, y: 347 }, review: { x: 285, y: 8 }, gate: { x: 290, y: 475 },
      merge: { x: 715, y: 230 }, decode: { x: 1010, y: 230 }, preview: { x: 1410, y: 243 } },
    notes: { review: '样本复核', merge: '汇合原值、复核结果与审批信号' },
  } };
}
export function addEdge(source: Edge['source'], target: Edge['target'], port: Port): Edge {
  return { id: uid(), source, target, kind: edgeKind(port),
    transfer: port.category === 'artifact' ? { mode: 'reference', version: 'pinned' } : { mode: 'value' },
  };
}
export function componentDependencies(implementation: ComponentRevision['implementation']) {
  const refs = implementation.type === 'reference' ? [implementation.ref] : implementation.type === 'primitive' ? [] :
    implementation.graph.nodes.flatMap((node) => [
      ...(node.implementation.type === 'component' ? [node.implementation.ref] : []),
      ...(node.container ? [node.container.body] : []),
    ]);
  return [...new Map(refs.map((ref) => [refKey(ref), ref])).values()];
}

function draftComponent(name: string, kind: NodeInstance['kind'], contract: Contract, graph: Graph, layout: Layout): ComponentEntry {
  const componentId = uid();
  // Carry only the external contract. The registry also supplies implementation metadata.
  const { semantic, inputs, outputs, configFields, permissionsCeiling } = structuredClone(contract);
  const implementation = { type: 'subgraph', graph } as const;
  return {
    definition: { schemaVersion: 1, componentId, name, kind }, layout,
    revision: {
      schemaVersion: 1, componentId, revisionId: 'draft', semantic, inputs, outputs, configFields, permissionsCeiling,
      validationStatus: 'draft', implementation, dependencies: componentDependencies(implementation),
      boundaryInputs: [], boundaryOutputs: [], exposedParamBindings: [], runtimePolicy: {},
    },
  };
}

export function agentExample(specs: NodeSpec[]): ComponentEntry {
  const agent = specs.find((spec) => spec.implementation.operation === 'mock-agent')!;
  const transform = specs.find((spec) => spec.implementation.operation === 'transform')!;
  const first = { ...makeNode(agent), id: 'review', config: {} };
  const middle = { ...makeNode(transform), id: 'count', config: {} };
  const last = { ...makeNode(agent), id: 'verify', config: {} };
  const graph = {
    nodes: [first, middle, last],
    edges: [
      addEdge({ nodeId: first.id, portId: 'value' }, { nodeId: middle.id, portId: 'value' }, agent.outputs[0]),
      addEdge({ nodeId: middle.id, portId: 'value' }, { nodeId: last.id, portId: 'value' }, transform.outputs[0]),
    ],
  };
  const entry = draftComponent('双 Agent 评阅', 'agent', agent, graph, {
    positions: { review: { x: 245, y: 135 }, count: { x: 650, y: 135 }, verify: { x: 965, y: 135 } },
    notes: { review: '初审', verify: '复核' },
  });
  entry.revision.boundaryInputs = agent.inputs.map((port) => ({ portId: port.id, target: { nodeId: first.id, portId: port.id } }));
  entry.revision.boundaryOutputs = agent.outputs.map((port) => ({ portId: port.id, source: { nodeId: last.id, portId: port.id } }));
  entry.revision.exposedParamBindings = agent.configFields.map(({ id }) => ({
    fieldId: id, targets: [first, last].map((node) => ({ nodeId: node.id, fieldId: id })),
  }));
  return entry;
}

export function blankComponent(): ComponentEntry {
  return draftComponent('新组件', 'program', {
    semantic: { id: 'contract-' + uid(), description: '组件的输入、输出及作用' },
    inputs: [], outputs: [], configFields: [], permissionsCeiling: [],
  }, { nodes: [], edges: [] }, { positions: {} });
}

export function encapsulate(graph: Graph, layout: Layout, ids: string[], spec: (node: NodeInstance) => ScreenSpec | undefined) {
  const keep = new Set(ids);
  const nodes = graph.nodes.filter((node) => keep.has(node.id));
  const inner = graph.edges.filter((edge) => keep.has(edge.source.nodeId) && keep.has(edge.target.nodeId));
  const entry = blankComponent();
  entry.definition.name = '选中节点组件';
  entry.revision.implementation = { type: 'subgraph', graph: { nodes, edges: inner } };
  entry.layout = {
    positions: Object.fromEntries(nodes.map(({ id }, index) => [id, layout.positions[id] ?? { x: 230 + index * 350, y: 100 }])),
    notes: Object.fromEntries(Object.entries(layout.notes ?? {}).filter(([id]) => keep.has(id))),
  };
  for (const node of nodes) {
    const declaration = spec(node);
    if (!declaration) continue;
    for (const port of declaration.inputs) {
      if (inner.some(({ target }) => target.nodeId === node.id && target.portId === port.id)) continue;
      const portId = node.id.slice(0, 48) + '-' + port.id.slice(0, 65);
      entry.revision.inputs.push({ ...port, id: portId, configFieldId: undefined });
      entry.revision.boundaryInputs.push({ portId, target: { nodeId: node.id, portId: port.id } });
    }
    for (const port of declaration.outputs) {
      if (inner.some(({ source }) => source.nodeId === node.id && source.portId === port.id) &&
          !graph.edges.some(({ source, target }) => source.nodeId === node.id && source.portId === port.id && !keep.has(target.nodeId))) continue;
      const portId = node.id.slice(0, 48) + '-' + port.id.slice(0, 65);
      entry.revision.outputs.push({ ...port, id: portId });
      entry.revision.boundaryOutputs.push({ portId, source: { nodeId: node.id, portId: port.id } });
    }
  }
  entry.revision.dependencies = componentDependencies(entry.revision.implementation);
  return entry;
}
