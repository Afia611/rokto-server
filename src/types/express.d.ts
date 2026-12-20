import type { PublicUser } from "../lib/serialize-user.js";

declare global {
  namespace Express {
    interface Request {
      /**
       * Populated by `requireAuth` from the current database row after the
       * Bearer JWT has been verified. Never derived from JWT claims.
       */
      auth?: {
        user: PublicUser;
      };
    }
  }
}

export {};
