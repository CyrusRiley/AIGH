
import type { ComponentRevision, Contract, Port, Ref } from '../../contracts/model.ts';
import { compileValue, validators } from '../../contracts/schemas.ts';
import { ensure, fail } from '../errors.ts';
import { accepts, canonical, compatible, compileGraph, endpointKey, unique, validatePortValue, validateValue } from './compile.ts';
import { createRegistry } from './registry.ts';
import type { ComponentRegistry, Registry } from './registry.ts';

const revisionKey = (ref: Ref) => ref.id + '@' + ref.revisionId;
const choiceKey = (port: Port) => ({
  id: port.id, category: port.category, semanticId: port.semanticId, required: !!port.required,
  schema: port.schema, default: port.default, merge: port.merge ?? 'single', configFieldId: port.configFieldId,
});

export function interchangeable(before: Contract, after: Contract): boolean {
  const signature = (contract: Contract) => ({
    semanticId: contract.semantic.id,
    inputs: contract.inputs.map(choiceKey).sort((a, b) => a.id.localeCompare(b.id)),
    outputs: contract.outputs.map(choiceKey).sort((a, b) => a.id.localeCompare(b.id)),
    config: [...contract.configFields].sort((a, b) => a.id.localeCompare(b.id)),
  });
  return canonical(signature(before)) === canonical(signature(after))
    && after.permissionsCeiling.every((permission) => before.permissionsCeiling.includes(permission));
}

function checkContract(contract: Contract) {
  unique(contract.inputs.map(({ id }) => id), '/inputs');
  unique(contract.outputs.map(({ id }) => id), '/outputs');
  unique(contract.configFields.map(({ id }) => id), '/configFields');
  unique(contract.permissionsCeiling, '/permissionsCeiling');
  const configPorts = new Set<string>();
  for (const [direction, ports] of [['inputs', contract.inputs], ['outputs', contract.outputs]] as const) {
    for (const port of ports) {
      const path = '/' + direction + '/' + port.id;
      try { compileValue(port.schema); }
      catch { fail('VALUE_SCHEMA', path, '端口 Schema 无效'); }
      const expected = { record: 'object', list: 'array', scalar: undefined, configuration: undefined, control: undefined, artifact: undefined };
      if (expected[port.category] && port.schema.type !== expected[port.category]) {
        fail('PORT_CATEGORY', path, '端口类别与 Schema 不一致');
      }
      if (port.merge === 'list' && (direction !== 'inputs' || !port.schema.items || !['list', 'control'].includes(port.category))) {
        fail('PORT_MERGE', path, '列表合并需要带 items Schema 的列表输入端口');
      }
      if (port.default !== undefined) validatePortValue(port, port.default, path + '/default');
      if (!port.configFieldId) continue;
      const field = contract.configFields.find(({ id }) => id === port.configFieldId);
      if (direction !== 'inputs' || port.category !== 'configuration' || !field ||
          !accepts(port.schema, field.schema) || configPorts.has(field.id)) {
        fail('CONFIG_PORT', path, '配置端口必须唯一指向兼容的内部参数');
      }
      configPorts.add(field.id);
    }
  }
  for (const field of contract.configFields) {
    try { compileValue(field.schema); }
    catch { fail('VALUE_SCHEMA', '/configFields/' + field.id, '参数 Schema 无效'); }
    if (field.default !== undefined) validateValue(field.schema, field.default, '/configFields/' + field.id);
  }
}

function dependencyRefs(revision: ComponentRevision): Ref[] {
  if (revision.implementation.type === 'reference') return [revision.implementation.ref];
  if (revision.implementation.type === 'primitive') return [];
  return revision.implementation.graph.nodes.flatMap((node) => [
    ...(node.implementation.type === 'component' ? [node.implementation.ref] : []),
    ...(node.container ? [node.container.body] : []),
  ]);
}

export function validateComponent(root: Ref, components: ComponentRegistry, registry: Registry = createRegistry(undefined, components)) {
  const checked = new Set<string>();
  const ancestry = new Set<string>();
  const depthLimit = 12;
  let references = 0;
  function visit(ref: Ref, depth: number) {
    const key = revisionKey(ref);
    if (ancestry.has(ref.id)) fail('COMPONENT_RECURSION', '/dependencies', '组件引用图存在递归：' + key);
    if (depth > depthLimit) fail('COMPONENT_DEPTH', '/dependencies', '组件嵌套超过 ' + depthLimit + ' 层');
    if (++references > 2048) fail('COMPONENT_SIZE', '/dependencies', '组件引用总数超过验证上限');
    const entry = components.resolve(ref);
    if (!entry) fail('COMPONENT_UNAVAILABLE', '/dependencies', '找不到组件版本 ' + key);
    ensure(validators.componentDefinition, entry.definition, '/definition');
    ensure(validators.componentRevision, entry.revision, '/revision');
    const { definition, revision } = entry;
    if (definition.componentId !== ref.id || revision.componentId !== ref.id || revision.revisionId !== ref.revisionId) {
      fail('COMPONENT_IDENTITY', '/revision', '组件或修订 ID 与引用不一致');
    }
    if (depth > 1 && revision.validationStatus !== 'published') {
      fail('COMPONENT_UNAVAILABLE', '/dependencies', '依赖必须固定到已发布版本');
    }
    checkContract(revision);
    const declared = revision.dependencies.map(revisionKey);
    unique(declared, '/dependencies');
    const actual = new Set(dependencyRefs(revision).map(revisionKey));
    if (declared.length !== actual.size || declared.some((key) => !actual.has(key))) {
      fail('COMPONENT_DEPENDENCIES', '/dependencies', '依赖声明必须与实现的固定组件引用一致');
    }
    ancestry.add(ref.id);
    for (const dependency of revision.dependencies) visit(dependency, depth + 1);
    ancestry.delete(ref.id);
    if (checked.has(key)) return;

    const implementation = revision.implementation;
    if (implementation.type === 'subgraph') validateBoundary(revision, implementation.graph, registry);
    else {
      if (revision.boundaryInputs.length || revision.boundaryOutputs.length || revision.exposedParamBindings.length) {
        fail('COMPONENT_MAPPING', '/revision', '只有子图实现可声明边界或内部绑定');
      }
      const underlying = registry.resolve({
        id: definition.componentId, label: definition.name, kind: definition.kind, config: {},
        implementation: implementation.type === 'reference' ? { type: 'component', ref: implementation.ref } : implementation,
      }, '/implementation');
      if (implementation.type === 'primitive' && underlying.configFields.some((field) => field.compileTime)) {
        fail('COMPONENT_CONTRACT', '/implementation', '请在子图内固定带编译期设置的基础节点');
      }
      if (!interchangeable(revision, underlying)) fail('COMPONENT_CONTRACT', '/implementation', '外部契约与实现不兼容');
    }
    checked.add(key);
  }
  visit(root, 1);
}

function validateBoundary(revision: ComponentRevision, graph: import('../../contracts/model.ts').Graph, registry: Registry) {
  const inner = new Map(graph.nodes.map((node) => [node.id, registry.resolve(node, '/nodes/' + node.id)]));
  const permissions = new Set(revision.permissionsCeiling);
  for (const spec of inner.values()) {
    if (spec.permissionsCeiling.some((required) => !permissions.has(required))) {
      fail('COMPONENT_PERMISSIONS', '/permissionsCeiling', '内部组件超出外部权限上限');
    }
  }
  const providedInputs = new Set<string>();
  const providedConfig = new Set<string>();
  const mappedInputs = new Set<string>();
  const mappedOutputs = new Set<string>();
  for (const { portId, target } of revision.boundaryInputs) {
    const external = revision.inputs.find(({ id }) => id === portId);
    const internal = inner.get(target.nodeId)?.inputs.find(({ id }) => id === target.portId);
    const key = endpointKey(target.nodeId, target.portId);
    if (!external || !internal || !compatible(external, internal) || providedInputs.has(key) ||
        (internal.required && internal.default === undefined && !external.required && external.default === undefined)) {
      fail('BOUNDARY_INPUT', '/boundaryInputs/' + portId, '外部输入与内部目标不兼容、缺失或重复');
    }
    providedInputs.add(key);
    mappedInputs.add(portId);
  }
  for (const { portId, source } of revision.boundaryOutputs) {
    const external = revision.outputs.find(({ id }) => id === portId);
    const internal = inner.get(source.nodeId)?.outputs.find(({ id }) => id === source.portId);
    if (!external || !internal || !compatible(internal, external) || mappedOutputs.has(portId)) {
      fail('BOUNDARY_OUTPUT', '/boundaryOutputs/' + portId, '外部输出与内部来源不兼容、缺失或重复');
    }
    mappedOutputs.add(portId);
  }
  if (revision.inputs.some((port) => !mappedInputs.has(port.id) &&
        !revision.exposedParamBindings.some((binding) => binding.fieldId === port.configFieldId)) ||
      mappedOutputs.size !== revision.outputs.length) {
    fail('BOUNDARY_UNMAPPED', '/revision', '外部端口需要显式边界映射');
  }
  unique(revision.exposedParamBindings.map(({ fieldId }) => fieldId), '/exposedParamBindings');
  for (const { fieldId, targets } of revision.exposedParamBindings) {
    const field = revision.configFields.find(({ id }) => id === fieldId);
    for (const target of targets) {
      const internal = inner.get(target.nodeId)?.configFields.find(({ id }) => id === target.fieldId);
      const key = endpointKey(target.nodeId, target.fieldId);
      if (!field || !internal || internal.compileTime || !accepts(field.schema, internal.schema) || providedConfig.has(key) ||
          (internal.required && internal.default === undefined && !field.required && field.default === undefined &&
            !Object.hasOwn(graph.nodes.find(({ id }) => id === target.nodeId)?.config ?? {}, target.fieldId))) {
        fail('PARAM_BINDING', '/exposedParamBindings/' + fieldId, '公开参数与内部参数不兼容、缺失或重复');
      }
      providedConfig.add(key);
    }
  }
  compileGraph(graph, registry, { providedInputs, providedConfig });
}
