import "dotenv/config";
import { loadConfig } from "../config.js";
import { createLogger } from "../logger.js";
import { createDatabase } from "./pool.js";

/**
 * Put the demo clinic back to its starting state: clears bookings, messages,
 * call history and metrics, then re-runs the migrations so the seed patients
 * and appointments come back. Providers are kept.
 */
const config = loadConfig();
const logger = createLogger(config.logLevel);
let db = await createDatabase(config.databaseUrl, logger);
await db.query(
  `TRUNCATE appointments, patients, idempotency_keys, confirmation_tokens, calls,
            turn_metrics, messages_inbox, sms_outbox RESTART IDENTITY CASCADE`,
);
await db.close();
db = await createDatabase(config.databaseUrl, logger);
await db.close();
logger.info("demo data reset");
