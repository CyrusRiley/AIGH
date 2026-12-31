
import type { ActivationWait, ScheduleSettings } from './schedule.ts';

export const VERSION = 1;
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Values = Record<string, Json>;
export type ValueSchema = {
  type?: 'null' | 'boolean' | 'number' | 'integer' | 'string' | 'array' | 'object';
  enum?: Array<string | number | boolean | null>;
  minimum?: number; maximum?: number;
  minLength?: number; maxLength?: number;
  minItems?: number; maxItems?: number;
  items?: ValueSchema;
  properties?: Record<string, ValueSchema>;
  required?: string[];
  additionalProperties?: boolean;
};
export type Ref = { id: string; revisionId: string };
export type Category = 'scalar' | 'record' | 'list' | 'artifact' | 'control' | 'configuration';
export type Port = {
  id: string; label: string; category: Category; schema: ValueSchema; semanticId?: string;
  required?: boolean; default?: Json; merge?: 'single' | 'list'; configFieldId?: string;
};
export type ConfigField = { id: string; schema: ValueSchema; default?: Json; required?: boolean; compileTime?: boolean };
export type Contract = {
  semantic: { id: string; description: string };
  inputs: Port[]; outputs: Port[]; configFields: ConfigField[];
  permissionsCeiling: string[];
};
export type Kind = 'data' | 'program' | 'agent' | 'control' | 'config';
export type Primitive = { type: 'primitive'; operation: string; revisionId: string };
export type Implementation = Primitive | { type: 'component'; ref: Ref };
export type NodeInstance = {
  id: string; label: string; kind: Kind; implementation: Implementation;
  config: Values; identityTemplate?: Ref;
  disabled?: boolean; container?: { body: Ref }; inputDefaults?: Values; priority?: number;
};
export type Endpoint = { nodeId: string; portId: string };
export type Edge = {
  id: string; source: Endpoint; target: Endpoint; kind: 'data' | 'control' | 'configuration';
  transfer: { mode: 'value' } | { mode: 'reference'; version: 'pinned' | 'approved-at-start' }
    | { mode: 'select'; fields: Record<string, string> }
    | { mode: 'delta'; baseline: Ref };
};
export type Graph = { nodes: NodeInstance[]; edges: Edge[] };
export type WorkflowRevision = Graph & {
  schemaVersion: 1; projectId: string; workflowId: string; revisionId: string; name: string;
};
export type Layout = {
  positions: Record<string, { x: number; y: number }>;
  groups?: Array<{ id: string; label: string; nodeIds: string[] }>;
  notes?: Record<string, string>;
};
export type ComponentDefinition = { schemaVersion: 1; componentId: string; name: string; kind: Kind };
export type ExposedParamBinding = {
  fieldId: string; targets: Array<{ nodeId: string; fieldId: string }>;
};
export type ComponentRevision = Contract & {
  schemaVersion: 1; componentId: string; revisionId: string;
  validationStatus: 'draft' | 'published' | 'deprecated';
  dependencies: Ref[];
  implementation: Primitive | { type: 'subgraph'; graph: Graph }
    | { type: 'reference'; ref: Ref };
  boundaryInputs: Array<{ portId: string; target: Endpoint }>;
  boundaryOutputs: Array<{ portId: string; source: Endpoint }>;
  exposedParamBindings: ExposedParamBinding[];
  runtimePolicy: { maxDurationMs?: number };
  summaryRule?: string; evaluationRule?: string;
};
export type IdentityTemplate = {
  schemaVersion: 1; templateId: string; revisionId: string; name: string;
  contract: Contract; defaults: Values; permissions: string[];
  skillRefs: Ref[]; toolRefs: Ref[]; sessionPolicy: 'fresh' | 'resume-within-task';
  memoryScopes: string[];
};
export type ComponentEntry = { definition: ComponentDefinition; revision: ComponentRevision; layout: Layout };
export type Library = { components: ComponentEntry[]; identities: IdentityTemplate[] };
export type DataRef = {
  schemaVersion: 1; objectId: string; revisionId: string; kind: 'artifact'; schemaId: string;
  locator: { type: 'external' | 'managed'; rootId: string; relativePath: string; selector?: Values };
  fingerprint?: { algorithm: 'sha256' | 'sha256-manifest'; value: string };
  versionStatus: 'unverified_external' | 'verified_external' | 'immutable_managed';
  access: 'read_only' | 'staged_write';
  origin?: { runId: string; attemptId: string };
  bytes?: number; mediaType?: string;
};
export type ToolManifest = {
  schemaVersion: 1; toolId: string; revisionId: string; name: string; description: string;
  tags: string[]; applicability: string[]; exclusions: string[]; contract: Contract;
  entry: { type: 'cli' | 'python'; executableId: string; args: string[] };
  provenance: { source: string; codeFingerprint: string; environmentFingerprint: string };
  validationStatus: 'draft' | 'tested' | 'approved' | 'deprecated'; validations: Ref[];
  runtime: { maxDurationMs: number; idempotent: boolean; cacheable: boolean; checkpoint: boolean };
};
export type Source = 'deterministic' | 'simulated' | 'provider' | 'system';
export type Usage = {
  source: Source; modelCalls: number | null; inputTokens: number | null; cachedInputTokens: number | null;
  outputTokens: number | null; reasoningTokens: number | null; reasoningIncludedInOutput: boolean | null;
};
export type Capability = { id: string; availability: 'available' | 'simulated' | 'unavailable'; detail: string };
export type Issue = { code: string; path: string; message: string };
export type ErrorResponse = { schemaVersion: 1; error: Issue & { issues?: Issue[] } };
export type RunState = 'CREATED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'NEEDS_RECONCILIATION'
  | 'PAUSE_REQUESTED' | 'PAUSED_MANUAL' | 'PAUSED_QUOTA' | 'WAITING_HUMAN' | 'WAITING_BREAKPOINT';
export type ActivationState = 'WAITING' | 'READY' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SKIPPED' | 'UNKNOWN'
  | 'PAUSED' | 'WAITING_HUMAN' | 'WAITING_BREAKPOINT' | 'WAITING_QUOTA';
export type EdgeState = 'WAITING' | 'AVAILABLE' | 'TRANSFERRING' | 'DELIVERED' | 'SKIPPED' | 'BLOCKED';
export const edgeStateLabel: Record<EdgeState, string> = {
  WAITING: '未抵达', AVAILABLE: '输出可用', TRANSFERRING: '传输中', DELIVERED: '已抵达', SKIPPED: '未传输', BLOCKED: '已阻塞',
};
export type Activation = {
  schemaVersion: 1; id: string; runId: string; nodeId: string; instancePath: string[];
  parentInstancePath: string[]; parentActivationId?: string; iteration: number;
  componentRevision?: Ref; state: ActivationState;
};
export type Attempt = {
  schemaVersion: 1; id: string; activationId: string; number: number; source: Source;
  state: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'UNKNOWN' | 'INTERRUPTED';
  parentAttemptId?: string; inputs: Values; config: Values; outputs?: Values; usage?: Usage;
  startedAt: string; endedAt?: string; error?: Issue;
  phase?: 'prepared' | 'submitted' | 'orchestrating'; executor?: Primitive; requestId?: string;
};
export type RunSummary = {
  id: string; projectId: string; workflowId: string; revisionId: string; name: string;
  state: RunState; createdAt: string; modelCalls: number;
};
export type RunDetail = RunSummary & {
  workflow: WorkflowRevision; layout: Layout; activations: Activation[]; attempts: Attempt[];
  result?: Record<string, Values>;
  schedule?: ScheduleSettings; waits?: ActivationWait[]; resources?: Array<{ key: string; attemptId: string }>;
};
type EventBase = {
  schemaVersion: 1; seq: number; runId: string; at: string; source: Source;
  activationId?: string; attemptId?: string; instancePath?: string[];
};
export type EventData =
  | { type: 'run.state'; payload: { state: RunState; result?: Record<string, Values>; error?: Issue } }
  | { type: 'activation.state'; payload: { nodeId: string; state: ActivationState; outputs?: Values; usage?: Usage; error?: Issue; elapsedMs?: number; inputs?: Values; config?: Values } }
  | { type: 'edge.state'; payload: { edgeId: string; state: EdgeState } }
  | { type: 'executor.progress'; payload: { message: string; completed?: number; total?: number } };
export type RunEvent = EventBase & EventData;
export type EventDraft = Omit<EventBase, 'seq' | 'schemaVersion'> & EventData;
export type NodeSpec = Contract & { kind: Kind; implementation: Primitive; name: string; source: Source };
export type Bootstrap = { schemaVersion: 1; template: WorkflowRevision; layout: Layout; nodes: NodeSpec[]; capabilities: Capability[]; library: Library };
export const terminalRun = (state: RunState) =>
  state === 'COMPLETED' || state === 'FAILED' || state === 'NEEDS_RECONCILIATION';
