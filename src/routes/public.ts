import { Router, type Request } from "express";
import type { Db } from "mongodb";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { isValidDistrictName, isValidUpazilaForDistrict } from "../lib/geography.js";
import { BLOOD_GROUPS } from "../lib/blood.js";
import { createRequireAuth, requireActive, requireRole } from "../middleware/auth.js";
import {
  donationRequestsCollection,
  normalizeDonationRequestStatus,
  toPublicDonationShare,
} from "../lib/donation.js";
import { HttpError, notFound } from "../lib/http-error.js";
import { isObjectIdString, usersCollection, toPublicUser } from "../lib/users.js";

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
  const pageSchema = z.coerce.number().int().min(1).max(10000).default(1);
  const pageSize = 12;

  router.get("/donation-requests", async (req, res) => {
    const parsed = pageSchema.safeParse(req.query.page);
    if (!parsed.success) throw new HttpError(400, "VALIDATION_ERROR", "Invalid page.");
    const collection = donationRequestsCollection(db);
    const filter = { status: "pending" as const };
    const total = await collection.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(parsed.data, totalPages);
    const documents = await collection.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * pageSize).limit(pageSize).toArray();
    res.setHeader("Cache-Control", "no-store");
    res.json({
      requests: documents.map(doc => ({
        ...toPublicDonationShare(doc),
        recipientName: doc.recipientName,
        donationTime: doc.donationTime,
      })),
      pagination: { page, limit: pageSize, total, totalPages },
    });
  });

  router.get("/donors", async (req, res) => {
    const parsed = z.object({
      bloodGroup: z.enum(BLOOD_GROUPS),
      district: z.string().max(64).refine(isValidDistrictName),
      upazila: z.string().max(64),
      available: z.enum(["true", "false"]).default("false"),
      page: pageSchema,
    }).safeParse(req.query);
    if (!parsed.success || !isValidUpazilaForDistrict(parsed.data.upazila, parsed.data.district)) {
      throw new HttpError(400, "VALIDATION_ERROR", "Select a valid blood group, district and upazila.");
    }
    const { bloodGroup, district, upazila, available } = parsed.data;
    const collection = usersCollection(db);
    const filter = {
      bloodGroup, district, upazila, role: "donor", status: "active", directoryConsent: true,
      ...(available === "true" ? { availableForDonation: true } : {}),
    };
    const total = await collection.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(parsed.data.page, totalPages);
    const documents = await collection.find(filter).sort({ availableForDonation: -1, _id: 1 }).skip((page - 1) * pageSize).limit(pageSize).toArray();
    res.setHeader("Cache-Control", "no-store");
    res.json({ donors: documents.map(doc => {
      const user = toPublicUser(doc);
      return { id: user.id, name: user.name, avatarUrl: user.avatarUrl, bloodGroup: user.bloodGroup, district: user.district, upazila: user.upazila, availableForDonation: user.availableForDonation };
    }), pagination: { page, limit: pageSize, total, totalPages } });
  });

  const contactSchema = z.object({
    name: z.string().trim().min(2).max(80),
    email: z.email().max(254),
    message: z.string().trim().min(10).max(1500),
  }).strict();
  const contacts = () => db.collection<{ name: string; email: string; message: string; createdAt: Date }>("contactMessages");
  let windowStarted = 0;
  let count = 0;
  router.post("/contact", async (req, res) => {
    const parsed = contactSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "VALIDATION_ERROR", "Enter your name, valid email, and a message of 10–1500 characters.");
    const now = Date.now();
    if (now - windowStarted >= 60_000) { windowStarted = now; count = 0; }
    if (count >= 15) throw new HttpError(429, "RATE_LIMIT", "Please try again in a minute.");
    count++;
    await contacts().insertOne({ ...parsed.data, createdAt: new Date() });
    res.status(201).json({ received: true });
  });

  // Inquiries contain contact details, so only an active administrator may read them.
  router.get("/contact-inbox", createRequireAuth(db), requireActive, requireRole("admin"), async (req, res) => {
    const parsed = pageSchema.safeParse(req.query.page);
    if (!parsed.success) throw new HttpError(400, "VALIDATION_ERROR", "Invalid page.");
    const total = await contacts().countDocuments({});
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(parsed.data, totalPages);
    const documents = await contacts().find({}).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * pageSize).limit(pageSize).toArray();
    res.setHeader("Cache-Control", "no-store");
    res.json({ messages: documents.map(doc => ({ id: String(doc._id), name: doc.name, email: doc.email, message: doc.message, createdAt: doc.createdAt })), pagination: { page, limit: pageSize, total, totalPages } });
  });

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
