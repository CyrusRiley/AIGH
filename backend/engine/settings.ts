import type { MockQuota, QuotaWindow, ScheduleSettings } from '../../contracts/schedule.ts';
import { defaultSchedule } from '../../contracts/schedule.ts';
import { fail } from '../errors.ts';

const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const between = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

export function paths(value: unknown): string[][] {
  if (!Array.isArray(value) || value.length > 80 || !value.every((path) =>
    Array.isArray(path) && path.length >= 1 && path.length <= 48 && path.every(validId))) {
    fail('BREAKPOINT_PATHS', '/breakpoints', '断点需要有效的节点实例路径');
  }
  return value as string[][];
}

export function quotaReading(value: unknown): MockQuota {
  const { windows, thresholdPercent = 5 } = (value ?? {}) as { windows?: unknown; thresholdPercent?: unknown };
  if (!Array.isArray(windows) || windows.length < 1 || windows.length > 8 || !between(thresholdPercent, 0, 99)) {
    fail('MOCK_QUOTA_INVALID', '/quota', '额度模拟需要窗口读数和 0 至 99 的百分比阈值');
  }
  const ids = new Set<string>();
  const decoded = windows.map((item: Partial<QuotaWindow>) => {
    const { id, capacity, remaining, resetAt } = item ?? {};
    if (!validId(id) || ids.has(id) || !between(capacity, 1, 1_000_000) ||
      (remaining !== null && !between(remaining, 0, capacity)) ||
      (resetAt !== undefined && (typeof resetAt !== 'string' || !Number.isFinite(Date.parse(resetAt))))) {
      fail('MOCK_QUOTA_INVALID', '/quota/windows', '额度窗口 ID、容量、剩余量或重置时间无效');
    }
    ids.add(id);
    return { id, capacity, remaining, resetAt };
  });
  return { windows: decoded, thresholdPercent, observedAt: new Date().toISOString() };
}

export function parseSchedule(value: unknown): ScheduleSettings {
  if (value === undefined) return defaultSchedule();
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('SCHEDULE_INVALID', '/schedule', '运行设置需为对象');
  const { concurrency = 2, breakpoints = [], quota } = value as Partial<ScheduleSettings>;
  if (!between(concurrency, 1, 4)) fail('CONCURRENCY_INVALID', '/schedule/concurrency', '运行并发上限为 1 至 4');
  return { concurrency, breakpoints: paths(breakpoints), quota: quota === undefined ? undefined : quotaReading(quota), bypassCache: [] };
}
