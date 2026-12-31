import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync,
  unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { DataDetail, DataRevision, ProgramRecord, ToolEntry, ToolSearchHit } from '../contracts/local.ts';
import { toolOperation } from '../contracts/local.ts';
import type { DataRef, Edge, Json, NodeInstance, RunDetail, RunEvent, WorkflowRevision } from '../contracts/model.ts';
import { validators } from '../contracts/schemas.ts';
import { createApp } from '../backend/server.ts';
import type { TrustedTool } from '../backend/local/tools.ts';
import { root } from '../backend/settings.ts';
import { starter } from '../node_templates/starter.ts';

const scratch = join(root, '.local');
const source = (id: string, ref: DataRef): NodeInstance => ({ id, label: id, kind: 'data',
  implementation: { type: 'primitive', operation: 'artifact-ref', revisionId: 'v1' },
  config: { reference: JSON.parse(JSON.stringify(ref)) as Json } });
const program = (id: string, tool: ToolEntry, multiplier = 1, column = 'amount'): NodeInstance => ({
  id, label: id, kind: 'program',
  implementation: { type: 'primitive', operation: toolOperation(tool.manifest.toolId), revisionId: tool.manifest.revisionId },
  config: { column, multiplier },
});
const sink = (id: string, operation = 'artifact-output'): NodeInstance => ({
  id, label: id, kind: 'data', implementation: { type: 'primitive', operation, revisionId: 'v1' }, config: {},
});
const link = (from: string, to: string, transfer: Edge['transfer'] = { mode: 'reference', version: 'pinned' },
  out = 'ref', input = 'ref'): Edge => ({
  id: from + '-' + to, source: { nodeId: from, portId: out }, target: { nodeId: to, portId: input }, kind: 'data', transfer,
});
const withGraph = (nodes: NodeInstance[], edges: Edge[]): WorkflowRevision => ({ ...starter, name: '阶段三合成验收', nodes, edges });
const ref = (value: Json | undefined) => value as unknown as DataRef;
const release = { toolId: 'csv-integer-sum', release: 'strict' };

async function openSession(database: string, dataRoots: Record<string, string>, python?: string, localTools?: TrustedTool[]) {
  const { app } = await createApp({ database, dataRoots, python, localTools, quiet: true });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const home = await fetch(url);
  const cookie = home.headers.getSetCookie()[0].split(';')[0];
  await home.text();
  async function api<T>(path: string, body?: unknown, status = body === undefined ? 200 : 201) {
    const response = await fetch(url + '/api/' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, path + ': ' + JSON.stringify(result));
    return result as T;
  }
  async function run(workflow: WorkflowRevision, state: RunDetail['state'] = 'COMPLETED') {
    const made = await api<RunDetail>('runs', { workflow }, 202);
    const stream = await fetch(url + '/api/runs/' + made.id + '/events', { headers: { cookie }, signal: AbortSignal.timeout(35_000) });
    assert.equal(stream.status, 200);
    const events = (await stream.text()).split('\n').filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as RunEvent);
    assert.ok(events.every((event) => validators.runEvent(event)));
    const saved = await api<RunDetail>('runs/' + made.id);
    assert.equal(saved.state, state, JSON.stringify(saved.attempts.find((item) => item.error)?.error));
    assert.equal(saved.modelCalls, 0);
    return saved;
  }
  const activity = (run: RunDetail, nodeId: string) => {
    const activation = run.activations.find((entry) => entry.nodeId === nodeId);
    return run.attempts.find((item) => item.activationId === activation?.id)!;
  };
  const evidence = (run: RunDetail, nodeId: string) => api<ProgramRecord>('programs/' + activity(run, nodeId).id);
  return { app, api, run, activity, evidence };
}

test('real CSV process publishes references and reuses only matching inputs, parameters, and fixed tools', async () => {
  mkdirSync(scratch, { recursive: true });
  const folder = mkdtempSync(join(scratch, 'phase3-'));
  const database = join(folder, 'local.sqlite');
  const original = join(folder, 'inputs');
  mkdirSync(original);
  const firstFile = join(original, '数据.csv');
  const secondFile = join(original, 'independent.csv');
  const baselineBytes = 'item,amount\nx,4\ny,7\nz,-2\n';
  writeFileSync(firstFile, baselineBytes);
  writeFileSync(secondFile, 'amount\n18\n');
  const roots = { source: original };
  let session = await openSession(database, roots);
  try {
    const { api, run, evidence, activity } = session;
    const tool = await api<ToolEntry>('tools', release);
    const otherTool = await api<ToolEntry>('tools', { ...release, release: 'trim-headers' });
    assert.notEqual(tool.manifest.revisionId, otherTool.manifest.revisionId);
    const matches = await api<ToolSearchHit[]>('tools?q=整数求和&type=python&tag=aggregation');
    assert.equal(matches.length, 2);
    assert.equal((await api<ToolSearchHit[]>('tools?q=' + tool.manifest.revisionId)).length, 1);
    assert.equal((await api<ToolSearchHit[]>('tools?q=不存在的工具')).length, 0);
    const first = await api<DataRevision>('data', { rootId: 'source', path: '数据.csv', selector: { table: 'csv' } });
    const second = await api<DataRevision>('data', { rootId: 'source', path: 'independent.csv' });
    const graph = (revision = first.ref, selected = tool, multiplier = 1) => withGraph([
      source('input-a', revision), program('a', selected, multiplier), sink('output'),
      program('downstream', tool, 2, 'total'), source('input-b', second.ref), program('b', tool),
    ], [link('input-a', 'a'), link('a', 'output'), link('a', 'downstream'), link('input-b', 'b')]);

    const initial = await run(graph());
    const firstRecord = await evidence(initial, 'a');
    const downstreamRecord = await evidence(initial, 'downstream');
    const bRecord = await evidence(initial, 'b');
    assert.equal(firstRecord.state, 'executed');
    assert.equal(downstreamRecord.state, 'executed');
    assert.equal(firstRecord.bytesRead, Buffer.byteLength(baselineBytes) * 3);
    assert.deepEqual(activity(initial, 'a').outputs?.summary, { rows: 3, total: 9 });
    assert.deepEqual(activity(initial, 'downstream').outputs?.summary, { rows: 1, total: 18 });
    assert.deepEqual(activity(initial, 'output').outputs?.ref, firstRecord.outputs?.[0]);
    assert.equal((await api<{ text: string }>('programs/' + firstRecord.attemptId + '/log')).text.trim(), '{"rows": 3, "total": 9}');
    const firstOutput = firstRecord.outputs![0];
    const detail = await api<DataDetail>('data/' + firstOutput.revisionId);
    assert.equal(detail.observation, 'unchanged');
    assert.equal(readFileSync(detail.path, 'utf8'), 'rows,total\n3,9\n');
    await api('data/' + firstOutput.revisionId + '/pin', { pinned: true }, 200);

    const repeated = await run(graph());
    const reused = await evidence(repeated, 'a');
    assert.equal(reused.state, 'hit');
    assert.equal(reused.reusedAttemptId, firstRecord.attemptId);
    assert.deepEqual(reused.outputs, firstRecord.outputs);
    assert.equal(reused.bytesWritten, 0);
    assert.equal(reused.bytesRead, Buffer.byteLength(baselineBytes));
    assert.equal((await evidence(repeated, 'downstream')).state, 'hit');
    const changedArgs = await run(graph(first.ref, tool, 3));
    assert.deepEqual(activity(changedArgs, 'a').outputs?.summary, { rows: 3, total: 27 });
    assert.equal((await evidence(changedArgs, 'a')).state, 'executed');
    assert.equal((await evidence(changedArgs, 'b')).state, 'hit');
    const changedTool = await run(graph(first.ref, otherTool));
    assert.equal((await evidence(changedTool, 'a')).state, 'executed');
    assert.notEqual((await evidence(changedTool, 'a')).signature, firstRecord.signature);
    assert.equal((await evidence(changedTool, 'b')).state, 'hit');
    assert.equal(readFileSync(firstFile, 'utf8'), baselineBytes);
    assert.deepEqual(readdirSync(original).sort(), ['independent.csv', '数据.csv']);

    const affected = await api<DataRevision[]>('data/' + first.ref.revisionId + '/impact');
    assert.ok(affected.some((entry) => entry.ref.revisionId === downstreamRecord.outputs?.[0].revisionId));
    assert.ok(!affected.some((entry) => entry.ref.revisionId === bRecord.outputs?.[0].revisionId));
    const originalTimes = statSync(firstFile);
    writeFileSync(firstFile, baselineBytes.replace('y,7', 'y,8'));
    utimesSync(firstFile, originalTimes.atime, originalTimes.mtime);
    const staleRun = await run(graph(), 'FAILED');
    assert.equal(activity(staleRun, 'a').error?.code, 'DATA_CHANGED');
    const pinned = await api<DataDetail>('data/' + firstOutput.revisionId);
    assert.ok(pinned.stale && pinned.pinned && existsSync(pinned.path));
    assert.equal(readFileSync(pinned.path, 'utf8'), 'rows,total\n3,9\n');
    const gc = await api<Array<{ attemptId: string }>>('cache/preview');
    assert.ok(gc.some((entry) => entry.attemptId === downstreamRecord.attemptId));
    assert.ok(!gc.some((entry) => entry.attemptId === firstRecord.attemptId));
    const revised = await api<DataRevision>('data', { rootId: 'source', path: '数据.csv', objectId: first.asset.id, selector: { table: 'csv' } });
    assert.notEqual(revised.ref.revisionId, first.ref.revisionId);
    const afterChange = await run(graph(revised.ref));
    assert.deepEqual(activity(afterChange, 'a').outputs?.summary, { rows: 3, total: 10 });
    assert.equal((await evidence(afterChange, 'downstream')).state, 'executed');
    assert.deepEqual(activity(afterChange, 'downstream').outputs?.summary, { rows: 1, total: 20 });
    assert.equal((await evidence(afterChange, 'b')).state, 'hit');
    const initialB = bRecord.outputs![0];
    const missing = await api<DataDetail>('data/' + initialB.revisionId);
    assert.equal(dirname(dirname(dirname(missing.path))), database + '.artifacts');
    unlinkSync(missing.path);
    const afterMissing = await run(graph(revised.ref));
    assert.equal((await evidence(afterMissing, 'b')).state, 'executed');
    assert.equal((await evidence(afterMissing, 'a')).state, 'hit');
    assert.equal(readFileSync(firstFile, 'utf8'), baselineBytes.replace('y,7', 'y,8'));

    const delta = await run(withGraph([source('revision', revised.ref), sink('preview', 'output')], [
      link('revision', 'preview', { mode: 'delta', baseline: { id: first.asset.id, revisionId: first.ref.revisionId } }, 'ref', 'value'),
    ]));
    assert.deepEqual((activity(delta, 'preview').inputs.value as { changed: string[] }).changed, ['数据.csv']);
    const select = await run(withGraph([source('input', revised.ref), program('sum', tool), sink('preview', 'output')], [
      link('input', 'sum'), link('sum', 'preview', { mode: 'select', fields: { count: '/rows' } }, 'summary', 'value'),
    ]));
    assert.deepEqual(activity(select, 'preview').inputs.value, { count: 3 });

    await session.app.close();
    session = await openSession(database, roots);
    const persisted = await session.run(graph(revised.ref));
    assert.equal((await session.evidence(persisted, 'a')).state, 'hit');
    assert.equal((await session.api<RunDetail>('runs/' + initial.id)).state, 'COMPLETED');
    const stored = await session.api<DataDetail>('data/' + firstOutput.revisionId);
    assert.ok(stored.stale && stored.pinned);
  } finally {
    await session.app.close();
    if (dirname(realpathSync(folder)) !== realpathSync(scratch)) throw new Error('测试目录越界');
    rmSync(folder, { recursive: true, force: true });
  }
});

test('local catalog preserves grouped originals and rejects unsafe paths, unavailable tools and bad program inputs', async () => {
  const folder = mkdtempSync(join(scratch, 'phase3-errors-'));
  const dataPath = join(folder, 'data');
  const otherPath = join(folder, 'outside-root');
  mkdirSync(dataPath); mkdirSync(otherPath);
  const directory = join(dataPath, 'group');
  mkdirSync(directory);
  writeFileSync(join(directory, 'part.csv'), 'amount\nnot an integer\n');
  writeFileSync(join(directory, 'sidecar.txt'), 'n'.repeat(2 * 1024 * 1024));
  writeFileSync(join(otherPath, 'denied.csv'), 'amount\n1\n');
  symlinkSync(otherPath, join(dataPath, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const database = join(folder, 'db.sqlite');
  const roots = { allowed: dataPath };
  let session = await openSession(database, roots);
  try {
    const { api, run, activity } = session;
    const rejects = async (body: unknown, code: string) => {
      const result = await api<{ error: { code: string } }>('data', body, 422);
      assert.equal(result.error.code, code);
    };
    await rejects({ rootId: 'allowed', path: '../outside-root/denied.csv' }, 'PATH_OUTSIDE_ROOT');
    await rejects({ rootId: 'allowed', path: 'linked/denied.csv' }, 'PATH_OUTSIDE_ROOT');
    await rejects({ rootId: 'missing', path: 'group/part.csv' }, 'DATA_ROOT_UNAVAILABLE');
    const group = await api<DataRevision>('data', { rootId: 'allowed', path: 'group', shape: 'group',
      members: ['sidecar.txt', 'part.csv'], selector: { layer: 'example' } });
    const same = await api<DataRevision>('data', { rootId: 'allowed', path: 'group', objectId: group.asset.id, shape: 'group',
      members: ['part.csv', 'sidecar.txt'], selector: { layer: 'example' } });
    const dir = await api<DataRevision>('data', { rootId: 'allowed', path: 'group', shape: 'directory' });
    assert.equal(group.ref.revisionId, same.ref.revisionId);
    assert.equal(group.ref.fingerprint?.value, dir.ref.fingerprint?.value);
    assert.equal(group.ref.bytes, 2 * 1024 * 1024 + Buffer.byteLength('amount\nnot an integer\n'));
    assert.equal(existsSync(database + '.artifacts'), false);
    const input = await api<DataRevision>('data', { rootId: 'allowed', path: 'group/part.csv' });
    const tool = await api<ToolEntry>('tools', release);
    const base = withGraph([source('input', input.ref), program('sum', tool)], [link('input', 'sum')]);
    const unknown = structuredClone(base);
    unknown.nodes[1].implementation = { type: 'primitive', operation: 'tool.unknown', revisionId: 'v1' };
    assert.equal((await api<{ error: { code: string } }>('runs', { workflow: unknown }, 422)).error.code, 'UNKNOWN_OPERATION');
    const invalid = structuredClone(base);
    invalid.nodes[1].config.multiplier = 0.5;
    assert.equal((await api<{ error: { code: string } }>('runs', { workflow: invalid }, 422)).error.code, 'VALUE_TYPE');
    const failed = await run(base, 'FAILED');
    assert.equal(activity(failed, 'sum').error?.code, 'PROGRAM_FAILED');
    assert.match((await api<{ text: string }>('programs/' + activity(failed, 'sum').id + '/log')).text, /Invalid integer/);
    assert.ok((await api<DataRevision[]>('data')).every((item) => item.asset.role !== 'result'));
    assert.equal(readFileSync(join(directory, 'part.csv'), 'utf8'), 'amount\nnot an integer\n');
    const toolUrl = 'tools/' + tool.manifest.toolId + '/' + tool.manifest.revisionId + '/status';
    await api(toolUrl, { enabled: false }, 200);
    assert.equal(activity(await run(base, 'FAILED'), 'sum').error?.code, 'TOOL_DISABLED');
    await api(toolUrl, { enabled: true }, 200);
    await session.app.close();
    session = await openSession(database, roots, join(folder, 'unavailable-python.exe'));
    assert.equal(session.activity(await session.run(base, 'FAILED'), 'sum').error?.code, 'TOOL_DEPENDENCY');
  } finally {
    await session.app.close();
    if (dirname(realpathSync(folder)) !== realpathSync(scratch)) throw new Error('测试目录越界');
    rmSync(folder, { recursive: true, force: true });
  }
});

test('trusted CLI receives a private snapshot, validates output, and supports cancellation', async () => {
  const folder = mkdtempSync(join(scratch, 'phase3-cli-'));
  const inputPath = join(folder, 'example.txt');
  writeFileSync(inputPath, 'test reference\n');
  const script = [
    'const fs=require("node:fs");',
    'const [path,mode]=process.argv.slice(1);',
    'if (mode==="wait") { fs.writeFileSync("started.flag","yes"); setTimeout(()=>{},15000); } else {',
    'const count=fs.statSync(path).size;',
    'fs.writeFileSync(path,"mutated private copy");',
    'fs.writeFileSync("size.txt",String(count));',
    'console.log(JSON.stringify({bytes:mode==="invalid"?"bad":count})); }',
  ].join(' ');
  const adapter: TrustedTool = {
    id: 'test-byte-count', verification: '本机 CLI 只读原件、输出结构和取消回归',
    async manifest(release) {
      return { schemaVersion: 1, toolId: this.id, revisionId: release === 'short' ? 'short' : 'v1', name: '字节计数', description: '计算暂存副本大小',
        tags: ['cli'], applicability: ['小文件'], exclusions: [], validationStatus: 'tested', validations: [],
        contract: { semantic: { id: this.id, description: '小文件字节数' }, permissionsCeiling: [],
          inputs: [{ id: 'ref', label: '数据', category: 'artifact', schema: { type: 'object' }, required: true }],
          outputs: [
            { id: 'ref', label: '成果', category: 'artifact', schema: { type: 'object' } },
            { id: 'summary', label: '汇总', category: 'record', schema: { type: 'object', required: ['bytes'],
              properties: { bytes: { type: 'integer' } }, additionalProperties: false } },
          ],
          configFields: [{ id: 'mode', schema: { enum: ['ok', 'invalid', 'wait'] }, default: 'ok' }],
        },
        entry: { type: 'cli', executableId: 'test-node', args: ['-e', script] },
        provenance: { source: 'tests/phase3.test.ts', codeFingerprint: createHash('sha256').update(script).digest('hex'),
          environmentFingerprint: process.version },
        runtime: { maxDurationMs: release === 'short' ? 500 : 18_000, idempotent: true, cacheable: false, checkpoint: false },
      };
    },
    async bind() {
      return {
        transport: 'snapshot-path',
        checkInput(input) { assert.equal(input.asset.shape, 'file'); },
        async launch(_stage, config, input) {
          assert.notEqual(input.path, inputPath);
          return { executable: process.execPath, args: ['-e', script, input.path, String(config.mode)] };
        },
        async readResult(stage, stdout) { return { summary: JSON.parse(stdout) as Json, path: join(stage, 'size.txt') }; },
      };
    },
  };
  const session = await openSession(join(folder, 'cli.sqlite'), { data: folder }, undefined, [adapter]);
  try {
    const { api, run, evidence, activity } = session;
    const tool = await api<ToolEntry>('tools', { toolId: adapter.id, release: 'fixed' });
    const data = await api<DataRevision>('data', { rootId: 'data', path: 'example.txt' });
    const flow = (mode: string, selected = tool) =>
      withGraph([source('file', data.ref), { ...program('job', selected), config: { mode } }], [link('file', 'job')]);
    const completed = await run(flow('ok'));
    assert.deepEqual(activity(completed, 'job').outputs?.summary, { bytes: 15 });
    const result = await evidence(completed, 'job');
    assert.equal(result.snapshotBytes, 15);
    assert.equal(readFileSync(inputPath, 'utf8'), 'test reference\n');
    const invalid = await run(flow('invalid'), 'FAILED');
    assert.equal(activity(invalid, 'job').error?.code, 'VALUE_TYPE');
    assert.equal((await api<DataRevision[]>('data')).filter((item) => item.asset.role === 'result').length, 1);
    const waiting = await api<RunDetail>('runs', { workflow: flow('wait') }, 202);
    const stages = join(folder, 'cli.sqlite.artifacts', 'stage');
    let requested = false;
    for (let check = 0; check < 50 && !requested; check++) {
      const current = await api<RunDetail>('runs/' + waiting.id);
      const attempt = activity(current, 'job');
      const started = readdirSync(stages).some((entry) => existsSync(join(stages, entry, 'started.flag')));
      if (attempt && started) requested = (await api<{ requested: boolean }>('programs/' + attempt.id + '/cancel', {}, 200)).requested;
      if (!requested) await new Promise((done) => setTimeout(done, 20));
    }
    assert.equal(requested, true);
    let final = await api<RunDetail>('runs/' + waiting.id);
    for (let check = 0; check < 50 && final.state === 'RUNNING'; check++) {
      await new Promise((done) => setTimeout(done, 20));
      final = await api<RunDetail>('runs/' + waiting.id);
    }
    assert.equal(final.state, 'FAILED');
    assert.equal(activity(final, 'job').error?.code, 'PROGRAM_CANCELLED');
    assert.equal(final.modelCalls, 0);
    const shortTool = await api<ToolEntry>('tools', { toolId: adapter.id, release: 'short' });
    const timedOut = await run(flow('wait', shortTool), 'FAILED');
    assert.equal(activity(timedOut, 'job').error?.code, 'PROGRAM_TIMEOUT');
    assert.deepEqual(readdirSync(stages), []);
    assert.equal(readFileSync(inputPath, 'utf8'), 'test reference\n');
  } finally {
    await session.app.close();
    if (dirname(realpathSync(folder)) !== realpathSync(scratch)) throw new Error('测试目录越界');
    rmSync(folder, { recursive: true, force: true });
  }
});
