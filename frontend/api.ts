import type { ErrorResponse } from '../contracts/model.ts';

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch('/api/' + path, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    const { error } = await response.json() as ErrorResponse;
    throw new Error([error.message, error.path, error.issues?.[0]?.message].filter(Boolean).join(' · '));
  }
  return response.json() as Promise<T>;
}
