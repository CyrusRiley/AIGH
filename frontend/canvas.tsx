
import { useEffect, useMemo, useRef } from 'react';
import { Background, BackgroundVariant, ControlButton, Controls, ReactFlow, ReactFlowProvider, SelectionMode,
  useNodesInitialized, useNodesState, useReactFlow } from '@xyflow/react';
import type { Connection } from '@xyflow/react';
import type { ComponentRevision, EdgeState, Graph, Json, Layout, NodeInstance } from '../contracts/model.ts';
import { edgeStateLabel } from '../contracts/model.ts';
import { Battery, batteryWidth } from './battery.tsx';
import type { Activity, BatteryNode } from './battery.tsx';
import { Channel } from './edge.tsx';
import type { ChannelEdge } from './edge.tsx';
import type { ScreenSpec } from './editor.ts';

export { nodeStateLabel } from './battery.tsx';
const nodeTypes = { battery: Battery };
const edgeTypes = { channel: Channel };
const fitOptions = { padding: '40px', maxZoom: 1 } as const;
export const boundaryInput = (id: string) => '@in:' + id;
export const boundaryOutput = (id: string) => '@out:' + id;

type Point = { x: number; y: number };
type Props = {
  graph: Graph; layout: Layout; resolve: (node: NodeInstance) => ScreenSpec | undefined; boundary?: ComponentRevision;
  activity: Record<string, Activity>; edgeStatuses: Record<string, EdgeState>;
  selected: string[]; selectedEdge?: string; onSelect: (ids: string[]) => void; onEdge: (id: string) => void;
  onOpen: (node: NodeInstance) => void; canOpen: (node: NodeInstance) => boolean; onInspect: (id: string) => void;
  onConnect?: (connection: Connection) => void;
  onDrop?: (key: string, point: Point) => void;
  onMove?: (positions: Record<string, Point>) => void;
  onValue?: (nodeId: string, configKey: string, value: Json) => void;
  onInputDefault?: (nodeId: string, portId: string, value: Json | undefined) => void;
  registerCoordinates?: (toCanvas: (point: Point) => Point) => void;
};
const baseBoundary = { semantic: { id: 'boundary', description: '边界' }, source: 'system', name: '边界' } as const;

function GraphCanvas(props: Props) {
  const { graph, layout, resolve, boundary, activity, edgeStatuses, selected, selectedEdge,
    onSelect, onEdge, onConnect, onMove, onDrop, onOpen, canOpen, onInspect, onValue, onInputDefault, registerCoordinates } = props;
  const flow = useReactFlow<BatteryNode, ChannelEdge>();
  const frame = useRef<number>(0);
  const fitted = useRef(false);
  const initialized = useNodesInitialized();
  useEffect(() => { registerCoordinates?.(flow.screenToFlowPosition); }, [registerCoordinates, flow.screenToFlowPosition]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  useEffect(() => {
    if (!initialized || fitted.current) return;
    const refresh = requestAnimationFrame(() => {
      fitted.current = true;
      void flow.fitView(fitOptions);
    });
    return () => cancelAnimationFrame(refresh);
  }, [initialized, flow.fitView]);
  const projected = useMemo<BatteryNode[]>(() => {
    const received = new Map<string, Map<string, string[]>>();
    for (const edge of graph.edges) {
      const nodePorts = received.get(edge.target.nodeId) ?? new Map<string, string[]>();
      const incoming = nodePorts.get(edge.target.portId) ?? [];
      incoming.push(edge.id);
      nodePorts.set(edge.target.portId, incoming);
      received.set(edge.target.nodeId, nodePorts);
    }
    const nodes: BatteryNode[] = graph.nodes.map((node, index) => ({
      id: node.id, type: 'battery', selected: selected.includes(node.id),
      position: Object.hasOwn(layout.positions, node.id) ? layout.positions[node.id] :
        { x: (boundary ? 240 : 40) + index % 4 * 350, y: 120 + Math.floor(index / 4) * 280 },
      data: {
        label: node.label, instance: node, spec: resolve(node), activity: activity[node.id],
        note: Object.hasOwn(layout.notes ?? {}, node.id) ? layout.notes?.[node.id] : undefined,
        received: [...received.get(node.id) ?? []].flatMap(([port, edges]) => {
          const active = edges.filter((edge) => edgeStatuses[edge] !== 'SKIPPED');
          return active.length && active.every((edge) => edgeStatuses[edge] === 'DELIVERED') ? [port] : [];
        }),
        onOpen: canOpen(node) ? () => onOpen(node) : undefined,
        onInspect: () => onInspect(node.id),
        onValue: onValue ? (key, value) => onValue(node.id, key, value) : undefined,
        onInputDefault: onInputDefault ? (key, value) => onInputDefault(node.id, key, value) : undefined,
      },
    }));
    for (const group of layout.groups ?? []) {
      const members = nodes.filter((node) => group.nodeIds.includes(node.id));
      if (!members.length) continue;
      const x = Math.min(...members.map((node) => node.position.x)) - 18;
      const y = Math.min(...members.map((node) => node.position.y)) - 36;
      nodes.unshift({ id: '@group:' + group.id, type: 'group', position: { x, y }, zIndex: -1,
        draggable: false, selectable: false, data: { label: group.label },
        style: {
          width: Math.max(...members.map((node) => node.position.x + batteryWidth(node.data.instance))) - x + 18,
          height: Math.max(...members.map((node) => node.position.y + 115 + 29 *
            Math.max(node.data.spec?.inputs.length ?? 0, node.data.spec?.outputs.length ?? 0))) - y + 18,
        } });
    }
    if (boundary) {
      const right = Math.max(750, ...nodes.filter((node) => node.type === 'battery').map((node) =>
        node.position.x + batteryWidth(node.data.instance) + 135));
      for (const [output, ports] of [[false, boundary.inputs], [true, boundary.outputs]] as const) {
        for (const [index, port] of ports.entries()) {
          nodes.push({ id: output ? boundaryOutput(port.id) : boundaryInput(port.id), type: 'battery',
            position: { x: output ? right : 0, y: 26 + index * 79 }, draggable: false, selectable: false,
            data: { label: port.label, boundary: output ? '输出边界' : '输入边界',
              spec: { ...baseBoundary, permissionsCeiling: [], configFields: [],
                inputs: output ? [port] : [], outputs: output ? [] : [port] } },
          });
        }
      }
    }
    return nodes;
  }, [graph, layout, selected, resolve, boundary, activity, edgeStatuses, onValue, onInputDefault, canOpen, onOpen, onInspect]);
  const [nodes, setNodes, onNodesChange] = useNodesState(projected);
  useEffect(() => {
    setNodes((previous) => {
      const measurements = new Map(previous.map((node) => [node.id, node.measured]));
      return projected.map((node) => ({ ...node, measured: measurements.get(node.id) }));
    });
  }, [projected, setNodes]);

  const edges: ChannelEdge[] = graph.edges.map((edge) => {
    const state = Object.hasOwn(edgeStatuses, edge.id) ? edgeStatuses[edge.id] : 'WAITING';
    return {
      id: edge.id, source: edge.source.nodeId, sourceHandle: edge.source.portId, target: edge.target.nodeId, targetHandle: edge.target.portId,
      type: 'channel', data: { state, kind: edge.kind }, selected: selectedEdge === edge.id,
      ariaLabel: edgeStateLabel[state] + ' · ' + edge.source.portId + ' → ' + edge.target.portId,
    };
  });
  if (boundary) {
    for (const [index, item] of boundary.boundaryInputs.entries()) {
      const id = '@input:' + index;
      edges.push({ id, source: boundaryInput(item.portId), sourceHandle: item.portId,
        target: item.target.nodeId, targetHandle: item.target.portId, type: 'channel',
        data: { state: 'WAITING', mapping: true }, selected: selectedEdge === id, ariaLabel: '输入边界 ' + item.portId });
    }
    for (const [index, item] of boundary.boundaryOutputs.entries()) {
      const id = '@output:' + index;
      edges.push({ id, source: item.source.nodeId, sourceHandle: item.source.portId,
        target: boundaryOutput(item.portId), targetHandle: item.portId, type: 'channel',
        data: { state: 'WAITING', mapping: true }, selected: selectedEdge === id, ariaLabel: '输出边界 ' + item.portId });
    }
  }
  return <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
    nodesDraggable={!!onMove} nodesConnectable={!!onConnect} deleteKeyCode={null}
    minZoom={0.13} maxZoom={2}
    onNodesChange={onNodesChange} selectionOnDrag selectionMode={SelectionMode.Partial}
    multiSelectionKeyCode={['Control', 'Meta', 'Shift']} panOnDrag={[1]} panActivationKeyCode="Space"
    zoomOnScroll={false} zoomActivationKeyCode="Control" zoomOnDoubleClick={false}
    onSelectionEnd={() => {
      cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(() => onSelect(flow.getNodes().filter((node) => node.selected && node.data.instance).map(({ id }) => id)));
    }}
    onConnect={onConnect} onPaneClick={() => { onSelect([]); onEdge(''); }}
    onNodeClick={(event, node) => {
      if (!node.data.instance || (event.target as Element).closest('details,button,input,select,.port-pin')) return;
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
    <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--board-dot)" />
    <Controls showInteractive={false} fitViewOptions={fitOptions} position="bottom-left">
      <ControlButton title="恢复 100% 缩放" aria-label="恢复 100% 缩放" onClick={() => void flow.zoomTo(1)}>1:1</ControlButton>
    </Controls>
  </ReactFlow>;
}

export function Canvas(props: Props) {
  return <ReactFlowProvider><GraphCanvas {...props} /></ReactFlowProvider>;
}
