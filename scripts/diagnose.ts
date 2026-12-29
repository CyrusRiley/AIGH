
import { mkdtempSync, mkdirSync, rmdirSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sqliteCheck } from '../backend/ledger/sqlite.ts';
import { root } from '../backend/settings.ts';

const scratch = join(root, '.local');
mkdirSync(scratch, { recursive: true });
const directory = mkdtempSync(join(scratch, '路径自检-'));
const file = join(directory, '账本.sqlite');
const db = new DatabaseSync(file);
try {
  console.log(JSON.stringify({ node: process.version, platform: process.platform, unicodePath: true, ...sqliteCheck(db) }, null, 2));
} finally {
  db.close();
  for (const name of [file + '-wal', file + '-shm', file]) if (existsSync(name)) unlinkSync(name);
  rmdirSync(directory);
}
