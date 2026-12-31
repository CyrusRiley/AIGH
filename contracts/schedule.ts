import type { Values } from './model.ts';

export type QuotaWindow = {
  id: string; capacity: number; remaining: number | null; resetAt?: string;
};
export type MockQuota = {
  windows: QuotaWindow[]; thresholdPercent: number; observedAt: string;
  retryAfter?: string;
};
export type ScheduleSettings = {
  concurrency: number; breakpoints: string[][]; bypassCache: string[]; quota?: MockQuota;
};
export type ActivationWait = {
  activationId: string; instancePath: string[]; kind: 'approval' | 'breakpoint';
  decision?: 'approve' | 'reject' | 'continue'; response?: Values; createdAt: string;
};
export const defaultSchedule = (): ScheduleSettings => ({ concurrency: 2, breakpoints: [], bypassCache: [] });

export function quotaReady(quota?: MockQuota) {
  return !quota || quota.windows.every(({ capacity, remaining }) =>
    remaining !== null && remaining > 0 && remaining * 100 > capacity * quota.thresholdPercent);
}
