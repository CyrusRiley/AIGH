
import { useEffect, useMemo } from 'react';
import { Background, BackgroundVariant, Controls, Handle, Position, ReactFlow, ReactFlowProvider, useNodesState,
  useReactFlow, useUpdateNodeInternals } from '@xyflow/react';
import type { Connection, Edge as FlowEdge, Node, NodeProps } from '@xyflow/react';
import type { ActivationState, EdgeState, Graph, Json, Layout, NodeInstance, Port, RunEvent } from '../contracts/model.ts';
import type { ComponentRevision } from '../contracts/model.ts';
import type { ScreenSpec } from './editor.ts';

export const nodeStateLabel: Record<ActivationState, string> = {
  WAITING: '等待依赖', READY: '就绪', RUNNING: '运行中', COMPLETED: '已完成',
  FAILED: '失败', SKIPPED: '已跳过', UNKNOWN: '待核对',
};
const kindLabel = { data: '数据', program: '程序', agent: 'Agent', control: '控制', config: '配置' };
const edgeColors: Record<EdgeState, string> = { WAITING: '#82939d', AVAILABLE: '#c38926', DELIVERED: '#07816c', BLOCKED: '#b25549' };
const edgeLabels: Record<EdgeState, string> = { WAITING: '等待', AVAILABLE: '可传递', DELIVERED: '已交付', BLOCKED: '已阻塞' };
type Activity = Extract<RunEvent, { type: 'activation.state' }>['payload'];
type BatteryData = {
  label: string; spec?: ScreenSpec; instance?: NodeInstance; boundary?: '输入边界' | '输出边界';
  activity?: Activity; onValue?: (key: string, value: Json) => void; onOpen?: () => void;
  onInputDefault?: (key: string, value: Json | undefined) => void;
};
type BatteryNode = Node<BatteryData, 'battery' | 'group'>;

function PortHandle({ port, output, index }: { port: Port; output?: boolean; index: number }) {
  return <Handle id={port.id} type={output ? 'source' : 'target'} position={output ? Position.Right : Position.Left}
    style={{ top: 49 + index * 19 }} title={port.label + ' · ' + port.category}
    className={port.category === 'configuration' ? 'configuration-port' : port.category === 'control' ? 'control-port' : ''} />;
}

function Battery({ id, data, selected }: NodeProps<BatteryNode>) {
  const inputs = data.spec?.inputs ?? [];
  const outputs = data.spec?.outputs ?? [];
  const updateInternals = useUpdateNodeInternals();
  const portKey = JSON.stringify([inputs.map((port) => port.id), outputs.map((port) => port.id)]);
  useEffect(() => updateInternals(id), [id, portKey, updateInternals]);
  const count = Math.max(inputs.length, outputs.length, 1);
  const instance = data.instance;
  const activity = data.activity;
  const impl = instance?.implementation;
  const version = impl?.type === 'component' ? impl.ref.revisionId.slice(0, 8) : impl?.revisionId;
  const result = activity?.outputs ? JSON.stringify(activity.outputs) : '';
  const pathValues = Object.values({ ...activity?.inputs, ...activity?.outputs })
    .flatMap((value) => JSON.stringify(value).includes('"relativePath"') ? [JSON.stringify(value).slice(0, 500)] : []);
  return <article className={'battery ' + (selected ? 'selected' : '')} data-state={activity?.state ?? 'draft'}
    onClick={data.onOpen ? (event) => {
      if (event.detail !== 2 || (event.target as Element).closest('details,button,input,select')) return;
      event.stopPropagation();
      data.onOpen?.();
    } : undefined}>
    <div className="battery-core" style={{ minHeight: 50 + count * 19 }}>
      <div className="battery-type">{instance ? kindLabel[instance.kind] : data.boundary}
        {data.spec?.source === 'simulated' && <span>模拟</span>}{instance?.disabled && <span>禁用</span>}</div>
      <strong>{data.label}</strong>
      <div className="battery-state">{activity ? nodeStateLabel[activity.state] : '尚未运行'}{version && ' · ' + version}</div>
      <div className="battery-ports" aria-label="端口列表">
        <div>{inputs.map((port) => <div key={port.id} title={port.category}>{port.label}</div>)}</div>
        <div>{outputs.map((port) => <div key={port.id} title={port.category}>{port.label}</div>)}</div>
      </div>
    </div>
    {inputs.map((port, index) => <PortHandle key={port.id} port={port} index={index} />)}
    {outputs.map((port, index) => <PortHandle key={port.id} port={port} index={index} output />)}
    {instance && <details className="nodrag nopan battery-details" onToggle={() => updateInternals(id)}>
      <summary>参数与运行</summary>
      {data.onOpen && <button type="button" onClick={data.onOpen}>打开子图</button>}
      {data.spec?.configFields.map((field) => {
        const value = Object.hasOwn(activity?.config ?? {}, field.id) ? activity?.config?.[field.id] :
          Object.hasOwn(instance.config, field.id) ? instance.config[field.id] : field.default;
        const isText = field.schema.type === 'string';
        const label = data.label + ' ' + field.id;
        return <label key={field.id}>{field.id}
          {isText ? <input aria-label={label} readOnly={!data.onValue} value={value === undefined ? '' : String(value)}
            onChange={(event) => data.onValue?.(field.id, event.target.value)} /> :
          <input aria-label={label} key={JSON.stringify(value)} readOnly={!data.onValue}
            defaultValue={value === undefined ? '' : JSON.stringify(value)}
            onBlur={(event) => {
              const { value: raw } = event.currentTarget;
              event.currentTarget.setCustomValidity('');
              try {
                if (raw !== '') data.onValue?.(field.id, JSON.parse(raw) as Json);
              } catch { event.currentTarget.setCustomValidity('请输入有效 JSON'); event.currentTarget.reportValidity(); }
            }} />}
        </label>;
      })}
      <details onToggle={() => updateInternals(id)}>
        <summary>输入输出设置</summary>
        {inputs.map((port) => <label key={port.id}>入 {port.label} · {port.category}{port.required && ' · 必需'}
          <input aria-label={data.label + ' 输入 ' + port.id + ' 默认值'} placeholder="无连线时的 JSON 值"
            readOnly={!data.onInputDefault} title={JSON.stringify(port.schema)} key={JSON.stringify(instance.inputDefaults?.[port.id])}
            defaultValue={JSON.stringify(Object.hasOwn(instance.inputDefaults ?? {}, port.id) ? instance.inputDefaults?.[port.id] : port.default) ?? ''}
            onBlur={(event) => {
              const raw = event.currentTarget.value.trim();
              event.currentTarget.setCustomValidity('');
              try { data.onInputDefault?.(port.id, raw ? JSON.parse(raw) as Json : undefined); }
              catch { event.currentTarget.setCustomValidity('请输入有效 JSON'); event.currentTarget.reportValidity(); }
            }} />
        </label>)}
        {outputs.map((port) => <p key={port.id} title={JSON.stringify(port.schema)}>出 {port.label} · {port.category}</p>)}
      </details>
      <p>耗时 {activity?.elapsedMs === undefined ? '未知' : activity.elapsedMs + ' ms'} · Token {activity?.usage?.outputTokens ?? '未知'}</p>
      <p>路径与版本 {pathValues.length ? pathValues.join(' · ') : '尚无数据引用'}</p>
      <p title={result}>结果 {result ? result.slice(0, 145) : '尚无输出'}</p>
      <p>评析 尚未评析</p>
    </details>}
  </article>;
}
const nodeTypes = { battery: Battery };
export const boundaryInput = (id: string) => '@in:' + id;
export const boundaryOutput = (id: string) => '@out:' + id;
type Point = { x: number; y: number };
type Props = {
  graph: Graph; layout: Layout; resolve: (node: NodeInstance) => ScreenSpec | undefined; boundary?: ComponentRevision;
  activity: Record<string, Activity>; edgeStatuses: Record<string, EdgeState>;
  selected: string[]; onSelect: (ids: string[]) => void; onEdge: (id: string) => void;
  onOpen: (node: NodeInstance) => void; canOpen: (node: NodeInstance) => boolean;
  onConnect?: (connection: Connection) => void;
  onDrop?: (key: string, point: Point) => void;
  onMove?: (positions: Record<string, Point>) => void;
  onValue?: (nodeId: string, configKey: string, value: Json) => void;
  onInputDefault?: (nodeId: string, portId: string, value: Json | undefined) => void;
  registerCoordinates?: (toCanvas: (point: Point) => Point) => void;
};
const baseBoundary = { semantic: { id: 'boundary', description: '边界' }, source: 'system', name: '边界', permissionsCeiling: [], configFields: [] } as const;

function GraphCanvas(props: Props) {
  const { graph, layout, resolve, boundary, activity, edgeStatuses, selected,
    onSelect, onEdge, onConnect, onMove, onDrop, onOpen, canOpen, onValue, onInputDefault, registerCoordinates } = props;
  const flow = useReactFlow();
  useEffect(() => { registerCoordinates?.(flow.screenToFlowPosition); }, [registerCoordinates, flow.screenToFlowPosition]);
  const projected = useMemo<BatteryNode[]>(() => {
    const nodes: BatteryNode[] = graph.nodes.map((node, index) => ({
      id: node.id, type: 'battery', selected: selected.includes(node.id),
      position: Object.hasOwn(layout.positions, node.id) ? layout.positions[node.id] :
        { x: boundary ? 220 + index % 3 * 225 : 25 + index % 4 * 215, y: 100 + Math.floor(index / (boundary ? 3 : 4)) * 220 },
      data: { label: node.label, instance: node, spec: resolve(node), activity: activity[node.id],
        onOpen: canOpen(node) ? () => onOpen(node) : undefined,
        onValue: onValue ? (key, value) => onValue(node.id, key, value) : undefined,
        onInputDefault: onInputDefault ? (key, value) => onInputDefault(node.id, key, value) : undefined },
    }));
    for (const group of layout.groups ?? []) {
      const members = nodes.filter((node) => group.nodeIds.includes(node.id));
      if (!members.length) continue;
      const x = Math.min(...members.map((node) => node.position.x)) - 15;
      const y = Math.min(...members.map((node) => node.position.y)) - 32;
      nodes.unshift({ id: '@group:' + group.id, type: 'group', position: { x, y }, zIndex: -1,
        draggable: false, selectable: false, data: { label: group.label },
        style: { width: Math.max(...members.map((node) => node.position.x)) - x + 203,
          height: Math.max(...members.map((node) => node.position.y)) - y + 190 } });
    }
    if (boundary) {
      const right = Math.max(700, ...nodes.filter((node) => node.type === 'battery').map((node) => node.position.x + 250));
      for (const [output, ports] of [[false, boundary.inputs], [true, boundary.outputs]] as const) {
        for (const [index, port] of ports.entries()) {
          nodes.push({ id: output ? boundaryOutput(port.id) : boundaryInput(port.id), type: 'battery',
            position: { x: output ? right : 0, y: 25 + index * 109 }, draggable: false, selectable: false,
            data: { label: port.label, boundary: output ? '输出边界' : '输入边界',
              spec: { ...baseBoundary, permissionsCeiling: [], configFields: [],
                inputs: output ? [port] : [], outputs: output ? [] : [port] } },
          });
        }
      }
    }
    return nodes;
  }, [graph.nodes, layout, selected, resolve, boundary, activity, onValue, onInputDefault, canOpen, onOpen]);
  const [nodes, setNodes, onNodesChange] = useNodesState(projected);
  useEffect(() => {
    setNodes((previous) => {
      const measurements = new Map(previous.map((node) => [node.id, node.measured]));
      return projected.map((node) => ({ ...node, measured: measurements.get(node.id) }));
    });
  }, [projected, setNodes]);

  const edges: FlowEdge[] = graph.edges.map((edge) => {
    const state = Object.hasOwn(edgeStatuses, edge.id) ? edgeStatuses[edge.id] : 'WAITING';
    return {
      id: edge.id, source: edge.source.nodeId, sourceHandle: edge.source.portId, target: edge.target.nodeId, targetHandle: edge.target.portId,
      animated: state === 'AVAILABLE', label: state === 'WAITING' ? edge.kind === 'configuration' ? '配置' : edge.kind === 'control' ? '控制' : edgeLabels[state] : edgeLabels[state],
      style: { stroke: edgeColors[state], strokeWidth: state === 'DELIVERED' ? 2.4 : 1.5,
        strokeDasharray: edge.kind === 'configuration' ? '5 3' : edge.kind === 'control' ? '2 3' : undefined },
      labelStyle: { fill: '#405261', fontSize: 11 }, labelBgStyle: { fill: '#f3f6f6' },
    };
  });
  if (boundary) {
    for (const [index, item] of boundary.boundaryInputs.entries()) edges.push({
      id: '@input:' + index, source: boundaryInput(item.portId), sourceHandle: item.portId,
      target: item.target.nodeId, targetHandle: item.target.portId, label: '映射', style: { strokeDasharray: '5 3' },
    });
    for (const [index, item] of boundary.boundaryOutputs.entries()) edges.push({
      id: '@output:' + index, source: item.source.nodeId, sourceHandle: item.source.portId,
      target: boundaryOutput(item.portId), targetHandle: item.portId, label: '映射', style: { strokeDasharray: '5 3' },
    });
  }
  return <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} nodesDraggable={!!onMove} nodesConnectable={!!onConnect}
    deleteKeyCode={null} fitView fitViewOptions={{ padding: 0.16, maxZoom: 1.1 }}
    minZoom={0.12} maxZoom={2} onNodesChange={onNodesChange}
    multiSelectionKeyCode={['Control', 'Meta', 'Shift']}
    onConnect={onConnect} onPaneClick={() => { onSelect([]); onEdge(''); }}
    onNodeClick={(event, node) => {
      if (!node.data.instance) return;
      const toggle = event.shiftKey || event.ctrlKey || event.metaKey;
      onSelect(!toggle ? [node.id] : selected.includes(node.id) ? selected.filter((id) => id !== node.id) : [...selected, node.id]);
    }}
    onEdgeClick={(_event, edge) => onEdge(edge.id)}
    onNodeDragStop={(_event, node, moved) => onMove?.(Object.fromEntries((moved.length ? moved : [node])
      .filter((item) => item.data.instance).map((item) => [item.id, item.position])))}
    onDragOver={onDrop ? (event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } : undefined}
    onDrop={onDrop ? (event) => {
      event.preventDefault();
      const key = event.dataTransfer.getData('application/workbench-node');
      if (key) onDrop(key, flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
    } : undefined}
    proOptions={{ hideAttribution: true }}>
    <Background variant={BackgroundVariant.Dots} gap={18} size={1.1} color="#a8b9be" />
    <Controls showInteractive={false} position="bottom-left" />
  </ReactFlow>;
}

export function Canvas(props: Props) {
  return <ReactFlowProvider><GraphCanvas {...props} /></ReactFlowProvider>;
}
