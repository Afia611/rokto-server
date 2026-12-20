import type { NextFunction, Request, RequestHandler, Response } from "express";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { Db } from "mongodb";
import { getEnv } from "../config/env.js";
import type { UserRole } from "../lib/blood.js";
import { forbidden, HttpError, unauthenticated } from "../lib/http-error.js";
import type { PublicUser } from "../lib/serialize-user.js";
import { findUserDocumentById, toPublicUser } from "../lib/users.js";

const JWT_ALGORITHM = "EdDSA";
const JWKS_PATH = "/api/auth/jwks";

type RemoteJwkSet = ReturnType<typeof createRemoteJWKSet>;

let cachedJwks: { url: string; set: RemoteJwkSet } | null = null;

/** Lazily created, cached remote JWK set pointing at Better Auth's JWKS. */
function getJwks(): RemoteJwkSet {
  const { betterAuthUrl } = getEnv();
  const url = `${betterAuthUrl}${JWKS_PATH}`;
  if (!cachedJwks || cachedJwks.url !== url) {
    cachedJwks = {
      url,
      set: createRemoteJWKSet(new URL(url), { timeoutDuration: 5_000 }),
    };
  }
  return cachedJwks.set;
}

function readBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * Verifies signature (via Better Auth JWKS), expiry, issuer, audience and
 * subject. Only identity (`sub`) is taken from the token; role and status are
 * always read from the database afterwards.
 */
export async function verifyAccessToken(token: string): Promise<JWTPayload> {
  const { betterAuthUrl } = getEnv();
  try {
    const { payload } = await jwtVerify(token, getJwks(), {
      algorithms: [JWT_ALGORITHM],
      issuer: betterAuthUrl,
      audience: betterAuthUrl,
      requiredClaims: ["sub", "exp", "iat"],
    });
    return payload;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code ?? "")
        : "";
    const isTokenFailure =
      code.startsWith("ERR_JWT") ||
      code.startsWith("ERR_JWS") ||
      code.startsWith("ERR_JOSE") ||
      code === "ERR_JWKS_NO_MATCHING_KEY" ||
      code === "ERR_JWKS_MULTIPLE_MATCHING_KEYS";
    if (isTokenFailure) {
      throw unauthenticated(
        "Your session token is invalid or has expired. Please sign in again.",
        "INVALID_TOKEN",
      );
    }
    // JWKS endpoint unreachable / timed out: this is not the caller's fault.
    throw new HttpError(
      503,
      "AUTH_UNAVAILABLE",
      "Authentication is temporarily unavailable. Please try again shortly.",
    );
  }
}

/** Returns the database-backed user attached by `requireAuth`. */
export function getAuthenticatedUser(req: Request): PublicUser {
  const user = req.auth?.user;
  if (!user) {
    throw unauthenticated("Sign in to continue.");
  }
  return user;
}

/**
 * Builds the authentication middleware around a database handle.
 *
 * Requires a valid Bearer JWT and loads the matching user from the shared
 * MongoDB `user` collection. The fresh database row (role/status included) is
 * attached as `req.auth.user`, never taken from token claims.
 */
export function createRequireAuth(db: Db) {
  return async function requireAuth(
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> {
    const token = readBearerToken(req);
    if (!token) {
      next(unauthenticated("Sign in to continue."));
      return;
    }

    try {
      const payload = await verifyAccessToken(token);
      const subject = typeof payload.sub === "string" ? payload.sub.trim() : "";
      if (!subject) {
        next(
          unauthenticated(
            "Your session token is invalid. Please sign in again.",
            "INVALID_TOKEN",
          ),
        );
        return;
      }

      const document = await findUserDocumentById(db, subject);
      if (!document) {
        next(
          unauthenticated(
            "This account no longer exists. Please sign in again.",
            "ACCOUNT_NOT_FOUND",
          ),
        );
        return;
      }

      req.auth = { user: toPublicUser(document) };
      next();
    } catch (error) {
      next(error);
    }
  };
}

/** Rejects blocked accounts with 403 ACCOUNT_BLOCKED. */
export function requireActive(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const user = req.auth?.user;
  if (!user) {
    next(unauthenticated("Sign in to continue."));
    return;
  }
  if (user.status !== "active") {
    next(
      forbidden(
        "This account has been blocked. Please contact an administrator.",
        "ACCOUNT_BLOCKED",
      ),
    );
    return;
  }
  next();
}

/** Allows only the listed roles; everyone else receives 403 FORBIDDEN. */
export function requireRole(...roles: UserRole[]): RequestHandler {
  return (req, _res, next) => {
    const user = req.auth?.user;
    if (!user) {
      next(unauthenticated("Sign in to continue."));
      return;
    }
    if (!roles.includes(user.role)) {
      const message =
        roles.length === 1 && roles[0] === "admin"
          ? "Administrator access is required for this action."
          : "You do not have permission to perform this action.";
      next(forbidden(message, "FORBIDDEN"));
      return;
    }
    next();
  };
}
