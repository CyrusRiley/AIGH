import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DataDetail, ToolEntry, ToolSearchHit } from '../../contracts/local.ts';
import { toolOperation } from '../../contracts/local.ts';
import type { Json, NodeSpec, Port, ToolManifest, ValueSchema, Values } from '../../contracts/model.ts';
import { validators } from '../../contracts/schemas.ts';
import { ensure, fail } from '../errors.ts';
import { canonical, validateValue } from '../graph/compile.ts';
import { transaction } from '../ledger/sqlite.ts';
import { decode } from './data.ts';
import { digest } from './files.ts';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('./csv_sum.py', import.meta.url));
const probe = 'import csv, json, re, sys; print(json.dumps([sys.executable, sys.version, ' +
  '*sorted({p for m in tuple(sys.modules.values()) if (p := getattr(m, "__file__", None))})]))';
const startFlags = ['-I', '-S', '-B'];
const releases = ['strict', 'trim-headers'] as const;
export const csvToolId = 'csv-integer-sum';
export const artifactPort: Port = { id: 'ref', label: '数据引用', category: 'artifact', schema: { type: 'object' } };
export const summarySchema: ValueSchema = {
  type: 'object', properties: { rows: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    total: { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER } },
  required: ['rows', 'total'], additionalProperties: false,
};
export const sampleTool = {
  id: csvToolId, name: 'CSV 整数求和', description: '逐行读取 UTF-8 CSV，对指定整数列求和并写出 CSV 成果。',
  releases,
};

export type ProgramBinding = {
  transport: 'verified-stream' | 'snapshot-path';
  checkInput(input: DataDetail): void;
  launch(stage: string, config: Values, input: DataDetail): Promise<{ executable: string; args: string[] }>;
  readResult(stage: string, stdout: string): Promise<{ summary: Json; path: string }>;
};

export type TrustedTool = {
  id: string; verification: string;
  manifest(release: string): Promise<ToolManifest>;
  bind(manifest: ToolManifest): Promise<ProgramBinding>;
};

export function toolSpec(entry: ToolEntry): NodeSpec {
  const item = entry.manifest;
  return { ...item.contract, name: item.name, kind: 'program', source: 'deterministic',
    implementation: { type: 'primitive', operation: toolOperation(item.toolId), revisionId: item.revisionId } };
}

export function runtimeEnvironment(copyPath = false) {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', ...(copyPath ? ['Path', 'PATHEXT'] : [])]) {
    if (process.env[key]) environment[key] = process.env[key];
    else if (process.env[key.toUpperCase()]) environment[key] = process.env[key.toUpperCase()];
  }
  return environment;
}

async function hashPath(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export class ToolStore {
  private readonly db: DatabaseSync;
  private readonly python?: string;
  private readonly registered = new Map<string, TrustedTool>();
  constructor(db: DatabaseSync, python = process.env.WORKBENCH_PYTHON, additional: readonly TrustedTool[] = []) {
    this.db = db;
    this.python = python;
    for (const tool of [{
      id: csvToolId, verification: '项目验收用例 stage3-csv-acceptance：已知整数汇总、输入摘要及成果文件校验',
      manifest: (release: string) => this.csvManifest(release),
      bind: (manifest: ToolManifest) => this.csvBinding(manifest),
    }, ...additional]) {
      if (this.registered.has(tool.id)) fail('TOOL_DUPLICATE', '/tool', '固定工具身份已经登记');
      this.registered.set(tool.id, tool);
    }
  }

  async interpreter() {
    if (this.python && !isAbsolute(this.python)) fail('TOOL_DEPENDENCY', '/tool', 'WORKBENCH_PYTHON 必须是解释器绝对路径');
    try {
      const { stdout } = await execute(this.python || (process.platform === 'win32' ? 'python.exe' : 'python3'),
        [...startFlags, '-c', probe], { windowsHide: true, timeout: 5_000, maxBuffer: 16_384, env: runtimeEnvironment(!this.python) });
      const [executable, version, ...dependencies] = decode<string[]>(stdout);
      const executablePath = await realpath(executable);
      const fingerprints = await Promise.all([executablePath, ...dependencies].map(hashPath));
      return { executable: executablePath, version, fingerprint: digest(canonical({ version, fingerprints })) };
    } catch {
      fail('TOOL_DEPENDENCY', '/tool', '无法启动配置的 Python 或读取其标准库指纹');
    }
  }

  private async files(release: string) {
    if (!releases.some((available) => available === release)) fail('TOOL_UNAVAILABLE', '/release', '找不到已经审查的程序入口');
    const source = await readFile(script, 'utf8');
    return { source, codeFingerprint: digest(canonical({ release, source })) };
  }

  private async csvManifest(release: string): Promise<ToolManifest> {
    const files = await this.files(release);
    const runtime = await this.interpreter();
    const manifest: ToolManifest = {
      schemaVersion: 1, toolId: csvToolId, name: sampleTool.name, description: sampleTool.description,
      revisionId: 'draft',
      tags: ['csv', 'python', 'aggregation'], applicability: ['小型或可流式读取的 UTF-8 CSV，整数列汇总'],
      exclusions: ['小数、GIS 图层、Parquet 和多文件输入'],
      contract: {
        semantic: { id: csvToolId, description: sampleTool.description },
        inputs: [{ ...artifactPort, required: true }, { id: 'when', label: '触发', category: 'control', schema: { type: 'boolean' } }],
        outputs: [{ ...artifactPort, label: '结果文件' }, { id: 'summary', label: '汇总', category: 'record', schema: summarySchema,
          semanticId: 'record.object' }],
        configFields: [{ id: 'column', schema: { type: 'string', minLength: 1, maxLength: 100 }, default: 'amount' },
          { id: 'multiplier', schema: { type: 'integer', minimum: -1000, maximum: 1000 }, default: 1 }],
        permissionsCeiling: [],
      },
      entry: { type: 'python', executableId: 'csv-sum-python', args: [...startFlags, 'csv_sum.py', release] },
      provenance: {
        source: 'Git 工作树 backend/local/csv_sum.py · ' + runtime.version.split('\\n')[0],
        codeFingerprint: files.codeFingerprint, environmentFingerprint: runtime.fingerprint,
      },
      validationStatus: 'tested', validations: [{ id: 'stage3-csv-acceptance', revisionId: 'v1' }],
      runtime: { maxDurationMs: 20_000, idempotent: true, cacheable: true, checkpoint: false },
    };
    manifest.revisionId = 'r-' + digest(canonical(manifest)).slice(0, 32);
    return manifest;
  }

  async publish(id: string, release: string): Promise<ToolEntry> {
    const adapter = this.registered.get(id);
    if (!adapter) fail('TOOL_UNAVAILABLE', '/tool', '只能发布已经登记的受审查入口');
    const manifest = await adapter.manifest(release);
    ensure(validators.toolManifest, manifest);
    if (manifest.toolId !== id || !manifest.contract.inputs.some(({ id, category }) => id === 'ref' && category === 'artifact') ||
      manifest.contract.outputs.length !== 2 || !manifest.contract.outputs.some(({ id, category }) => id === 'ref' && category === 'artifact') ||
      !manifest.contract.outputs.some(({ id }) => id === 'summary')) {
      fail('TOOL_CONTRACT', '/tool', '固定程序需要数据引用输入、成果引用及汇总输出');
    }
    const previous = this.get(id, manifest.revisionId);
    if (previous && canonical(previous.manifest) !== canonical(manifest)) {
      fail('TOOL_REVISION_CONFLICT', '/tool', '程序合同发生变化，需要新的修订 ID');
    }
    transaction(this.db, () => {
      const inserted = this.db.prepare('INSERT OR IGNORE INTO tool_revisions (tool_id, revision_id, document) VALUES (?, ?, ?)')
        .run(id, manifest.revisionId, JSON.stringify(manifest));
      if (inserted.changes) this.db.prepare('INSERT INTO tool_search VALUES (?, ?, ?, ?, ?)')
        .run(id, manifest.revisionId, manifest.name, manifest.tags.join(' '),
          [id, manifest.revisionId, manifest.description, ...manifest.applicability].join(' '));
    });
    return this.get(id, manifest.revisionId)!;
  }

  binding(manifest: ToolManifest): Promise<ProgramBinding> {
    const adapter = this.registered.get(manifest.toolId);
    if (!adapter) fail('TOOL_UNAVAILABLE', '/tool', '版本仍可查阅，本机程序入口不可用');
    return adapter.bind(manifest);
  }

  private async csvBinding(manifest: ToolManifest): Promise<ProgramBinding> {
    const release = manifest.entry.args.at(-1)!;
    const [files, runtime] = await Promise.all([this.files(release), this.interpreter()]);
    if (files.codeFingerprint !== manifest.provenance.codeFingerprint || runtime.fingerprint !== manifest.provenance.environmentFingerprint) {
      fail('TOOL_VERSION_CHANGED', '/tool', '本机源码或依赖已改变，请发布并显式选择新工具修订');
    }
    return {
      transport: 'verified-stream',
      checkInput(input) {
        const selector = input.ref.locator.selector;
        if (input.asset.shape !== 'file' || input.ref.schemaId !== 'table/csv@1' ||
          (selector && (Object.keys(selector).length !== 1 || selector.table !== 'csv'))) {
          fail('TOOL_INPUT_FORMAT', '/inputs/ref', '整数求和需要单个 CSV 文件，选择器只支持 table=csv');
        }
      },
      async launch(stage, config) {
        const entryPath = join(stage, 'csv_sum.py');
        await writeFile(entryPath, files.source, { flag: 'wx' });
        const args = [...startFlags, entryPath, release, String(config.column), String(config.multiplier)];
        return { executable: runtime.executable, args };
      },
      async readResult(stage, stdout) {
        let summary: Json;
        try { summary = decode<Json>(stdout); }
        catch { fail('PROGRAM_OUTPUT', '/outputs/summary', '程序未返回有效 JSON 汇总'); }
        validateValue(summarySchema, summary, '/outputs/summary');
        const path = join(stage, 'result.csv');
        const stat = await lstat(path).catch(() => undefined);
        const { rows, total } = summary as Values;
        const expected = 'rows,total\n' + rows + ',' + total + '\n';
        if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== Buffer.byteLength(expected) || await readFile(path, 'utf8') !== expected) {
          fail('PROGRAM_OUTPUT', '/outputs/ref', '成果文件缺失或与汇总不一致');
        }
        return { summary, path };
      },
    };
  }

  private entry(row: { document: unknown; enabled: unknown }): ToolEntry {
    const manifest = decode<ToolManifest>(row.document);
    const enabled = !!row.enabled;
    const registration = this.registered.get(manifest.toolId);
    return { manifest, enabled, available: enabled && !!registration,
      verification: registration?.verification ?? '本机未接入该工具入口', lock: 'read-only/serial' };
  }

  get(id: string, revision: string) {
    const row = this.db.prepare('SELECT document, enabled FROM tool_revisions WHERE tool_id=? AND revision_id=?').get(id, revision);
    return row && this.entry({ document: row.document, enabled: row.enabled });
  }

  specs() {
    return this.db.prepare('SELECT document, enabled FROM tool_revisions ORDER BY rowid DESC').all()
      .map((row) => toolSpec(this.entry({ document: row.document, enabled: row.enabled })));
  }

  setEnabled(id: string, revision: string, enabled: boolean) {
    if (!this.get(id, revision)) fail('TOOL_UNAVAILABLE', '/tool', '未登记该固定工具版本');
    this.db.prepare('UPDATE tool_revisions SET enabled=? WHERE tool_id=? AND revision_id=?').run(+enabled, id, revision);
    return this.get(id, revision)!;
  }

  search(query = '', type = '', tag = ''): ToolSearchHit[] {
    const term = query.trim().slice(0, 120);
    const useFts = [...term].length >= 3;
    const rows = this.db.prepare(`SELECT tool_revisions.document, enabled FROM tool_revisions
      JOIN tool_search USING (tool_id, revision_id)
      WHERE (${useFts ? 'tool_search MATCH ?' : "instr(lower(name || ' ' || tags || ' ' || description || ' ' || tool_id), lower(?)) > 0 OR ?=''"} )
        AND (?='' OR json_extract(tool_revisions.document,'$.entry.type')=?)
        AND (?='' OR EXISTS (SELECT 1 FROM json_each(tool_revisions.document,'$.tags') WHERE value=?))
      ORDER BY ${useFts ? 'bm25(tool_search), ' : ''} tool_revisions.rowid DESC LIMIT 25`)
      .all(...(useFts ? ['"' + term.replaceAll('"', '""') + '"'] : [term, term]), type, type, tag, tag);
    return rows.map((row) => {
      const { manifest, enabled, available } = this.entry({ document: row.document, enabled: row.enabled });
      return { ref: { id: manifest.toolId, revisionId: manifest.revisionId }, name: manifest.name, type: manifest.entry.type,
        snippet: manifest.description, tags: manifest.tags, enabled, available };
    });
  }
}
