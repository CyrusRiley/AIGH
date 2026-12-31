
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function sqliteCheck(db: DatabaseSync) {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
  const sqlite = String(db.prepare('SELECT sqlite_version() AS version').get()?.version);
  const journal = String(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode);
  if (journal !== 'wal') throw new Error('SQLite 无法在此目录启用 WAL，请选择本地文件系统。');

  db.exec(`CREATE TEMP TABLE startup_tx (value INTEGER);
    CREATE VIRTUAL TABLE temp.startup_unicode USING fts5(value, tokenize='unicode61');
    CREATE VIRTUAL TABLE temp.startup_trigram USING fts5(value, tokenize='trigram');`);
  try {
    transaction(db, () => {
      db.exec('INSERT INTO startup_tx VALUES (1)');
      db.prepare('INSERT INTO startup_unicode VALUES (?)').run('Alpha café');
      db.prepare('INSERT INTO startup_trigram VALUES (?)').run('合成样本记录');
    });
    db.exec('BEGIN IMMEDIATE; INSERT INTO startup_tx VALUES (2); ROLLBACK;');
    const committed = db.prepare('SELECT count(*) AS n FROM startup_tx').get()?.n === 1;
    const unicode61 = db.prepare('SELECT count(*) AS n FROM startup_unicode WHERE startup_unicode MATCH ?').get('cafe')?.n === 1;
    const trigram = db.prepare('SELECT count(*) AS n FROM startup_trigram WHERE startup_trigram MATCH ?').get('样本记')?.n === 1;
    const foreignKeys = db.prepare('PRAGMA foreign_keys').get()?.foreign_keys === 1;
    if (!committed || !unicode61 || !trigram || !foreignKeys) throw new Error('SQLite 启动自检失败。');
    return { sqlite, journal, commitRollback: committed, unicode61, trigram, foreignKeys };
  } finally {
    db.exec('DROP TABLE startup_tx; DROP TABLE startup_unicode; DROP TABLE startup_trigram;');
  }
}

export function migrate(db: DatabaseSync) {
  const migrations = [
    new URL('../../migrations/001_initial.sql', import.meta.url),
    new URL('../../migrations/002_library.sql', import.meta.url),
    new URL('../../migrations/003_local.sql', import.meta.url),
    new URL('../../migrations/004_schedule.sql', import.meta.url),
  ];
  transaction(db, () => {
    const current = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (current > migrations.length) throw new Error('数据库版本比当前程序更新，需使用相应的软件版本。');
    for (const [index, migration] of migrations.entries()) {
      if (index < current) continue;
      db.exec(readFileSync(migration, 'utf8'));
      db.exec('PRAGMA user_version=' + (index + 1));
    }
  });
}
