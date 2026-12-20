import type { NextFunction, Request, Response } from "express";
import { HttpError } from "../lib/http-error.js";

interface BodyParserError {
  type?: string;
  status?: number;
}

/** Unmatched routes return the standard JSON error envelope. */
export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: {
      code: "NOT_FOUND",
      message: `No route matches ${req.method} ${req.path}.`,
    },
  });
}

/**
 * Central error handler. Known `HttpError`s and body-parser failures become
 * the `{ error: { code, message, details? } }` shape; everything else is
 * logged and returned as a generic 500 without leaking internals.
 */
export function errorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (res.headersSent) return;

  if (error instanceof HttpError) {
    res.status(error.status).json({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details && error.details.length > 0
          ? { details: error.details }
          : {}),
      },
    });
    return;
  }

  const parserError =
    typeof error === "object" && error !== null
      ? (error as BodyParserError)
      : null;
  const parserType = typeof parserError?.type === "string" ? parserError.type : "";

  if (parserType === "entity.parse.failed") {
    res.status(400).json({
      error: {
        code: "INVALID_JSON",
        message: "The request body must be valid JSON.",
      },
    });
    return;
  }

  if (parserType === "entity.too.large" || parserError?.status === 413) {
    res.status(413).json({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "The request body is too large.",
      },
    });
    return;
  }

  if (
    parserType.startsWith("charset.") ||
    parserType.startsWith("encoding.") ||
    parserType.startsWith("request.")
  ) {
    res.status(400).json({
      error: {
        code: "BAD_REQUEST",
        message: "The request could not be parsed.",
      },
    });
    return;
  }

  console.error("[error] Unhandled error:", error);
  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "Something went wrong on the server. Please try again.",
    },
  });
}
