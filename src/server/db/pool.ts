import pg from "pg";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "../logger.js";

const { Pool } = pg;
export type PoolClient = pg.PoolClient;

export interface Database {
  pool: pg.Pool;
  query: pg.Pool["query"];
  tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function createDatabase(databaseUrl: string, logger: Logger): Promise<Database> {
  const pool = new Pool({ connectionString: databaseUrl, max: 5 });

  try {
    const client = await pool.connect();
    client.release();
  } catch (error) {
    await pool.end().catch(() => {});
    throw new Error(
      `Could not connect to PostgreSQL at ${redact(databaseUrl)}. ` +
        `Start it with \`npm run db:up\` (Docker Desktop must be running). ` +
        `Original error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  await migrate(pool, logger);

  return {
    pool,
    query: pool.query.bind(pool) as pg.Pool["query"],
    tx: async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function migrate(pool: pg.Pool, logger: Logger): Promise<void> {
  const dir = path.resolve(process.cwd(), "db");
  const files = (await readdir(dir)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    const sql = await readFile(path.join(dir, file), "utf8");
    const statements = sql
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.startsWith("--"));
    for (const stmt of statements) {
      try {
        await pool.query(stmt);
        logger.debug("migration statement applied", { file, stmt: stmt.slice(0, 60) });
      } catch (error) {
        const msg = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
        throw new Error(`Migration ${file} failed: ${msg}`);
      }
    }
    logger.info("migration applied", { file });
  }
}

function redact(url: string): string {
  return url.replace(/:\/\/([^:]+):[^@]+@/, "://$1:***@");
}
