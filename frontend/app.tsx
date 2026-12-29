
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Connection } from '@xyflow/react';
import type {
  Bootstrap, ComponentEntry, EdgeState, ErrorResponse, Graph, IdentityTemplate, Json, Layout, Library, NodeInstance,
  Ref, RunDetail, RunEvent, RunState, RunSummary, WorkflowRevision,
} from '../contracts/model.ts';
import { terminalRun, VERSION } from '../contracts/model.ts';
import { boundaryInput, boundaryOutput, Canvas, nodeStateLabel } from './canvas.tsx';
import { ComponentPanel } from './component-panel.tsx';
import {
  addEdge, agentExample, blankComponent, componentDependencies, edgeKind, encapsulate, implementationKey,
  makeNode, readDraft, refKey, uid, useEdits, visibleSpec,
} from './editor.ts';
import type { Document } from './editor.ts';

const runLabels: Record<RunState, string> = {
  CREATED: '已入队', RUNNING: '执行中', COMPLETED: '已完成', FAILED: '失败', NEEDS_RECONCILIATION: '待核对',
};
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const eventTime = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
const noGraph: Graph = { nodes: [], edges: [] };
const noLayout: Layout = { positions: {} };
const mainKey = 'workbench.workflow.v1';
const componentKey = 'workbench.component.v1';
type Preview = { entry: ComponentEntry; path: string[]; label: string };
type Activity = Extract<RunEvent, { type: 'activation.state' }>['payload'];

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch('/api/' + path, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    const { error } = await response.json() as ErrorResponse;
    throw new Error([error.message, error.path, error.issues?.[0]?.message].filter(Boolean).join(' · '));
  }
  return response.json() as Promise<T>;
}
function textEvent(event: RunEvent) {
  const prefix = event.instancePath?.length ? event.instancePath.join(' / ') + ' · ' : '';
  switch (event.type) {
    case 'run.state': return '运行 · ' + runLabels[event.payload.state];
    case 'activation.state': return (prefix || event.payload.nodeId + ' · ') + nodeStateLabel[event.payload.state];
    case 'edge.state': return prefix + event.payload.edgeId + ' · ' + ({
      WAITING: '等待', AVAILABLE: '输出可用', DELIVERED: '数据已交付', BLOCKED: '阻塞',
    })[event.payload.state];
    case 'executor.progress': return prefix + event.payload.message;
  }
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
  const [sourceEnabled, setSourceEnabled] = useState(true);
  const [streamState, setStreamState] = useState('未连接');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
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
    const feed = new EventSource('/api/runs/' + runId + '/events?after=' + after);
    feed.onopen = () => setStreamState('已连接');
    feed.onmessage = (message) => {
      const event = JSON.parse(message.data) as RunEvent;
      if (event.schemaVersion !== VERSION || event.runId !== runId || event.seq <= cursor.current) return;
      cursor.current = event.seq;
      setEvents((previous) => [...previous, event]);
      if (event.type !== 'run.state') return;
      setState(event.payload.state);
      if (terminalRun(event.payload.state)) {
        finished = true;
        feed.close();
        setStreamState('记录已同步');
        void refresh().catch((e: Error) => setError(e.message));
      }
    };
    feed.onerror = () => { if (!finished) setStreamState('正在重连'); };
    return () => feed.close();
  }, [runId, sourceEnabled, refresh]);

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
  const entryByRef = (ref: Ref) => library.components.find(({ revision }) => revision.componentId === ref.id && revision.revisionId === ref.revisionId);
  const currentHistory = building ? componentEdits : workflowEdits;

  function select(ids: string[]) {
    selectionCallback(ids);
    if (ids.length) { setSelectedEdge(''); setTab('detail'); }
  }
  function resetSelection() { selectionCallback([]); setSelectedEdge(''); setRaw(undefined); }
  function loadRun(next: RunDetail) {
    cursor.current = 0;
    setRun(next); setState(next.state); setEvents([]); setScreen('work'); setPreview([]);
    setSourceEnabled(true); resetSelection(); setTab('detail');
  }
  function mainDraft() {
    setRun(undefined); setScreen('work'); setPreview([]); setEvents([]); setState(undefined); setStreamState('未连接');
    cursor.current = 0; resetSelection(); setError(''); setNotice(''); setTab('json');
  }
  async function work(action: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); }
    catch (e) { setError(e instanceof Error ? e.message : '操作失败'); }
    finally { setBusy(false); }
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
  function newComponent(entry: ComponentEntry) {
    componentEdits.reset(entry); setScreen('build'); setPreview([]); resetSelection(); setTab('detail');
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
    setPreview([...preview, ...chain]); resetSelection(); setTab('detail');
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
    for (const [old, next] of map) {
      const point = layout.positions[old] ?? { x: 100, y: 120 };
      positions[next] = { x: point.x + 35, y: point.y + 175 };
    }
    updateGraph({ nodes: [...graph.nodes, ...copies], edges: [...graph.edges, ...edges] }, { ...layout, positions });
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
        const nextRun = await api<RunDetail>('runs', { workflow: next, layout, targets });
        if (raw !== undefined) workflowEdits.edit({ workflow: next, layout });
        loadRun(nextRun); await refresh();
      } else {
        await api('compile', { workflow: next, layout });
        if (raw !== undefined) workflowEdits.edit({ workflow: next, layout });
        setRaw(undefined); setNotice('图已通过后端编译');
      }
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
  let result = run?.result;
  const scopePath = (top?.path ?? []).join('/');
  const iterationIndex = top?.path.findLastIndex((part) => /^iteration-\d+$/.test(part)) ?? -1;
  const iterations = top && iterationIndex >= 0 ? [...new Set(events.map((event) => event.instancePath ?? [])
    .filter((path) => path.slice(0, iterationIndex).join('/') === top.path.slice(0, iterationIndex).join('/'))
    .map((path) => path[iterationIndex]).filter((part) => /^iteration-\d+$/.test(part)))].sort((a, b) =>
      Number(a.slice(10)) - Number(b.slice(10))) : [];
  const showRuntime = !!run && (!building || !!top);
  if (showRuntime) {
    for (const item of run.activations) {
      if (item.instancePath.slice(0, -1).join('/') !== scopePath) continue;
      const attempt = run.attempts.findLast((entry) => entry.activationId === item.id);
      activity[item.nodeId] = { nodeId: item.nodeId, state: item.state, config: attempt?.config, outputs: attempt?.outputs, usage: attempt?.usage };
    }
    for (const event of events) {
      if (event.type === 'activation.state' && event.instancePath?.slice(0, -1).join('/') === scopePath) activity[event.payload.nodeId] = event.payload;
      if (event.type === 'edge.state' && (event.instancePath ?? []).join('/') === scopePath) edgeStatuses[event.payload.edgeId] = event.payload.state;
      if (event.type === 'run.state' && event.payload.result) result = event.payload.result;
    }
  }
  const nodeActivity = node && activity[node.id];
  const edgeSource = selectedWire && activity[selectedWire.source.nodeId];
  const terminalSeen = events.some((event) => event.type === 'run.state' && terminalRun(event.payload.state));
  const displayTitle = building ? component?.definition.name ?? '组件构建画布' : workflow?.name ?? '工作流画布';
  const showEditor = building ? !!component : !!workflow;
  const serialized = building ? component : workflow;
  const palette = [
    ...(bootstrap?.nodes.map((item) => ({ name: item.name, key: implementationKey(item.implementation), tag: item.kind })) ?? []),
    ...library.components.map((item) => ({
      name: item.definition.name, key: 'component:' + refKey({ id: item.revision.componentId, revisionId: item.revision.revisionId }),
      tag: item.revision.revisionId.slice(0, 6),
    })),
  ].filter((item) => (item.name + item.tag).toLowerCase().includes(paletteQuery.toLowerCase()));
  const groupSelected = layout.groups?.some((group) => group.nodeIds.some((id) => selection.includes(id)));

  return <div className="shell">
    <header className="topbar">
      <div className="brand"><span className="brand-icon" aria-hidden="true">⌘</span><div><h1>科研工作台</h1><small>本地工作区</small></div></div>
      <nav className="screen-tabs" aria-label="画布切换">
        <button className={!building ? 'current' : ''} onClick={() => { setScreen('work'); setPreview([]); resetSelection(); }}>工作流 A</button>
        <button className={building ? 'current' : ''} onClick={() => { setScreen('build'); setPreview([]); resetSelection(); setTab('detail'); }}>组件构建 B</button>
      </nav>
      <div className="top-actions">
        <span className="local-state"><i />{bootstrap ? '本地服务已连接' : '正在连接本地服务'}</span>
        <button disabled={busy || !workflow} onClick={mainDraft}>返回草稿</button>
        {building ? <button className="primary" disabled={busy || !component || !!top} onClick={() => void publish()}>发布修订</button>
          : <button className="primary" disabled={busy || !workflow || !!run} onClick={() => void submit(true)}>运行草稿</button>}
      </div>
    </header>
    <div className="workspace">
      <aside className="sidebar">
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
        <div className="section-heading history"><h2>节点库</h2></div>
        <input className="palette-search" aria-label="搜索节点" placeholder="搜索节点" value={paletteQuery} onChange={(event) => setPaletteQuery(event.target.value)} />
        <div className="palette">{palette.map((item) => <button key={item.key} disabled={!editable} draggable={editable}
          onDragStart={(event) => event.dataTransfer.setData('application/workbench-node', item.key)} onClick={() => addNode(item.key)}>
          <span>{item.name}</span><small>{item.tag}</small>
        </button>)}</div>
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
            <span className={'run-state ' + (state === 'COMPLETED' && run && !building ? 'ok' : '')}>
              {top ? '固定修订 ' + top.entry.revision.revisionId.slice(0, 8) : run && state && !building ? runLabels[state] : '草稿'}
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
            {building && !top && component && <button onClick={() => { resetSelection(); setTab('detail'); }}>组件接口</button>}
            <button disabled={busy || !editable || building || !selection.length} onClick={() => void submit(true, selection)}>运行选中</button>
            <button disabled title="持久暂停和续跑在第 4 阶段接入">暂停</button>
            <button disabled={!showEditor || !!top || (!!run && !building)} onClick={saveDraft}>保存草稿</button>
            <button onClick={() => importing.current?.click()}>导入</button>
            <button disabled={!showEditor} onClick={exportDraft}>导出</button>
            <input ref={importing} type="file" accept=".json,application/json" hidden onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) void importDraft(file);
              event.currentTarget.value = '';
            }} />
          </div>
          <div className="canvas-area" ref={canvasBounds}>{showEditor && bootstrap && <Canvas
            key={top ? 'preview:' + top.entry.revision.revisionId + ':' + scopePath : building ? 'component:' + component?.definition.componentId : runId ?? 'workflow'}
            graph={graph} layout={layout} resolve={describe} boundary={boundary} registerCoordinates={registerCoordinates}
            activity={activity} edgeStatuses={edgeStatuses} selected={selection} onSelect={select}
            onEdge={(id) => { setSelectedEdge(id); if (id) { selectionCallback([]); setTab('detail'); } }}
            canOpen={canOpen} onOpen={openNode} onConnect={editable ? connect : undefined}
            onDrop={editable ? addNode : undefined} onMove={editable ? (positions) => updateGraph(graph, { ...layout, positions: { ...layout.positions, ...positions } }) : undefined}
            onValue={editable ? (id, key, value) => updateNode(id, (item) =>
              item.config[key] === value ? item : { ...item, config: { ...item.config, [key]: value } }) : undefined}
            onInputDefault={editable ? (id, key, value) => updateNode(id, (item) => {
              const inputDefaults = { ...item.inputDefaults };
              if (value === undefined) delete inputDefaults[key]; else inputDefaults[key] = value;
              return { ...item, inputDefaults };
            }) : undefined} />}</div>
        </section>
        <section className="timeline" aria-label="运行事件">
          <div className="section-heading"><h2>运行事件</h2><div className="timeline-tools">
            <span>{sourceEnabled ? streamState : '已断开'}{cursor.current ? ' · #' + cursor.current : ''}</span>
            <button disabled={!run || terminalSeen} onClick={() => setSourceEnabled(!sourceEnabled)}>{sourceEnabled ? '断开' : '连接'}</button>
          </div></div>
          {!events.length && <p className="muted">运行后将显示持久化事件。</p>}
          <ol aria-live="polite">
            {[...events].reverse().map((event) => <li key={event.seq}>
              <span className="event-id">#{event.seq}</span><time>{eventTime(event.at)}</time>
              <span>{textEvent(event)}</span><span className="event-origin">{event.source === 'simulated' ? '模拟' : event.source === 'deterministic' ? '程序' : '系统'}</span>
            </li>)}
          </ol>
        </section>
      </main>
      <aside className="inspector">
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
            <h3>节点输出</h3>
            {nodeActivity?.outputs ? <pre>{pretty(nodeActivity.outputs)}</pre> : <p className="muted">尚无输出</p>}
          </> : selectedWire ? <>
            <h2>连线详情</h2><dl>
              <dt>来源</dt><dd>{selectedWire.source.nodeId} / {selectedWire.source.portId}</dd>
              <dt>去向</dt><dd>{selectedWire.target.nodeId} / {selectedWire.target.portId}</dd>
              <dt>语义</dt><dd>{selectedWire.kind}</dd><dt>策略</dt><dd>{pretty(selectedWire.transfer)}</dd>
              <dt>状态</dt><dd>{edgeStatuses[selectedWire.id] ?? 'WAITING'}</dd>
            </dl>{edgeSource?.outputs && <pre>{pretty(edgeSource.outputs[selectedWire.source.portId])}</pre>}
          </> : building && component && !top ? <ComponentPanel entry={component} published={library.components} specs={bootstrap?.nodes ?? []}
            change={(entry) => { componentEdits.edit(entry); setRaw(undefined); }} describe={describe} report={setError} />
            : <>
              <h2>{building ? '组件详情' : '运行详情'}</h2>
              {showRuntime && <><p className="muted">真实模型调用 {run?.modelCalls} 次</p><h3>流程结果</h3>
                {result ? <pre>{pretty(result)}</pre> : <p className="muted">尚无输出</p>}</>}
              {building && top && <p className="muted">{top.entry.revision.semantic.description}</p>}
            </>}
          <details className="runtime-info"><summary>执行能力</summary>
            {bootstrap?.capabilities.map((item) => <p key={item.id} className="muted">{item.detail}</p>)}
          </details>
        </div>}
        {notice && <p role="status" className="notice">{notice}</p>}
        {error && <p role="alert" className="error">{error}</p>}
      </aside>
    </div>
  </div>;
}
