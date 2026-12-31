
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Connection } from '@xyflow/react';
import type {
  Bootstrap, ComponentEntry, EdgeState, Graph, IdentityTemplate, Json, Layout, Library, NodeInstance,
  Ref, RunDetail, RunEvent, RunState, RunSummary, WorkflowRevision,
} from '../contracts/model.ts';
import { edgeStateLabel, terminalRun, VERSION } from '../contracts/model.ts';
import { fieldMappings } from '../contracts/structured.ts';
import { toolOperation } from '../contracts/local.ts';
import type { DataRevision, ToolEntry } from '../contracts/local.ts';
import { api } from './api.ts';
import { LocalPanel, ProgramDetails } from './local-panel.tsx';
import type { LocalView } from './local-panel.tsx';
import { mockReading, QuotaSelect, RunMonitor } from './run-controls.tsx';
import type { QuotaPreset } from './run-controls.tsx';
import { boundaryInput, boundaryOutput, Canvas, nodeStateLabel } from './canvas.tsx';
import { dataRefs, refCaption } from './battery.tsx';
import type { Activity } from './battery.tsx';
import { ComponentPanel } from './component-panel.tsx';
import { pixelarticonsLicense } from './icon-paths.ts';
import {
  addEdge, agentExample, blankComponent, componentDependencies, edgeKind, encapsulate, implementationKey,
  makeNode, mergeExample, readDraft, refKey, uid, useEdits, visibleSpec,
} from './editor.ts';
import type { Document } from './editor.ts';

const runLabels: Record<RunState, string> = {
  CREATED: '已入队', RUNNING: '执行中', COMPLETED: '已完成', FAILED: '失败', NEEDS_RECONCILIATION: '待核对',
  PAUSE_REQUESTED: '正在安全暂停', PAUSED_MANUAL: '已暂停', PAUSED_QUOTA: '待额度 · 模拟',
  WAITING_HUMAN: '待人工审批', WAITING_BREAKPOINT: '断点已停住',
};
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const eventTime = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
const noGraph: Graph = { nodes: [], edges: [] };
const noLayout: Layout = { positions: {} };
const mainKey = 'workbench.workflow.v1';
const componentKey = 'workbench.component.v1';
type Preview = { entry: ComponentEntry; path: string[]; label: string };
const appearanceKey = 'workbench.appearance.v1';
const defaultAppearance = { crt: true, reduced: false, notes: false, types: false };

function textEvent(event: RunEvent) {
  const prefix = event.instancePath?.length ? event.instancePath.join(' / ') + ' · ' : '';
  switch (event.type) {
    case 'run.state': return '运行 · ' + runLabels[event.payload.state];
    case 'activation.state': return (prefix || event.payload.nodeId + ' · ') + nodeStateLabel[event.payload.state];
    case 'edge.state': return prefix + event.payload.edgeId + ' · ' + edgeStateLabel[event.payload.state];
    case 'executor.progress': return prefix + event.payload.message;
  }
}

function OutputDetails({ label, value }: { label: string; value: unknown }) {
  return <details className="output-details"><summary>{label}</summary><pre>{pretty(value)}</pre></details>;
}

export function App() {
  const [bootstrap, setBootstrap] = useState<Bootstrap>();
  const [library, setLibrary] = useState<Library>({ components: [], identities: [] });
  const workflowEdits = useEdits<Document | undefined>(undefined);
  const componentEdits = useEdits<ComponentEntry | undefined>(undefined);
  const [screen, setScreen] = useState<'work' | 'build'>('work');
  const [preview, setPreview] = useState<Preview[]>([]);
  const [raw, setRaw] = useState<string>();
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [run, setRun] = useState<RunDetail>();
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [state, setState] = useState<RunState>();
  const [selection, setSelection] = useState<string[]>([]);
  const [selectedEdge, setSelectedEdge] = useState('');
  const [tab, setTab] = useState<'detail' | 'json'>('json');
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [reviewSeq, setReviewSeq] = useState<number>();
  const [appearance, setAppearance] = useState(() => ({ ...defaultAppearance, ...readDraft(appearanceKey, defaultAppearance) }));
  const [sourceEnabled, setSourceEnabled] = useState(true);
  const [feedRevision, setFeedRevision] = useState(0);
  const [draftBreakpoints, setDraftBreakpoints] = useState<string[][]>([]);
  const [concurrency, setConcurrency] = useState(2);
  const [quotaPreset, setQuotaPreset] = useState<QuotaPreset | 'off'>('off');
  const [streamState, setStreamState] = useState('未连接');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [local, setLocal] = useState<LocalView>();
  const [identityName, setIdentityName] = useState('');
  const cursor = useRef(0);
  const importing = useRef<HTMLInputElement>(null);
  const canvasBounds = useRef<HTMLDivElement>(null);
  const toCanvas = useRef<(point: { x: number; y: number }) => { x: number; y: number }>(null);
  const registerCoordinates = useCallback((convert: (point: { x: number; y: number }) => { x: number; y: number }) => {
    toCanvas.current = convert;
  }, []);
  const runId = run?.id;
  const refresh = useCallback(() => api<RunSummary[]>('runs').then(setRuns), []);
  useEffect(() => {
    try { localStorage.setItem(appearanceKey, JSON.stringify(appearance)); } catch { /* display settings remain usable for this session */ }
  }, [appearance]);

  useEffect(() => {
    let alive = true;
    Promise.all([api<Bootstrap>('bootstrap'), api<RunSummary[]>('runs')]).then(([boot, history]) => {
      if (!alive) return;
      setBootstrap(boot); setLibrary(boot.library); setRuns(history);
      workflowEdits.reset(readDraft(mainKey, { workflow: boot.template, layout: boot.layout }));
      componentEdits.reset(readDraft<ComponentEntry | undefined>(componentKey, undefined));
    }).catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!runId || !sourceEnabled) return;
    const after = cursor.current;
    setStreamState(after ? '补发中' : '连接中');
    let finished = false;
    let active = true;
    let snapshot: ReturnType<typeof setTimeout> | undefined;
    const sync = () => {
      clearTimeout(snapshot);
      snapshot = setTimeout(() => {
        void api<RunDetail>('runs/' + runId).then((item) => {
          if (active) setRun((old) => old?.id === item.id ? item : old);
        }).catch((error: Error) => { if (active) setError(error.message); });
      }, 50);
    };
    const feed = new EventSource('/api/runs/' + runId + '/events?after=' + after);
    feed.onopen = () => setStreamState('已连接');
    feed.onmessage = (message) => {
      const event = JSON.parse(message.data) as RunEvent;
      if (event.schemaVersion !== VERSION || event.runId !== runId || event.seq <= cursor.current) return;
      cursor.current = event.seq;
      setEvents((previous) => [...previous, event]);
      if (event.type === 'activation.state') sync();
      if (event.type === 'run.state') {
        const next = event.payload.state;
        setState(next);
        setRuns((old) => old.map((item) => item.id === runId ? { ...item, state: next } : item));
        sync();
      }
    };
    feed.addEventListener('done', () => {
      finished = true;
      feed.close();
      setStreamState('记录已同步');
      sync();
      void refresh().catch((e: Error) => setError(e.message));
    });
    feed.onerror = () => { if (!finished) setStreamState('正在重连'); };
    return () => { active = false; clearTimeout(snapshot); feed.close(); };
  }, [runId, sourceEnabled, refresh, feedRevision]);

  const top = preview.at(-1);
  const building = screen === 'build' || !!top;
  const component = top?.entry ?? componentEdits.current;
  const workflow = run?.workflow ?? workflowEdits.current?.workflow;
  const graph = building ? component?.revision.implementation.type === 'subgraph' ? component.revision.implementation.graph : noGraph
    : workflow ?? noGraph;
  const layout = building ? component?.layout ?? noLayout : run?.layout ?? workflowEdits.current?.layout ?? noLayout;
  const boundary = building && component?.revision.implementation.type === 'subgraph' ? component.revision : undefined;
  const editable = building ? !!component && !top && component.revision.implementation.type === 'subgraph' : !run && !!workflow;
  const describe = (node: NodeInstance) => visibleSpec(node, bootstrap?.nodes ?? [], library);
  const selectionCallback = useCallback((ids: string[]) => setSelection((previous) =>
    previous.length === ids.length && previous.every((id, index) => id === ids[index]) ? previous : ids), []);
  const node = graph.nodes.find((item) => item.id === selection.at(-1));
  const spec = node && describe(node);
  const selectedWire = graph.edges.find((item) => item.id === selectedEdge);
  const inputMapping = selectedEdge.startsWith('@input:') ? boundary?.boundaryInputs[Number(selectedEdge.slice(7))] : undefined;
  const outputMapping = selectedEdge.startsWith('@output:') ? boundary?.boundaryOutputs[Number(selectedEdge.slice(8))] : undefined;
  const entryByRef = (ref: Ref) => library.components.find(({ revision }) => revision.componentId === ref.id && revision.revisionId === ref.revisionId);
  const currentHistory = building ? componentEdits : workflowEdits;

  function select(ids: string[]) {
    selectionCallback(ids);
    if (ids.length) { setSelectedEdge(''); setTab('detail'); }
  }
  function resetSelection() { selectionCallback([]); setSelectedEdge(''); setRaw(undefined); }
  function inspect(id?: string) {
    if (id) select([id]);
    setInspectorOpen(true);
  }
  function loadRun(next: RunDetail) {
    cursor.current = 0;
    setFeedRevision((value) => value + 1);
    setRun(next); setState(next.state); setEvents([]); setScreen('work'); setPreview([]);
    setSourceEnabled(true); setReviewSeq(undefined); setTimelineOpen(true); resetSelection(); setTab('detail');
  }
  function mainDraft() {
    setRun(undefined); setScreen('work'); setPreview([]); setEvents([]); setState(undefined); setStreamState('未连接');
    cursor.current = 0; setReviewSeq(undefined); resetSelection(); setError(''); setNotice(''); setTab('json');
  }
  async function work(action: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); }
    catch (e) { setError(e instanceof Error ? e.message : '操作失败'); }
    finally { setBusy(false); }
  }

  async function refreshTools() {
    const next = await api<Bootstrap>('bootstrap');
    setBootstrap(next);
    return next.nodes;
  }

  async function localExample(withApproval = false) {
    if (!workflow || run || building) return;
    const { tool, input } = await api<{ tool: ToolEntry; input: DataRevision }>('local/example', {});
    const specs = await refreshTools();
    const operation = toolOperation(tool.manifest.toolId);
    const programSpec = specs.find((spec) => spec.implementation.operation === operation &&
      spec.implementation.revisionId === tool.manifest.revisionId)!;
    const source = { ...makeNode(specs.find((item) => item.implementation.operation === 'artifact-ref')!),
      id: 'csv-input', config: { reference: JSON.parse(JSON.stringify(input.ref)) as Json } };
    const program = { ...makeNode(programSpec), id: 'csv-program' };
    const artifact = { ...makeNode(specs.find((item) => item.implementation.operation === 'artifact-output')!), id: 'csv-output' };
    const summary = { ...makeNode(specs.find((item) => item.implementation.operation === 'output')!), id: 'csv-summary', label: '汇总预览' };
    const ref = programSpec.outputs.find((port) => port.id === 'ref')!;
    const summaryPort = programSpec.outputs.find((port) => port.id === 'summary')!;
    const nodes = [source, program, artifact, summary];
    const edges = [
      addEdge({ nodeId: source.id, portId: 'ref' }, { nodeId: program.id, portId: 'ref' }, ref),
      addEdge({ nodeId: program.id, portId: 'ref' }, { nodeId: artifact.id, portId: 'ref' }, ref),
      addEdge({ nodeId: program.id, portId: 'summary' }, { nodeId: summary.id, portId: 'value' }, summaryPort),
    ];
    const positions: Layout['positions'] = { [source.id]: { x: 65, y: 178 }, [program.id]: { x: 245, y: 130 },
      [artifact.id]: { x: 550, y: 38 }, [summary.id]: { x: 550, y: 420 } };
    if (withApproval) {
      const approval = specs.find((item) => item.implementation.operation === 'human-approval')!;
      const agent = specs.find((item) => item.implementation.operation === 'mock-agent')!;
      nodes.push({ ...makeNode(approval), id: 'approval' }, { ...makeNode(agent), id: 'review-agent' });
      positions.approval = { x: 550, y: 215 };
      positions['review-agent'] = { x: 850, y: 210 };
      edges.push(addEdge({ nodeId: program.id, portId: 'summary' }, { nodeId: 'approval', portId: 'value' }, summaryPort),
        addEdge({ nodeId: program.id, portId: 'summary' }, { nodeId: 'review-agent', portId: 'value' }, summaryPort),
        addEdge({ nodeId: 'approval', portId: 'go' }, { nodeId: 'review-agent', portId: 'when' }, approval.outputs[0]));
    } else positions[summary.id].y = 282;
    workflowEdits.edit({ workflow: { ...workflow, name: withApproval ? '持久调度与人工审批' : '本地 CSV 求和', nodes, edges },
      layout: { positions } });
    setDraftBreakpoints([]);
    resetSelection();
    setNotice('已登记示例数据和工具，可运行草稿');
  }
  function updateGraph(nextGraph: Graph, nextLayout = layout, revisionPatch: Partial<ComponentEntry['revision']> = {}) {
    setRaw(undefined);
    if (building && component && !top) {
      const implementation = { type: 'subgraph', graph: nextGraph } as const;
      componentEdits.edit({ ...component, layout: nextLayout, revision: {
        ...component.revision, ...revisionPatch, implementation, dependencies: componentDependencies(implementation),
      } });
    } else if (!building && workflow && !run) {
      workflowEdits.edit({ workflow: { ...workflow, ...nextGraph }, layout: nextLayout });
    }
  }
  function updateNode(id: string, change: (old: NodeInstance) => NodeInstance) {
    if (!editable) return;
    updateGraph({ ...graph, nodes: graph.nodes.map((item) => item.id === id ? change(item) : item) });
  }
  function updateSetting(id: string, key: string, value: Json) {
    const instance = graph.nodes.find((item) => item.id === id);
    if (key === 'fields' && instance?.implementation.type === 'primitive' && instance.implementation.operation === 'decode-structure') {
      const fields = fieldMappings(value);
      if (!fields) { setError('输出字段需要唯一 ID、名称、类型和有效的 JSON Pointer'); return; }
      const old = fieldMappings(instance.config.fields ?? describe(instance)?.configFields.find((field) => field.id === 'fields')?.default) ?? [];
      const inUse = new Set([
        ...graph.edges.filter(({ source }) => source.nodeId === id).map(({ source }) => source.portId),
        ...boundary?.boundaryOutputs.filter(({ source }) => source.nodeId === id).map(({ source }) => source.portId) ?? [],
      ]);
      const changed = old.find((field) => inUse.has(field.id) && !fields.some((next) => next.id === field.id && next.kind === field.kind));
      if (changed) { setError('请先移除或重新映射输出「' + changed.label + '」的连线，再更改其类型或删除字段'); return; }
      setError('');
    }
    updateNode(id, (item) => item.config[key] === value ? item : { ...item, config: { ...item.config, [key]: value } });
  }
  function changeNote(id: string, value: string) {
    if (!editable) return;
    const notes = { ...layout.notes };
    if (value.trim()) notes[id] = value; else delete notes[id];
    updateGraph(graph, { ...layout, notes });
  }
  function newComponent(entry: ComponentEntry) {
    componentEdits.reset(entry); setScreen('build'); setPreview([]); resetSelection(); setTab('detail'); setInspectorOpen(true);
  }
  function openNode(item: NodeInstance) {
    const ref = item.implementation.type === 'component' ? item.implementation.ref : item.container?.body;
    const entry = ref && entryByRef(ref);
    if (!entry) return;
    const prefix = top?.path ?? [];
    const path = item.container ? [...prefix, item.id, 'iteration-1', 'body'] : [...prefix, item.id];
    const chain: Preview[] = [{ entry, path, label: item.label }];
    let target = entry.revision.implementation;
    while (target.type === 'reference' && chain.length < 12) {
      const fixed = entryByRef(target.ref);
      if (!fixed) break;
      chain.push({ entry: fixed, path, label: fixed.definition.name });
      target = fixed.revision.implementation;
    }
    setPreview([...preview, ...chain]); resetSelection(); setTab('detail'); setInspectorOpen(false);
  }
  const canOpen = (item: NodeInstance) => item.implementation.type === 'component' || !!item.container;

  function addNode(key: string, point?: { x: number; y: number }) {
    if (!editable) return;
    const native = bootstrap?.nodes.find((item) => implementationKey(item.implementation) === key);
    const entry = library.components.find(({ revision }) => 'component:' + refKey({ id: revision.componentId, revisionId: revision.revisionId }) === key);
    if (!native && !entry) return;
    const next: NodeInstance = native ? makeNode(native) : {
      id: uid(), label: entry!.definition.name, kind: entry!.definition.kind, config: {},
      implementation: { type: 'component', ref: { id: entry!.revision.componentId, revisionId: entry!.revision.revisionId } },
    };
    const index = graph.nodes.length;
    const rect = canvasBounds.current?.getBoundingClientRect();
    const visible = rect && toCanvas.current?.({ x: rect.left + rect.width * 0.26, y: rect.top + rect.height * 0.68 });
    const position = point ?? (visible ? { x: visible.x + (index % 3) * 15, y: visible.y } :
      { x: (building ? 230 : 25) + index % 4 * 215, y: 120 + Math.floor(index / 4) * 230 });
    updateGraph({ ...graph, nodes: [...graph.nodes, next] }, { ...layout, positions: { ...layout.positions, [next.id]: position } });
    select([next.id]);
  }
  function connect(connection: Connection) {
    const { source, target, sourceHandle, targetHandle } = connection;
    if (!editable || !sourceHandle || !targetHandle || source === target) return;
    const fromNode = graph.nodes.find((item) => item.id === source);
    const toNode = graph.nodes.find((item) => item.id === target);
    const from = (fromNode ? describe(fromNode)?.outputs :
      boundary?.inputs.filter((port) => boundaryInput(port.id) === source))?.find(({ id }) => id === sourceHandle);
    const to = (toNode ? describe(toNode)?.inputs :
      boundary?.outputs.filter((port) => boundaryOutput(port.id) === target))?.find(({ id }) => id === targetHandle);
    if (!from || !to || edgeKind(from) !== edgeKind(to) || (from.category !== to.category && to.merge !== 'list') ||
      (to.semanticId && to.semanticId !== from.semanticId) ||
      (from.schema.type && to.schema.type && from.schema.type !== (to.merge === 'list' ? to.schema.items?.type : to.schema.type)
        && !(from.schema.type === 'integer' && to.schema.type === 'number'))) {
      setError('端口类别、类型或语义不兼容'); return;
    }
    setError('');
    if (boundary && !fromNode && toNode) {
      updateGraph(graph, layout, { boundaryInputs: [...boundary.boundaryInputs
        .filter(({ target: old }) => to.merge === 'list' || old.nodeId !== target || old.portId !== targetHandle),
        { portId: from.id, target: { nodeId: target, portId: targetHandle } }] });
    } else if (boundary && fromNode && !toNode) {
      updateGraph(graph, layout, { boundaryOutputs: [...boundary.boundaryOutputs.filter(({ portId }) => portId !== to.id),
        { portId: to.id, source: { nodeId: source, portId: sourceHandle } }] });
    } else if (fromNode && toNode) {
      if (graph.edges.some((edge) => edge.target.nodeId === target && edge.target.portId === targetHandle &&
          (to.merge !== 'list' || (edge.source.nodeId === source && edge.source.portId === sourceHandle)))) {
        setError('此端口已有该连线或只接受一个输入来源'); return;
      }
      updateGraph({ ...graph, edges: [...graph.edges, addEdge({ nodeId: source, portId: sourceHandle },
        { nodeId: target, portId: targetHandle }, from)] });
    }
  }

  function deleteSelected() {
    if (selectedEdge) {
      if (boundary && selectedEdge.startsWith('@input:')) {
        updateGraph(graph, layout, { boundaryInputs: boundary.boundaryInputs.filter((_item, i) => i !== Number(selectedEdge.slice(7))) });
      } else if (boundary && selectedEdge.startsWith('@output:')) {
        updateGraph(graph, layout, { boundaryOutputs: boundary.boundaryOutputs.filter((_item, i) => i !== Number(selectedEdge.slice(8))) });
      } else updateGraph({ ...graph, edges: graph.edges.filter(({ id }) => id !== selectedEdge) });
    } else {
      const keep = (id: string) => !selection.includes(id);
      const nextLayout = {
        positions: Object.fromEntries(Object.entries(layout.positions).filter(([id]) => keep(id))),
        groups: layout.groups?.map((group) => ({ ...group, nodeIds: group.nodeIds.filter(keep) })).filter((group) => group.nodeIds.length),
        notes: Object.fromEntries(Object.entries(layout.notes ?? {}).filter(([id]) => keep(id))),
      };
      updateGraph({ nodes: graph.nodes.filter(({ id }) => keep(id)), edges: graph.edges.filter(({ source, target }) =>
        keep(source.nodeId) && keep(target.nodeId)) }, nextLayout, boundary ? {
        boundaryInputs: boundary.boundaryInputs.filter(({ target }) => keep(target.nodeId)),
        boundaryOutputs: boundary.boundaryOutputs.filter(({ source }) => keep(source.nodeId)),
        exposedParamBindings: boundary.exposedParamBindings.map((binding) => ({ ...binding, targets: binding.targets.filter(({ nodeId }) => keep(nodeId)) }))
          .filter(({ targets }) => targets.length),
      } : {});
    }
    resetSelection();
  }
  function duplicate() {
    const map = new Map(selection.map((id) => [id, uid()]));
    const copies = graph.nodes.filter(({ id }) => map.has(id)).map((item) => ({
      ...structuredClone(item), id: map.get(item.id)!, label: item.label + ' 副本',
    }));
    const edges = graph.edges.filter(({ source, target }) => map.has(source.nodeId) && map.has(target.nodeId))
      .map((edge) => ({ ...edge, id: uid(), source: { ...edge.source, nodeId: map.get(edge.source.nodeId)! },
        target: { ...edge.target, nodeId: map.get(edge.target.nodeId)! } }));
    const positions = { ...layout.positions };
    const notes = { ...layout.notes };
    for (const [old, next] of map) {
      const point = layout.positions[old] ?? { x: 100, y: 120 };
      positions[next] = { x: point.x + 35, y: point.y + 175 };
      if (Object.hasOwn(notes, old)) notes[next] = notes[old];
    }
    updateGraph({ nodes: [...graph.nodes, ...copies], edges: [...graph.edges, ...edges] }, { ...layout, positions, notes });
    select(copies.map(({ id }) => id));
  }
  function toggleGroup() {
    const group = layout.groups?.find((item) => item.nodeIds.some((id) => selection.includes(id)));
    const groups = group ? layout.groups?.filter(({ id }) => id !== group.id) :
      [...layout.groups ?? [], { id: uid(), label: '分组 ' + ((layout.groups?.length ?? 0) + 1), nodeIds: selection }];
    updateGraph(graph, { ...layout, groups });
  }

  async function submit(start: boolean, targets: string[] = []) {
    if (!workflow || building) return;
    await work(async () => {
      const next = raw === undefined ? workflow : JSON.parse(raw) as WorkflowRevision;
      if (start) {
        const nextRun = await api<RunDetail>('runs', { workflow: next, layout, targets,
          schedule: { concurrency, breakpoints: draftBreakpoints, quota: quotaPreset === 'off' ? undefined : mockReading(quotaPreset) } });
        if (raw !== undefined) workflowEdits.edit({ workflow: next, layout });
        loadRun(nextRun); await refresh();
      } else {
        await api('compile', { workflow: next, layout });
        if (raw !== undefined) workflowEdits.edit({ workflow: next, layout });
        setRaw(undefined); setNotice('图已通过后端编译');
      }
    });
  }

  function control(body: Record<string, unknown>) {
    if (!run) return;
    void work(async () => {
      const next = await api<RunDetail>('runs/' + run.id + '/control', body);
      setRun(next); setState(next.state);
      if (state && terminalRun(state) && !terminalRun(next.state)) setFeedRevision((value) => value + 1);
      await refresh();
    });
  }

  function force() {
    if (!run || !selection.length) return;
    void work(async () => {
      loadRun(await api<RunDetail>('runs/' + run.id + '/force', { targets: selection }));
      await refresh();
    });
  }
  async function publish() {
    if (!component || top) return;
    await work(async () => {
      const input = raw === undefined ? component : JSON.parse(raw) as ComponentEntry;
      const entry = await api<ComponentEntry>('components', {
        ...input, revision: { ...input.revision, dependencies: componentDependencies(input.revision.implementation) },
      });
      setLibrary((old) => ({ ...old, components: [entry, ...old.components] }));
      componentEdits.edit(entry); setRaw(undefined);
      setNotice('已发布 ' + entry.definition.name + ' · ' + entry.revision.revisionId.slice(0, 8));
    });
  }
  async function switchImplementation(key: string) {
    if (!node || !editable) return;
    const native = bootstrap?.nodes.find((item) => implementationKey(item.implementation) === key);
    const entry = library.components.find(({ revision }) => 'component:' + refKey({ id: revision.componentId, revisionId: revision.revisionId }) === key);
    if (!native && !entry) return;
    const implementation = native?.implementation ?? {
      type: 'component' as const, ref: { id: entry!.revision.componentId, revisionId: entry!.revision.revisionId },
    };
    const next = { ...node, implementation };
    await work(async () => {
      const result = await api<{ compatible: boolean }>('compatibility', { from: node, to: next });
      if (!result.compatible) throw new Error('实现的端口、配置或语义契约不兼容，已有连线已保留');
      updateNode(node.id, () => next);
      setNotice('实现已切换，保留端口和连线');
    });
  }
  async function saveIdentity(action: 'new' | 'revision' | 'clone') {
    if (!node || node.kind !== 'agent' || !editable) return;
    const base = bootstrap?.nodes.find((item) => item.implementation.operation === 'mock-agent');
    if (!base) return;
    const current = library.identities.find((item) => node.identityTemplate?.id === item.templateId && node.identityTemplate.revisionId === item.revisionId);
    const { semantic, inputs, outputs, configFields, permissionsCeiling } = base;
    const { config, identityTemplate } = node;
    const defaults = { ...current?.defaults, ...config };
    const template: IdentityTemplate = {
      schemaVersion: 1, templateId: action === 'revision' && identityTemplate ? identityTemplate.id : uid(), revisionId: 'draft',
      name: identityName.trim() || (action === 'clone' ? (current?.name ?? node.label) + ' 副本' : current?.name ?? node.label),
      contract: { semantic, inputs, outputs, configFields, permissionsCeiling },
      defaults, permissions: [], skillRefs: [], toolRefs: [], sessionPolicy: 'fresh', memoryScopes: [],
    };
    await work(async () => {
      const saved = await api<IdentityTemplate>('identities', template);
      setLibrary((old) => ({ ...old, identities: [saved, ...old.identities] }));
      updateNode(node.id, (item) => ({ ...item, config: {}, identityTemplate: { id: saved.templateId, revisionId: saved.revisionId } }));
      setIdentityName(''); setNotice('已保存身份模板 · ' + saved.name);
    });
  }

  function saveDraft() {
    const doc = building ? component : workflowEdits.current;
    if (!doc || top || (!building && run)) return;
    try {
      const data = raw === undefined ? doc : building ? JSON.parse(raw) : { workflow: JSON.parse(raw), layout };
      localStorage.setItem(building ? componentKey : mainKey, pretty(data));
      setNotice('已保存到此浏览器');
    } catch { setError('草稿 JSON 无效或浏览器存储不可用'); }
  }
  function exportDraft() {
    const doc = building ? component : workflow && { workflow, layout };
    if (!doc) return;
    const url = URL.createObjectURL(new Blob([pretty(doc)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url; link.download = building ? 'component.json' : 'workflow.json'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function importDraft(file: File) {
    await work(async () => {
      if (file.size > 65_536) throw new Error('导入文件超过 64 KiB');
      const data = JSON.parse(await file.text());
      if (data?.definition && data?.revision && data?.layout && data.revision.schemaVersion === VERSION &&
          data.revision.implementation && Array.isArray(data.revision.inputs) && Array.isArray(data.revision.outputs) &&
          Array.isArray(data.revision.boundaryInputs) && Array.isArray(data.revision.boundaryOutputs) &&
          Array.isArray(data.revision.exposedParamBindings) && Array.isArray(data.revision.configFields) &&
          (data.revision.implementation.type !== 'subgraph' ||
            (Array.isArray(data.revision.implementation.graph?.nodes) && Array.isArray(data.revision.implementation.graph?.edges)))) {
        newComponent(data as ComponentEntry); setNotice('组件已导入草稿，请发布校验'); return;
      }
      const next = (data?.workflow ?? data) as WorkflowRevision;
      await api('compile', { workflow: next, layout: data.layout ?? noLayout });
      mainDraft(); workflowEdits.edit({ workflow: next, layout: data.layout ?? noLayout }); setNotice('工作流已导入');
    });
  }

  const activity: Record<string, Activity> = Object.create(null);
  const edgeStatuses: Record<string, EdgeState> = Object.create(null);
  let result = reviewSeq === undefined ? run?.result : undefined;
  let displayedState = reviewSeq === undefined ? state : undefined;
  const scopePath = (top?.path ?? []).join('/');
  const iterationIndex = top?.path.findLastIndex((part) => /^iteration-\d+$/.test(part)) ?? -1;
  const iterations = top && iterationIndex >= 0 ? [...new Set(events.map((event) => event.instancePath ?? [])
    .filter((path) => path.slice(0, iterationIndex).join('/') === top.path.slice(0, iterationIndex).join('/'))
    .map((path) => path[iterationIndex]).filter((part) => /^iteration-\d+$/.test(part)))].sort((a, b) =>
      Number(a.slice(10)) - Number(b.slice(10))) : [];
  const showRuntime = !!run && (!building || !!top?.path.length);
  if (showRuntime) {
    for (const item of run.activations) {
      if (item.instancePath.slice(0, -1).join('/') !== scopePath) continue;
      const attempt = reviewSeq === undefined ? run.attempts.findLast((entry) => entry.activationId === item.id) : undefined;
      activity[item.nodeId] = { nodeId: item.nodeId, state: reviewSeq === undefined ? item.state : 'WAITING',
        attemptId: attempt?.id,
        inputs: attempt?.inputs, config: attempt?.config, outputs: attempt?.outputs, usage: attempt?.usage,
        elapsedMs: attempt?.endedAt ? Math.max(0, Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt)) : undefined };
    }
    if (top) {
      const finished = events.findLast((event) => event.type === 'activation.state' &&
        (reviewSeq === undefined || event.seq <= reviewSeq) && event.instancePath?.join('/') === scopePath && event.payload.outputs);
      const current = run.activations.find((item) => item.instancePath.join('/') === scopePath);
      const snapshot = reviewSeq === undefined ? run.attempts.findLast((attempt) => attempt.activationId === current?.id)?.outputs : undefined;
      const outputs = finished?.type === 'activation.state' ? finished.payload.outputs : snapshot;
      result = outputs ? { [top.entry.definition.name]: outputs } : undefined;
    }
    for (const event of events) {
      if (reviewSeq !== undefined && event.seq > reviewSeq) break;
      if (event.type === 'activation.state' && event.instancePath?.slice(0, -1).join('/') === scopePath) {
        const priorProgress = activity[event.payload.nodeId]?.progress;
        activity[event.payload.nodeId] = { ...event.payload, attemptId: event.attemptId,
          progress: ['COMPLETED', 'SKIPPED', 'FAILED'].includes(event.payload.state) ? undefined : priorProgress };
      }
      if (event.type === 'edge.state' && (event.instancePath ?? []).join('/') === scopePath) edgeStatuses[event.payload.edgeId] = event.payload.state;
      if (event.type === 'run.state') {
        displayedState = event.payload.state;
        if (!top && event.payload.result) result = event.payload.result;
      }
      if (event.type === 'executor.progress' && event.instancePath?.slice(0, -1).join('/') === scopePath &&
          event.payload.completed !== undefined && event.payload.total !== undefined) {
        const id = event.instancePath?.at(-1);
        if (id && activity[id]) activity[id] = { ...activity[id], progress: { completed: event.payload.completed, total: event.payload.total } };
      }
    }
  }
  const nodeActivity = node && activity[node.id];
  const edgeSource = selectedWire && activity[selectedWire.source.nodeId];
  const terminalSeen = !!state && terminalRun(state);
  const breakpointPaths = run?.schedule?.breakpoints ?? draftBreakpoints;
  const selectedPaths = selection.map((id) => [...(top?.path ?? []), id]);
  const isSelectedPath = (path: string[]) => selectedPaths.some((selected) => selected.join('/') === path.join('/'));
  const hasBreakpoints = selectedPaths.length > 0 && selectedPaths.every((path) =>
    breakpointPaths.some((entry) => entry.join('/') === path.join('/')));
  function toggleBreakpoint() {
    const paths = hasBreakpoints ? breakpointPaths.filter((path) => !isSelectedPath(path)) :
      [...breakpointPaths.filter((path) => !isSelectedPath(path)), ...selectedPaths];
    if (run) control({ action: 'breakpoints', breakpoints: paths }); else setDraftBreakpoints(paths);
  }
  const paused = displayedState === 'PAUSED_MANUAL' || displayedState === 'PAUSED_QUOTA' ||
    displayedState === 'WAITING_HUMAN' || displayedState === 'WAITING_BREAKPOINT';
  const displayTitle = building ? component?.definition.name ?? '组件构建画布' : workflow?.name ?? '工作流画布';
  const showEditor = building ? !!component : !!workflow;
  const serialized = building ? component : workflow;
  const palette = [
    ...(bootstrap?.nodes.filter((item) => !item.implementation.operation.startsWith('tool.'))
      .map((item) => ({ name: item.name, key: implementationKey(item.implementation), tag: item.kind })) ?? []),
    ...library.components.map((item) => ({
      name: item.definition.name, key: 'component:' + refKey({ id: item.revision.componentId, revisionId: item.revision.revisionId }),
      tag: item.revision.revisionId.slice(0, 6),
    })),
  ].filter((item) => (item.name + item.tag).toLowerCase().includes(paletteQuery.toLowerCase()));
  const categories = [['data', '数据'], ['config', '配置与参数'], ['program', '程序'], ['agent', 'Agent'],
    ['control', '控制'], ['saved', '已发布组件']] as const;
  const groupSelected = layout.groups?.some((group) => group.nodeIds.some((id) => selection.includes(id)));
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement | null)?.closest('input,textarea,select,[contenteditable=true]')) return;
      const command = event.ctrlKey || event.metaKey;
      if (event.key === 'Escape' && local) { setLocal(undefined); return; }
      if (event.key === 'Escape' && inspectorOpen) { setInspectorOpen(false); return; }
      if (!editable) return;
      if (command && event.key.toLowerCase() === 's') { event.preventDefault(); saveDraft(); }
      if (command && ['z', 'y'].includes(event.key.toLowerCase())) {
        event.preventDefault();
        if (event.shiftKey || event.key.toLowerCase() === 'y') currentHistory.redo(); else currentHistory.undo();
        setRaw(undefined);
      }
      if (event.key === 'Delete' && (selection.length || selectedEdge)) {
        event.preventDefault(); deleteSelected();
      }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  });

  return <div className="shell" data-crt={appearance.crt} data-reduced={appearance.reduced}
    data-notes={appearance.notes} data-port-types={appearance.types} data-review={reviewSeq !== undefined} data-scheduler-paused={paused}>
    <header className="topbar">
      <div className="brand"><span className="brand-icon" aria-hidden="true">GH</span><h1>科研工作台</h1></div>
      <nav className="screen-tabs" aria-label="画布切换">
        <button className={!building ? 'current' : ''} onClick={() => { setScreen('work'); setPreview([]); resetSelection(); }}>工作流 A</button>
        <button className={building ? 'current' : ''} onClick={() => { setScreen('build'); setPreview([]); resetSelection(); setTab('detail'); }}>组件构建 B</button>
      </nav>
      <div className="top-actions">
        <span className="local-state"><i />{bootstrap ? '本地 · Agent 模拟' : '正在连接本地服务'}</span>
        <button disabled={busy || !workflow} onClick={mainDraft}>返回草稿</button>
        {building ? <button className="primary" disabled={busy || !component || !!top} onClick={() => void publish()}>发布修订</button>
          : <button className="primary" disabled={busy || !workflow || !!run} onClick={() => void submit(true)}>运行草稿</button>}
      </div>
    </header>
    <div className="workspace">
      <aside className="sidebar">
        <div className="local-links">
          <button onClick={() => setLocal({ mode: 'data' })}>本地数据</button>
          <button onClick={() => setLocal({ mode: 'tools' })}>工具库</button>
        </div>
        <div className="section-heading"><h2>{building ? '组件库' : '工作流'}</h2></div>
        {building ? <div className="stack">
          <button disabled={!bootstrap} onClick={() => bootstrap && newComponent(agentExample(bootstrap.nodes))}>新建双 Agent 组件</button>
          <button onClick={() => newComponent(blankComponent())}>新建空组件</button>
          {library.components.map((item) => <button className="history-item" key={item.revision.revisionId}
            onClick={() => { setPreview([{ entry: item, path: [], label: '库中修订' }]); resetSelection(); setTab('detail'); }}>
            <strong>{item.definition.name}</strong><small>{item.revision.revisionId.slice(0, 8)}</small>
          </button>)}
        </div> : <button className={'template ' + (!run ? 'active' : '')} disabled={!workflow || busy} onClick={mainDraft}>
          <strong>{workflowEdits.current?.workflow.name ?? '加载中'}</strong><small>当前草稿</small>
        </button>}
        {!building && <button className="template" disabled={!!run || busy || !bootstrap || !workflow} onClick={() => {
          if (!bootstrap || !workflow) return;
          workflowEdits.edit(mergeExample(bootstrap.nodes, workflow)); resetSelection(); setError('');
        }}>多输入汇合示例</button>}
        {!building && <button className="template" disabled={!!run || busy || !workflow} onClick={() => void work(() => localExample())}>本地 CSV 求和示例</button>}
        {!building && <button className="template" disabled={!!run || busy || !workflow} onClick={() => void work(() => localExample(true))}>持久调度示例</button>}
        <div className="section-heading history"><h2>运行历史</h2><span>{runs.length}</span></div>
        {runs.length === 0 && <p className="muted">暂无运行</p>}
        <div className="history-list">
          {runs.map((item) => <button key={item.id} className={'history-item ' + (runId === item.id ? 'active' : '')}
            disabled={busy || runId === item.id} onClick={() => void work(async () => loadRun(await api<RunDetail>('runs/' + item.id)))}>
            <strong>{item.name}</strong><small>{new Date(item.createdAt).toLocaleString('zh-CN')} · {runLabels[item.state]}</small>
          </button>)}
        </div>
      </aside>
      <main className="main">
        <section className="graph-panel" aria-label="工作流画布">
          <div className="graph-head">
            <div><h2>{displayTitle}</h2><p>{graph.nodes.length} 个节点 · {graph.edges.length} 条连线 {run && !building ? '· 修订 ' + run.revisionId.slice(0, 8) : ''}</p></div>
            <span className={'run-state ' + (displayedState === 'COMPLETED' && run && !building ? 'ok' : '')}>
              {top ? '固定修订 ' + top.entry.revision.revisionId.slice(0, 8) : run && displayedState && !building ? runLabels[displayedState] : '草稿'}
            </span>
          </div>
          {top && <nav className="breadcrumbs" aria-label="组件层级">
            <button onClick={() => { setPreview([]); resetSelection(); }}>{screen === 'work' ? '主画布' : '组件库'}</button>
            {preview.map((part, index) => <button key={index + ':' + part.label} onClick={() => { setPreview(preview.slice(0, index + 1)); resetSelection(); }}>{part.label}</button>)}
            {iterations.length > 1 && <select aria-label="迭代轮次" value={top.path[iterationIndex]} onChange={(event) => {
              const iteration = event.target.value;
              setPreview(preview.map((part) => part.path[iterationIndex] ? { ...part,
                path: part.path.map((value, i) => i === iterationIndex ? iteration : value) } : part));
            }}>{iterations.map((iteration) => <option key={iteration} value={iteration}>第 {iteration.slice(10)} 轮</option>)}</select>}
            {top.entry && <button onClick={() => newComponent(structuredClone(top.entry))}>编辑为新修订</button>}
          </nav>}
          <div className="canvas-tools" aria-label="画布操作">
            <button disabled={!editable || !currentHistory.canUndo} onClick={() => { currentHistory.undo(); setRaw(undefined); }}>撤销</button>
            <button disabled={!editable || !currentHistory.canRedo} onClick={() => { currentHistory.redo(); setRaw(undefined); }}>重做</button>
            <button disabled={!editable || !selection.length} onClick={duplicate}>复制</button>
            <button disabled={!editable || (!selection.length && !selectedEdge)} onClick={deleteSelected}>删除</button>
            <button disabled={!editable || !selection.length} onClick={() => {
              const disable = graph.nodes.some((item) => selection.includes(item.id) && !item.disabled);
              updateGraph({ ...graph, nodes: graph.nodes.map((item) => selection.includes(item.id) ? { ...item, disabled: disable } : item) });
            }}>{selection.length && graph.nodes.filter((item) => selection.includes(item.id)).every((item) => item.disabled) ? '启用' : '禁用'}</button>
            <button disabled={!editable || (!groupSelected && selection.length < 2)} onClick={toggleGroup}>{groupSelected ? '取消分组' : '分组'}</button>
            <button disabled={!editable || !selection.length} onClick={() => newComponent(encapsulate(graph, layout, selection, describe))}>封装所选</button>
            {building && !top && component && <button onClick={() => { resetSelection(); setTab('detail'); inspect(); }}>组件接口</button>}
            <button disabled={busy || !editable || building || !selection.length} onClick={() => void submit(true, selection)}>运行选中</button>
            {state && ['PAUSED_MANUAL', 'PAUSED_QUOTA', 'WAITING_BREAKPOINT'].includes(state) ?
              <button disabled={busy || reviewSeq !== undefined} onClick={() => control({ action: 'resume' })}>继续</button> :
              <button disabled={!run || busy || reviewSeq !== undefined || terminalSeen || state === 'PAUSE_REQUESTED'}
                onClick={() => control({ action: 'pause' })}>暂停</button>}
            <button disabled={busy || !selection.length || reviewSeq !== undefined || (run ? terminalSeen : building)}
              onClick={toggleBreakpoint}>{hasBreakpoints ? '取消断点' : '设为断点'}</button>
            {run && !building && terminalSeen && <button disabled={busy || !selection.length || reviewSeq !== undefined} onClick={force}>强制重算选中</button>}
            <button disabled={!showEditor || !!top || (!!run && !building)} onClick={saveDraft}>保存草稿</button>
            <button onClick={() => importing.current?.click()}>导入</button>
            <button disabled={!showEditor} onClick={exportDraft}>导出</button>
            <button type="button" aria-expanded={inspectorOpen} onClick={() => setInspectorOpen(!inspectorOpen)}>{inspectorOpen ? '关闭检查器' : '打开检查器'}</button>
            <input ref={importing} type="file" accept=".json,application/json" hidden onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) void importDraft(file);
              event.currentTarget.value = '';
            }} />
          </div>
          {!run && !building && <details className="schedule-panel">
            <summary>调度设置</summary>
            <div className="editor-actions">
              <label>并发上限 <select value={concurrency} onChange={(event) => setConcurrency(Number(event.target.value))}>
                {[1, 2, 3, 4].map((number) => <option key={number}>{number}</option>)}</select></label>
              <QuotaSelect value={quotaPreset} set={setQuotaPreset} optional />
              {!!draftBreakpoints.length && <span>断点 {draftBreakpoints.length}</span>}
            </div>
          </details>}
          {showRuntime && run && state && <RunMonitor key={run.id} run={run} state={state} control={control} busy={busy || reviewSeq !== undefined} />}
          <div className="view-options" aria-label="画布显示">
            {([['crt', 'CRT 滤镜'], ['reduced', '减少动效'], ['types', '端口类型'], ['notes', '显示备注']] as const).map(([key, label]) =>
              <label key={key}><input type="checkbox" checked={appearance[key]} onChange={(event) => {
                const checked = event.currentTarget.checked;
                setAppearance((previous) => ({ ...previous, [key]: checked }));
              }} />{label}</label>)}
          </div>
          <div className="canvas-area" ref={canvasBounds}>{showEditor && bootstrap && <Canvas
            key={top ? 'preview:' + top.entry.revision.revisionId + ':' + scopePath : building ? 'component:' + component?.definition.componentId : runId ?? workflow?.workflowId}
            graph={graph} layout={layout} resolve={describe} boundary={boundary} registerCoordinates={registerCoordinates}
            activity={activity} edgeStatuses={edgeStatuses} selected={selection} selectedEdge={selectedEdge} onSelect={select} onInspect={inspect}
            onEdge={(id) => { setSelectedEdge(id); if (id) { selectionCallback([]); setTab('detail'); inspect(); } }}
            canOpen={canOpen} onOpen={openNode} onConnect={editable ? connect : undefined}
            onDrop={editable ? addNode : undefined} onMove={editable ? (positions) => updateGraph(graph, { ...layout, positions: { ...layout.positions, ...positions } }) : undefined}
            onValue={editable ? updateSetting : undefined}
            onInputDefault={editable ? (id, key, value) => updateNode(id, (item) => {
              const inputDefaults = { ...item.inputDefaults };
              if (value === undefined) delete inputDefaults[key]; else inputDefaults[key] = value;
              return { ...item, inputDefaults };
            }) : undefined} />}</div>
        </section>
        <div className="flow-legend" aria-label="连线图例"><span><i className="legend-rail" />未抵达</span>
          <span><i className="legend-flight" />传输中</span><span><i className="legend-solid" />已抵达</span></div>
        <section className="timeline" aria-label="运行事件" data-expanded={timelineOpen}>
          <div className="section-heading"><button className="timeline-toggle" aria-expanded={timelineOpen}
            onClick={() => setTimelineOpen(!timelineOpen)}>运行事件{events.length ? ' · ' + events.length : ''}</button><div className="timeline-tools">
            {reviewSeq !== undefined && <span>查看事件 #{reviewSeq}</span>}
            <span>{sourceEnabled ? streamState : '已断开'}{cursor.current ? ' · #' + cursor.current : ''}</span>
            {reviewSeq !== undefined && <button onClick={() => setReviewSeq(undefined)}>返回实时</button>}
            <button disabled={!run || terminalSeen} onClick={() => setSourceEnabled(!sourceEnabled)}>{sourceEnabled ? '断开' : '连接'}</button>
          </div></div>
          {!events.length && <p className="muted">运行后将显示持久化事件。</p>}
          <ol aria-live="polite">
            {[...events].reverse().map((event) => <li key={event.seq}>
              <button className="event-id" aria-label={'查看事件 ' + event.seq} aria-pressed={reviewSeq === event.seq}
                onClick={() => setReviewSeq(event.seq)}>#{event.seq}</button><time>{eventTime(event.at)}</time>
              <span data-event={event.type} data-event-state={event.type === 'edge.state' ? event.payload.state : undefined}>{textEvent(event)}</span>
              <span className="event-origin">{event.source === 'simulated' ? '模拟' : event.source === 'deterministic' ? '程序' : '系统'}</span>
            </li>)}
          </ol>
        </section>
      </main>
      <aside className="library-panel" aria-label="节点库">
        <details open>
          <summary>节点库</summary>
          <input className="palette-search" aria-label="搜索节点" placeholder="搜索节点" value={paletteQuery} onChange={(event) => setPaletteQuery(event.target.value)} />
          {categories.map(([key, name]) => {
            const items = palette.filter((item) => key === 'saved' ? item.key.startsWith('component:') : item.tag === key);
            return items.length ? <details className="palette-category" key={key} open>
              <summary>{name}</summary><div className="palette">{items.map((item) => <button key={item.key} disabled={!editable} draggable={editable}
                onDragStart={(event) => event.dataTransfer.setData('application/workbench-node', item.key)} onClick={() => addNode(item.key)}>
                <span>{item.name}</span>{key === 'saved' && <small>{item.tag}</small>}
              </button>)}</div>
            </details> : null;
          })}
        </details>
      </aside>
      <aside className="inspector" aria-label="检查器" hidden={!inspectorOpen}>
        <div className="tabs">
          <button disabled={tab === 'json'} onClick={() => setTab('json')}>{top || (run && !building) ? '修订 JSON' : '图定义 JSON'}</button>
          <button disabled={tab === 'detail'} onClick={() => setTab('detail')}>检查器</button>
        </div>
        {tab === 'json' ? <>
          <label htmlFor="graph-json">{top || (run && !building) ? '固定修订' : building ? '组件草稿' : '工作流草稿'}</label>
          <textarea id="graph-json" spellCheck={false} readOnly={!!top || (!!run && !building)} value={raw ?? (serialized ? pretty(serialized) : '')}
            onChange={(event) => setRaw(event.target.value)} />
          {building && !top && <button disabled={raw === undefined} onClick={() => void work(async () => {
            const parsed = JSON.parse(raw ?? '') as ComponentEntry;
            if (!parsed.definition || !Array.isArray(parsed.revision?.inputs) || !parsed.revision.implementation || !parsed.layout) throw new Error('组件 JSON 结构无效');
            componentEdits.edit(parsed); setRaw(undefined);
          })}>应用到组件草稿</button>}
          {!building && !run && <div className="editor-actions">
            <button disabled={busy || !workflow} onClick={() => void submit(false)}>验证并预览</button>
            <button disabled={busy || !bootstrap} onClick={() => {
              if (!bootstrap) return;
              setError(''); setNotice(''); setRaw(undefined); workflowEdits.edit({ workflow: bootstrap.template, layout: bootstrap.layout });
            }}>恢复示例</button>
          </div>}
        </> : <div className="details">
          {node ? <>
            <h2>{node.label}</h2>
            <dl><dt>实现</dt><dd>{spec?.name ?? node.kind}{spec?.source === 'simulated' && ' · 模拟'}</dd>
              <dt>状态</dt><dd>{nodeActivity ? nodeStateLabel[nodeActivity.state] : '尚未运行'}</dd></dl>
            {editable && <label>节点名称<input value={node.label} onChange={(event) => updateNode(node.id, (item) => ({ ...item, label: event.target.value }))} /></label>}
            {editable && <label>启动优先级<input type="number" min={-100} max={100} value={node.priority ?? 0}
              onChange={(event) => updateNode(node.id, (item) => ({ ...item, priority: Math.max(-100, Math.min(100, Math.trunc(Number(event.target.value)))) }))} /></label>}
            {nodeActivity?.attemptId && run && <details className="inspector-ports">
              <summary>尝试记录</summary>
              {run.attempts.filter((attempt) => attempt.activationId === run.attempts.find((entry) => entry.id === nodeActivity.attemptId)?.activationId)
                .map((attempt) => <p key={attempt.id}>第 {attempt.number} 次 · <code>{attempt.state} · {attempt.id.slice(0, 8)}</code></p>)}
            </details>}
            {(editable || layout.notes?.[node.id]) && <div className="annotation-editor">
              <label>实例备注<input aria-label="实例备注" maxLength={240} readOnly={!editable}
                value={layout.notes?.[node.id] ?? ''} onChange={(event) => changeNote(node.id, event.target.value)} /></label>
              {editable && layout.notes?.[node.id] && <button onClick={() => changeNote(node.id, '')}>删除备注</button>}
            </div>}
            {node.kind === 'agent' && editable && <div className="stack">
              <label>Agent 实现<select disabled={busy} aria-label="Agent 实现" value={implementationKey(node.implementation)}
                onChange={(event) => void switchImplementation(event.target.value)}>
                {bootstrap?.nodes.filter((item) => item.kind === 'agent').map((item) => <option key={implementationKey(item.implementation)}
                  value={implementationKey(item.implementation)}>基础模拟 Agent</option>)}
                {library.components.filter((item) => item.definition.kind === 'agent').map((item) => {
                  const key = 'component:' + refKey({ id: item.revision.componentId, revisionId: item.revision.revisionId });
                  return <option key={key} value={key}>{item.definition.name} · {item.revision.revisionId.slice(0, 8)}</option>;
                })}
              </select></label>
              <label>身份模板<select aria-label="身份模板" value={node.identityTemplate ? refKey(node.identityTemplate) : ''}
                onChange={(event) => {
                  const item = library.identities.find((entry) => refKey({ id: entry.templateId, revisionId: entry.revisionId }) === event.target.value);
                  updateNode(node.id, (old) => ({ ...old, identityTemplate: item ? { id: item.templateId, revisionId: item.revisionId } : undefined }));
                }}><option value="">节点本地参数</option>
                {library.identities.map((item) => <option key={item.revisionId} value={refKey({ id: item.templateId, revisionId: item.revisionId })}>
                  {item.name} · {item.revisionId.slice(0, 8)}
                </option>)}
              </select></label>
              <label>模板名称<input value={identityName} onChange={(event) => setIdentityName(event.target.value)} /></label>
              <div className="editor-actions">
                <button disabled={busy} onClick={() => void saveIdentity('new')}>保存身份</button>
                <button disabled={busy || !node.identityTemplate} onClick={() => void saveIdentity('revision')}>更新身份版本</button>
                <button disabled={busy || !node.identityTemplate} onClick={() => void saveIdentity('clone')}>克隆身份</button>
              </div>
            </div>}
            {editable && node.implementation.type === 'primitive' && ['loop', 'map'].includes(node.implementation.operation) && <label>
              循环体组件<select aria-label="循环体组件" value={node.container ? refKey(node.container.body) : ''} onChange={(event) => {
                const entry = library.components.find((item) => refKey({ id: item.revision.componentId, revisionId: item.revision.revisionId }) === event.target.value);
                updateNode(node.id, (item) => ({ ...item, container: entry ? {
                  body: { id: entry.revision.componentId, revisionId: entry.revision.revisionId },
                } : undefined }));
              }}><option value="">选择固定版本</option>{library.components.map((item) => <option key={item.revision.revisionId}
                value={refKey({ id: item.revision.componentId, revisionId: item.revision.revisionId })}>{item.definition.name}</option>)}</select>
            </label>}
            {canOpen(node) && <button onClick={() => openNode(node)}>打开内部子图</button>}
            <details className="inspector-ports"><summary>端口合同</summary>
              {spec?.inputs.map((port) => <p key={'in-' + port.id}>入 · {port.label} <code>{port.id} · {port.category}</code></p>)}
              {spec?.outputs.map((port) => <p key={'out-' + port.id}>出 · {port.label} <code>{port.id} · {port.category}</code></p>)}
            </details>
            {editable && node.implementation.type === 'primitive' && node.implementation.operation === 'artifact-ref' &&
              <button onClick={() => setLocal({ mode: 'data', bind: (ref) => updateSetting(node.id, 'reference', JSON.parse(JSON.stringify(ref)) as Json) })}>选择已登记数据</button>}
            {node.implementation.type === 'primitive' && node.implementation.operation.startsWith('tool.') &&
              <button onClick={() => {
                const impl = node.implementation;
                if (impl.type === 'primitive') setLocal({ mode: 'tools', ref: { id: impl.operation.slice(5), revisionId: impl.revisionId } });
              }}>查看工具版本</button>}
            {node.implementation.type === 'primitive' && node.implementation.operation.startsWith('tool.') && nodeActivity?.attemptId &&
              <ProgramDetails key={nodeActivity.attemptId} attempt={nodeActivity.attemptId} state={nodeActivity.state} />}
            {[...dataRefs(nodeActivity?.inputs), ...dataRefs(nodeActivity?.outputs), ...dataRefs(node.config)]
              .filter((ref, index, all) => all.findIndex((item) => item.revisionId === ref.revisionId) === index).map((ref, index) =>
              <p className="data-ref" key={index}><code>{refCaption(ref)}</code> · {ref.access}
                {ref.locator.selector && <code>{pretty(ref.locator.selector)}</code>}
                <button onClick={() => setLocal({ mode: 'data', revision: ref.revisionId })}>定位数据版本</button></p>)}
            {nodeActivity?.outputs && <OutputDetails label="节点输出" value={nodeActivity.outputs} />}
            {nodeActivity?.error && <p className="error" role="alert">{nodeActivity.error.message}</p>}
          </> : selectedWire ? <>
            <h2>连线详情</h2><dl>
              <dt>来源</dt><dd>{selectedWire.source.nodeId} / {selectedWire.source.portId}</dd>
              <dt>去向</dt><dd>{selectedWire.target.nodeId} / {selectedWire.target.portId}</dd>
              <dt>语义</dt><dd>{selectedWire.kind}</dd><dt>策略</dt><dd>{pretty(selectedWire.transfer)}</dd>
              <dt>状态</dt><dd>{edgeStateLabel[edgeStatuses[selectedWire.id] ?? 'WAITING']}</dd>
            </dl>{edgeSource?.outputs && <pre>{pretty(edgeSource.outputs[selectedWire.source.portId])}</pre>}
          </> : inputMapping || outputMapping ? <>
            <h2>边界映射</h2><dl><dt>外部端口</dt><dd>{inputMapping?.portId ?? outputMapping?.portId}</dd>
              <dt>内部端口</dt><dd>{inputMapping ? inputMapping.target.nodeId + ' / ' + inputMapping.target.portId :
                outputMapping?.source.nodeId + ' / ' + outputMapping?.source.portId}</dd></dl>
          </> : building && component && !top ? <ComponentPanel entry={component} published={library.components} specs={bootstrap?.nodes ?? []}
            change={(entry) => { componentEdits.edit(entry); setRaw(undefined); }} describe={describe} report={setError} />
            : <>
              <h2>{building ? '组件详情' : '运行详情'}</h2>
              {showRuntime && <><p className="muted">真实模型调用 {run?.modelCalls} 次</p>
                {result && <OutputDetails label={top ? '组件输出' : '流程结果'} value={result} />}</>}
              {building && top && <p className="muted">{top.entry.revision.semantic.description}</p>}
            </>}
          <details className="runtime-info"><summary>执行能力</summary>
            {bootstrap?.capabilities.map((item) => <p key={item.id} className="muted">{item.detail}</p>)}
          </details>
          <details className="runtime-info"><summary>图标许可</summary><p>Pixelarticons · Gerrit Halfmann</p><pre>{pixelarticonsLicense}</pre></details>
        </div>}
      </aside>
    </div>
    {local && <LocalPanel view={local} editable={editable} close={() => setLocal(undefined)}
      add={addNode} refresh={async () => { await refreshTools(); }} />}
    {(error || notice) && <div className="feedback">
      {notice && <p role="status" className="notice">{notice}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <button aria-label="关闭提示" onClick={() => { setNotice(''); setError(''); }}>×</button>
    </div>}
  </div>;
}
