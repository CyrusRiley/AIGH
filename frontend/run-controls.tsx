import { useState } from 'react';
import type { Activation, RunDetail, RunState } from '../contracts/model.ts';
import type { ActivationWait, MockQuota } from '../contracts/schedule.ts';

export type QuotaPreset = 'available' | 'low' | 'unknown';
export function mockReading(preset: QuotaPreset): Pick<MockQuota, 'windows' | 'thresholdPercent'> {
  const remaining = preset === 'unknown' ? null : preset === 'low' ? 4 : 80;
  return { thresholdPercent: 5, windows: [{ id: 'rolling', capacity: 100, remaining },
    { id: 'period', capacity: 100, remaining: preset === 'available' ? 66 : remaining }] };
}

export function QuotaSelect({ value, set, optional }: {
  value: QuotaPreset | 'off'; set: (value: QuotaPreset | 'off') => void; optional?: boolean;
}) {
  return <select aria-label="模拟额度读数" value={value} onChange={(event) => set(event.target.value as QuotaPreset | 'off')}>
    {optional && <option value="off">关闭模拟额度</option>}<option value="available">窗口可用</option>
    <option value="low">低于阈值</option><option value="unknown">读数未知</option>
  </select>;
}

type Control = (body: Record<string, unknown>) => void;
function Approval({ wait, control, busy }: { wait: ActivationWait; control: Control; busy: boolean }) {
  const [note, setNote] = useState('');
  return <div className="schedule-entry">
    <strong>{wait.instancePath.join(' / ')}</strong>
    <label>审批备注<input maxLength={240} value={note} onChange={(event) => setNote(event.target.value)} /></label>
    <div className="editor-actions">
      <button className="primary" disabled={busy} onClick={() => control({ action: 'approval', activationId: wait.activationId,
        decision: 'approve', response: note ? { note } : {} })}>通过审批</button>
      <button disabled={busy} onClick={() => control({ action: 'approval', activationId: wait.activationId,
        decision: 'reject', response: note ? { note } : {} })}>驳回审批</button>
    </div>
  </div>;
}

function Fault({ activation, run, control, busy }: { activation: Activation; run: RunDetail; control: Control; busy: boolean }) {
  const [confirmed, setConfirmed] = useState(false);
  const latest = run.attempts.findLast((item) => item.activationId === activation.id);
  return <div className="schedule-entry">
    <strong>{activation.instancePath.join(' / ')}</strong>
    {latest?.error && <p className="error">{latest.error.message}</p>}
    <label className="schedule-check"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
      已核对本次尝试与外部副作用</label>
    <div className="editor-actions">
      <button disabled={busy || (activation.state === 'UNKNOWN' && !confirmed)}
        onClick={() => control({ action: 'retry', activationId: activation.id, confirmed })}>重试活动</button>
      <button disabled={busy || (activation.state === 'UNKNOWN' && !confirmed)}
        onClick={() => control({ action: 'skip', activationId: activation.id, confirmed })}>跳过活动</button>
    </div>
  </div>;
}

export function RunMonitor({ run, state, control, busy }: { run: RunDetail; state: RunState; control: Control; busy: boolean }) {
  const [quota, setQuota] = useState<QuotaPreset | 'off'>('available');
  const active = run.activations.filter((activation) => activation.state === 'RUNNING' &&
    run.attempts.findLast((attempt) => attempt.activationId === activation.id)?.phase === 'submitted').length;
  const terminal = ['COMPLETED', 'FAILED', 'NEEDS_RECONCILIATION'].includes(state);
  const approvals = terminal ? [] : run.waits?.filter((item) => item.kind === 'approval' && !item.decision) ?? [];
  const faults = terminal ? run.activations.filter((item) => item.state === 'FAILED' || item.state === 'UNKNOWN').filter((item) =>
    !run.activations.some((child) => child.id !== item.id && ['FAILED', 'UNKNOWN'].includes(child.state) &&
      item.instancePath.every((part, index) => child.instancePath[index] === part))) : [];
  const pending = run.waits?.filter((item) => item.kind === 'breakpoint' && !item.decision) ?? [];
  return <>
    <details className="schedule-panel" open={state === 'PAUSED_QUOTA' ? true : undefined}>
      <summary>调度监测</summary>
      <p>当前执行 {active} · 本次上限 {run.schedule?.concurrency ?? 2}</p>
      {run.resources?.map((item) => <p key={item.key}>资源锁 <code>{item.key}</code> · 尝试 {item.attemptId.slice(0, 8)}</p>)}
      {run.schedule?.quota && <p>额度模拟 · {run.schedule.quota.windows.map(({ id, remaining, capacity }) =>
        id + ' ' + (remaining === null ? '未知' : remaining + '/' + capacity)).join(' · ')}</p>}
      {!terminal && <div className="editor-actions">
        <QuotaSelect value={quota} set={setQuota} />
        <button disabled={busy} onClick={() => control({ action: 'quota', quota: mockReading(quota === 'off' ? 'available' : quota) })}>更新模拟额度</button>
      </div>}
      {state === 'PAUSED_QUOTA' && <p>确认两个模拟窗口可用后，可继续此运行。</p>}
    </details>
    {!!pending.length && !terminal && <div className="schedule-cue">断点 · {pending.map((item) => item.instancePath.join(' / ')).join('，')}</div>}
    {!!approvals.length && <section className="schedule-cue" aria-label="待审批活动">
      {approvals.map((item) => <Approval key={item.activationId} wait={item} control={control} busy={busy} />)}
    </section>}
    {!!faults.length && <details className="schedule-panel" open>
      <summary>异常处理</summary>
      {state === 'NEEDS_RECONCILIATION' && <button disabled={busy} onClick={() => control({ action: 'recheck' })}>核对已有成果</button>}
      {faults.map((item) => <Fault key={item.id} activation={item} run={run} control={control} busy={busy} />)}
    </details>}
  </>;
}
