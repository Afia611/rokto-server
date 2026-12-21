import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import type { Db } from "mongodb";
import { createSandboxGateway, type FundingGateway } from "./lib/funding.js";
import { createFundingRouter } from "./routes/funding.js";
import { getEnv } from "./config/env.js";
import { getDb } from "./db/mongo.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { createChatRouter, type ChatRouterOptions } from "./routes/chat.js";
import { createDashboardRouter } from "./routes/dashboard.js";
import { createDonationRequestsRouter } from "./routes/donation-requests.js";
import { createHealthRouter } from "./routes/health.js";
import { createMeRouter } from "./routes/me.js";
import { createPublicRouter } from "./routes/public.js";
import { createUsersRouter } from "./routes/users.js";

export interface AppOptions {
  /** Optional overrides for the public Rokto Guide chat route (tests). */
  chat?: ChatRouterOptions;
  funding?: FundingGateway;
}

/**
 * CORS allowlist. Requests without an Origin header (curl, health probes,
 * server-to-server) are allowed without CORS headers; browser requests from
 * unlisted origins get no Access-Control-Allow-Origin header.
 */
function buildCorsOptions(allowedOrigins: string[]): cors.CorsOptions {
  const allowed = new Set(allowedOrigins);
  return {
    origin(origin, callback) {
      if (!origin) {
        callback(null, false);
        return;
      }
      callback(null, allowed.has(origin));
    },
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "Accept"],
    credentials: false,
    maxAge: 600,
  };
}

/**
 * Builds the Express application. `db` defaults to the shared connection
 * (connected at startup in index.ts) and can be injected by tests.
 */
export function createApp(
  db: Db = getDb(),
  options: AppOptions = {},
): Express {
  const env = getEnv();
  const app = express();

  app.disable("x-powered-by");
  app.use(helmet());
  app.use(cors(buildCorsOptions(env.corsOrigins)));
  app.use(express.json({ limit: "32kb" }));

  app.use("/health", createHealthRouter(db));
  app.use("/api/me", createMeRouter(db));
  app.use("/api/public", createPublicRouter(db));
  app.use("/api/users", createUsersRouter(db));
  app.use("/api/donation-requests", createDonationRequestsRouter(db));
  app.use("/api/dashboard", createDashboardRouter(db));
  const gateway = options.funding ?? (env.sslStoreId && env.sslPassword ? createSandboxGateway({ storeId: env.sslStoreId, password: env.sslPassword, serverUrl: env.serverUrl }) : null);
  app.use("/api/funding", createFundingRouter(db, env.betterAuthUrl, gateway));
  app.use(
    "/api/chat",
    createChatRouter({
      apiKey: env.geminiApiKey,
      model: env.geminiModel,
      ...options.chat,
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
