import type { DataRef, Ref, ToolManifest } from './model.ts';

export type DataRole = 'source' | 'reference' | 'result';
export type DataShape = 'file' | 'group' | 'directory';
export type DataAsset = { id: string; name: string; role: DataRole; shape: DataShape };
export type FileEvidence = { path: string; bytes: number; mtimeMs: number; sha256: string };
export type DataRevision = {
  asset: DataAsset; ref: DataRef; manifest: FileEvidence[]; createdAt: string;
  pinned: boolean; stale: boolean;
};
export type DataDetail = DataRevision & { path: string; observation: 'unchanged' | 'changed' | 'unavailable' };
export type DataRoot = { id: string; path: string };
export type ToolEntry = {
  manifest: ToolManifest; enabled: boolean; verification: string; lock: 'read-only/serial'; available: boolean;
};
export type ToolSearchHit = {
  ref: Ref; name: string; type: ToolManifest['entry']['type']; tags: string[]; snippet: string;
  enabled: boolean; available: boolean;
};
export type ProgramRecord = {
  attemptId: string; tool: Ref; state: 'running' | 'executed' | 'hit' | 'failed';
  signature?: string; reusedAttemptId?: string; inputs: DataRef[]; outputs?: DataRef[];
  log?: string; bytesRead?: number; bytesWritten?: number; snapshotBytes?: number;
};
export const toolOperation = (id: string) => 'tool.' + id;
