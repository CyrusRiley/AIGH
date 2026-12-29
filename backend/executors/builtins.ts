
import { setTimeout as delay } from 'node:timers/promises';
import type { Capability, Contract, Json, Kind, NodeSpec, Port, Source, Values } from '../../contracts/model.ts';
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
const agentFields = [
  { id: 'label', schema: text, default: '模拟 Agent' },
  { id: 'model', schema: text, default: '模拟模型' },
  { id: 'effort', schema: text, default: 'medium' },
  { id: 'prompt', schema: prompt, default: '' },
];

function makeSpec(operation: string, name: string, kind: Kind, source: Source, shape: Partial<Contract>): NodeSpec {
  return {
    name, kind, source, implementation: { type: 'primitive', operation, revisionId: 'v1' },
    semantic: { id: operation, description: name },
    inputs: [], outputs: [], configFields: [], permissionsCeiling: [], ...shape,
  };
}

export const builtinSpecs = [
  makeSpec('input', 'JSON 输入', 'data', 'deterministic', {
    outputs: [value], configFields: [{ id: 'value', schema: record, required: true }],
  }),
  makeSpec('transform', '字段计数', 'program', 'deterministic', {
    inputs: [{ ...value, required: true }, when], outputs: [value],
  }),
  makeSpec('mock-agent', 'Agent', 'agent', 'simulated', {
    inputs: [
      { ...value, required: true }, when,
      ...agentFields.map(({ id, schema }, index): Port => ({ id, label: ['标签', '模型', '推理强度', '提示词'][index],
        category: 'configuration', schema, configFieldId: id })),
    ],
    outputs: [value],
    configFields: agentFields,
  }),
  makeSpec('output', '运行结果', 'data', 'deterministic', {
    inputs: [{ ...value, required: true }], outputs: [value],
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
    inputs: [{ ...value, required: true }, when], outputs: [value], configFields: [{ id: 'field', schema: text, default: 'sample' }],
  }),
  makeSpec('map-fields', '字段映射', 'data', 'deterministic', {
    inputs: [{ ...value, required: true }, when], outputs: [value], configFields: [{ id: 'fields', schema: record, default: {} }],
  }),
  makeSpec('merge-records', '记录合并', 'data', 'deterministic', {
    inputs: [{ ...value, required: true }, { ...value, id: 'right', label: '右侧记录', required: true }, when], outputs: [value],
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
      { id: 'operator', schema: { type: 'string', enum: ['eq', 'exists', 'gt'] }, default: 'eq' },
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
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, key)) return undefined;
  return value[key];
}

const executors = new Map<string, Executor>([
  ['input', builtin('deterministic', ({ config }) => ({ value: config.value }))],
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
    const item = fieldValue(inputs.value, String(config.field));
    const choose = !config.field ? config.condition : config.operator === 'exists' ? item !== undefined : config.operator === 'gt'
      ? typeof item === 'number' && typeof config.compare === 'number' && item > config.compare : item === config.compare;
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
  { id: 'control-preview', availability: 'simulated', detail: '控制节点按串行预览运行；持久暂停待第 4 阶段' },
];

export const builtinProvider: ExecutionProvider = {
  capabilities,
  resolve(operation, revisionId) { return revisionId === 'v1' ? executors.get(operation) : undefined; },
};
