
import { Ajv } from 'ajv';
import type {
  Activation, Attempt, Capability, ComponentDefinition, ComponentRevision, DataRef, Edge,
  ErrorResponse, ExposedParamBinding, Graph, IdentityTemplate, Layout, NodeInstance, Port, RunEvent, ToolManifest, Usage, WorkflowRevision,
} from './model.ts';

type Schema = Record<string, unknown>;
const positive = { type: 'integer', minimum: 1 };
const natural = { type: 'integer', minimum: 0 };
const version = { const: 1 };
const bool = { type: 'boolean' };
const num = { type: 'number' };
const string = { type: 'string', minLength: 1, maxLength: 300 };
const description = { type: 'string', minLength: 1, maxLength: 4000 };
const id = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' };
const vocabulary = (...values: string[]) => ({ type: 'string', enum: values });
const array = (items: Schema, maxItems = 128, minItems = 0) => ({ type: 'array', items, minItems, maxItems });
const dict = (additionalProperties: Schema) => ({
  type: 'object', propertyNames: { type: 'string', pattern: '^(?!(?:__proto__|constructor|prototype)$).{1,128}$' },
  maxProperties: 128, additionalProperties,
});
const object = (properties: Record<string, Schema>, optional: string[] = []) => ({
  type: 'object', properties, required: Object.keys(properties).filter((key) => !optional.includes(key)),
  additionalProperties: false,
});
const literal = (value: string) => ({ const: value });
const ref = object({ id, revisionId: id });
const endpoint = object({ nodeId: id, portId: id });
const source = vocabulary('deterministic', 'simulated', 'provider', 'system');
const kind = vocabulary('data', 'program', 'agent', 'control', 'config');
const issue = object({ code: id, path: { type: 'string' }, message: description });
const states = vocabulary('CREATED', 'RUNNING', 'COMPLETED', 'FAILED', 'NEEDS_RECONCILIATION',
  'PAUSE_REQUESTED', 'PAUSED_MANUAL', 'PAUSED_QUOTA', 'WAITING_HUMAN', 'WAITING_BREAKPOINT');
const nodeStates = vocabulary('WAITING', 'READY', 'RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED', 'UNKNOWN',
  'PAUSED', 'WAITING_HUMAN', 'WAITING_BREAKPOINT', 'WAITING_QUOTA');
const primitive = object({ type: literal('primitive'), operation: id, revisionId: id });
const valueSchema = { $ref: 'urn:workbench:value-schema:v1' };
const values = dict({});
const dataRef = object({
  schemaVersion: version, objectId: id, revisionId: id, kind: literal('artifact'), schemaId: string,
  locator: object({
    type: vocabulary('external', 'managed'), rootId: id,
    relativePath: { type: 'string', minLength: 1, maxLength: 1024, pattern: '^(?![\\\\/])(?!.*[:\u0000-\u001f])(?!(?:.*[\\\\/])?\\.{1,2}(?:[\\\\/]|$)).+$' },
    selector: values,
  }, ['selector']),
  fingerprint: object({ algorithm: vocabulary('sha256', 'sha256-manifest'), value: { type: 'string', pattern: '^[a-f0-9]{64}$' } }),
  versionStatus: vocabulary('unverified_external', 'verified_external', 'immutable_managed'),
  access: vocabulary('read_only', 'staged_write'), origin: object({ runId: id, attemptId: id }),
  bytes: natural, mediaType: string,
}, ['fingerprint', 'origin', 'bytes', 'mediaType']);
const port = object({
  id, label: string, category: vocabulary('scalar', 'record', 'list', 'artifact', 'control', 'configuration'),
  schema: valueSchema, semanticId: id, required: bool, default: {}, merge: vocabulary('single', 'list'), configFieldId: id,
}, ['semanticId', 'required', 'default', 'merge', 'configFieldId']);
const contract = {
  semantic: object({ id, description }), inputs: array(port, 32), outputs: array(port, 32),
  configFields: array(object({ id, schema: valueSchema, default: {}, required: bool, compileTime: bool }, ['default', 'required', 'compileTime']), 32),
  permissionsCeiling: array(id, 32),
};
const node = object({
  id, label: string, kind,
  implementation: { oneOf: [primitive, object({ type: literal('component'), ref })] },
  config: values, identityTemplate: ref, disabled: bool, container: object({ body: ref }), inputDefaults: values,
  priority: { type: 'integer', minimum: -100, maximum: 100 },
}, ['identityTemplate', 'disabled', 'container', 'inputDefaults', 'priority']);
const edge = object({
  id, source: endpoint, target: endpoint, kind: vocabulary('data', 'control', 'configuration'),
  transfer: { oneOf: [
    object({ mode: literal('value') }),
    object({ mode: literal('reference'), version: vocabulary('pinned', 'approved-at-start') }),
    object({ mode: literal('select'), fields: dict(string) }),
    object({ mode: literal('delta'), baseline: ref }),
  ] },
});
const graph = { nodes: array(node, 80, 1), edges: array(edge, 256) };
const binding = object({ fieldId: id, targets: array(object({ nodeId: id, fieldId: id }), 32, 1) });
const usage = object({
  source, modelCalls: { anyOf: [natural, { type: 'null' }] },
  inputTokens: { anyOf: [natural, { type: 'null' }] }, cachedInputTokens: { anyOf: [natural, { type: 'null' }] },
  outputTokens: { anyOf: [natural, { type: 'null' }] }, reasoningTokens: { anyOf: [natural, { type: 'null' }] },
  reasoningIncludedInOutput: { type: ['boolean', 'null'] },
});
const eventBase = {
  schemaVersion: version, seq: positive, runId: id, at: string, source, activationId: id, attemptId: id, instancePath: array(id, 48),
};
const event = (type: string, payload: Schema) => object({ ...eventBase, type: literal(type), payload }, ['activationId', 'attemptId', 'instancePath']);

export const schemas = {
  workflow: object({ schemaVersion: version, projectId: id, workflowId: id, revisionId: id, name: string, ...graph }),
  graph: object(graph),
  nodeInstance: node,
  port,
  edge,
  exposedParamBinding: binding,
  layout: object({ positions: dict(object({ x: num, y: num })), groups: array(object({ id, label: string, nodeIds: array(id, 80, 1) }), 32),
    notes: dict({ type: 'string', maxLength: 240 }) }, ['groups', 'notes']),
  componentDefinition: object({ schemaVersion: version, componentId: id, name: string, kind }),
  componentRevision: object({
    schemaVersion: version, componentId: id, revisionId: id, ...contract,
    validationStatus: vocabulary('draft', 'published', 'deprecated'),
    dependencies: array(ref, 64),
    implementation: { oneOf: [primitive, object({ type: literal('subgraph'), graph: object(graph) }), object({ type: literal('reference'), ref })] },
    boundaryInputs: array(object({ portId: id, target: endpoint }), 128),
    boundaryOutputs: array(object({ portId: id, source: endpoint }), 32),
    exposedParamBindings: array(binding, 32),
    runtimePolicy: object({ maxDurationMs: positive }, ['maxDurationMs']),
    summaryRule: description, evaluationRule: description,
  }, ['summaryRule', 'evaluationRule']),
  identityTemplate: object({
    schemaVersion: version, templateId: id, revisionId: id, name: string, contract: object(contract),
    defaults: values, permissions: array(id, 32), skillRefs: array(ref, 32), toolRefs: array(ref, 32),
    sessionPolicy: vocabulary('fresh', 'resume-within-task'), memoryScopes: array(id, 32),
  }),
  dataRef: {
    allOf: [dataRef, {
      type: 'object',
      if: { properties: { versionStatus: { enum: ['verified_external', 'immutable_managed'] } }, required: ['versionStatus'] },
      then: { required: ['fingerprint'], properties: { fingerprint: {} } },
    }],
  },
  toolManifest: object({
    schemaVersion: version, toolId: id, revisionId: id, name: string, description,
    tags: array(id), applicability: array(description), exclusions: array(description), contract: object(contract),
    entry: object({ type: vocabulary('cli', 'python'), executableId: id, args: array({ type: 'string', maxLength: 4096 }) }),
    provenance: object({ source: description, codeFingerprint: string, environmentFingerprint: string }),
    validationStatus: vocabulary('draft', 'tested', 'approved', 'deprecated'), validations: array(ref),
    runtime: object({ maxDurationMs: positive, idempotent: bool, cacheable: bool, checkpoint: bool }),
  }),
  activation: object({
    schemaVersion: version, id, runId: id, nodeId: id, instancePath: array(id, 48, 1), parentInstancePath: array(id, 47),
    parentActivationId: id, iteration: natural, componentRevision: ref, state: nodeStates,
  }, ['parentActivationId', 'componentRevision']),
  attempt: object({
    schemaVersion: version, id, activationId: id, number: positive, source,
    state: vocabulary('RUNNING', 'COMPLETED', 'FAILED', 'UNKNOWN', 'INTERRUPTED'), parentAttemptId: id,
    inputs: values, config: values, outputs: values, usage, startedAt: string, endedAt: string, error: issue,
    phase: vocabulary('prepared', 'submitted', 'orchestrating'), executor: primitive, requestId: id,
  }, ['parentAttemptId', 'outputs', 'usage', 'endedAt', 'error', 'phase', 'executor', 'requestId']),
  usage,
  capability: object({ id, availability: vocabulary('available', 'simulated', 'unavailable'), detail: description }),
  runEvent: { oneOf: [
    event('run.state', object({ state: states, result: dict(values), error: issue }, ['result', 'error'])),
    event('activation.state', object({ nodeId: id, state: nodeStates, outputs: values, usage, error: issue,
      elapsedMs: natural, inputs: values, config: values }, ['outputs', 'usage', 'error', 'elapsedMs', 'inputs', 'config'])),
    event('edge.state', object({ edgeId: id, state: vocabulary('WAITING', 'AVAILABLE', 'TRANSFERRING', 'DELIVERED', 'SKIPPED', 'BLOCKED') })),
    event('executor.progress', object({ message: description, completed: natural, total: positive }, ['completed', 'total'])),
  ] },
  error: object({ schemaVersion: version, error: object({ ...issue.properties, issues: array(issue) }, ['issues']) }),
};

const ajv = new Ajv({ strict: true, ownProperties: true, allErrors: false });
ajv.addSchema({
  $id: 'urn:workbench:value-schema:v1',
  ...object({
    type: vocabulary('null', 'boolean', 'number', 'integer', 'string', 'array', 'object'),
    enum: array({ anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] }, 64, 1),
    minimum: num, maximum: num, minLength: natural, maxLength: natural, minItems: natural, maxItems: natural,
    items: valueSchema, properties: dict(valueSchema), required: array(string), additionalProperties: bool,
  }, ['type', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'items', 'properties', 'required', 'additionalProperties']),
});
export const validators = {
  workflow: ajv.compile<WorkflowRevision>(schemas.workflow), graph: ajv.compile<Graph>(schemas.graph),
  nodeInstance: ajv.compile<NodeInstance>(schemas.nodeInstance),
  port: ajv.compile<Port>(schemas.port), edge: ajv.compile<Edge>(schemas.edge), layout: ajv.compile<Layout>(schemas.layout),
  exposedParamBinding: ajv.compile<ExposedParamBinding>(schemas.exposedParamBinding),
  componentDefinition: ajv.compile<ComponentDefinition>(schemas.componentDefinition),
  componentRevision: ajv.compile<ComponentRevision>(schemas.componentRevision),
  identityTemplate: ajv.compile<IdentityTemplate>(schemas.identityTemplate),
  dataRef: ajv.compile<DataRef>(schemas.dataRef),
  toolManifest: ajv.compile<ToolManifest>(schemas.toolManifest), activation: ajv.compile<Activation>(schemas.activation),
  attempt: ajv.compile<Attempt>(schemas.attempt), usage: ajv.compile<Usage>(schemas.usage),
  capability: ajv.compile<Capability>(schemas.capability), runEvent: ajv.compile<RunEvent>(schemas.runEvent),
  error: ajv.compile<ErrorResponse>(schemas.error),
};

const valueAjv = new Ajv({
  strict: true, strictRequired: false, ownProperties: true, addUsedSchema: false,
});
export const compileValue = (schema: Schema) => valueAjv.compile(schema);
