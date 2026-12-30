import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupRuntimeData, reconcileRuntimeCounters } from "../functions/_lib/abuse/maintenance.ts";
import { createTursoD1Database } from "../server/turso-d1.ts";

function tursoConfig(environment: NodeJS.ProcessEnv): { url: string; authToken?: string } {
  const url = String(environment.TURSO_DATABASE_URL || "").trim();
  const authToken = String(environment.TURSO_AUTH_TOKEN || "").trim();
  if (!url) throw new Error("Missing TURSO_DATABASE_URL.");
  if (!authToken && !url.startsWith("file:") && url !== ":memory:") {
    throw new Error("Missing TURSO_AUTH_TOKEN for remote Turso URL.");
  }
  return authToken ? { url, authToken } : { url };
}

async function main(): Promise<void> {
  const config = tursoConfig(process.env);
  const db = createTursoD1Database(config);
  const now = Date.now();
  const cleanup = await cleanupRuntimeData(db, now);
  const reconciliation = await reconcileRuntimeCounters(db, now);
  console.log(JSON.stringify({
    event: "turso_runtime_maintenance_completed",
    ...cleanup,
    ...reconciliation,
  }));
}

const invokedPath = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
if (invokedPath) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
