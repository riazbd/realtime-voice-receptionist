import "dotenv/config";
import { loadConfig } from "../config.js";
import { createLogger } from "../logger.js";
import { createDatabase } from "./pool.js";

const config = loadConfig();
const logger = createLogger(config.logLevel);
const db = await createDatabase(config.databaseUrl, logger);
await db.close();
logger.info("database migrations complete");
