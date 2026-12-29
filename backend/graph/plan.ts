
import type { ComponentRevision, Graph, NodeInstance, Primitive, Ref, WorkflowRevision } from '../../contracts/model.ts';
import { fail } from '../errors.ts';
import { compileGraph, endpointKey } from './compile.ts';
import type { Boundary, Compiled } from './compile.ts';
import type { ComponentRegistry, Registry } from './registry.ts';

export type Action =
  | { type: 'primitive'; implementation: Primitive }
  | { type: 'composite'; revision: ComponentRevision; graph: Plan }
  | { type: 'container'; mode: 'map' | 'loop'; graph: Plan };
export type Plan = Compiled & { actions: Map<string, Action>; graph: Graph };

export function buildPlan(graph: Graph, registry: Registry, library: ComponentRegistry): Plan {
  let definitions = 0;
  function build(source: Graph, parents: string[], boundary: Boundary = {}): Plan {
    if ((definitions += source.nodes.length) > 1200) fail('PLAN_LIMIT', '/nodes', '展开后的静态节点超过 1200 个');
    const compiled = compileGraph(source, registry, { ...boundary, executable: true });
    const actions = new Map<string, Action>();
    for (const { instance } of compiled.nodes.values()) {
      const impl = instance.implementation;
      const path = '/nodes/' + instance.id;
      if (impl.type === 'component') {
        if (instance.container) fail('CONTAINER_KIND', path, '子流程容器需要选择 Loop 或 Map');
        actions.set(instance.id, component(impl.ref, parents));
      } else if (impl.operation === 'loop' || impl.operation === 'map') {
        if (!instance.container) fail('CONTAINER_BODY', path, '请选择一个固定版本的循环体组件');
        const child: NodeInstance = {
          id: 'body', label: '循环体', kind: library.resolve(instance.container.body)?.definition.kind ?? 'program',
          implementation: { type: 'component', ref: instance.container.body }, config: {},
        };
        const spec = registry.resolve(child, path + '/container/body');
        if (!spec.inputs.some((port) => port.id === 'value' && port.category === 'record') ||
            !spec.outputs.some((port) => port.id === 'value' && port.category === 'record')) {
          fail('CONTAINER_BODY', path, '循环体需要记录类型的 value 输入及输出');
        }
        actions.set(instance.id, {
          type: 'container', mode: impl.operation,
          graph: build({ nodes: [child], edges: [] }, parents, { providedInputs: new Set(['body:value']) }),
        });
      } else {
        if (instance.container) fail('CONTAINER_KIND', path, '只有 Loop 或 Map 可以绑定循环体');
        actions.set(instance.id, { type: 'primitive', implementation: impl });
      }
    }
    return { ...compiled, graph: source, actions };
  }

  function component(ref: Ref, parents: string[]): Action {
    if (parents.includes(ref.id)) fail('COMPONENT_RECURSION', '/dependencies', '组件引用图存在递归：' + ref.id);
    if (parents.length >= 12) fail('COMPONENT_DEPTH', '/dependencies', '组件嵌套超过 12 层');
    const entry = library.resolve(ref);
    if (!entry || entry.revision.validationStatus !== 'published') fail('COMPONENT_UNAVAILABLE', '/dependencies', '找不到已发布版本');
    const hierarchy = [...parents, ref.id];
    const revision = entry.revision;
    const impl = revision.implementation;
    if (impl.type === 'primitive') return { type: 'primitive', implementation: impl };
    if (impl.type === 'reference') return component(impl.ref, hierarchy);
    return {
      type: 'composite', revision, graph: build(impl.graph, hierarchy, {
        providedInputs: new Set(revision.boundaryInputs.map(({ target }) => endpointKey(target.nodeId, target.portId))),
        providedConfig: new Set(revision.exposedParamBindings.flatMap(({ targets }) =>
          targets.map((target) => endpointKey(target.nodeId, target.fieldId)))),
      }),
    };
  }

  return build(graph, []);
}

export function sliceWorkflow(workflow: WorkflowRevision, targets: string[]): WorkflowRevision {
  if (!targets.length) return workflow;
  const ids = new Set(workflow.nodes.map(({ id }) => id));
  const incoming = new Map<string, string[]>();
  for (const { source, target } of workflow.edges) {
    const upstream = incoming.get(target.nodeId) ?? [];
    upstream.push(source.nodeId);
    incoming.set(target.nodeId, upstream);
  }
  const keep = new Set<string>();
  const queue = [...targets];
  for (const target of queue) {
    if (keep.has(target)) continue;
    if (!ids.has(target)) fail('RUN_TARGET', '/targets', '局部运行目标或上游节点不存在');
    keep.add(target);
    queue.push(...incoming.get(target) ?? []);
  }
  return { ...workflow, nodes: workflow.nodes.filter(({ id }) => keep.has(id)),
    edges: workflow.edges.filter(({ source, target }) => keep.has(source.nodeId) && keep.has(target.nodeId)) };
}
