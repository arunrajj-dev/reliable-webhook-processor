import { readdir, readFile } from "node:fs/promises";
import { createPool, transaction } from "../src/database.js";
import { z } from "zod";

const pool = createPool(
  z.url({ protocol: /^postgres(ql)?$/ }).parse(process.env.DATABASE_URL),
);
try {
  const client = await pool.connect();
  try {
    const directory = new URL("../db/migrations/", import.meta.url);
    const files = (await readdir(directory))
      .filter((name) => /^\d+_.*\.sql$/.test(name))
      .sort();
    await transaction(client, async () => {
      await client.query("SELECT pg_advisory_xact_lock(40833210)");
      await client.query(
        "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)",
      );
      for (const name of files) {
        const result = await client.query(
          "SELECT 1 FROM schema_migrations WHERE name = $1",
          [name],
        );
        if (result.rowCount) continue;
        await client.query(await readFile(new URL(name, directory), "utf8"));
        await client.query("INSERT INTO schema_migrations VALUES ($1)", [name]);
        console.log("Applied", name);
      }
    });
  } finally {
    client.release();
  }
} finally {
  await pool.end();
}
