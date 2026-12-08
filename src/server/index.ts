import "dotenv/config";
import { existsSync } from "node:fs";
import { loadConfig } from "./config.js";
import { startServer } from "./app.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(`\n[config] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }

  const app = await startServer(config);

  console.log("");
  console.log("  Dental receptionist is running");
  console.log(`  Backend:          ${app.url}`);
  console.log(
    existsSync("dist/web/index.html")
      ? `  Call Riley:       ${app.url}`
      : "  Call Riley:       http://localhost:5173   (npm run dev)",
  );
  console.log(`  STT:              ${app.stt.name} / ${app.stt.model}`);
  console.log("");

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.logger.info("shutting down", { signal });
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error("failed to start server:", error);
  process.exit(1);
});
