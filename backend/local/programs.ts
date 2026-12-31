import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DataDetail, ProgramRecord, ToolEntry } from '../../contracts/local.ts';
import type { Attempt, ToolManifest, Usage, Values, ValueSchema } from '../../contracts/model.ts';
import type { ExecutionContext, ExecutionResult, Executor } from '../executors/protocol.ts';
import { fail, issueOf } from '../errors.ts';
import { canonical, validateValue } from '../graph/compile.ts';
import { asJson, DataStore, decode } from './data.ts';
import type { StagedArtifact } from './data.ts';
import { digest, located, within } from './files.ts';
import { runtimeEnvironment, ToolStore } from './tools.ts';

const usage: Usage = { source: 'deterministic', modelCalls: 0, inputTokens: null, cachedInputTokens: null,
  outputTokens: null, reasoningTokens: null, reasoningIncludedInOutput: null };
const cacheAge = 7 * 24 * 60 * 60 * 1000;
const logLimit = 256 * 1024;
const snapshotLimit = 64 * 1024 * 1024;
type Cached = { outputs: Values; createdAt: number };
type Receipt = {
  version: 1; record: ProgramRecord; artifact: StagedArtifact; outputs: Values;
  reusable: boolean; receivedAt: number;
};
type Job = { process: AbortController; result: Promise<ExecutionResult>; record: ProgramRecord };

async function snapshot(input: DataDetail, stage: string, control: AbortController) {
  const bytes = input.ref.bytes ?? 0;
  if (bytes > snapshotLimit) fail('SNAPSHOT_LIMIT', '/inputs/ref', '文件暂存模式上限为 64 MiB，请选用支持流式输入的工具');
  const file = input.asset.shape === 'file';
  for (const member of input.manifest) {
    const source = file ? input.path : located(input.path, member.path);
    const target = located(stage, 'input/' + member.path, true);
    const hash = createHash('sha256');
    const tap = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    } });
    await pipeline(createReadStream(source), tap, createWriteStream(target, { flags: 'wx' }), { signal: control.signal })
      .catch(() => fail(control.signal.aborted ? 'PROGRAM_CANCELLED' : 'SNAPSHOT_FAILED', '/inputs/ref', '无法完成输入暂存'));
    if (hash.digest('hex') !== member.sha256) fail('DATA_CHANGED', '/inputs/ref', '暂存内容与固定版本的清单不一致');
  }
  return { ...input, path: file ? located(stage, 'input/' + input.manifest[0].path) : join(stage, 'input') };
}

async function runProcess(input: DataDetail, streamInput: boolean, executable: string, args: string[],
  directory: string, timeout: number, control: AbortController) {
  if (!isAbsolute(executable)) fail('TOOL_ENTRY', '/tool', '受审查工具必须返回固定的可执行文件绝对路径');
  const env = { ...runtimeEnvironment(), TEMP: directory, TMP: directory, TMPDIR: directory };
  const child = spawn(executable, args, { cwd: directory, env, shell: false, windowsHide: true, signal: control.signal });
  const hash = createHash('sha256');
  let bytes = 0;
  let reason = '';
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  function stop(cause: string) {
    if (!reason) reason = cause;
    child.kill();
  }
  const timer = setTimeout(() => stop('PROGRAM_TIMEOUT'), timeout);
  function capture(stream: NodeJS.ReadableStream, buffer: Buffer[], limit: number) {
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      const available = limit - size;
      if (available > 0) buffer.push(chunk.subarray(0, available));
      size += chunk.length;
      if (size > limit) stop('PROGRAM_LOG_LIMIT');
    });
  }
  capture(child.stdout, out, 16_384);
  capture(child.stderr, err, logLimit - 16_384);
  const exited = new Promise<number | null>((done) => {
    child.on('error', () => { reason ||= control.signal.aborted ? 'PROGRAM_CANCELLED' : 'TOOL_DEPENDENCY'; });
    child.once('close', done);
  });
  const tap = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.length;
    hash.update(chunk);
    callback(null, chunk);
  } });
  let readFailed = false;
  const flow = streamInput ? pipeline(createReadStream(input.path), tap, child.stdin, { signal: control.signal })
    .catch(() => { readFailed = true; }) : Promise.resolve();
  if (!streamInput) child.stdin.end();
  try {
    const [code] = await Promise.all([exited, flow]);
    const stdout = Buffer.concat(out).toString('utf8');
    const stderr = Buffer.concat(err).toString('utf8');
    return { stdout, stderr, bytes, hash: hash.digest('hex'),
      error: reason || (code !== 0 ? 'PROGRAM_FAILED' : readFailed ? 'DATA_READ_FAILED' : '') };
  } finally {
    clearTimeout(timer);
  }
}

export class Programs {
  private jobs = new Map<string, Job>();
  private readonly data: DataStore;
  private readonly tools: ToolStore;
  constructor(data: DataStore, tools: ToolStore) { this.data = data; this.tools = tools; }

  private save(record: ProgramRecord) {
    this.data.db.prepare(`INSERT INTO program_records VALUES (?, ?)
      ON CONFLICT(attempt_id) DO UPDATE SET document=excluded.document`).run(record.attemptId, JSON.stringify(record));
  }

  record(id: string): ProgramRecord | undefined {
    const row = this.data.db.prepare('SELECT document FROM program_records WHERE attempt_id=?').get(id);
    return row && decode<ProgramRecord>(row.document);
  }

  async log(id: string) {
    const item = this.record(id);
    if (!item?.log) fail('LOG_UNAVAILABLE', '/attemptId', '这次尝试没有本地程序日志');
    const path = located(this.data.managedDirectory(), item.log);
    const stat = await lstat(path).catch(() => undefined);
    if (!stat?.isFile() || stat.size > logLimit) fail('LOG_UNAVAILABLE', '/attemptId', '日志缺失或超出预览大小');
    return readFile(path, 'utf8');
  }

  cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.process.abort();
    return true;
  }

  gcPreview() {
    return this.data.db.prepare(`SELECT c.signature, c.attempt_id AS attemptId,
        CASE WHEN c.stale=1 THEN 'stale' ELSE 'expired' END AS reason
      FROM program_cache c JOIN attempts a ON c.attempt_id=a.id JOIN activations origin ON a.activation_id=origin.id
      JOIN runs owner ON origin.run_id=owner.id
      WHERE (c.stale=1 OR json_extract(c.document,'$.createdAt') < ?) AND json_extract(a.document,'$.state')='COMPLETED'
      AND owner.state IN ('COMPLETED', 'FAILED')
      AND NOT EXISTS (SELECT 1 FROM program_outputs o JOIN data_revisions r ON o.revision_id=r.id
        WHERE o.attempt_id=c.attempt_id AND r.pinned=1)
      AND NOT EXISTS (SELECT 1 FROM program_outputs o JOIN attempts consuming
          ON json_extract(consuming.document,'$.inputs.ref.revisionId')=o.revision_id
        JOIN activations active ON consuming.activation_id=active.id JOIN runs consumer ON active.run_id=consumer.id
        WHERE o.attempt_id=c.attempt_id AND consumer.state IN ('CREATED', 'RUNNING', 'NEEDS_RECONCILIATION'))
      ORDER BY c.rowid LIMIT 100`).all(Date.now() - cacheAge);
  }

  resolve(operation: string, revisionId: string): Executor | undefined {
    if (!operation.startsWith('tool.')) return;
    const id = operation.slice(5);
    const entry = this.tools.get(id, revisionId);
    if (!entry) return;
    const handles = new WeakMap<ExecutionContext, Job>();
    return {
      prepare: (context) => context,
      start: (context, attempt) => {
        const process = new AbortController();
        const record: ProgramRecord = { attemptId: attempt.id, tool: { id, revisionId }, state: 'running', inputs: [] };
        this.save(record);
        const result = this.run(entry, context, attempt, record, process).catch((error: unknown) => {
          record.state = 'failed';
          this.save(record);
          throw error;
        }).finally(() => this.jobs.delete(attempt.id));
        void result.catch(() => {});
        const job = { process, record, result };
        this.jobs.set(attempt.id, job);
        handles.set(context, job);
        return context;
      },
      events: async function *(context) {
        const job = handles.get(context)!;
        yield { type: 'progress', message: '校验固定数据版本与工具环境' };
        await job.result;
        yield { type: 'progress', message: job.record.state === 'hit' ? '缓存命中 · 复用已校验的成果' : '本地程序执行完成 · 成果校验通过' };
      },
      finish: (context) => handles.get(context)!.result,
      async cancel(context) { handles.get(context)?.process.abort(); return 'requested'; },
      reconcile: (attempt) => this.reconcile(entry.manifest, attempt),
    };
  }

  private async cached(signature: string, summarySchema: ValueSchema) {
    const row = this.data.db.prepare('SELECT attempt_id, document FROM program_cache WHERE signature=? AND stale=0').get(signature);
    if (!row) return;
    const item = decode<Cached>(row.document);
    if (Date.now() - item.createdAt > cacheAge) return;
    try {
      await this.data.verified(item.outputs.ref);
      validateValue(summarySchema, item.outputs.summary, '/outputs/summary');
    } catch {
      this.data.db.prepare('UPDATE program_cache SET stale=1 WHERE signature=?').run(signature);
      return;
    }
    return { attempt: String(row.attempt_id), outputs: item.outputs };
  }

  private async run(entry: ToolEntry, context: ExecutionContext, attempt: Attempt, record: ProgramRecord,
    control: AbortController): Promise<ExecutionResult> {
    const { manifest } = entry;
    if (!this.tools.get(manifest.toolId, manifest.revisionId)?.enabled) fail('TOOL_DISABLED', '/tool', '该工具版本已停用');
    const input = await this.data.verified(context.inputs.ref);
    record.inputs = [input.ref];
    record.bytesRead = input.ref.bytes ?? 0;
    if (control.signal.aborted) fail('PROGRAM_CANCELLED', '/tool', '程序执行已取消');
    const binding = await this.tools.binding(manifest);
    binding.checkInput(input);
    const streamInput = binding.transport === 'verified-stream';
    if (streamInput && input.asset.shape !== 'file') fail('TOOL_INPUT_FORMAT', '/inputs/ref', '字节流入口需要单个普通文件');
    const summarySchema = manifest.contract.outputs.find(({ id }) => id === 'summary')!.schema;
    const signature = digest(canonical({ protocol: 1, manifest, config: context.config,
      inputs: context.inputs, transport: binding.transport, seed: null }));
    record.signature = signature;
    const reusable = streamInput && manifest.runtime.cacheable && manifest.runtime.idempotent && !input.stale;
    const found = reusable && !context.bypassCache ? await this.cached(signature, summarySchema) : undefined;
    if (control.signal.aborted) fail('PROGRAM_CANCELLED', '/tool', '程序执行已取消');
    if (found) {
      record.state = 'hit';
      record.reusedAttemptId = found.attempt;
      record.outputs = [this.data.revision((found.outputs.ref as { revisionId: string }).revisionId).ref];
      record.bytesWritten = 0;
      return { usage, outputs: found.outputs, commit: () => this.commitRecord(record) };
    }
    const directory = this.data.managedDirectory(true);
    const staging = await mkdtemp(located(directory, 'stage/job-', true));
    try {
      const supplied = streamInput ? input : await snapshot(input, staging, control).catch((error: unknown) => {
        if (issueOf(error).code === 'DATA_CHANGED') this.data.invalidate(input.ref.revisionId);
        throw error;
      });
      if (!streamInput) {
        record.snapshotBytes = input.ref.bytes ?? 0;
        record.bytesRead += record.snapshotBytes;
      }
      if (control.signal.aborted) fail('PROGRAM_CANCELLED', '/tool', '程序执行已取消');
      const launch = await binding.launch(staging, context.config, supplied);
      const outcome = await runProcess(input, streamInput, launch.executable, launch.args, staging, manifest.runtime.maxDurationMs, control);
      record.bytesRead += outcome.bytes;
      const log = 'logs/' + attempt.id + '.log';
      await writeFile(located(directory, log, true), Buffer.concat([Buffer.from(outcome.stderr), Buffer.from(outcome.stdout)]).subarray(0, logLimit), { flag: 'wx' });
      record.log = log;
      if (outcome.error) fail(outcome.error, '/tool', '本地程序未成功，详情见尝试日志');
      record.bytesRead += input.ref.bytes ?? 0;
      await this.data.verified(input.ref);
      if (streamInput && outcome.hash !== input.ref.fingerprint?.value) {
        this.data.invalidate(input.ref.revisionId);
        fail('DATA_CHANGED', '/inputs/ref', '程序读取到的内容与固定数据版本不一致');
      }
      if (control.signal.aborted) fail('PROGRAM_CANCELLED', '/tool', '程序执行已取消');
      const { path, summary } = await binding.readResult(staging, outcome.stdout);
      validateValue(summarySchema, summary, '/outputs/summary');
      const result = located(staging, relative(staging, path));
      const artifact = await this.data.stageArtifact(result, { runId: context.activation.runId, attemptId: attempt.id }, manifest.name + '成果');
      const outputs = { ref: asJson(artifact.ref), summary };
      record.state = 'executed';
      record.outputs = [artifact.ref];
      record.bytesWritten = artifact.ref.bytes;
      const receipt: Receipt = { version: 1, record, artifact, outputs, reusable, receivedAt: Date.now() };
      const pending = join(staging, 'receipt.json');
      await writeFile(pending, JSON.stringify(receipt), { flag: 'wx', flush: true });
      await rename(pending, located(directory, 'receipts/' + attempt.id + '.json', true));
      return this.publication(receipt);
    } finally {
      if (within(directory, staging) && basename(staging).startsWith('job-')) {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private publication(receipt: Receipt): ExecutionResult {
    const { artifact, record, outputs, reusable, receivedAt } = receipt;
    return { usage, outputs, commit: () => {
      this.data.publishStaged(artifact);
      this.commitRecord(record);
      if (reusable && record.signature) this.data.db.prepare(`INSERT INTO program_cache VALUES (?, ?, ?, 0)
        ON CONFLICT(signature) DO UPDATE SET attempt_id=excluded.attempt_id, document=excluded.document, stale=0`)
        .run(record.signature, record.attemptId, JSON.stringify({ outputs, createdAt: receivedAt } satisfies Cached));
    } };
  }

  private async reconcile(manifest: ToolManifest, attempt: Attempt): Promise<ExecutionResult | 'unknown'> {
    try {
      const path = located(this.data.managedDirectory(), 'receipts/' + attempt.id + '.json');
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 180_000) return 'unknown';
      const receipt = decode<Receipt>(await readFile(path, 'utf8'));
      const { record, artifact, outputs } = receipt;
      if (receipt.version !== 1 || record.state !== 'executed' || record.attemptId !== attempt.id ||
        record.tool.id !== manifest.toolId || record.tool.revisionId !== manifest.revisionId ||
        record.inputs.length !== 1 || canonical(record.inputs[0]) !== canonical(attempt.inputs.ref) ||
        canonical(record.outputs) !== canonical([artifact.ref]) || canonical(outputs.ref) !== canonical(artifact.ref)) return 'unknown';
      const verified = await this.data.verified(record.inputs[0]);
      await this.data.verifyStaged(artifact, attempt.id);
      validateValue(manifest.contract.outputs.find(({ id }) => id === 'summary')!.schema, outputs.summary, '/outputs/summary');
      return this.publication({ ...receipt, reusable: receipt.reusable && !verified.stale });
    } catch {
      return 'unknown';
    }
  }

  private commitRecord(record: ProgramRecord) {
    this.save(record);
    for (const item of record.inputs) this.data.db.prepare('INSERT INTO program_inputs VALUES (?, ?)').run(record.attemptId, item.revisionId);
    for (const item of record.outputs ?? []) this.data.db.prepare('INSERT INTO program_outputs VALUES (?, ?)').run(record.attemptId, item.revisionId);
  }
}
