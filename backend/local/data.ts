import { randomUUID } from 'node:crypto';
import { basename, extname, relative, resolve } from 'node:path';
import { lstatSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { DataAsset, DataDetail, DataRevision, DataRole, DataRoot, DataShape, FileEvidence } from '../../contracts/local.ts';
import type { DataRef, Json, Ref, Values } from '../../contracts/model.ts';
import { validators } from '../../contracts/schemas.ts';
import { ensure, fail } from '../errors.ts';
import { canonical } from '../graph/compile.ts';
import { transaction } from '../ledger/sqlite.ts';
import { root } from '../settings.ts';
import { fileEvidence, inventory, inventoryHash, located, segments, trustedDirectory, within } from './files.ts';

const managedId = 'managed-results';
const roles: DataRole[] = ['source', 'reference'];
const shapes: DataShape[] = ['file', 'group', 'directory'];
export type StagedArtifact = { asset: DataAsset; ref: DataRef; manifest: FileEvidence[] };
const media = (name: string) => {
  const ext = extname(name).toLowerCase();
  if (ext === '.csv') return ['table/csv@1', 'text/csv'];
  if (ext === '.parquet') return ['table/parquet@1', 'application/vnd.apache.parquet'];
  return ['file/local@1', 'application/octet-stream'];
};

export const decode = <T>(value: unknown): T => JSON.parse(String(value)) as T;
export const asJson = (value: DataRef): Json => JSON.parse(JSON.stringify(value)) as Json;

export class DataStore {
  readonly managed: string;
  private roots: Map<string, string>;
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync, database: string, configured?: Record<string, string>) {
    this.db = db;
    this.managed = resolve(database + '.artifacts');
    const defaults = { examples: 'examples/stage3', data: 'workspace/data' };
    this.roots = new Map(Object.entries(configured ?? defaults).map(([id, value]) => {
      if (!/^[a-z][a-z0-9-]{0,60}$/.test(id) || id === managedId || typeof value !== 'string') {
        fail('DATA_ROOT_INVALID', '/rootId', '数据根别名或配置无效');
      }
      const path = resolve(root, value);
      if (path === resolve(root) || !within(root, path)) fail('DATA_ROOT_INVALID', '/rootId', '数据根必须在工作区内');
      located(trustedDirectory(root), relative(root, path));
      return [id, path];
    }));
  }

  listRoots(): DataRoot[] {
    return [...this.roots].map(([id, path]) => ({ id, path }));
  }

  private base(ref: DataRef) {
    if (ref.locator.type === 'managed' && ref.locator.rootId === managedId) return this.managedDirectory();
    const alias = this.roots.get(ref.locator.rootId);
    if (!alias || ref.locator.type !== 'external') fail('DATA_ROOT_UNAVAILABLE', '/rootId', '数据根尚未授权');
    const project = trustedDirectory(root);
    return trustedDirectory(located(project, relative(root, alias)));
  }

  managedDirectory(create = false) {
    const project = trustedDirectory(root);
    if (!within(project, this.managed)) fail('DATA_ROOT_INVALID', '/rootId', '成果目录必须位于当前工作区');
    const path = located(project, relative(project, this.managed));
    return trustedDirectory(path, create);
  }

  list(search = ''): DataRevision[] {
    const query = search.slice(0, 100).toLowerCase();
    return this.db.prepare(`SELECT d.document, d.pinned, d.stale FROM data_revisions d JOIN data_assets a ON a.id=d.asset_id
      WHERE instr(lower(a.document || ' ' || json_extract(d.document,'$.ref.locator.relativePath')), ?) > 0 OR ?=''
      ORDER BY d.rowid DESC LIMIT 100`).all(query, query).map((row) => this.decodeRevision(row));
  }

  private decodeRevision(row: Record<string, unknown>): DataRevision {
    return { ...decode<DataRevision>(row.document), stale: !!row.stale, pinned: !!row.pinned };
  }

  revision(id: string): DataRevision {
    const row = this.db.prepare('SELECT document, pinned, stale FROM data_revisions WHERE id=?').get(id);
    if (!row) fail('DATA_REVISION_UNAVAILABLE', '/revisionId', '找不到已登记的固定数据版本');
    return this.decodeRevision({ document: row.document, pinned: row.pinned, stale: row.stale });
  }

  private insert(asset: DataAsset, ref: DataRef, manifest: FileEvidence[]): DataRevision {
    ensure(validators.dataRef, ref, '/ref');
    const item = { asset, ref, manifest, createdAt: new Date().toISOString(), stale: false, pinned: false };
    this.db.prepare('INSERT OR IGNORE INTO data_assets VALUES (?, ?)').run(asset.id, JSON.stringify(asset));
    this.db.prepare('INSERT INTO data_revisions(id, asset_id, document) VALUES (?, ?, ?)')
      .run(ref.revisionId, asset.id, JSON.stringify(item));
    return item;
  }

  async register(body: unknown) {
    const input = (body ?? {}) as { rootId?: unknown; path?: unknown; name?: unknown; objectId?: unknown;
      role?: unknown; shape?: unknown; members?: unknown; selector?: unknown };
    const { rootId, path, name, objectId, role = 'source', shape = 'file', members, selector } = input;
    if (typeof rootId !== 'string' || typeof path !== 'string' || !roles.includes(role as DataRole) || !shapes.includes(shape as DataShape) ||
      (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 100)) ||
      (objectId !== undefined && typeof objectId !== 'string') ||
      (selector !== undefined && (!selector || typeof selector !== 'object' || Array.isArray(selector))) ||
      (shape === 'group' ? !Array.isArray(members) || !members.length || members.length > 512 ||
        members.some((part) => typeof part !== 'string') : members !== undefined)) {
      fail('DATA_REGISTRATION', '', '检查数据根、相对路径、角色、形态、成员与选择器');
    }
    const relativePath = segments(path).join('/');
    const locator = { type: 'external' as const, rootId, relativePath, selector: selector as Values | undefined };
    const previous = typeof objectId === 'string' ? this.db.prepare('SELECT document FROM data_assets WHERE id=?').get(objectId) : undefined;
    if (objectId && !previous) fail('DATA_ASSET_UNAVAILABLE', '/objectId', '找不到已有数据资产');
    const asset: DataAsset = previous ? decode(previous.document) :
      { id: randomUUID(), name: (name as string | undefined)?.trim() ?? basename(relativePath), role: role as DataRole, shape: shape as DataShape };
    if (asset.shape !== shape || asset.role !== role || asset.role === 'result') {
      fail('DATA_ASSET_CONTRACT', '/objectId', '修订必须保留数据资产的形态和角色');
    }
    const [schemaId, mediaType] = asset.shape === 'file' ? media(relativePath) : ['manifest/local@1', 'application/json'];
    const ref: DataRef = { schemaVersion: 1, kind: 'artifact', objectId: asset.id, revisionId: randomUUID(), locator, schemaId,
      mediaType, access: 'read_only', versionStatus: 'verified_external' };
    const base = this.base(ref);
    let manifest;
    try {
      manifest = await inventory(base, relativePath, asset.shape, (members as string[] | undefined)?.map((part) => segments(part).join('/')));
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) fail('DATA_FILE_UNAVAILABLE', '/relativePath', '无法读取目录或成员');
      throw error;
    }
    ref.bytes = manifest.reduce((sum, file) => sum + file.bytes, 0);
    const names = new Set(manifest.map(({ path }) => path.toLowerCase()));
    for (const name of names) if (name.endsWith('.shp')) {
      const base = name.slice(0, -4);
      if (asset.shape === 'file' || !names.has(base + '.dbf') || !names.has(base + '.shx')) {
        fail('SIDECAR_REQUIRED', '/members', 'Shapefile 必须登记为文件组或目录，并包含同名 DBF 和 SHX');
      }
    }
    ref.fingerprint = { algorithm: shape === 'file' ? 'sha256' : 'sha256-manifest', value: inventoryHash(asset.shape, manifest) };
    return transaction(this.db, () => {
      const old = this.db.prepare('SELECT document, stale, pinned FROM data_revisions WHERE asset_id=? ORDER BY rowid DESC')
        .all(asset.id).map((row) => this.decodeRevision({ document: row.document, stale: row.stale, pinned: row.pinned }));
      const sameLocation = old.filter((entry) => canonical(entry.ref.locator) === canonical(locator));
      const exact = sameLocation.find((entry) => !entry.stale && entry.ref.fingerprint?.value === ref.fingerprint?.value);
      if (exact) return exact;
      for (const entry of sameLocation) {
        if (entry.ref.fingerprint?.value !== ref.fingerprint?.value &&
          (shape !== 'group' || canonical(entry.manifest.map(({ path }) => path)) === canonical(manifest.map(({ path }) => path)))) {
          this.markStale(entry.ref.revisionId);
        }
      }
      return this.insert(asset, ref, manifest);
    });
  }

  private scan(item: DataRevision, full: boolean) {
    return inventory(this.base(item.ref), item.ref.locator.relativePath, item.asset.shape,
      item.asset.shape === 'group' ? item.manifest.map(({ path }) => path) : undefined, full);
  }

  async detail(id: string, verify = false): Promise<DataDetail> {
    const item = this.revision(id);
    const expected = item.manifest.map(({ path, bytes, mtimeMs }) => [path, bytes, mtimeMs]);
    let path = item.ref.locator.relativePath;
    let observation: DataDetail['observation'];
    try {
      path = located(this.base(item.ref), path);
      const found = await this.scan(item, verify);
      observation = (verify ? inventoryHash(item.asset.shape, found) === item.ref.fingerprint?.value
        : canonical(found.map(({ path, bytes, mtimeMs }) => [path, bytes, mtimeMs])) === canonical(expected)) ? 'unchanged' : 'changed';
    } catch {
      observation = 'unavailable';
    }
    if (verify && observation !== 'unchanged') this.invalidate(id);
    return { ...item, stale: this.revision(id).stale, path, observation };
  }

  async verified(value: unknown) {
    ensure(validators.dataRef, value, '/inputs/ref');
    const item = this.revision(value.revisionId);
    if (canonical(item.ref) !== canonical(value)) fail('DATA_REF_MISMATCH', '/inputs/ref', '引用元数据与登记版本不一致');
    const check = await this.detail(value.revisionId, true);
    if (check.observation !== 'unchanged') fail('DATA_CHANGED', '/inputs/ref', '固定数据版本已变化或不可用，请检查来源和受影响结果');
    return check;
  }

  setPin(id: string, pinned: boolean) {
    this.revision(id);
    this.db.prepare('UPDATE data_revisions SET pinned=? WHERE id=?').run(+pinned, id);
    return this.revision(id);
  }

  impact(id: string) {
    this.revision(id);
    return this.db.prepare(`WITH RECURSIVE affected(id) AS (
      VALUES (?) UNION SELECT o.revision_id FROM affected JOIN program_inputs i ON i.revision_id=affected.id
      JOIN program_outputs o ON i.attempt_id=o.attempt_id
    ) SELECT id FROM affected WHERE id<>? ORDER BY id`).all(id, id).map(({ id }) => this.revision(String(id)));
  }

  invalidate(id: string) {
    transaction(this.db, () => this.markStale(id));
  }

  private markStale(id: string) {
    for (const key of [id, ...this.impact(id).map((entry) => entry.ref.revisionId)]) {
      this.db.prepare('UPDATE data_revisions SET stale=1 WHERE id=?').run(key);
      this.db.prepare(`UPDATE program_cache SET stale=1 WHERE attempt_id IN (
        SELECT attempt_id FROM program_inputs WHERE revision_id=? UNION SELECT attempt_id FROM program_outputs WHERE revision_id=?
      )`).run(key, key);
    }
  }

  delta(baseline: Ref, value: unknown): Values {
    ensure(validators.dataRef, value, '/delta/revision');
    const prior = this.revision(baseline.revisionId);
    const next = this.revision(value.revisionId);
    if (prior.asset.id !== baseline.id || prior.asset.id !== next.asset.id || canonical(value) !== canonical(next.ref)) {
      fail('DELTA_BASELINE', '/delta', '差量需要同一资产的固定基线和目标版本');
    }
    const before = new Map(prior.manifest.map((item) => [item.path, item.sha256]));
    const after = new Set(next.manifest.map((item) => item.path));
    return { baseline: asJson(prior.ref), revision: asJson(next.ref),
      changed: next.manifest.filter((item) => before.get(item.path) !== item.sha256).map(({ path }) => path),
      removed: prior.manifest.filter(({ path }) => !after.has(path)).map(({ path }) => path) };
  }

  async stageArtifact(path: string, origin: NonNullable<DataRef['origin']>, name: string) {
    const file = await fileEvidence(path, basename(path));
    const directory = this.managedDirectory(true);
    const ext = extname(path).toLowerCase();
    const target = 'objects/' + file.sha256.slice(0, 2) + '/' + file.sha256 + (/^\.[a-z0-9]{1,12}$/.test(ext) ? ext : '');
    const resolved = located(directory, target, true);
    const existing = lstatSync(resolved, { throwIfNoEntry: false });
    if (!existing || (await fileEvidence(resolved, file.path)).sha256 !== file.sha256) await rename(path, resolved);
    const stored = await fileEvidence(resolved, basename(target));
    if (stored.sha256 !== file.sha256) fail('ARTIFACT_CHANGED', '/outputs/result', '正式成果内容验证失败');
    const asset: DataAsset = { id: randomUUID(), role: 'result', shape: 'file', name };
    const [schemaId, mediaType] = media(target);
    const ref: DataRef = {
      schemaVersion: 1, kind: 'artifact', schemaId, mediaType, objectId: asset.id, revisionId: randomUUID(), origin,
      locator: { type: 'managed', relativePath: target, rootId: managedId }, access: 'read_only',
      versionStatus: 'immutable_managed', bytes: file.bytes, fingerprint: { algorithm: 'sha256', value: file.sha256 },
    };
    return { asset, ref, manifest: [stored] } satisfies StagedArtifact;
  }

  async verifyStaged(artifact: StagedArtifact, attemptId: string) {
    const { ref, asset, manifest } = artifact;
    ensure(validators.dataRef, ref, '/ref');
    if (ref.locator.rootId !== managedId || ref.locator.type !== 'managed' ||
      ref.versionStatus !== 'immutable_managed' || ref.origin?.attemptId !== attemptId ||
      ref.objectId !== asset.id || asset.role !== 'result' || asset.shape !== 'file' || manifest.length !== 1) {
      fail('RECEIPT_INVALID', '/artifact', '暂存成果的来源或版本不匹配');
    }
    const path = located(this.managedDirectory(), ref.locator.relativePath);
    const evidence = await fileEvidence(path, basename(path));
    if (ref.fingerprint?.algorithm !== 'sha256' || evidence.sha256 !== ref.fingerprint.value ||
      evidence.sha256 !== manifest[0].sha256 || evidence.bytes !== ref.bytes || evidence.bytes !== manifest[0].bytes) {
      fail('RECEIPT_INVALID', '/artifact', '暂存成果内容与清单不一致');
    }
  }

  publishStaged({ asset, ref, manifest }: StagedArtifact) {
    return this.insert(asset, ref, manifest);
  }
}
