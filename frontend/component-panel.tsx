
import type { ComponentEntry, ComponentRevision, Contract, NodeInstance, NodeSpec, Port, ValueSchema } from '../contracts/model.ts';
import type { ScreenSpec } from './editor.ts';
import { componentDependencies, refKey, uid } from './editor.ts';

type Props = {
  entry: ComponentEntry; published: ComponentEntry[]; specs: NodeSpec[];
  describe: (node: NodeInstance) => ScreenSpec | undefined; change: (entry: ComponentEntry) => void;
  report: (message: string) => void;
};
const simpleSchemas: Record<Port['category'], ValueSchema> = {
  record: { type: 'object' }, list: { type: 'array', items: {} }, scalar: { type: 'number' },
  artifact: {}, control: { type: 'boolean' }, configuration: { type: 'string', maxLength: 80 },
};
const contractOf = ({ semantic, inputs, outputs, configFields, permissionsCeiling }: Contract) =>
  structuredClone({ semantic, inputs, outputs, configFields, permissionsCeiling });

export function ComponentPanel({ entry, published, specs, describe, change, report }: Props) {
  const { revision, definition } = entry;
  const implementation = revision.implementation;
  const nodes = implementation.type === 'subgraph' ? implementation.graph.nodes : [];
  function edit(patch: Partial<ComponentRevision>) { change({ ...entry, revision: { ...revision, ...patch } }); }
  function selectImplementation(value: string) {
    if (value === 'subgraph') {
      edit({ implementation: { type: 'subgraph', graph: { nodes: [], edges: [] } }, dependencies: [] });
      return;
    }
    const spec = specs.find((item) => value === 'primitive:' + item.implementation.operation);
    const dep = published.find((item) => value === 'reference:' + refKey({ id: item.revision.componentId, revisionId: item.revision.revisionId }));
    if (!spec && !dep) return;
    const nextImplementation: ComponentRevision['implementation'] = spec?.implementation ?? {
      type: 'reference', ref: { id: dep!.revision.componentId, revisionId: dep!.revision.revisionId },
    };
    change({
      ...entry,
      definition: { ...definition, kind: spec?.kind ?? dep!.definition.kind },
      revision: {
        ...revision, ...contractOf(spec ?? dep!.revision), implementation: nextImplementation,
        dependencies: componentDependencies(nextImplementation), boundaryInputs: [], boundaryOutputs: [], exposedParamBindings: [],
      },
    });
  }

  function patchPort(direction: 'inputs' | 'outputs', id: string, partial: Partial<Port>) {
    edit({ [direction]: revision[direction].map((port) => port.id === id ? { ...port, ...partial } : port) });
  }

  function removePort(direction: 'inputs' | 'outputs', id: string) {
    edit({
      [direction]: revision[direction].filter((port) => port.id !== id),
      boundaryInputs: direction === 'inputs' ? revision.boundaryInputs.filter((item) => item.portId !== id) : revision.boundaryInputs,
      boundaryOutputs: direction === 'outputs' ? revision.boundaryOutputs.filter((item) => item.portId !== id) : revision.boundaryOutputs,
    });
  }

  return <div className="component-panel">
    <label>组件名称<input value={definition.name} onChange={(event) => change({ ...entry, definition: { ...definition, name: event.target.value } })} /></label>
    <label>实现<select value={implementation.type === 'subgraph' ? 'subgraph' : implementation.type === 'primitive'
      ? 'primitive:' + implementation.operation : 'reference:' + refKey(implementation.ref)}
      onChange={(event) => selectImplementation(event.target.value)}>
      <option value="subgraph">内部子图</option>
      <optgroup label="基础实现">{specs.filter((spec) => !['loop', 'map'].includes(spec.implementation.operation) && !spec.configFields.some((field) => field.compileTime)).map((spec) =>
        <option key={spec.implementation.operation} value={'primitive:' + spec.implementation.operation}>{spec.name}</option>)}</optgroup>
      <optgroup label="引用固定版本">{published.filter((item) => item.definition.componentId !== definition.componentId).map((item) => {
        const key = refKey({ id: item.revision.componentId, revisionId: item.revision.revisionId });
        return <option key={key} value={'reference:' + key}>{item.definition.name} · {item.revision.revisionId.slice(0, 8)}</option>;
      })}</optgroup>
    </select></label>
    <label>语义 ID<input value={revision.semantic.id} onChange={(event) => edit({ semantic: { ...revision.semantic, id: event.target.value } })} /></label>
    <label>用途说明<input value={revision.semantic.description} onChange={(event) => edit({ semantic: { ...revision.semantic, description: event.target.value } })} /></label>
    {implementation.type === 'subgraph' && <>
      {(['inputs', 'outputs'] as const).map((direction) => <details key={direction}>
        <summary>{direction === 'inputs' ? '输入边界' : '输出边界'} · {revision[direction].length}</summary>
        {revision[direction].map((port) => <div key={port.id} className="port-edit">
          <code>{port.id}</code>
          <input aria-label="端口名称" value={port.label} onChange={(event) => patchPort(direction, port.id, { label: event.target.value })} />
          <select aria-label="端口类型" value={port.category} onChange={(event) => {
            const category = event.target.value as Port['category'];
            patchPort(direction, port.id, { category, schema: simpleSchemas[category], semanticId: category === 'record' ? 'record.object' : undefined,
              configFieldId: undefined, merge: undefined });
          }}>
            {Object.keys(simpleSchemas).map((key) => <option key={key}>{key}</option>)}
          </select>
          <button onClick={() => removePort(direction, port.id)}>删除端口</button>
          <label>端口语义 ID<input value={port.semanticId ?? ''}
            onChange={(event) => patchPort(direction, port.id, { semanticId: event.target.value || undefined })} /></label>
          <label>Schema<input key={JSON.stringify(port.schema)} defaultValue={JSON.stringify(port.schema)} onBlur={(event) => {
            try { patchPort(direction, port.id, { schema: JSON.parse(event.target.value) as ValueSchema }); }
            catch { report('端口 Schema 需要有效 JSON'); }
          }} /></label>
          {direction === 'inputs' && <label className="inline"><input type="checkbox" checked={!!port.required}
            onChange={(event) => patchPort(direction, port.id, { required: event.target.checked })} />必需</label>}
          <span className="muted">{direction === 'inputs' ? revision.boundaryInputs.filter((item) => item.portId === port.id).length :
            revision.boundaryOutputs.filter((item) => item.portId === port.id).length} 条边界映射</span>
        </div>)}
        <form className="inline" onSubmit={(event) => {
          event.preventDefault();
          const field = new FormData(event.currentTarget).get('portId');
          const id = String(field || 'port-' + uid().slice(0, 6));
          if (revision[direction].some((port) => port.id === id)) { report('此方向已有同名端口'); return; }
          edit({ [direction]: [...revision[direction], { id, label: id, category: 'record', schema: { type: 'object' },
            semanticId: 'record.object', required: direction === 'inputs' ? true : undefined }] });
          event.currentTarget.reset();
        }}>
          <input name="portId" aria-label="新端口 ID" placeholder="端口 ID" /><button>添加端口</button>
        </form>
      </details>)}
      <details>
        <summary>公开参数绑定 · {revision.exposedParamBindings.length}</summary>
        {revision.configFields.map((field) => {
          const mapping = revision.exposedParamBindings.find((binding) => binding.fieldId === field.id);
          return <div className="port-edit" key={field.id}><code>{field.id}</code>
            {mapping?.targets.map((target) => <button key={target.nodeId + ':' + target.fieldId} onClick={() => {
              const remaining = mapping.targets.filter((item) => item !== target);
              edit({ exposedParamBindings: revision.exposedParamBindings.flatMap((item) =>
                item !== mapping ? [item] : remaining.length ? [{ ...item, targets: remaining }] : []) });
            }}>{nodes.find(({ id }) => id === target.nodeId)?.label ?? target.nodeId}.{target.fieldId} ×</button>)}
            <select aria-label={'绑定 ' + field.id} value="" onChange={(event) => {
              if (!event.target.value) return;
              const [nodeId, fieldId] = event.target.value.split(':');
              edit({ exposedParamBindings: [...revision.exposedParamBindings.filter((item) => item.fieldId !== field.id),
                { fieldId: field.id, targets: [...mapping?.targets ?? [], { nodeId, fieldId }] }] });
            }}><option value="">选择内部参数</option>
              {nodes.flatMap((node) => (describe(node)?.configFields ?? []).filter((internal) =>
                !internal.compileTime && !revision.exposedParamBindings.some((binding) => binding.targets.some((target) => target.nodeId === node.id && target.fieldId === internal.id)))
                .map((internal) => <option key={node.id + ':' + internal.id} value={node.id + ':' + internal.id}>{node.label} · {internal.id}</option>))}
            </select>
          </div>;
        })}
        <select aria-label="公开新的内部参数" value="" onChange={(event) => {
          if (!event.target.value) return;
          const [nodeId, id] = event.target.value.split(':');
          const node = nodes.find((item) => item.id === nodeId);
          const field = node && describe(node)?.configFields.find((item) => item.id === id);
          if (!field) return;
          const fieldId = revision.configFields.some((item) => item.id === id) ? id + '-' + uid().slice(0, 6) : id;
          const external = { ...field, id: fieldId };
          edit({ configFields: [...revision.configFields, external],
            inputs: [...revision.inputs, { id: 'config-' + fieldId, label: fieldId, category: 'configuration',
              schema: field.schema, configFieldId: fieldId }],
            exposedParamBindings: [...revision.exposedParamBindings, { fieldId, targets: [{ nodeId, fieldId: id }] }],
          });
        }}><option value="">从内部参数新建公开参数</option>
          {nodes.flatMap((node) => (describe(node)?.configFields ?? []).filter((field) => !field.compileTime && !revision.exposedParamBindings
            .some((binding) => binding.targets.some((target) => target.nodeId === node.id && target.fieldId === field.id)))
            .map((field) => <option key={node.id + ':' + field.id} value={node.id + ':' + field.id}>{node.label} · {field.id}</option>))}
        </select>
      </details>
    </>}
  </div>;
}
