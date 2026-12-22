import { Router } from "express";
import type { Db } from "mongodb";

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
