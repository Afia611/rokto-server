import { Router, type Request } from "express";
import type { Db } from "mongodb";
import { ObjectId } from "mongodb";
import {
  donationRequestsCollection,
  normalizeDonationRequestStatus,
  toPublicDonationShare,
} from "../lib/donation.js";
import { notFound } from "../lib/http-error.js";
import { isObjectIdString } from "../lib/users.js";

const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

function readRequestObjectId(req: Request): ObjectId {
  const raw = req.params.id;
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!isObjectIdString(id) || !OBJECT_ID_PATTERN.test(id)) {
    throw notFound(
      "That donation request could not be found.",
      "REQUEST_NOT_FOUND",
    );
  }
  return new ObjectId(id);
}

/**
 * Unauthenticated, privacy-minimal sharing endpoint. Only pending requests are
 * visible, and only their blood group, district/upazila, donation date and id
 * are returned. Non-pending or missing requests both return 404 so the route
 * cannot be used to enumerate completed/canceled requests.
 */
export function createPublicRouter(db: Db): Router {
  const router = Router();

  router.get("/donation-requests/:id", async (req, res) => {
    const document = await donationRequestsCollection(db).findOne({
      _id: readRequestObjectId(req),
    });
    if (
      !document ||
      normalizeDonationRequestStatus(document.status) !== "pending"
    ) {
      throw notFound(
        "That donation request could not be found.",
        "REQUEST_NOT_FOUND",
      );
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ request: toPublicDonationShare(document) });
  });

  return router;
}
