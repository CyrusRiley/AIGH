import { useEffect, useState } from 'react';
import type { DataDetail, DataRevision, DataRole, DataRoot, DataShape, ProgramRecord, ToolEntry, ToolSearchHit } from '../contracts/local.ts';
import type { DataRef, Ref } from '../contracts/model.ts';
import { toolOperation } from '../contracts/local.ts';
import { api } from './api.ts';

export type LocalView = { mode: 'data'; revision?: string; bind?: (ref: DataRef) => void } | { mode: 'tools'; ref?: Ref };
type LocalBoot = { roots: DataRoot[]; sampleTool: { id: string; name: string; releases: string[] } };
type GcEntry = { signature: string; attemptId: string; reason: 'stale' | 'expired' };
type DataForm = { name: string; rootId: string; path: string; role: DataRole; shape: DataShape; members: string; selector: string; objectId?: string };
const blank = { name: '', rootId: '', path: '', role: 'source', shape: 'file', members: '', selector: '' } satisfies DataForm;
const toolPath = (ref: Ref) => 'tools/' + encodeURIComponent(ref.id) + '/' + encodeURIComponent(ref.revisionId);
const keyFor = (ref: Ref) => 'node:' + toolOperation(ref.id) + '@' + ref.revisionId;
const json = (item: unknown) => JSON.stringify(item, null, 2);
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
const observation = { unchanged: '未发现变化', changed: '已变化', unavailable: '不可用' } as const;

export function LocalPanel({ view, close, editable, add, refresh }: {
  view: LocalView; close: () => void; editable: boolean; add: (key: string) => void; refresh: () => Promise<void>;
}) {
  const [boot, setBoot] = useState<LocalBoot>();
  const [data, setData] = useState<DataRevision[]>([]);
  const [detail, setDetail] = useState<DataDetail>();
  const [changes, setChanges] = useState<DataRevision[]>();
  const [tools, setTools] = useState<ToolSearchHit[]>([]);
  const [tool, setTool] = useState<ToolEntry>();
  const [gc, setGc] = useState<GcEntry[]>();
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [tag, setTag] = useState('');
  const [release, setRelease] = useState('strict');
  const [form, setForm] = useState<DataForm>(blank);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function work(action: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); } catch (error) { setError(reason(error)); } finally { setBusy(false); }
  }
  const queryData = () => api<DataRevision[]>('data?' + new URLSearchParams({ q })).then(setData);
  const queryTools = () => api<ToolSearchHit[]>('tools?' + new URLSearchParams({ q, type, tag })).then(setTools);
  async function openData(id: string, verify = false) {
    setChanges(undefined);
    setDetail(await api<DataDetail>('data/' + id + (verify ? '/verify' : ''), verify ? {} : undefined));
  }

  useEffect(() => {
    let active = true;
    Promise.all([api<LocalBoot>('local'), view.mode === 'data' ? api<DataRevision[]>('data') : api<ToolSearchHit[]>('tools')])
      .then(([config, records]) => {
        if (!active) return;
        setBoot(config);
        setForm((old) => ({ ...old, rootId: config.roots[0]?.id ?? '' }));
        if (view.mode === 'data') setData(records as DataRevision[]);
        else setTools(records as ToolSearchHit[]);
      }).catch((error) => { if (active) setError(reason(error)); });
    if (view.mode === 'data' && view.revision) api<DataDetail>('data/' + view.revision)
      .then((item) => { if (active) setDetail(item); }).catch((error) => { if (active) setError(reason(error)); });
    if (view.mode === 'tools' && view.ref) api<ToolEntry>(toolPath(view.ref))
      .then((item) => { if (active) setTool(item); }).catch((error) => { if (active) setError(reason(error)); });
    return () => { active = false; };
  }, [view]);

  async function publishData() {
    const item = await api<DataRevision>('data', { ...form, name: form.name || undefined,
      members: form.shape === 'group' ? form.members.split(/\r?\n/).map((part) => part.trim()).filter(Boolean) : undefined,
      selector: form.selector.trim() ? JSON.parse(form.selector) : undefined,
    });
    await Promise.all([queryData(), openData(item.ref.revisionId)]);
    setEditing(false);
    setNotice('固定版本已登记');
  }

  async function copy(value: string, label: string) {
    await navigator.clipboard.writeText(value);
    setNotice(label + '已复制');
  }

  return <section className="local-panel" role="dialog" aria-label={view.mode === 'data' ? '本地数据目录' : '固定工具库'}>
    <div className="local-heading"><h2>{view.mode === 'data' ? '本地数据目录' : '固定工具库'}</h2><button onClick={close}>关闭目录</button></div>
    <form className="local-search" onSubmit={(event) => { event.preventDefault(); void work(view.mode === 'data' ? queryData : queryTools); }}>
      <label>{view.mode === 'data' ? '资产或文件名' : '工具关键词'}<input value={q} onChange={(event) => setQ(event.target.value)} /></label>
      {view.mode === 'tools' && <>
        <label>类型<select value={type} onChange={(event) => setType(event.target.value)}><option value="">全部</option><option value="python">Python</option><option value="cli">CLI</option></select></label>
        <label>标签<input value={tag} onChange={(event) => setTag(event.target.value)} placeholder="csv" /></label>
      </>}
      <button disabled={busy}>查找</button>
    </form>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {view.mode === 'data' ? <>
      <button disabled={!boot} onClick={() => { setForm({ ...blank, rootId: boot?.roots[0]?.id ?? '' }); setEditing(!editing); }}>{editing ? '收起登记表' : '登记本地数据'}</button>
      {editing && <form className="local-form" onSubmit={(event) => { event.preventDefault(); void work(publishData); }}>
        <label>数据根<select value={form.rootId} onChange={(event) => setForm({ ...form, rootId: event.target.value })}>
          {boot?.roots.map((root) => <option key={root.id}>{root.id}</option>)}</select>
          <small>{boot?.roots.find((root) => root.id === form.rootId)?.path}</small></label>
        <label>相对路径<input required value={form.path} onChange={(event) => setForm({ ...form, path: event.target.value })} /></label>
        <label>资产名称<input disabled={!!form.objectId} maxLength={100} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></label>
        <div className="editor-actions">
          <label>形态<select disabled={!!form.objectId} value={form.shape} onChange={(event) => setForm({ ...form, shape: event.target.value as DataShape })}>
            <option value="file">文件</option><option value="group">文件组</option><option value="directory">目录</option></select></label>
          <label>角色<select disabled={!!form.objectId} value={form.role} onChange={(event) => setForm({ ...form, role: event.target.value as DataRole })}>
            <option value="source">输入数据</option><option value="reference">参考数据</option></select></label>
        </div>
        {form.shape === 'group' && <label>成员相对路径（每行一个）<textarea required value={form.members} onChange={(event) => setForm({ ...form, members: event.target.value })} /></label>}
        <label>选择器 JSON（可选）<input value={form.selector} onChange={(event) => setForm({ ...form, selector: event.target.value })} /></label>
        <button disabled={busy}>计算指纹并登记</button>
      </form>}
      <div className="local-list">{data.map((item) => <button className="history-item" key={item.ref.revisionId}
        onClick={() => void work(() => openData(item.ref.revisionId))}>
        <strong>{item.asset.name}</strong><small>{item.ref.revisionId.slice(0, 8)} · {item.stale ? '受变化影响' : item.ref.locator.relativePath}{item.pinned ? ' · 已保护' : ''}</small>
      </button>)}</div>
      {detail && <article className="local-detail details">
        <h3>{detail.asset.name}</h3>
        <dl><dt>路径</dt><dd><code>{detail.path}</code></dd><dt>版本</dt><dd><code>{detail.ref.revisionId}</code></dd>
          <dt>证据</dt><dd>{detail.ref.versionStatus === 'immutable_managed' ? '托管成果' : '原位外部引用'} · {observation[detail.observation]}{detail.stale ? ' · 已标记受影响' : ''}</dd>
          <dt>指纹</dt><dd><code>{detail.ref.fingerprint?.value}</code></dd>
          <dt>大小</dt><dd>{detail.ref.bytes?.toLocaleString()} B · {detail.manifest.length} 个文件</dd>
          {detail.ref.locator.selector && <><dt>选择器</dt><dd><code>{JSON.stringify(detail.ref.locator.selector)}</code></dd></>}
        </dl>
        <div className="editor-actions">
          {view.bind && <button className="primary" onClick={() => { view.bind?.(detail.ref); close(); }}>绑定此版本</button>}
          <button disabled={busy} onClick={() => void work(() => copy(detail.path, '路径'))}>复制路径</button>
          <button disabled={busy} onClick={() => void work(() => copy(json(detail.ref), '引用'))}>复制引用</button>
          <button disabled={busy} onClick={() => void work(async () => { await openData(detail.ref.revisionId, true); await queryData(); })}>完整复核</button>
          <button disabled={busy} onClick={() => void work(async () => {
            await api('data/' + detail.ref.revisionId + '/pin', { pinned: !detail.pinned });
            await Promise.all([openData(detail.ref.revisionId), queryData()]);
          })}>{detail.pinned ? '解除保护' : '保护此版本'}</button>
          <button disabled={busy} onClick={() => void work(async () => setChanges(await api('data/' + detail.ref.revisionId + '/impact')))}>查看影响</button>
          {detail.asset.role !== 'result' && <button onClick={() => {
            setForm({ name: detail.asset.name, rootId: detail.ref.locator.rootId, path: detail.ref.locator.relativePath,
              role: detail.asset.role, shape: detail.asset.shape, objectId: detail.asset.id,
              members: detail.asset.shape === 'group' ? detail.manifest.map((item) => item.path).join('\n') : '',
              selector: detail.ref.locator.selector ? json(detail.ref.locator.selector) : '' });
            setEditing(true);
          }}>登记新版本</button>}
        </div>
        {changes && <div><h4>受影响成果（{changes.length}）</h4>{changes.map((item) => <button key={item.ref.revisionId}
          onClick={() => void work(() => openData(item.ref.revisionId))}>{item.asset.name} · {item.ref.revisionId.slice(0, 8)}</button>)}</div>}
        <details><summary>文件清单</summary><ul>{detail.manifest.map((item) => <li key={item.path}>{item.path} · {item.bytes.toLocaleString()} B</li>)}</ul></details>
      </article>}
    </> : <>
      {boot && <div className="local-actions">
        <label>{boot.sampleTool.name}<select aria-label="已审查的工具版本" value={release} onChange={(event) => setRelease(event.target.value)}>
          <option value="strict">严格列名</option><option value="trim-headers">去除列名两端空白</option>
        </select></label>
        <button disabled={busy} onClick={() => void work(async () => {
          setTool(await api<ToolEntry>('tools', { toolId: boot.sampleTool.id, release }));
          await Promise.all([queryTools(), refresh()]); setNotice('固定工具版本已发布');
        })}>发布工具</button>
      </div>}
      <div className="local-list">{tools.map((item) => <button className="history-item" key={item.ref.revisionId}
        onClick={() => void work(async () => setTool(await api<ToolEntry>(toolPath(item.ref))))}>
        <strong>{item.name}</strong><small>{item.ref.revisionId.slice(0, 12)} · {item.type} · {item.enabled ? item.tags.join(' / ') : '已停用'}</small>
      </button>)}</div>
      {tool && <article className="local-detail details">
        <h3>{tool.manifest.name}</h3><p>{tool.manifest.description}</p>
        <dl><dt>版本</dt><dd><code>{tool.manifest.revisionId}</code></dd>
          <dt>适用</dt><dd>{tool.manifest.applicability.join('；')}</dd><dt>不适用</dt><dd>{tool.manifest.exclusions.join('；')}</dd>
          <dt>验证</dt><dd>{tool.verification}</dd><dt>权限</dt><dd>输入只读 · 串行执行 · 暂存发布</dd>
          <dt>来源</dt><dd>{tool.manifest.provenance.source}</dd></dl>
        <div className="editor-actions">
          <button className="primary" disabled={!tool.enabled || !editable} draggable={tool.enabled && editable}
            onDragStart={(event) => event.dataTransfer.setData('application/workbench-node', keyFor({ id: tool.manifest.toolId, revisionId: tool.manifest.revisionId }))}
            onClick={() => { add(keyFor({ id: tool.manifest.toolId, revisionId: tool.manifest.revisionId })); close(); }}>放入画布</button>
          <button disabled={busy} onClick={() => void work(async () => {
            setTool(await api<ToolEntry>(toolPath({ id: tool.manifest.toolId, revisionId: tool.manifest.revisionId }) + '/status', { enabled: !tool.enabled }));
            await queryTools();
          })}>{tool.enabled ? '停用此版本' : '启用此版本'}</button>
        </div>
        <details><summary>工具合同与指纹</summary><pre>{json(tool.manifest)}</pre></details>
      </article>}
      <button disabled={busy} onClick={() => void work(async () => setGc(await api('cache/preview')))}>预览缓存清理</button>
      {gc && <div className="details"><p>可清理的缓存索引 {gc.length} 条</p><ul>{gc.map((entry) => <li key={entry.signature}>
        {entry.signature.slice(0, 12)} · {entry.reason === 'stale' ? '受影响' : '已过期'}</li>)}</ul></div>}
    </>}
  </section>;
}

export function ProgramDetails({ attempt, state }: { attempt: string; state: string }) {
  const [record, setRecord] = useState<ProgramRecord>();
  const [log, setLog] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api<ProgramRecord>('programs/' + attempt).then((item) => { if (active) setRecord(item); })
      .catch((error) => { if (active) setError(reason(error)); });
    return () => { active = false; };
  }, [attempt, state]);
  return <section className="program-evidence" aria-label="程序执行证据">
    {record && <dl>
      <dt>程序</dt><dd data-program-state={record.state}>{record.state === 'hit' ? '缓存命中' : record.state === 'executed' ? '本地执行' : record.state === 'running' ? '执行中' : '失败'}</dd>
      {record.signature && <><dt>签名</dt><dd><code>{record.signature.slice(0, 16)}</code></dd></>}
      {record.reusedAttemptId && <><dt>来源尝试</dt><dd><code>{record.reusedAttemptId}</code></dd></>}
      {record.bytesRead !== undefined && <><dt>读取</dt><dd>源文件核验及处理 {record.bytesRead.toLocaleString()} B</dd></>}
      {record.snapshotBytes !== undefined && <><dt>暂存</dt><dd>{record.snapshotBytes.toLocaleString()} B</dd></>}
    </dl>}
    {state === 'RUNNING' && <button onClick={() => void api('programs/' + attempt + '/cancel', {}).catch((error) => setError(reason(error)))}>取消当前程序</button>}
    {record?.log && <button onClick={() => void api<{ text: string }>('programs/' + attempt + '/log').then((value) => setLog(value.text))
      .catch((error) => setError(reason(error)))}>查看本地日志</button>}
    {log !== undefined && <pre>{log || '日志为空'}</pre>}
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}
