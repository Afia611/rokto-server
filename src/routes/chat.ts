import { Router, type Request } from "express";
import {
  CHAT_ERROR_CODES,
  CHAT_LIMITS,
  CHAT_SOURCES,
  CHAT_SYSTEM_PROMPT,
  SUGGESTED_QUESTIONS,
  chatRequestSchema,
  classifyChatError,
  createGeminiGenerator,
  createRateLimiter,
  sanitizeModelReply,
  type ChatGenerator,
} from "../lib/chat.js";
import { HttpError, validationError } from "../lib/http-error.js";
import { formatZodIssues } from "../lib/schemas.js";

export interface ChatRouterOptions {
  /** Gemini API key. When omitted/blank, AI is disabled and 503 is returned. */
  apiKey?: string | null;
  model?: string;
  /**
   * Override the provider generator (used by tests). Pass `null` to force the
   * unavailable state even if a key is configured.
   */
  generator?: ChatGenerator | null;
  timeoutMs?: number;
  rateLimit?: {
    max?: number;
    windowMs?: number;
    now?: () => number;
  };
}

function clientKey(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

/**
 * Public Rokto Guide endpoint. Deliberately has no database dependency and no
 * auth middleware: only the validated `messages` array reaches the provider.
 * Nothing is stored after the response is sent.
 */
export function createChatRouter(options: ChatRouterOptions = {}): Router {
  const router = Router();
  const apiKey = options.apiKey?.trim() || null;
  const model = options.model?.trim() || "gemini-3.5-flash-lite";
  const timeoutMs = options.timeoutMs ?? CHAT_LIMITS.timeoutMs;

  let generator: ChatGenerator | null = null;
  if (options.generator !== undefined) {
    generator = options.generator;
  } else if (apiKey) {
    generator = createGeminiGenerator({ apiKey, model, timeoutMs });
  }

  const limiter = createRateLimiter({
    max: options.rateLimit?.max ?? CHAT_LIMITS.rateLimitMax,
    windowMs: options.rateLimit?.windowMs ?? CHAT_LIMITS.rateLimitWindowMs,
    now: options.rateLimit?.now,
  });

  const suggestedQuestions = {
    en: [...SUGGESTED_QUESTIONS.en],
    bn: [...SUGGESTED_QUESTIONS.bn],
  };
  const sources = CHAT_SOURCES.map((source) => ({ ...source }));

  router.post("/", async (req, res) => {
    const limit = limiter.check(clientKey(req));
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSeconds));
      throw new HttpError(
        429,
        CHAT_ERROR_CODES.rateLimited,
        "You are sending messages too quickly. Please wait a moment and try again.",
      );
    }

    const parsed = chatRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw validationError(formatZodIssues(parsed.error));
    }

    if (!generator) {
      throw new HttpError(
        503,
        CHAT_ERROR_CODES.unavailable,
        "Rokto Guide AI is not available right now. Please use the static FAQ below.",
      );
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rawReply: string;
    try {
      rawReply = await Promise.race([
        generator({
          model,
          systemInstruction: CHAT_SYSTEM_PROMPT,
          messages: parsed.data.messages,
          apiKey: apiKey ?? "",
          signal: controller.signal,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            const timeoutError = new Error("Chat request timed out");
            timeoutError.name = "TimeoutError";
            reject(timeoutError);
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      const mapped = classifyChatError(error);
      throw new HttpError(mapped.status, mapped.code, mapped.message);
    } finally {
      if (timer) clearTimeout(timer);
    }

    const reply = sanitizeModelReply(rawReply, apiKey);
    if (!reply) {
      throw new HttpError(
        502,
        CHAT_ERROR_CODES.provider,
        "Rokto Guide could not answer right now. Please try again, or use the static FAQ below.",
      );
    }

    res.json({
      mode: "ai",
      reply,
      suggestedQuestions,
      sources,
    });
  });

  return router;
}
