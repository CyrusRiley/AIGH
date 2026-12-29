
import { useState } from 'react';
import type {
  ComponentEntry, ComponentRevision, Contract, Edge, Graph, Implementation, Layout, Library, NodeInstance, NodeSpec, Port, Ref,
} from '../contracts/model.ts';

export const uid = () => crypto.randomUUID();
export type Document = { workflow: import('../contracts/model.ts').WorkflowRevision; layout: Layout };
export type ScreenSpec = Contract & { name: string; source: import('../contracts/model.ts').Source };
export const refKey = (ref: Ref) => ref.id + '@' + ref.revisionId;
export const implementationKey = (impl: Implementation) =>
  impl.type === 'primitive' ? 'node:' + impl.operation + '@' + impl.revisionId : 'component:' + refKey(impl.ref);
export const edgeKind = (port: Port) => port.category === 'configuration' ? 'configuration'
  : port.category === 'control' ? 'control' : 'data';

export function visibleSpec(node: NodeInstance, specs: NodeSpec[], library: Library): ScreenSpec | undefined {
  const impl = node.implementation;
  if (impl.type === 'primitive') return specs.find((spec) => implementationKey(spec.implementation) === implementationKey(impl));
  const item = library.components.find(({ revision }) => revision.componentId === impl.ref.id && revision.revisionId === impl.ref.revisionId);
  return item ? { ...item.revision, source: item.definition.kind === 'agent' ? 'simulated' : 'system', name: item.definition.name } : undefined;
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
  const first = { ...makeNode(agent), id: 'review', label: 'Agent 初审', config: {} };
  const middle = { ...makeNode(transform), id: 'count', config: {} };
  const last = { ...makeNode(agent), id: 'verify', label: 'Agent 复核', config: {} };
  const graph = {
    nodes: [first, middle, last],
    edges: [
      addEdge({ nodeId: first.id, portId: 'value' }, { nodeId: middle.id, portId: 'value' }, agent.outputs[0]),
      addEdge({ nodeId: middle.id, portId: 'value' }, { nodeId: last.id, portId: 'value' }, transform.outputs[0]),
    ],
  };
  const entry = draftComponent('双 Agent 评阅', 'agent', agent, graph, {
    positions: { review: { x: 225, y: 130 }, count: { x: 455, y: 130 }, verify: { x: 685, y: 130 } },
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
  entry.layout = { positions: Object.fromEntries(nodes.map(({ id }, index) => [id, layout.positions[id] ?? { x: 230 + index * 220, y: 100 }])) };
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
