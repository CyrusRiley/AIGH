
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const frontend = resolve(root, 'dist', 'frontend');

export function localDatabase(config = 'workspace/database/workbench.sqlite') {
  const boundary = realpathSync(root);
  const target = resolve(boundary, config);
  function assertInside(path: string) {
    const part = relative(boundary, path);
    if (!part || isAbsolute(part) || part === '..' || part.startsWith('..' + sep)) {
      throw new Error('数据库必须位于当前工作区内。');
    }
  }
  assertInside(target);
  // Check every existing ancestor, including Windows junctions.
  for (let path = target; path !== boundary; path = dirname(path)) {
    if (lstatSync(path, { throwIfNoEntry: false })) assertInside(realpathSync(path));
  }
  for (const suffix of ['.owner', '-shm', '-wal', '-journal', '.owner-journal']) {
    if (lstatSync(target + suffix, { throwIfNoEntry: false })) assertInside(realpathSync(target + suffix));
  }
  return target;
}

export function localPort(value = '4317') {
  if (!/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error('WORKBENCH_PORT 无效。');
  return Number(value);
}
