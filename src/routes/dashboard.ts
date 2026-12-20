import { Router } from "express";
import type { Db } from "mongodb";
import { donationRequestsCollection } from "../lib/donation.js";
import { usersCollection } from "../lib/users.js";
import {
  createRequireAuth,
  requireActive,
  requireRole,
} from "../middleware/auth.js";

/**
 * Dashboard statistics for administrators and volunteers. Counts are always
 * read live from MongoDB; no totals are cached.
 */
export function createDashboardRouter(db: Db): Router {
  const router = Router();
  const requireAuth = createRequireAuth(db);

  router.use(requireAuth, requireActive, requireRole("admin", "volunteer"));

  /**
   * GET /api/dashboard/stats
   * - totalDonors: users whose stored role is `donor`
   * - totalRequests: all blood donation requests in every status
   * - totalFunding: always 0 BDT until payments/funding exist (Phase 2 scope)
   */
  router.get("/stats", async (_req, res) => {
    const [totalDonors, totalRequests] = await Promise.all([
      usersCollection(db).countDocuments({ role: "donor" }),
      donationRequestsCollection(db).countDocuments({}),
    ]);

    res.json({
      stats: {
        totalDonors,
        totalFunding: 0,
        currency: "BDT",
        totalRequests,
      },
    });
  });

  return router;
}
