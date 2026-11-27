import pg from "pg";
import type { PoolClient } from "pg";

export function createPool(connectionString: string, max = 12) {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
    idle_in_transaction_session_timeout: 10000,
  });
  pool.on("error", () =>
    console.error(JSON.stringify({ action: "idle_database_connection_error" })),
  );
  return pool;
}

export async function transaction<T>(
  client: PoolClient,
  operation: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await operation();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original failure. node-postgres discards broken connections.
    }
    throw error;
  }
}
