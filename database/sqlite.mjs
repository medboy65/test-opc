import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export function openSqlite(dataDirectory = fileURLToPath(new URL('../local-data/', import.meta.url))) {
  mkdirSync(dataDirectory, { recursive: true });
  const db = new DatabaseSync(join(dataDirectory, 'opportunity-bridge.sqlite'));
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('CREATE TABLE IF NOT EXISTS local_migrations (tag TEXT PRIMARY KEY)');
  const migrationsDirectory = new URL('../drizzle/', import.meta.url);
  const { entries } = JSON.parse(readFileSync(new URL('meta/_journal.json', migrationsDirectory), 'utf8'));
  const applied = db.prepare('SELECT tag FROM local_migrations WHERE tag = ?');
  const record = db.prepare('INSERT INTO local_migrations (tag) VALUES (?)');

  function transaction(work) {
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

  for (const { tag } of entries) {
    transaction(() => {
      if (applied.get(tag)) return;
      db.exec(readFileSync(new URL(tag + '.sql', migrationsDirectory), 'utf8'));
      record.run(tag);
    });
  }

  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...values) {
          return {
            first: () => statement.get(...values) ?? null,
            run: () => ({ meta: statement.run(...values) })
          };
        }
      };
    },
    batch(statements) {
      return transaction(() => statements.map(statement => statement.run()));
    },
    close: () => db.close()
  };
}
