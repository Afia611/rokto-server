import type { PublicUser } from "../lib/serialize-user.js";

declare global {
  namespace Express {
    interface Request {
      auth?: {
        user: PublicUser;
      };
    }
  }
}

export {};
