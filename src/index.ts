import { createApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { closeDatabase, connectToDatabase, getDb } from "./db/mongo.js";
import { ensureFundingIndexes } from "./lib/funding.js";
import { ensureDonationRequestIndexes } from "./lib/donation.js";

async function main(): Promise<void> {
  const env = loadEnv();
  await connectToDatabase();
  await ensureDonationRequestIndexes(getDb());
  await ensureFundingIndexes(getDb());

  const app = createApp();
  const server = app.listen(env.port, () => {
    console.log(
      `[server] Rokto API listening on port ${env.port} (${env.nodeEnv})`,
    );
    console.log(`[server] Verifying Better Auth JWTs from ${env.betterAuthUrl}`);
    console.log(`[server] CORS allowlist: ${env.corsOrigins.join(", ")}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, closing server.`);

    const forceExit = setTimeout(() => {
      console.error("[server] Graceful shutdown timed out; forcing exit.");
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    server.close((closeError) => {
      closeDatabase()
        .then(() => {
          if (closeError) {
            console.error("[server] Error while closing HTTP server:", closeError);
            process.exit(1);
          }
          console.log("[server] Shutdown complete.");
          process.exit(0);
        })
        .catch((dbError: unknown) => {
          console.error("[server] Error while closing MongoDB connection:", dbError);
          process.exit(1);
        });
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error: unknown) => {
  console.error(
    "[server] Failed to start:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
