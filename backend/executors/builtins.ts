
import { setTimeout as delay } from 'node:timers/promises';
import type { Capability, Contract, Json, Kind, NodeSpec, Port, Source, Values } from '../../contracts/model.ts';
import { fieldMappings, fieldMappingsSchema, literalPointer, pointerValue, validPointer } from '../../contracts/structured.ts';
import { canonical } from '../graph/compile.ts';
import { fail } from '../errors.ts';
import type { ExecutionContext, ExecutionProvider, Executor, ExecutionResult } from './protocol.ts';

const record = { type: 'object' } as const;
const value = { id: 'value', label: 'JSON 对象', category: 'record', semanticId: 'record.object', schema: record } as const;
const text = { type: 'string', maxLength: 80 } as const;
const prompt = { type: 'string', maxLength: 2000 } as const;
const bool = { type: 'boolean' } as const;
const number = { type: 'number' } as const;
const list = { type: 'array', items: record, maxItems: 16 } as const;
const when: Port = { id: 'when', label: '执行条件', category: 'control', schema: bool };
const go: Port = { id: 'go', label: '继续', category: 'control', schema: bool };
const items: Port = { id: 'items', label: '记录列表', category: 'list', schema: list };
const numeric: Port = { id: 'value', label: '数值', category: 'scalar', schema: number };
const textValue: Port = { id: 'text', label: '文本', category: 'scalar', schema: { type: 'string' } };
const artifact: Port = { id: 'ref', label: '数据引用', category: 'artifact', schema: record };
const agentFields = [
  { id: 'label', schema: text, default: '模拟 Agent' },
  { id: 'model', schema: text, default: '模拟模型' },
  { id: 'effort', schema: text, default: 'medium' },
  { id: 'prompt', schema: prompt, default: '' },
];
const operators = ['eq', 'neq', 'exists', 'gt', 'gte', 'lt', 'lte'];

function makeSpec(operation: string, name: string, kind: Kind, source: Source, shape: Partial<Contract>): NodeSpec {
  return {
    name, kind, source, implementation: { type: 'primitive', operation, revisionId: 'v1' },
    semantic: { id: operation, description: name },
    inputs: [], outputs: [], configFields: [], permissionsCeiling: [], ...shape,
  };
}

export const builtinSpecs = [
  makeSpec('input', 'JSON 输入', 'data', 'deterministic', {
    outputs: [{ ...value, label: '输入值' }], configFields: [{ id: 'value', schema: record, required: true }],
  }),
  makeSpec('text', '文本输入', 'data', 'deterministic', {
    outputs: [textValue], configFields: [{ id: 'value', schema: prompt, default: '' }],
  }),
  makeSpec('artifact-ref', '数据引用', 'data', 'deterministic', {
    outputs: [artifact],
    configFields: [{ id: 'reference', schema: record, required: true }],
  }),
  makeSpec('artifact-output', '成果引用', 'data', 'deterministic', {
    inputs: [{ ...artifact, required: true }], outputs: [artifact],
  }),
  makeSpec('decode-structure', '结构解读', 'data', 'deterministic', {
    inputs: [{ ...value, label: '对象', semanticId: undefined }, { ...items, schema: { type: 'array' } }, { ...textValue, label: 'JSON 文本' }, when],
    configFields: [{ id: 'fields', schema: fieldMappingsSchema, compileTime: true,
      default: [{ id: 'value', label: '数值', pointer: '/value', kind: 'number' }] }],
  }),
  makeSpec('transform', '字段计数', 'program', 'deterministic', {
    inputs: [{ ...value, label: '源记录', required: true }, when], outputs: [{ ...value, label: '统计结果' }],
  }),
  makeSpec('mock-agent', 'Agent', 'agent', 'simulated', {
    inputs: [
      { ...value, label: '任务资料', required: true }, when,
      ...agentFields.map(({ id, schema }, index): Port => ({ id, label: ['标签', '模型', '推理强度', '提示词'][index],
        category: 'configuration', schema, configFieldId: id })),
    ],
    outputs: [{ ...value, label: '结果' }],
    configFields: agentFields,
  }),
  makeSpec('output', '运行结果', 'data', 'deterministic', {
    inputs: [{ ...value, label: '待预览', required: true }], outputs: [{ ...value, label: '已接收' }],
  }),
  makeSpec('text-config', '文本配置', 'config', 'deterministic', {
    outputs: [{ id: 'value', label: '短文本', category: 'configuration', schema: text }],
    configFields: [{ id: 'value', schema: text, required: true }],
  }),
  makeSpec('prompt-config', '提示词配置', 'config', 'deterministic', {
    outputs: [{ id: 'value', label: '提示词', category: 'configuration', schema: prompt }],
    configFields: [{ id: 'value', schema: prompt, default: '' }],
  }),
  makeSpec('list', '记录列表', 'data', 'deterministic', {
    outputs: [items], configFields: [{ id: 'items', schema: list, default: [] }],
  }),
  makeSpec('select-field', '字段选择', 'data', 'deterministic', {
    inputs: [{ ...value, label: '记录', required: true }, when], outputs: [{ ...value, label: '所选字段' }], configFields: [{ id: 'field', schema: text, default: 'sample' }],
  }),
  makeSpec('map-fields', '字段映射', 'data', 'deterministic', {
    inputs: [{ ...value, label: '源记录', required: true }, when], outputs: [{ ...value, label: '映射结果' }], configFields: [{ id: 'fields', schema: record, default: {} }],
  }),
  makeSpec('merge-records', '记录合并', 'data', 'deterministic', {
    inputs: [{ ...value, label: '左侧记录', required: true }, { ...value, id: 'right', label: '右侧记录', required: true }, when],
    outputs: [{ ...value, label: '合并结果' }],
  }),
  makeSpec('number', '数值常量', 'data', 'deterministic', {
    outputs: [numeric], configFields: [{ id: 'value', schema: number, default: 0 }],
  }),
  makeSpec('add', '数值加法', 'program', 'deterministic', {
    inputs: [{ ...numeric, required: true }, { ...numeric, id: 'right', label: '加数', required: true }, when], outputs: [numeric],
  }),
  makeSpec('branch', 'Branch 分支', 'control', 'deterministic', {
    inputs: [value, when], outputs: [{ ...go, id: 'yes', label: '条件成立' }, { ...go, id: 'no', label: '条件不成立' }],
    configFields: [{ id: 'condition', schema: bool, default: true }, { id: 'field', schema: text, default: '' },
      { id: 'pointer', schema: { type: 'string', maxLength: 300 }, default: '' },
      { id: 'operator', schema: { type: 'string', enum: operators }, default: 'eq' },
      { id: 'all', schema: { type: 'array', maxItems: 12, items: { type: 'object', required: ['pointer', 'operator'],
        properties: { pointer: { type: 'string', maxLength: 300 }, operator: { type: 'string', enum: operators }, compare: {} },
        additionalProperties: false } }, default: [] },
      { id: 'compare', schema: {}, default: null }],
  }),
  makeSpec('fork', 'Fork 分发', 'control', 'deterministic', {
    inputs: [when], outputs: [{ ...go, id: 'left', label: '左路' }, { ...go, id: 'right', label: '右路' }],
  }),
  makeSpec('join', 'Join 汇合', 'control', 'deterministic', {
    inputs: [{ ...when, required: true, merge: 'list', schema: { type: 'array', items: bool } }], outputs: [go],
  }),
  makeSpec('human-gate', 'Human Gate 模拟审批', 'control', 'simulated', {
    inputs: [when], outputs: [go], configFields: [{ id: 'approved', schema: bool, default: false }],
  }),
  makeSpec('human-approval', 'Human Gate 人工审批', 'control', 'system', {
    inputs: [{ ...value, label: '审批材料' }, when], outputs: [go, { ...value, id: 'review', label: '审批记录' }],
  }),
  makeSpec('loop', 'Loop 有限循环', 'control', 'deterministic', {
    inputs: [{ ...value, required: true }, when], outputs: [value],
    configFields: [{ id: 'iterations', schema: { type: 'integer', minimum: 1, maximum: 8 }, default: 2 }],
  }),
  makeSpec('map', 'Map 有限批处理', 'control', 'deterministic', {
    inputs: [{ ...items, required: true }, when], outputs: [items],
  }),
];

function builtin(source: Source, calculate: (ctx: ExecutionContext) => Values): Executor {
  return {
    prepare: (ctx) => ctx,
    start: (ctx) => ctx,
    async *events() {
      if (source === 'simulated' && calculate === mockResult) {
        yield { type: 'progress', message: '模拟 Agent 处理合成 JSON' };
        await delay(650);
      }
    },
    finish(ctx): ExecutionResult {
      return {
        outputs: calculate(ctx),
        usage: {
          source, modelCalls: 0, inputTokens: null, cachedInputTokens: null,
          outputTokens: null, reasoningTokens: null, reasoningIncludedInOutput: null,
        },
      };
    },
    async cancel() { return 'unsupported'; },
    async reconcile() { return 'unknown'; },
  };
}

function mockResult({ inputs, config }: ExecutionContext): Values {
  return { value: { input: inputs.value, simulation: {
    label: config.label, model: config.model, effort: config.effort, prompt: config.prompt, source: 'simulated',
  } } };
}

function fieldValue(value: Json, key: string): Json | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return pointerValue(value, literalPointer(key));
}

function compareAt(value: Json, pointer: string, operator: string, comparison?: Json) {
  if (!validPointer(pointer)) fail('BRANCH_POINTER', '/config/pointer', '分支条件需要有效的 JSON Pointer');
  const item = pointerValue(value, pointer);
  if (operator === 'exists') return item !== undefined;
  if (operator === 'eq' || operator === 'neq') {
    return item !== undefined && ((canonical(item) === canonical(comparison)) === (operator === 'eq'));
  }
  if (typeof item !== 'number' || typeof comparison !== 'number') return false;
  if (operator === 'gt') return item > comparison;
  if (operator === 'gte') return item >= comparison;
  if (operator === 'lt') return item < comparison;
  return item <= comparison;
}

const executors = new Map<string, Executor>([
  ['input', builtin('deterministic', ({ config }) => ({ value: config.value }))],
  ['text', builtin('deterministic', ({ config }) => ({ text: config.value }))],
  ['artifact-ref', builtin('deterministic', ({ config }) => ({ ref: config.reference }))],
  ['artifact-output', builtin('deterministic', ({ inputs }) => ({ ref: inputs.ref }))],
  ['decode-structure', builtin('deterministic', ({ config, inputs }) => {
    const supplied = ['value', 'items', 'text'].filter((key) => Object.hasOwn(inputs, key));
    if (supplied.length !== 1) fail('DECODE_INPUT', '/inputs', '请选择一个对象、列表或 JSON 文本输入');
    let data: Json = inputs[supplied[0]];
    if (supplied[0] === 'text') {
      try { data = JSON.parse(String(inputs.text)) as Json; }
      catch { fail('DECODE_JSON', '/inputs/text', '输入文本不是有效 JSON'); }
    }
    const fields = fieldMappings(config.fields);
    if (!fields) fail('FIELD_MAPPING', '/config/fields', '检查字段 ID、类型和 JSON Pointer');
    return Object.fromEntries(fields.map(({ id, pointer }) => {
      const result = pointerValue(data, pointer);
      if (result === undefined) fail('FIELD_MISSING', '/outputs/' + id, '输入缺少映射字段 ' + pointer);
      return [id, result];
    }));
  })],
  ['transform', builtin('deterministic', ({ inputs }) => ({
    value: { input: inputs.value, fieldCount: Object.keys(inputs.value as Values).length },
  }))],
  ['mock-agent', builtin('simulated', mockResult)],
  ['output', builtin('deterministic', ({ inputs }) => ({ value: inputs.value }))],
  ['text-config', builtin('deterministic', ({ config }) => ({ value: config.value }))],
  ['prompt-config', builtin('deterministic', ({ config }) => ({ value: config.value }))],
  ['number', builtin('deterministic', ({ config }) => ({ value: config.value }))],
  ['list', builtin('deterministic', ({ config }) => ({ items: config.items }))],
  ['select-field', builtin('deterministic', ({ inputs, config }) => {
    const key = String(config.field);
    const selected = fieldValue(inputs.value, key);
    if (selected === undefined) fail('FIELD_MISSING', '/config/field', '输入对象缺少所选字段');
    return { value: { [key]: selected } };
  })],
  ['map-fields', builtin('deterministic', ({ inputs, config }) => ({ value: Object.fromEntries(
    Object.entries(config.fields as Values).map(([key, source]) => {
      const val = typeof source === 'string' ? fieldValue(inputs.value, source) : undefined;
      if (val === undefined) fail('FIELD_MISSING', '/config/fields/' + key, '映射源字段不存在');
      return [key, val];
    }),
  ) }))],
  ['merge-records', builtin('deterministic', ({ inputs }) => ({ value: { ...inputs.value as Values, ...inputs.right as Values } }))],
  ['add', builtin('deterministic', ({ inputs }) => ({ value: Number(inputs.value) + Number(inputs.right) }))],
  ['branch', builtin('deterministic', ({ inputs, config }) => {
    const tests = config.all as Values[];
    const choose = tests.length ? tests.every(({ pointer, operator, compare }) => compareAt(inputs.value, String(pointer), String(operator), compare))
      : config.pointer || config.field ? compareAt(inputs.value, String(config.pointer || literalPointer(String(config.field))),
        String(config.operator), config.compare) : config.condition;
    return { [choose ? 'yes' : 'no']: true };
  })],
  ['fork', builtin('deterministic', () => ({ left: true, right: true }))],
  ['join', builtin('deterministic', () => ({ go: true }))],
  ['human-gate', builtin('simulated', ({ config }): Values => config.approved ? { go: true } : {})],
]);

const capabilities: Capability[] = [
  { id: 'dag', availability: 'available', detail: '有向无环图、类型检查及串行执行' },
  { id: 'mock-agent', availability: 'simulated', detail: '模拟 Agent · 真实模型调用 0 次' },
  { id: 'codex', availability: 'unavailable', detail: '真实 Codex 执行未接入' },
  { id: 'composite', availability: 'available', detail: '固定版本复合组件与层次运行' },
  { id: 'control-preview', availability: 'available', detail: '分支、汇合、有限循环、批量与审批控制' },
];

export const builtinProvider: ExecutionProvider = {
  capabilities,
  resolve(operation, revisionId) { return revisionId === 'v1' ? executors.get(operation) : undefined; },
};
