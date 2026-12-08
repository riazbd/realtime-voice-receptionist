import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import express, { type Request, type Response } from "express";
import { WebSocketServer } from "ws";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { loadConfig, ttsAssetsPresent } from "./config.js";
import { createLogger, type Logger } from "./logger.js";
import { createSttProvider } from "./providers/stt/index.js";
import type { SttProvider } from "./providers/stt/types.js";
import { createLlmProvider } from "./providers/llm/index.js";
import type { LlmProvider } from "./providers/llm/types.js";
import { createTtsProvider, logTtsHealth } from "./providers/tts/index.js";
import { PhraseCacheTts } from "./providers/tts/cache.js";
import { cacheablePhrases } from "./agent/phrases.js";
import type { TtsProvider } from "./providers/tts/types.js";
import {
  buildStreamTwiml,
  TwilioRestClient,
  TwilioSmsSender,
  twilioWire,
  verifyTwilioSignature,
} from "./providers/telephony/twilio.js";
import {
  encodeClientState,
  parseTelnyxWebhook,
  TelnyxCallControl,
  TelnyxRestClient,
  TelnyxSmsSender,
  telnyxWire,
  verifyTelnyxSignature,
} from "./providers/telephony/telnyx.js";
import { TwilioCallControl, TwilioWarmTransfer } from "./providers/telephony/warm-transfer.js";
import { CallRegistry, CarrierMediaSession, type CarrierTiming } from "./providers/telephony/media-session.js";
import type { SmsSender } from "./providers/telephony/types.js";
import type { ToolExecutor } from "./tools/executor.js";
import { createDatabase, type Database } from "./db/pool.js";
import { ToolRegistry } from "./tools/registry.js";
import { DashboardHub } from "./ws/dashboard.js";
import { PhoneSession, type BrowserCallTiming } from "./ws/phone.js";
import type { ServerMessage } from "../shared/protocol.js";

export interface RunningServer {
  server: Server;
  port: number;
  url: string;
  logger: Logger;
  stt: SttProvider;
  llm: LlmProvider;
  tts: TtsProvider;
  hub: DashboardHub;
  close(): Promise<void>;
}

const OutboundCallBody = z.object({
  to: z.string().min(7).max(24),
  patientName: z.string().max(80).optional(),
  appointmentLabel: z.string().max(160).optional(),
});

export async function startServer(
  config: AppConfig,
  overrides: {
    stt?: SttProvider;
    llm?: LlmProvider;
    tts?: TtsProvider;
    tools?: ToolExecutor;
    port?: number;
    /** Test hook: shorter silence / outbound-greeting timers on phone calls. */
    carrierTiming?: CarrierTiming;
    browserTiming?: BrowserCallTiming;
  } = {},
): Promise<RunningServer> {
  const logger = createLogger(config.logLevel);
  const hub = new DashboardHub(logger);
  const stt = overrides.stt ?? createSttProvider(config, logger);
  const llm = overrides.llm ?? createLlmProvider(config, logger);
  // Greeting, fillers and silence prompts are synthesized once and replayed.
  const phraseCache = overrides.tts
    ? null
    : new PhraseCacheTts(createTtsProvider(config, logger), cacheablePhrases(config.clinicName), logger);
  const tts = overrides.tts ?? phraseCache!;
  const db: Database | null = overrides.tools ? null : await createDatabase(config.databaseUrl, logger);
  const twilioClient =
    config.twilioAccountSid && config.twilioAuthToken
      ? new TwilioRestClient(config.twilioAccountSid, config.twilioAuthToken)
      : null;
  const telnyxClient = config.telnyxApiKey ? new TelnyxRestClient(config.telnyxApiKey) : null;
  const smsSender: SmsSender | null =
    twilioClient && config.twilioPhoneNumber
      ? new TwilioSmsSender(twilioClient, config.twilioPhoneNumber)
      : telnyxClient && config.telnyxPhoneNumber
        ? new TelnyxSmsSender(telnyxClient, config.telnyxPhoneNumber)
        : null;
  const tools: ToolExecutor = overrides.tools ?? new ToolRegistry(db!, config, logger, smsSender);
  const callRegistry = new CallRegistry();
  const warmTransfer =
    twilioClient && config.twilioPhoneNumber && config.twilioTransferNumber
      ? new TwilioWarmTransfer(twilioClient, {
          fromNumber: config.twilioPhoneNumber,
          staffNumber: config.twilioTransferNumber,
          logger,
        })
      : null;
  const twilioControl = twilioClient
    ? new TwilioCallControl(twilioClient, {
        transferNumber: config.twilioTransferNumber,
        mode: config.transferMode,
        publicBaseUrl: config.publicBaseUrl,
        warm: warmTransfer,
        logger,
      })
    : null;
  const telnyxControl = telnyxClient
    ? new TelnyxCallControl(telnyxClient, {
        transferNumber: config.telnyxTransferNumber,
        fromNumber: config.telnyxPhoneNumber,
      })
    : null;
  const startedAt = Date.now();

  const app = express();
  app.disable("x-powered-by");
  // Keep the raw bytes: Telnyx signs the exact body, not a re-serialized one.
  app.use(
    express.json({
      limit: "256kb",
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
      },
    }),
  );
  app.use(express.urlencoded({ extended: false }));

  app.get("/api/health", (_req, res) => {
    res.setHeader("cache-control", "no-store");
    res.json({
      ok: true,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      clinic: config.clinicName,
      tz: config.clinicTz,
      sttMode: typeof stt.openStream === "function" ? "streaming" : "utterance",
      twilioConfigured: Boolean(twilioClient?.configured && config.twilioPhoneNumber),
      twilioNumber: config.twilioPhoneNumber || null,
      telnyxConfigured: Boolean(telnyxClient?.configured && config.telnyxPhoneNumber),
      transferMode: config.transferMode,
      smsVia: smsSender?.name ?? "outbox_only",
      providers: {
        stt: { name: stt.name, model: stt.model },
        llm: {
          name: config.llmProvider,
          model: llmModelFor(config, config.llmProvider),
          ...(config.llmFallback
            ? { fallback: { name: config.llmFallback, model: llmModelFor(config, config.llmFallback) } }
            : {}),
        },
        tts: {
          name: config.ttsProvider,
          ...(config.ttsProvider === "deepgram" ? { transport: config.deepgramTtsTransport } : {}),
          model:
            config.ttsProvider === "deepgram"
              ? config.deepgramTtsModel
              : config.ttsProvider === "kokoro"
                ? config.kokoroVoice
                : config.piperModel,
        },
      },
      ttsAssetsPresent: ttsAssetsPresent(config),
    });
  });

  app.get("/api/clinic/state", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    if (!db) {
      res.json({
        dbConnected: false,
        providers: [],
        appointments: [],
        patients: [],
        messages: [],
        smsOutbox: [],
        calls: [],
        stats: hub.stats,
      });
      return;
    }

    const [providers, appointments, patients, messages, smsOutbox, calls] = await Promise.all([
      db.query("SELECT id, name, specialty FROM providers ORDER BY name"),
      db.query(
        `SELECT a.id, a.provider_id, p.name AS provider_name, a.patient_name, a.patient_phone,
                a.starts_at, a.duration_min, a.status, a.reason, a.created_at
         FROM appointments a
         JOIN providers p ON p.id = a.provider_id
         ORDER BY a.starts_at ASC
         LIMIT 50`,
      ),
      db.query("SELECT id, name, phone, notes FROM patients ORDER BY created_at DESC LIMIT 20"),
      db.query("SELECT id, name, phone, message, status, created_at FROM messages_inbox ORDER BY created_at DESC LIMIT 20"),
      db.query("SELECT id, phone, message, status, created_at FROM sms_outbox ORDER BY created_at DESC LIMIT 20"),
      db.query("SELECT id, started_at, ended_at, caller_number, outcome, failure_count FROM calls ORDER BY started_at DESC LIMIT 20"),
    ]);

    res.json({
      dbConnected: true,
      providers: providers.rows,
      appointments: appointments.rows,
      patients: patients.rows,
      messages: messages.rows,
      smsOutbox: smsOutbox.rows,
      calls: calls.rows,
      stats: hub.stats,
    });
  });

  app.post("/api/appointments/:id/cancel", async (req, res) => {
    if (!db) {
      res.status(503).json({ error: "database_unavailable" });
      return;
    }
    const parsedId = z.string().uuid().safeParse(req.params.id);
    if (!parsedId.success) {
      res.status(400).json({ error: "invalid_appointment_id" });
      return;
    }
    const result = await db.query(
      "UPDATE appointments SET status = 'cancelled', updated_at = now() WHERE id = $1 AND status IN ('booked','confirmed') RETURNING id",
      [parsedId.data],
    );
    if (!result.rowCount) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    hub.publish({ kind: "clinic_updated", reason: "appointment_cancelled", at: new Date().toISOString() });
    res.json({ ok: true, id: parsedId.data });
  });

  app.post("/api/calls/outbound", async (req, res) => {
    const parsed = OutboundCallBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    const { to, patientName, appointmentLabel } = parsed.data;
    if (!twilioClient?.configured || !config.twilioPhoneNumber) {
      res.status(200).json({
        ok: true,
        mode: "simulated",
        message: "No call placed: set the Twilio credentials in .env to call a real phone.",
        greeting: buildOutboundGreeting(config.clinicName, patientName, appointmentLabel),
      });
      return;
    }

    const baseUrl = resolveBaseUrl(req, config);
    const twimlUrl = new URL(`${baseUrl}/twilio/outbound-twiml`);
    if (patientName) twimlUrl.searchParams.set("patientName", patientName);
    if (appointmentLabel) twimlUrl.searchParams.set("appointmentLabel", appointmentLabel);

    try {
      const created = await twilioClient.createOutboundCall({
        to,
        from: config.twilioPhoneNumber,
        url: twimlUrl.toString(),
        statusCallback: `${baseUrl}/twilio/status`,
        amdCallback: `${baseUrl}/twilio/amd`,
      });
      res.json({ ok: true, mode: "twilio", callSid: created.sid, status: created.status });
    } catch (error) {
      logger.warn("outbound call failed", { error: String(error) });
      res.status(502).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/twilio/voice", (req, res) => {
    if (!validateTwilioWebhook(req, res, config)) return;
    const baseUrl = resolveBaseUrl(req, config);
    const wsUrl = baseUrl.replace(/^http/i, "ws") + "/ws/twilio";
    const callerNumber = typeof req.body?.From === "string" ? req.body.From : undefined;
    const callSid = typeof req.body?.CallSid === "string" ? req.body.CallSid : undefined;
    res.type("text/xml").send(buildStreamTwiml({ wsUrl, callerNumber, callSid, direction: "inbound" }));
  });

  app.post("/twilio/outbound-twiml", (req, res) => {
    if (!validateTwilioWebhook(req, res, config)) return;
    const baseUrl = resolveBaseUrl(req, config);
    const wsUrl = baseUrl.replace(/^http/i, "ws") + "/ws/twilio";
    const callerNumber = typeof req.body?.To === "string" ? req.body.To : undefined;
    const callSid = typeof req.body?.CallSid === "string" ? req.body.CallSid : undefined;
    const patientName = typeof req.query.patientName === "string" ? req.query.patientName : undefined;
    const appointmentLabel = typeof req.query.appointmentLabel === "string" ? req.query.appointmentLabel : undefined;
    const customGreeting = buildOutboundGreeting(config.clinicName, patientName, appointmentLabel);
    res.type("text/xml").send(
      buildStreamTwiml({
        wsUrl,
        callerNumber,
        callSid,
        direction: "outbound",
        customGreeting,
        amd: true,
        patientName,
        appointmentLabel,
      }),
    );
  });

  // Async answering machine detection verdict for outbound calls.
  app.post("/twilio/amd", (req, res) => {
    if (!validateTwilioWebhook(req, res, config)) return;
    const callSid = typeof req.body?.CallSid === "string" ? req.body.CallSid : "";
    const answeredBy = typeof req.body?.AnsweredBy === "string" ? req.body.AnsweredBy : undefined;
    logger.info("twilio amd result", {
      answeredBy,
      detectionMs: req.body?.MachineDetectionDuration,
      liveSession: callRegistry.get(callSid) !== undefined,
    });
    callRegistry.get(callSid)?.onAnsweredBy(answeredBy);
    res.status(204).end();
  });

  // Warm transfer: staff leg answered -> brief them and ask for a key press.
  app.post("/twilio/transfer/whisper", (req, res) => {
    if (!validateTwilioWebhook(req, res, config)) return;
    const room = typeof req.query.room === "string" ? req.query.room : "";
    res.type("text/xml").send(warmTransfer ? warmTransfer.whisperTwiml(room) : "<Response><Hangup/></Response>");
  });

  app.post("/twilio/transfer/accept", (req, res) => {
    if (!validateTwilioWebhook(req, res, config)) return;
    const room = typeof req.query.room === "string" ? req.query.room : "";
    const digits = typeof req.body?.Digits === "string" ? req.body.Digits : undefined;
    res.type("text/xml").send(warmTransfer ? warmTransfer.accept(room, digits) : "<Response><Hangup/></Response>");
  });

  app.post("/twilio/transfer/status", (req, res) => {
    if (!validateTwilioWebhook(req, res, config)) return;
    const room = typeof req.query.room === "string" ? req.query.room : "";
    const callStatus = typeof req.body?.CallStatus === "string" ? req.body.CallStatus : undefined;
    void warmTransfer?.onStaffStatus(room, callStatus);
    res.status(204).end();
  });

  // Telnyx Call Control webhooks: answer inbound calls straight onto our media stream.
  app.post("/telnyx/webhook", (req, res) => {
    if (config.telnyxPublicKey) {
      const valid = verifyTelnyxSignature({
        publicKey: config.telnyxPublicKey,
        rawBody: (req as Request & { rawBody?: Buffer }).rawBody ?? "",
        signature: req.header("telnyx-signature-ed25519"),
        timestamp: req.header("telnyx-timestamp"),
      });
      if (!valid) {
        res.status(403).send("Invalid Telnyx signature");
        return;
      }
    }
    // Acknowledge fast; Telnyx retries slow webhooks.
    res.status(200).end();

    const event = parseTelnyxWebhook(req.body);
    if (!event || !telnyxClient) return;
    logger.info("telnyx webhook", { eventType: event.eventType, direction: event.direction });
    if (event.eventType === "call.initiated" && event.direction === "incoming") {
      const wsUrl = resolveBaseUrl(req, config).replace(/^http/i, "ws") + "/ws/telnyx";
      void telnyxClient
        .answerWithStream(event.callControlId, {
          streamUrl: wsUrl,
          clientState: encodeClientState({ callerNumber: event.from ?? "", direction: "inbound" }),
        })
        .catch((error) => logger.warn("telnyx answer failed", { error: String(error) }));
    }
  });

  app.post("/twilio/status", (req, res) => {
    if (!validateTwilioWebhook(req, res, config)) return;
    logger.info("twilio status callback", {
      callStatus: req.body?.CallStatus,
      answeredBy: req.body?.AnsweredBy,
    });
    res.status(204).end();
  });

  const webRoot = path.resolve(process.cwd(), "dist/web");
  if (existsSync(webRoot)) {
    app.use(express.static(webRoot, { index: "index.html" }));
  } else {
    app.get("/", (_req, res) => {
      res.type("text/html").send(
        `<!doctype html><meta charset="utf-8"><title>Riley's server</title>
         <body style="font-family:system-ui;max-width:40rem;margin:4rem auto;line-height:1.6">
         <h1>Riley's server is running</h1>
         <p>In development the page is served by Vite: <a href="http://localhost:5173">open localhost:5173</a> to call Riley.</p>
         <p>To serve everything from this port, run <code>npm run build</code> and restart.</p>
         </body>`,
      );
    });
  }

  const httpServer = createServer(app);
  const phoneWss = new WebSocketServer({ noServer: true });
  const dashboardWss = new WebSocketServer({ noServer: true });
  const twilioWss = new WebSocketServer({ noServer: true });
  const telnyxWss = new WebSocketServer({ noServer: true });

  phoneWss.on("connection", (socket, request) => {
    new PhoneSession(socket, { config, logger, stt, llm, tts, hub, tools, db, timing: overrides.browserTiming });
    logger.debug("phone client connected", { remote: request.socket.remoteAddress });
  });

  dashboardWss.on("connection", (socket) => hub.add(socket));

  const sessionDeps = {
    config,
    logger,
    stt,
    llm,
    tts,
    hub,
    tools,
    db,
    registry: callRegistry,
    timing: overrides.carrierTiming,
  };

  twilioWss.on("connection", (socket) => {
    new CarrierMediaSession(socket, {
      ...sessionDeps,
      wire: twilioWire,
      control: twilioControl,
      callbackNumber: config.twilioPhoneNumber || undefined,
    });
    logger.info("twilio media stream connected");
  });

  telnyxWss.on("connection", (socket) => {
    new CarrierMediaSession(socket, {
      ...sessionDeps,
      wire: telnyxWire,
      control: telnyxControl,
      callbackNumber: config.telnyxPhoneNumber || undefined,
    });
    logger.info("telnyx media stream connected");
  });

  httpServer.on("upgrade", (request, socket, head) => {
    const pathname = safePathname(request.url);
    if (pathname === "/ws/phone") {
      phoneWss.handleUpgrade(request, socket, head, (ws) => {
        // `clients` already counts this socket. Over the cap, tell the caller the line is busy
        // in words the page can show, rather than refusing the upgrade with a bare error.
        if (phoneWss.clients.size > config.maxWebCalls) {
          logger.warn("browser call refused: line busy", { active: phoneWss.clients.size - 1 });
          ws.send(JSON.stringify({ type: "call_ended", callId: "", reason: "busy" } satisfies ServerMessage));
          ws.close(1013, "busy");
          return;
        }
        phoneWss.emit("connection", ws, request);
      });
    } else if (pathname === "/ws/dashboard") {
      dashboardWss.handleUpgrade(request, socket, head, (ws) => dashboardWss.emit("connection", ws, request));
    } else if (!config.carrierStreams && (pathname === "/ws/twilio" || pathname === "/ws/telnyx")) {
      socket.destroy();
    } else if (pathname === "/ws/twilio") {
      twilioWss.handleUpgrade(request, socket, head, (ws) => twilioWss.emit("connection", ws, request));
    } else if (pathname === "/ws/telnyx") {
      telnyxWss.handleUpgrade(request, socket, head, (ws) => telnyxWss.emit("connection", ws, request));
    } else {
      socket.destroy();
    }
  });

  const port = overrides.port ?? config.port;
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, config.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  logger.info("server listening", { url: `http://${config.host}:${actualPort}`, stt: stt.name });
  void logTtsHealth(tts, logger);
  void phraseCache?.prewarm();

  return {
    server: httpServer,
    port: actualPort,
    url: `http://${config.host}:${actualPort}`,
    logger,
    stt,
    llm,
    tts,
    hub,
    close: async () => {
      for (const client of phoneWss.clients) client.terminate();
      for (const client of dashboardWss.clients) client.terminate();
      for (const client of twilioWss.clients) client.terminate();
      for (const client of telnyxWss.clients) client.terminate();
      phoneWss.close();
      dashboardWss.close();
      twilioWss.close();
      telnyxWss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await db?.close();
    },
  };
}

function buildOutboundGreeting(clinic: string, patientName?: string, appointmentLabel?: string): string {
  const who = patientName ? `for ${patientName}` : "";
  const when = appointmentLabel ? ` about your upcoming appointment on ${appointmentLabel}` : "";
  return `Hi, this is Riley calling from ${clinic} ${who}${when}. Do you have a quick moment to confirm or reschedule?`.replace(/\s+/g, " ");
}

function resolveBaseUrl(req: Request, config: AppConfig): string {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const proto = (req.headers["x-forwarded-proto"] as string | undefined) || req.protocol || "http";
  const host = (req.headers["x-forwarded-host"] as string | undefined) || req.get("host") || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

function validateTwilioWebhook(req: Request, res: Response, config: AppConfig): boolean {
  if (!config.twilioValidateSignature || !config.twilioAuthToken) return true;
  const signature = req.header("x-twilio-signature");
  const fullUrl = `${resolveBaseUrl(req, config)}${req.originalUrl}`;
  const valid = verifyTwilioSignature(config.twilioAuthToken, fullUrl, (req.body ?? {}) as Record<string, unknown>, signature);
  if (!valid) {
    res.status(403).send("Invalid Twilio signature");
    return false;
  }
  return true;
}

function safePathname(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? "/", "http://localhost").pathname;
  } catch {
    return "/";
  }
}

export function configFromEnv(): AppConfig {
  return loadConfig();
}

function llmModelFor(config: AppConfig, provider: AppConfig["llmProvider"]): string {
  if (provider === "gemini") return config.geminiModel;
  if (provider === "openai") return config.openaiModel;
  if (provider === "scripted") return "scripted";
  return config.llmModel;
}
