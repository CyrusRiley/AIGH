
import type { ComponentDefinition, ComponentRevision, Contract, IdentityTemplate, NodeInstance, NodeSpec, Ref, Source, Values } from '../../contracts/model.ts';
import { fail } from '../errors.ts';
import { builtinSpecs } from '../executors/builtins.ts';
import { fieldMappings, mappedPort } from '../../contracts/structured.ts';

export type ResolvedNode = Contract & { name: string; source: Source; templateDefaults?: Values };
export type Registry = {
  resolve(node: NodeInstance, path: string): ResolvedNode;
};
export type ComponentRegistry = {
  resolve(ref: Ref): { definition: ComponentDefinition; revision: ComponentRevision } | undefined;
  identity?(ref: Ref): IdentityTemplate | undefined;
};
export type RegisteredSpec = (operation: string, revisionId: string) => NodeSpec | undefined;
export function createRegistry(specs: NodeSpec[] = builtinSpecs, components?: ComponentRegistry, registered?: RegisteredSpec): Registry {
  const byVersion = new Map(specs.map((spec) => [
    spec.implementation.operation + '@' + spec.implementation.revisionId, spec,
  ]));
  return {
    resolve(node, path) {
      const impl = node.implementation;
      if (impl.type === 'component') {
        const entry = components?.resolve(impl.ref);
        if (!entry || entry.definition.componentId !== impl.ref.id || entry.revision.componentId !== impl.ref.id
          || entry.revision.revisionId !== impl.ref.revisionId || entry.revision.validationStatus !== 'published') {
          fail('COMPONENT_UNAVAILABLE', path, '找不到已发布的固定组件版本');
        }
        if (entry.definition.kind !== node.kind) fail('NODE_KIND', path, '节点类别与组件不一致');
        return resolveIdentity(node, { ...entry.revision, source: 'system', name: entry.definition.name }, path);
      }
      const spec = byVersion.get(impl.operation + '@' + impl.revisionId) ?? registered?.(impl.operation, impl.revisionId);
      if (!spec) fail('UNKNOWN_OPERATION', path, '找不到固定节点实现版本');
      if (spec.kind !== node.kind) fail('NODE_KIND', path, '节点类别与实现不一致');
      if (impl.operation === 'decode-structure') {
        const fields = fieldMappings(node.config.fields ?? spec.configFields[0].default);
        if (!fields) fail('FIELD_MAPPING', path + '/config/fields', '输出字段需有唯一 ID、类型和有效 JSON Pointer');
        return { ...spec, outputs: fields.map(mappedPort) };
      }
      return resolveIdentity(node, spec, path);
    },
  };

  function resolveIdentity(node: NodeInstance, spec: ResolvedNode, path: string): ResolvedNode {
    if (!node.identityTemplate) return spec;
    const identity = components?.identity?.(node.identityTemplate);
    if (!identity || node.kind !== 'agent' || identity.contract.semantic.id !== spec.semantic.id || identity.permissions.length) {
      fail('IDENTITY_UNAVAILABLE', path, '身份模板版本不存在或与 Agent 语义不兼容');
    }
    return { ...spec, templateDefaults: identity.defaults };
  }
}
