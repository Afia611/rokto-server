import { Router } from "express";
import type { Db } from "mongodb";
import { donationRequestsCollection } from "../lib/donation.js";
import { analyticsWindows, type AnalyticsPeriod } from "../lib/analytics.js";
import { HttpError } from "../lib/http-error.js";
import { fundingCollection } from "../lib/funding.js";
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
   * - totalFunding: verified sandbox contributions only
   */
  router.get("/stats", async (_req, res) => {
    const [totalDonors, totalRequests, paidFunding] = await Promise.all([
      usersCollection(db).countDocuments({ role: "donor" }),
      donationRequestsCollection(db).countDocuments({}),
      fundingCollection(db).find({status:"paid"}, {projection:{amount:1}}).toArray(),
    ]);

    res.json({
      stats: {
        totalDonors,
        totalFunding: paidFunding.reduce((sum, fund) => sum + fund.amount, 0),
        currency: "BDT",
        totalRequests,
      },
    });
  });

  router.get("/analytics", async (req,res) => {
    const period = req.query.period ?? "daily";
    if (period !== "daily" && period !== "weekly" && period !== "monthly") throw new HttpError(400,"VALIDATION_ERROR","Invalid analytics period.");
    const collection = donationRequestsCollection(db);
    const windows = analyticsWindows(period as AnalyticsPeriod);
    const buckets = await Promise.all(windows.map(async window => ({
      label: window.label,
      count: await collection.countDocuments({createdAt:{$gte:window.start,$lt:window.end}}),
    })));
    const statuses = await Promise.all((["pending","inprogress","done","canceled"] as const).map(async status => ({status,count:await collection.countDocuments({status})})));
    res.json({period,buckets,statuses});
  });
  return router;
}
