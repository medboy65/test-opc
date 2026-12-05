import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';

const migrations = new URL('./postgres/', import.meta.url);
const transactionsToRetry = new Set(['40001', '40P01']);

function databaseConfig(databaseUrl) {
  try {
    const url = new URL(databaseUrl);
    const database = decodeURIComponent(url.pathname.slice(1));
    if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
        !url.hostname || !url.username || !url.password || !database || url.hash) {
      throw new Error('Invalid PostgreSQL connection information.');
    }
    return {
      host: url.hostname,
      port: url.port ? Number(url.port) : 5432,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database,
      ssl: { rejectUnauthorized: true },
      enableChannelBinding: true,
      max: 4,
      connectionTimeoutMillis: 12000,
      idleTimeoutMillis: 10000,
      query_timeout: 15000
    };
  } catch {
    throw new Error('Set DATABASE_URL to a complete PostgreSQL connection string.');
  }
}

async function transaction(pool, begin, work) {
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query(begin);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

async function migrate(pool) {
  await transaction(pool, 'BEGIN', async client => {
    // Use a transaction lock so rolling deploys cannot apply the same migration at once.
    await client.query('SELECT pg_advisory_xact_lock($1)', [65413354]);
    await client.query('CREATE TABLE IF NOT EXISTS opportunity_bridge_migrations (name TEXT PRIMARY KEY)');
    const files = readdirSync(migrations).filter(name => name.endsWith('.sql')).sort();
    for (const file of files) {
      const applied = await client.query('SELECT 1 FROM opportunity_bridge_migrations WHERE name = $1', [file]);
      if (applied.rowCount) continue;
      await client.query(readFileSync(new URL(file, migrations), 'utf8'));
      await client.query('INSERT INTO opportunity_bridge_migrations (name) VALUES ($1)', [file]);
    }
  });
}

export async function openPostgres(databaseUrl) {
  const pool = new pg.Pool(databaseConfig(databaseUrl));
  pool.on('error', () => console.error('A database connection closed unexpectedly.'));
  try {
    await migrate(pool);
  } catch (error) {
    await pool.end();
    const code = /^[A-Z0-9_]{3,40}$/.test(error.code ?? '') ? ` (${error.code})` : '';
    throw new Error(`PostgreSQL startup failed${code}. Check DATABASE_URL and database availability.`);
  }

  const boundQueries = new WeakMap();
  return {
    prepare(sql) {
      // The shared API uses question marks only for placeholders in fixed SQL.
      let index = 0;
      const text = sql.replace(/\?/g, () => '$' + ++index);
      return {
        bind(...values) {
          const query = { text, values };
          const bound = {
            first: async () => (await pool.query(query)).rows[0] ?? null,
            run: async () => ({ meta: { changes: (await pool.query(query)).rowCount } })
          };
          boundQueries.set(bound, query);
          return bound;
        }
      };
    },
    async batch(statements) {
      // Password-reset batches read and consume a token. A competing reset waits or retries.
      for (let attempt = 1; ; attempt++) {
        try {
          return await transaction(pool, 'BEGIN ISOLATION LEVEL SERIALIZABLE', async client => {
            const results = [];
            for (const statement of statements) {
              const query = boundQueries.get(statement);
              if (!query) throw new Error('A batch statement must be bound to this database.');
              const result = await client.query(query);
              results.push({ meta: { changes: result.rowCount } });
            }
            return results;
          });
        } catch (error) {
          if (attempt === 3 || !transactionsToRetry.has(error.code)) throw error;
        }
      }
    },
    close: () => pool.end()
  };
}
