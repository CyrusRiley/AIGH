
import type { Layout, WorkflowRevision } from '../contracts/model.ts';

export const starter: WorkflowRevision = {
  schemaVersion: 1,
  projectId: 'local', workflowId: 'starter', revisionId: 'draft',
  name: '合成记录处理',
  nodes: [
    { id: 'input', label: 'JSON 输入', kind: 'data', implementation: { type: 'primitive', operation: 'input', revisionId: 'v1' }, config: { value: { sample: 'A-01', count: 3 } } },
    { id: 'transform', label: '字段计数', kind: 'program', implementation: { type: 'primitive', operation: 'transform', revisionId: 'v1' }, config: {} },
    { id: 'agent', label: 'Agent', kind: 'agent', implementation: { type: 'primitive', operation: 'mock-agent', revisionId: 'v1' }, config: { label: '样本校对' } },
    { id: 'output', label: '运行结果', kind: 'data', implementation: { type: 'primitive', operation: 'output', revisionId: 'v1' }, config: {} },
  ],
  edges: [
    { id: 'input-transform', source: { nodeId: 'input', portId: 'value' }, target: { nodeId: 'transform', portId: 'value' }, kind: 'data', transfer: { mode: 'value' } },
    { id: 'transform-agent', source: { nodeId: 'transform', portId: 'value' }, target: { nodeId: 'agent', portId: 'value' }, kind: 'data', transfer: { mode: 'value' } },
    { id: 'agent-output', source: { nodeId: 'agent', portId: 'value' }, target: { nodeId: 'output', portId: 'value' }, kind: 'data', transfer: { mode: 'value' } },
  ],
};
export const starterLayout: Layout = {
  positions: { input: { x: 25, y: 100 }, transform: { x: 240, y: 100 }, agent: { x: 455, y: 100 }, output: { x: 670, y: 100 } },
};
