import { Router } from "express";
import type { Db } from "mongodb";

/**
 * GET /health — verifies the process is up and pings MongoDB. Returns 503
 * with `status: "degraded"` when the database cannot be reached.
 */
export function createHealthRouter(db: Db): Router {
  const router = Router();

  router.get("/", async (_req, res) => {
    const timestamp = new Date().toISOString();
    try {
      await db.command({ ping: 1 });
      res.status(200).json({ status: "ok", database: "connected", timestamp });
    } catch {
      res
        .status(503)
        .json({ status: "degraded", database: "disconnected", timestamp });
    }
  });

  return router;
}
