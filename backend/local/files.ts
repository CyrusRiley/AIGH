import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { DataShape, FileEvidence } from '../../contracts/local.ts';
import { fail } from '../errors.ts';
import { canonical } from '../graph/compile.ts';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const within = (base: string, path: string) => {
  const suffix = relative(base, path);
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
};

export function segments(path: string) {
  const parts = path.replaceAll('\\', '/').split('/');
  if (path.length > 1024 || parts.some((part) => !part || /[<>:"|?*\x00-\x1f]/.test(part) ||
    /[ .]$/.test(part) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part))) {
    fail('PATH_OUTSIDE_ROOT', '/relativePath', '只允许根目录内的规范相对路径');
  }
  return parts;
}

export function located(base: string, path: string, createParents = false): string {
  const parts = segments(path);
  let current = base;
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    let stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat && createParents && index < parts.length - 1) {
      mkdirSync(current);
      stat = lstatSync(current);
    }
    if (stat && (stat.isSymbolicLink() || !within(base, realpathSync(current)))) {
      fail('PATH_OUTSIDE_ROOT', '/relativePath', '路径包含不允许的链接或目录联接');
    }
  }
  return current;
}

export function trustedDirectory(path: string, create = false): string {
  if (create) {
    const parent = dirname(path);
    if (parent !== path && !lstatSync(parent, { throwIfNoEntry: false })) trustedDirectory(parent, true);
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (!existing) mkdirSync(path);
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.isSymbolicLink()) fail('DATA_ROOT_UNAVAILABLE', '/rootId', '数据根目录不可用或包含链接');
  return realpathSync(path);
}

export async function fileEvidence(path: string, name: string, full = true): Promise<FileEvidence> {
  const before = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!before?.isFile() || before.nlink !== 1n) fail('DATA_FILE_UNAVAILABLE', '/relativePath', '文件不可用，或不是独立的普通文件');
  const hash = createHash('sha256');
  if (full) {
    try {
      for await (const chunk of createReadStream(path)) hash.update(chunk);
    } catch {
      fail('DATA_FILE_UNAVAILABLE', '/relativePath', '无法读取已登记文件');
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after?.isFile() || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || after.nlink !== 1n) {
      fail('DATA_CHANGED', '/relativePath', '读取期间文件发生变化');
    }
  }
  return { path: name, bytes: Number(before.size), mtimeMs: Number(before.mtimeNs) / 1e6, sha256: full ? hash.digest('hex') : '' };
}

export async function inventory(base: string, path: string, shape: DataShape, members?: string[], full = true) {
  const target = located(base, path);
  if (shape === 'file') return [await fileEvidence(target, segments(path).at(-1)!, full)];
  const dir = trustedDirectory(target);
  const entries: string[] = [];
  async function walk(prefix: string, depth: number) {
    if (depth > 16) fail('MANIFEST_LIMIT', '/relativePath', '目录深度超过 16 层');
    const at = prefix ? located(dir, prefix) : dir;
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const name = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) await walk(name, depth + 1);
      else {
        if (entries.length === 512) fail('MANIFEST_LIMIT', '/relativePath', '单个清单最多 512 个文件');
        entries.push(name);
      }
    }
  }
  if (shape === 'directory') await walk('', 0);
  else entries.push(...(members ?? []));
  if (!entries.length) fail('MANIFEST_EMPTY', '/members', '文件组或目录需要至少一个普通文件');
  const sorted = [...new Set(entries)].sort();
  const result = [];
  for (const name of sorted) result.push(await fileEvidence(located(dir, name), name, full));
  return result;
}

export function inventoryHash(shape: DataShape, items: FileEvidence[]) {
  return shape === 'file' ? items[0].sha256 : digest(canonical(items.map(({ path, bytes, sha256 }) => [path, bytes, sha256])));
}
