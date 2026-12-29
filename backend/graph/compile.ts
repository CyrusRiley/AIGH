
import { Graph as DirectedGraph, alg } from '@dagrejs/graphlib';
import type { Edge, Graph, Json, NodeInstance, Port, ValueSchema, Values } from '../../contracts/model.ts';
import { compileValue, validators } from '../../contracts/schemas.ts';
import { ensure, fail } from '../errors.ts';
import type { Registry, ResolvedNode } from './registry.ts';

export type CompiledNode = { instance: NodeInstance; spec: ResolvedNode; inbound: Edge[]; outbound: Edge[] };
export type Compiled = { nodes: Map<string, CompiledNode>; order: string[] };
export type Boundary = { providedInputs?: Set<string>; providedConfig?: Set<string> };
export const endpointKey = (nodeId: string, id: string) => nodeId + ':' + id;
export const portKind = (port: Port) => port.category === 'control' ? 'control'
  : port.category === 'configuration' ? 'configuration' : 'data';

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item);
}

export function accepts(source: ValueSchema, target: ValueSchema): boolean {
  if (!Object.keys(target).length || canonical(source) === canonical(target)) return true;
  if (source.type === 'string' && target.type === 'string' && Object.keys(target).every((key) => ['type', 'minLength', 'maxLength'].includes(key))) {
    return (source.minLength ?? 0) >= (target.minLength ?? 0) && (source.maxLength ?? Infinity) <= (target.maxLength ?? Infinity);
  }
  if (Object.keys(target).length !== 1 || !target.type) return false;
  return source.type === target.type || (source.type === 'integer' && target.type === 'number');
}

export function compatible(source: Port, target: Port): boolean {
  const targetSchema = target.merge === 'list' ? target.schema.items : target.schema;
  const compatibleCategory = target.merge === 'list' ? portKind(source) === portKind(target) : source.category === target.category;
  return compatibleCategory && (!target.semanticId || source.semanticId === target.semanticId)
    && !!targetSchema && accepts(source.schema, targetSchema);
}

export function validateValue(schema: ValueSchema, value: Json, path: string) {
  let check;
  try { check = compileValue(schema); }
  catch { fail('VALUE_SCHEMA', path, '端口或参数的 Draft 7 Schema 无效'); }
  if (!check(value)) fail('VALUE_TYPE', path, check.errors?.[0]?.message ?? '值不符合 Schema');
}

export function validatePortValue(port: Port, value: Json, path: string) {
  validateValue(port.schema, value, path);
  if (port.category === 'artifact') ensure(validators.dataRef, value, path);
}

export function unique(values: string[], path: string) {
  if (new Set(values).size !== values.length) fail('DUPLICATE_ID', path, 'ID 必须唯一');
}

export function compileGraph(graph: Graph, registry: Registry, options: Boundary & { executable?: boolean } = {}): Compiled {
  ensure(validators.graph, { nodes: graph.nodes, edges: graph.edges });
  unique(graph.nodes.map((node) => node.id), '/nodes');
  unique(graph.edges.map((edge) => edge.id), '/edges');

  const topology = new DirectedGraph({ directed: true, multigraph: true });
  const nodes = new Map<string, CompiledNode>();
  for (const instance of graph.nodes) {
    const path = '/nodes/' + instance.id;
    const spec = registry.resolve(instance, path + '/implementation');
    for (const [name, setting] of Object.entries({ ...spec.templateDefaults, ...instance.config })) {
      const field = spec.configFields.find((candidate) => candidate.id === name);
      if (!field) fail('UNKNOWN_CONFIG', path + '/config/' + name, '参数未登记');
      validateValue(field.schema, setting, path + '/config/' + name);
    }
    for (const [name, value] of Object.entries(instance.inputDefaults ?? {})) {
      const port = spec.inputs.find((candidate) => candidate.id === name);
      if (!port) fail('PORT_NOT_FOUND', path + '/inputDefaults/' + name, '找不到用于设置默认值的输入端口');
      validatePortValue(port, value, path + '/inputDefaults/' + name);
    }
    topology.setNode(instance.id);
    nodes.set(instance.id, { instance, spec, inbound: [], outbound: [] });
  }

  const pairs = new Set<string>();
  for (const edge of graph.edges) {
    const path = '/edges/' + edge.id;
    const source = nodes.get(edge.source.nodeId);
    const target = nodes.get(edge.target.nodeId);
    if (!source || !target) fail('NODE_NOT_FOUND', path, '连线节点不存在');
    const from = source.spec.outputs.find(({ id }) => id === edge.source.portId);
    const to = target.spec.inputs.find(({ id }) => id === edge.target.portId);
    if (!from || !to) fail('PORT_NOT_FOUND', path, '连线必须从已登记的输出端口指向输入端口');
    if (portKind(from) !== edge.kind || portKind(to) !== edge.kind || !compatible(from, to)) {
      fail('INCOMPATIBLE_PORTS', path, '端口类别、语义或 Schema 不兼容');
    }
    if ((from.category === 'artifact') !== (edge.transfer.mode === 'reference') &&
      (edge.transfer.mode === 'reference' || edge.transfer.mode === 'value')) {
      fail('TRANSFER_MODE', path, '数据资产端口必须使用引用传递');
    }
    if (options.executable && (edge.transfer.mode !== 'value' &&
        !(edge.transfer.mode === 'reference' && edge.transfer.version === 'pinned'))) {
      fail('CAPABILITY_UNAVAILABLE', path, '当前执行支持值传递和固定版本引用；需要字段映射时插入映射节点');
    }
    const pair = endpointKey(edge.source.nodeId, edge.source.portId) + '>' + endpointKey(edge.target.nodeId, edge.target.portId);
    if (pairs.has(pair)) fail('DUPLICATE_LINK', path, '端口之间已有同一连线');
    pairs.add(pair);
    source.outbound.push(edge);
    target.inbound.push(edge);
    topology.setEdge(source.instance.id, target.instance.id, undefined, edge.id);
  }
  if (!alg.isAcyclic(topology)) fail('CYCLE', '/edges', '有向依赖存在环：' + alg.findCycles(topology).map((group) => group.join(' / ')).join('；'));

  for (const { instance, spec, inbound } of nodes.values()) {
    const wiredConfig = new Set<string>();
    for (const port of spec.inputs) {
      const path = '/nodes/' + instance.id + '/inputs/' + port.id;
      const sources = inbound.filter((edge) => edge.target.portId === port.id).length
        + Number(options.providedInputs?.has(endpointKey(instance.id, port.id)) ?? false);
      if (sources > 1 && port.merge !== 'list') fail('MULTIPLE_SOURCES', path, '单值输入只能接一个来源');
      const hasDefault = Object.hasOwn(instance.inputDefaults ?? {}, port.id) || port.default !== undefined;
      if (!sources && port.required && !hasDefault && !instance.disabled) fail('REQUIRED_INPUT', path, '缺少必需输入');
      if (port.configFieldId && (sources || hasDefault)) wiredConfig.add(port.configFieldId);
    }
    for (const field of spec.configFields) {
      if (field.required && !Object.hasOwn(instance.config, field.id) && field.default === undefined &&
        !Object.hasOwn(spec.templateDefaults ?? {}, field.id) && !instance.disabled &&
        !wiredConfig.has(field.id) && !options.providedConfig?.has(endpointKey(instance.id, field.id))) {
        fail('REQUIRED_CONFIG', '/nodes/' + instance.id + '/config/' + field.id, '缺少必需参数');
      }
    }
  }
  return { nodes, order: alg.topsort(topology) };
}

export function resolveInputs(node: CompiledNode, upstream: Map<string, Values>, supplied: Values = {}, exposed: Values = {}): { inputs: Values; config: Values; delivered: Edge[]; blocked: Edge[]; skipped: boolean } {
  const inputs: Values = {};
  const delivered: Edge[] = [];
  const blocked: Edge[] = [];
  let skipped = false;
  const config = Object.fromEntries([
    ...node.spec.configFields.filter((field) => field.default !== undefined).map((field) => [field.id, field.default as Json]),
    ...Object.entries(node.spec.templateDefaults ?? {}),
    ...Object.entries(node.instance.config),
    ...Object.entries(exposed),
  ]);
  for (const port of node.spec.inputs) {
    const links = node.inbound.filter((edge) => edge.target.portId === port.id);
    const selected = links.flatMap((edge) => {
      const output = upstream.get(edge.source.nodeId);
      if (!output || !Object.hasOwn(output, edge.source.portId)) {
        blocked.push(edge);
        return [];
      }
      delivered.push(edge);
      return [output[edge.source.portId]];
    });
    const externallySupplied = Object.hasOwn(supplied, port.id);
    if (externallySupplied) selected.unshift(supplied[port.id]);
    const local = Object.hasOwn(node.instance.inputDefaults ?? {}, port.id) ? node.instance.inputDefaults?.[port.id] : port.default;
    const value = selected.length ? (port.merge === 'list' ? selected : selected[0]) : links.length ? undefined : local;
    if ((value === undefined && port.required) || (port.category === 'control' && (value === false || (value === undefined && links.length)))) skipped = true;
    if (value === undefined) continue;
    validatePortValue(port, value, '/inputs/' + port.id);
    Object.defineProperty(inputs, port.id, { value, enumerable: true });
    if (port.configFieldId) Object.defineProperty(config, port.configFieldId, { value, enumerable: true, configurable: true });
  }
  for (const field of node.spec.configFields) {
    if (Object.hasOwn(config, field.id)) validateValue(field.schema, config[field.id], '/config/' + field.id);
    else if (field.required && !skipped) fail('REQUIRED_CONFIG', '/config/' + field.id, '缺少必需参数');
  }
  return { inputs, config, delivered, blocked, skipped };
}
