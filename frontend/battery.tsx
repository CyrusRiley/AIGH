
import { useEffect } from 'react';
import { Handle, Position, useUpdateNodeInternals } from '@xyflow/react';
import type { Node, NodeProps } from '@xyflow/react';
import type { ActivationState, DataRef, Json, NodeInstance, Port, RunEvent, Values } from '../contracts/model.ts';
import { fieldKinds, fieldMappings, validPointer } from '../contracts/structured.ts';
import type { FieldMapping } from '../contracts/structured.ts';
import type { ScreenSpec } from './editor.ts';
import { uid } from './editor.ts';
import { iconPaths } from './icon-paths.ts';

export const nodeStateLabel: Record<ActivationState, string> = {
  WAITING: '待执行', READY: '就绪', RUNNING: '执行中', COMPLETED: '已完成',
  FAILED: '失败', SKIPPED: '未执行', UNKNOWN: '待核对',
  PAUSED: '已暂停', WAITING_HUMAN: '待审批', WAITING_BREAKPOINT: '断点', WAITING_QUOTA: '待额度',
};
export type Activity = Extract<RunEvent, { type: 'activation.state' }>['payload'] & {
  attemptId?: string;
  progress?: { completed: number; total: number };
};

type BatteryData = {
  label: string; spec?: ScreenSpec; instance?: NodeInstance; boundary?: '输入边界' | '输出边界';
  activity?: Activity; received?: string[]; note?: string; onInspect?: () => void;
  onValue?: (key: string, value: Json) => void; onOpen?: () => void;
  onInputDefault?: (key: string, value: Json | undefined) => void;
};
export type BatteryNode = Node<BatteryData, 'battery' | 'group'>;

type IconName = keyof typeof iconPaths;
const operationIcons: Record<string, IconName> = {
  text: 'file-text', input: 'braces', 'artifact-ref': 'link', 'decode-structure': 'braces',
  'text-config': 'sliders', 'prompt-config': 'file-text', number: 'sliders',
  'select-field': 'braces', 'map-fields': 'braces', 'merge-records': 'git-merge',
  fork: 'git-branch', join: 'git-merge', loop: 'reload', map: 'list-box', branch: 'git-branch',
  list: 'list-box', output: 'monitor', 'artifact-output': 'monitor',
};
export function batteryIcon(node?: NodeInstance): IconName {
  if (node?.kind === 'agent') return 'cpu';
  if (node?.implementation.type === 'primitive') {
    const found = operationIcons[node.implementation.operation];
    if (found) return found;
  }
  return node?.kind === 'program' ? 'code' : node?.kind === 'control' ? 'git-branch' : 'braces';
}

export function PixelIcon({ icon, size = 24 }: { icon: IconName; size?: number }) {
  return <svg className="pixel-icon" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    {iconPaths[icon].map((path) => <path d={path} key={path} />)}
  </svg>;
}
function operationOf(node?: NodeInstance) {
  return node?.implementation.type === 'primitive' ? node.implementation.operation : undefined;
}
export function batteryWidth(node?: NodeInstance) {
  const operation = operationOf(node);
  if (node?.kind === 'agent') return 300;
  if (operation === 'number') return 142;
  if (operation === 'text' || operation === 'artifact-ref') return 76;
  if (operation === 'decode-structure') return 284;
  return node ? 200 : 132;
}

export function dataRefs(values?: Values): DataRef[] {
  const found: DataRef[] = [];
  const todo: Json[] = Object.values(values ?? {});
  while (todo.length && found.length < 12) {
    const candidate = todo.pop();
    if (!candidate || typeof candidate !== 'object') continue;
    if (!Array.isArray(candidate) && candidate.kind === 'artifact' &&
        typeof candidate.revisionId === 'string' && candidate.locator && typeof candidate.locator === 'object' &&
        !Array.isArray(candidate.locator) && typeof candidate.locator.relativePath === 'string') {
      found.push(candidate as unknown as DataRef);
      continue;
    }
    todo.push(...Object.values(candidate));
  }
  return found;
}
export function refCaption(ref: DataRef) {
  return ref.locator.rootId + '/' + ref.locator.relativePath + ' · ' + ref.revisionId;
}

function preview(value: Json): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.length + ' 项';
  if (typeof value === 'object') {
    const ref = dataRefs({ value })[0];
    return ref ? refCaption(ref) : Object.keys(value).length + ' 个字段';
  }
  return typeof value === 'string' ? value.trim().slice(0, 92) : String(value);
}

function HandlePin({ port, output, received }: { port: Port; output?: boolean; received?: boolean }) {
  const shape = port.category === 'configuration' ? 'configuration' : port.category === 'control' ? 'control' : 'data';
  const title = port.label + ' · ' + port.category;
  return <Handle id={port.id} type={output ? 'source' : 'target'} position={output ? Position.Right : Position.Left}
    title={title} aria-label={(output ? '输出 ' : '输入 ') + title} data-received={received || undefined}
    className={'port-pin port-pin--' + shape} />;
}

function PortColumn({ ports, output, received }: { ports: Port[]; output?: boolean; received?: string[] }) {
  return <div className={'port-column ' + (output ? 'port-column--out' : 'port-column--in')}>
    {ports.map((port) => <div className="port-row" key={port.id} title={port.label}>
      <span className="port-name">{port.label}</span>
      <small className="port-type">{port.category}</small>
      <HandlePin port={port} output={output} received={!output && received?.includes(port.id)} />
    </div>)}
  </div>;
}

function FieldEditor({ value, edit }: { value?: Json; edit?: (fields: Json) => void }) {
  const fields = fieldMappings(value) ?? [];
  function change(id: string, patch: Partial<FieldMapping>) {
    edit?.(fields.map((field) => field.id === id ? { ...field, ...patch } : field));
  }
  return <fieldset className="decode-fields">
    <legend>输出字段</legend>
    {fields.map((field) => <div className="decode-field" key={field.id}>
      <label>名称<input aria-label={field.id + ' 显示名称'} defaultValue={field.label} readOnly={!edit}
        key={field.label} onBlur={(event) => { if (event.target.value.trim()) change(field.id, { label: event.target.value.trim() }); }} /></label>
      <label>JSON Pointer<input aria-label={field.id + ' JSON Pointer'} key={field.pointer} defaultValue={field.pointer} readOnly={!edit}
        onBlur={(event) => {
          const pointer = event.target.value;
          event.target.setCustomValidity(validPointer(pointer) ? '' : '请填写有效的 JSON Pointer');
          if (validPointer(pointer)) change(field.id, { pointer }); else event.target.reportValidity();
        }} /></label>
      <label>类型<select aria-label={field.id + ' 字段类型'} disabled={!edit} value={field.kind}
        onChange={(event) => change(field.id, { kind: event.target.value as FieldMapping['kind'] })}>
        {fieldKinds.map((kind) => <option key={kind}>{kind}</option>)}
      </select></label>
      <code>{field.id}</code>
      {edit && <button type="button" disabled={fields.length <= 1} onClick={() => edit(fields.filter((item) => item.id !== field.id))}>移除字段</button>}
    </div>)}
    {edit && <button type="button" disabled={fields.length >= 12}
      onClick={() => edit([...fields, { id: 'field-' + uid().slice(0, 8), label: '新字段', pointer: '/field', kind: 'text' }])}>添加输出字段</button>}
  </fieldset>;
}

function ParameterInput({ label, value, type, multiline, edit }: {
  label: string; value?: Json; type?: string; multiline?: boolean; edit?: (value: Json) => void;
}) {
  if (type === 'string') {
    const props = { 'aria-label': label, readOnly: !edit, value: typeof value === 'string' ? value : '' };
    return multiline ? <textarea {...props} rows={3} onChange={(event) => edit?.(event.target.value)} /> :
      <input {...props} onChange={(event) => edit?.(event.target.value)} />;
  }
  return <input aria-label={label} key={JSON.stringify(value)} readOnly={!edit}
    defaultValue={JSON.stringify(value) ?? ''} onBlur={(event) => {
      const field = event.currentTarget;
      field.setCustomValidity('');
      if (!edit || !field.value.trim()) return;
      try { edit(JSON.parse(field.value) as Json); }
      catch { field.setCustomValidity('请输入有效 JSON'); field.reportValidity(); }
    }} />;
}

export function Battery({ id, data, selected }: NodeProps<BatteryNode>) {
  const { instance, spec, activity, onValue, onInputDefault } = data;
  const inputs = spec?.inputs ?? [];
  const outputs = spec?.outputs ?? [];
  const operation = operationOf(instance);
  const numeric = operation === 'number';
  const mini = numeric || operation === 'text' || operation === 'artifact-ref';
  const symbolic = operation === 'decode-structure';
  const agent = instance?.kind === 'agent';
  const boundaryPort = data.boundary ? inputs[0] ?? outputs[0] : undefined;
  const state = activity?.state ?? (instance?.disabled ? 'SKIPPED' : 'draft');
  const label = agent ? 'Agent' : data.label;
  const impl = instance?.implementation;
  const version = impl?.type === 'component' ? impl.ref.revisionId.slice(0, 8) : impl?.revisionId;
  const updateInternals = useUpdateNodeInternals();
  const portKey = JSON.stringify([inputs.map((port) => port.id), outputs.map((port) => port.id)]);
  useEffect(() => updateInternals(id), [id, portKey, updateInternals]);

  const setting = (key: string) => Object.hasOwn(activity?.config ?? {}, key) ? activity?.config?.[key] :
    Object.hasOwn(instance?.config ?? {}, key) ? instance?.config[key] : spec?.templateDefaults?.[key] ??
      spec?.configFields.find((field) => field.id === key)?.default;
  const refs = dataRefs({
    ...activity?.inputs, ...activity?.outputs, ...(operation === 'artifact-ref' ? { reference: setting('reference') ?? null } : {}),
  });
  const summary = activity?.outputs && state === 'COMPLETED'
    ? Object.entries(activity.outputs).map(([portId, value]) =>
      (outputs.length > 1 ? (outputs.find((port) => port.id === portId)?.label ?? portId) + ' ' : '') + preview(value)).filter(Boolean).join(' · ')
    : '';
  const usage = activity?.usage;
  const progress = activity?.progress;
  const stateText = state === 'draft' ? '尚未运行' : nodeStateLabel[state];

  return <article className={['battery', selected && 'selected', agent && 'battery--agent', mini && 'battery--mini', data.boundary && 'battery--boundary',
    symbolic && 'battery--symbolic'].filter(Boolean).join(' ')} data-state={state} data-operation={operation}
    style={{ width: batteryWidth(instance) }} aria-label={label + '，' + (data.boundary ?? stateText)}
    onClick={(event) => {
      if (event.detail === 2 && !(event.target as Element).closest('details,button,input,textarea,select,.port-pin')) {
        event.stopPropagation();
        (data.onOpen ?? data.onInspect)?.();
      }
    }}>
    {data.note && <div className="node-note" title={data.note}>{data.note}</div>}
    {state === 'RUNNING' && <svg className="battery-rim" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <rect x="0.5" y="0.5" width="99" height="99" pathLength="100" vectorEffect="non-scaling-stroke" />
    </svg>}
    <div className="battery-head">
      {numeric ? <span className="numeric-symbol" aria-hidden="true">#</span> : !data.boundary && <PixelIcon icon={batteryIcon(instance)} size={agent ? 40 : mini || symbolic ? 30 : 24} />}
      {numeric ? (onValue ? <span className="numeric-value nodrag nopan"><ParameterInput label="数值电池的值" value={setting('value')}
        edit={(value) => onValue('value', value)} /></span> : <span className="numeric-value">{String(setting('value') ?? '')}</span>) :
        mini || symbolic ? <strong className="sr-only">{label}</strong> : <strong title={label}>{label}</strong>}
      {boundaryPort && <HandlePin port={boundaryPort} output={outputs.length > 0} />}
      {mini && outputs[0] && <HandlePin port={outputs[0]} output />}
    </div>
    {agent && <div className="battery-config">
      <span title={String(setting('model') ?? '')}>{String(setting('model') ?? '模型待配置')} · {String(setting('effort') ?? '强度待配置')}</span>
      {data.onOpen && <button className="nodrag nopan" type="button" onClick={data.onOpen}>子图</button>}
    </div>}
    {!mini && !data.boundary && (inputs.length > 0 || outputs.length > 0) && <div className="battery-ports" aria-label="端口列表">
      <PortColumn ports={inputs} received={data.received} /><PortColumn ports={outputs} output />
    </div>}
    {!mini && instance && <div className="battery-state">
      <span>{stateText}</span>
      {activity?.elapsedMs !== undefined && <code>{activity.elapsedMs} ms</code>}
      {usage?.outputTokens != null && <code>{usage.outputTokens} 输出 Token</code>}
    </div>}
    {!mini && summary && <p className="battery-result" title={summary}>{summary}</p>}
    {instance && <details className="nodrag nopan battery-details" onToggle={() => updateInternals(id)}>
      <summary title="参数与运行" aria-label={label + ' 参数与运行'}>⋯</summary>
      <div className="battery-panel">
        {data.onOpen && <button type="button" onClick={data.onOpen}>打开子图</button>}
        {data.onInspect && <button type="button" onClick={data.onInspect}>检查器</button>}
        {version && <p>{impl?.type === 'component' ? '复合' : '基础'} · 修订 <code>{version}</code>{spec?.source === 'simulated' ? ' · 模拟' : ''}</p>}
        {spec?.configFields.filter(({ id }) => (!numeric || id !== 'value') && (!symbolic || id !== 'fields')).map((field) =>
          <label key={field.id}>{field.id}<ParameterInput label={data.label + ' ' + field.id} type={field.schema.type}
            multiline={field.id === 'prompt' || operation === 'text' || operation === 'prompt-config'}
            value={setting(field.id)} edit={onValue && ((value) => onValue(field.id, value))} /></label>)}
        {symbolic && <FieldEditor value={setting('fields')} edit={onValue && ((value) => onValue('fields', value))} />}
        <details onToggle={() => updateInternals(id)}>
          <summary>输入输出设置</summary>
          {inputs.map((port) => <label key={port.id}>入 {port.label} · {port.category}{port.required && ' · 必需'}
            <input aria-label={data.label + ' 输入 ' + port.id + ' 默认值'} placeholder="无连线时的 JSON 值"
              readOnly={!onInputDefault} title={JSON.stringify(port.schema)} key={JSON.stringify(instance.inputDefaults?.[port.id])}
              defaultValue={JSON.stringify(Object.hasOwn(instance.inputDefaults ?? {}, port.id) ? instance.inputDefaults?.[port.id] : port.default) ?? ''}
              onBlur={(event) => {
                const field = event.currentTarget;
                field.setCustomValidity('');
                try { onInputDefault?.(port.id, field.value.trim() ? JSON.parse(field.value) as Json : undefined); }
                catch { field.setCustomValidity('请输入有效 JSON'); field.reportValidity(); }
              }} />
          </label>)}
          {outputs.map((port) => <p key={port.id} title={JSON.stringify(port.schema)}>出 {port.label} · {port.category}</p>)}
        </details>
        <p>{stateText} · 耗时 {activity?.elapsedMs === undefined ? '未知' : activity.elapsedMs + ' ms'} · 输出 Token {usage?.outputTokens ?? '未知'}</p>
        {refs.map((ref, index) => <p key={index}><code>{refCaption(ref)}</code> · {ref.access}
          {ref.locator.selector && <code>{JSON.stringify(ref.locator.selector)}</code>}
        </p>)}
        {!refs.length && <p>尚无数据引用</p>}
        <p>{summary || '尚无输出'}</p>
        <p>尚未评析</p>
        {activity?.error && <p role="alert">{activity.error.message}</p>}
      </div>
    </details>}
    {(state === 'RUNNING' || (state === 'PAUSED' && progress)) && <div className={'mini-progress ' + (progress ? '' : 'is-busy')}
      role="progressbar" aria-label={progress ? '任务进度' : '正在执行，进度未知'}
      aria-valuemin={progress ? 0 : undefined} aria-valuemax={progress?.total} aria-valuenow={progress?.completed}>
      <i style={progress ? { width: (100 * progress.completed / progress.total) + '%' } : undefined} />
    </div>}
  </article>;
}
