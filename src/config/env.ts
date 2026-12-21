import dotenv from "dotenv";
import { z } from "zod";

export type NodeEnv = "development" | "test" | "production";

/** Cost-efficient default for Rokto Guide; override with GEMINI_MODEL. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

const optionalTrimmedString = (maxLength: number) =>
  z.preprocess(
    (value) =>
      typeof value === "string" && value.trim() === "" ? undefined : value,
    z
      .string()
      .trim()
      .max(maxLength, `Must be ${maxLength} characters or fewer.`)
      .optional(),
  );

export interface ServerEnv {
  nodeEnv: NodeEnv;
  port: number;
  mongodbUri: string;
  mongodbDbName: string;
  /** Origin (or base URL, no trailing slash) of the Better Auth app. JWT `iss` + `aud`. */
  betterAuthUrl: string;
  /** Explicit browser origins allowed by CORS. */
  corsOrigins: string[];
  /**
   * Optional Gemini credentials for Rokto Guide. Server-only: never sent to
   * the browser or logged. When absent, /api/chat responds 503 AI_UNAVAILABLE
   * and the client falls back to its static FAQ; every other feature works.
   */
  geminiApiKey: string | null;
  geminiModel: string;
  sslStoreId: string | null;
  sslPassword: string | null;
  serverUrl: string;
}

const rawEnvSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce
    .number({ error: "PORT must be a number." })
    .int("PORT must be a whole number.")
    .min(1, "PORT must be between 1 and 65535.")
    .max(65535, "PORT must be between 1 and 65535.")
    .default(5000),
  MONGODB_URI: z.string().trim().min(1, "MONGODB_URI is required."),
  MONGODB_DB_NAME: z.string().trim().min(1, "MONGODB_DB_NAME is required."),
  BETTER_AUTH_URL: z.string().trim().min(1, "BETTER_AUTH_URL is required."),
  CORS_ORIGINS: z.string().trim().min(1, "CORS_ORIGINS is required."),
  // Optional AI configuration. Missing or blank values disable the AI route
  // gracefully instead of failing startup.
  GEMINI_API_KEY: optionalTrimmedString(512),
  GEMINI_MODEL: optionalTrimmedString(100),
  SSLCOMMERZ_STORE_ID: optionalTrimmedString(100),
  SSLCOMMERZ_STORE_PASSWORD: optionalTrimmedString(200),
  SSLCOMMERZ_IS_LIVE: z.enum(["false"]).default("false"),
  SERVER_URL: optionalTrimmedString(255),
});

/**
 * Mirrors the client's `normalizeBaseUrl`: trims whitespace and trailing
 * slashes, and requires an http(s) URL so issuer/audience strings match the
 * Better Auth JWT plugin exactly.
 */
export function normalizeBaseUrl(value: string, label = "BETTER_AUTH_URL"): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid ${label} "${value}". Expected something like https://example.com`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${label} "${value}". Only http and https are supported.`);
  }
  return trimmed;
}

function parseOriginEntry(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "*") {
    throw new Error(
      'CORS_ORIGINS must list explicit origins; "*" is not allowed. Example: "http://localhost:3000,https://your-app.vercel.app"',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `CORS_ORIGINS contains an invalid origin "${value}". Expected entries like https://your-app.vercel.app`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `CORS_ORIGINS contains an unsupported origin "${value}". Only http and https are allowed.`,
    );
  }
  return parsed.origin;
}

function parseCorsOrigins(raw: string): string[] {
  const origins = new Set<string>();
  for (const entry of raw.split(",")) {
    if (entry.trim().length === 0) continue;
    origins.add(parseOriginEntry(entry));
  }
  if (origins.size === 0) {
    throw new Error("CORS_ORIGINS must contain at least one allowed origin.");
  }
  return [...origins];
}

let cachedEnv: ServerEnv | null = null;
let dotenvLoaded = false;

/**
 * Loads `.env` (when present) and validates the environment. Called
 * explicitly at startup and by the promote-admin script so importing modules
 * never triggers side effects.
 */
export function loadEnv(options: { loadDotenv?: boolean } = {}): ServerEnv {
  if (cachedEnv) return cachedEnv;

  if (options.loadDotenv !== false && !dotenvLoaded) {
    dotenv.config({ quiet: true });
    dotenvLoaded = true;
  }

  const parsed = rawEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("\n");
    throw new Error(
      `Invalid environment configuration:\n${issues}\nCopy .env.example to .env and fill in real values.`,
    );
  }

  const value = parsed.data;
  cachedEnv = {
    nodeEnv: value.NODE_ENV,
    port: value.PORT,
    mongodbUri: value.MONGODB_URI,
    mongodbDbName: value.MONGODB_DB_NAME,
    betterAuthUrl: normalizeBaseUrl(value.BETTER_AUTH_URL),
    corsOrigins: parseCorsOrigins(value.CORS_ORIGINS),
    geminiApiKey: value.GEMINI_API_KEY ?? null,
    geminiModel: value.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL,
    sslStoreId: value.SSLCOMMERZ_STORE_ID ?? null,
    sslPassword: value.SSLCOMMERZ_STORE_PASSWORD ?? null,
    serverUrl: normalizeBaseUrl(value.SERVER_URL ?? `http://localhost:${value.PORT}`, "SERVER_URL"),
  };
  return cachedEnv;
}

/** Returns the validated environment, loading it on first access. */
export function getEnv(): ServerEnv {
  return loadEnv();
}

/** Clears the cached environment (used by tests). */
export function resetEnvCache(): void {
  cachedEnv = null;
}
