import { Router, type Request } from "express";
import { ObjectId, type Db, type Filter } from "mongodb";
import type { PublicUser } from "../lib/serialize-user.js";
import {
  donationRequestsCollection,
  normalizeDonationRequestStatus,
  toDonationCommitment,
  toPublicDonationRequest,
  type DonationCommitment,
  type DonationRequestDocument,
  type DonationRequestStatus,
} from "../lib/donation.js";
import {
  createDonationRequestSchema,
  isCalendarDate,
  isValidLocalTime,
  listDonationRequestsQuerySchema,
  updateDonationRequestSchema,
  updateDonationRequestStatusSchema,
} from "../lib/donation-schemas.js";
import { isValidUpazilaForDistrict } from "../lib/geography.js";
import { buildDonationCommitmentIcs } from "../lib/ics.js";
import {
  conflict,
  forbidden,
  notFound,
  validationError,
} from "../lib/http-error.js";
import { formatZodIssues } from "../lib/schemas.js";
import { isObjectIdString } from "../lib/users.js";
import {
  createRequireAuth,
  getAuthenticatedUser,
  requireActive,
  requireRole,
} from "../middleware/auth.js";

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

function requestNotFound(): never {
  throw notFound(
    "That donation request could not be found.",
    "REQUEST_NOT_FOUND",
  );
}

function canViewRequest(user: PublicUser, doc: DonationRequestDocument): boolean {
  if (user.role === "admin" || user.role === "volunteer") return true;
  if (user.role !== "donor") return false;
  if (doc.requesterId === user.id) return true;
  if (doc.donorId === user.id) return true;
  return (
    normalizeDonationRequestStatus(doc.status) === "pending" &&
    user.bloodGroup !== null &&
    doc.bloodGroup === user.bloodGroup
  );
}

function canEditOrDeleteRequest(
  user: PublicUser,
  doc: DonationRequestDocument,
): boolean {
  if (user.role === "admin") return true;
  return user.role === "donor" && doc.requesterId === user.id;
}

function canUpdateRequestStatus(
  user: PublicUser,
  doc: DonationRequestDocument,
): boolean {
  if (user.role === "admin" || user.role === "volunteer") return true;
  return user.role === "donor" && doc.requesterId === user.id;
}

function parseListQuery(req: Request) {
  const parsed = listDonationRequestsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw validationError(formatZodIssues(parsed.error));
  }
  return parsed.data;
}

async function listRequests(
  db: Db,
  ownerFilter: Filter<DonationRequestDocument>,
  query: { page: number; limit: number; status?: DonationRequestStatus },
) {
  const filter: Filter<DonationRequestDocument> = query.status
    ? { $and: [ownerFilter, { status: query.status }] }
    : ownerFilter;

  const collection = donationRequestsCollection(db);
  const total = await collection.countDocuments(filter);
  const totalPages = Math.max(1, Math.ceil(total / query.limit));
  const page = Math.min(query.page, totalPages);

  const documents = await collection
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .skip((page - 1) * query.limit)
    .limit(query.limit)
    .toArray();

  return {
    requests: documents.map(toPublicDonationRequest),
    pagination: {
      page,
      limit: query.limit,
      total,
      totalPages,
    },
  };
}

async function listCommitments(
  db: Db,
  donorId: string,
  query: { page: number; limit: number; status?: DonationRequestStatus },
) {
  const ownerFilter: Filter<DonationRequestDocument> = { donorId };
  const filter: Filter<DonationRequestDocument> = query.status
    ? { $and: [ownerFilter, { status: query.status }] }
    : ownerFilter;

  const collection = donationRequestsCollection(db);
  const total = await collection.countDocuments(filter);
  const totalPages = Math.max(1, Math.ceil(total / query.limit));
  const page = Math.min(query.page, totalPages);

  const documents = await collection
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .skip((page - 1) * query.limit)
    .limit(query.limit)
    .toArray();

  return {
    commitments: documents.map(toDonationCommitment),
    pagination: {
      page,
      limit: query.limit,
      total,
      totalPages,
    },
  };
}

const MATCHING_REQUESTS_LIMIT = 3;

export function createDonationRequestsRouter(db: Db): Router {
  const router = Router();
  const requireAuth = createRequireAuth(db);

  router.use(requireAuth, requireActive);

  router.post("/", requireRole("donor"), async (req, res) => {
    const user = getAuthenticatedUser(req);
    const parsed = createDonationRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw validationError(formatZodIssues(parsed.error));
    }

    const now = new Date();
    const document: DonationRequestDocument = {
      _id: new ObjectId(),
      requesterId: user.id,
      requesterName: user.name,
      requesterEmail: user.email,
      ...parsed.data,
      status: "pending",
      donorId: null,
      donorName: null,
      donorEmail: null,
      createdAt: now,
      updatedAt: now,
    };

    const collection = donationRequestsCollection(db);
    await collection.insertOne(document);
    res.status(201).json({ request: toPublicDonationRequest(document) });
  });

  router.get("/mine", async (req, res) => {
    const user = getAuthenticatedUser(req);
    const query = parseListQuery(req);
    const result = await listRequests(db, { requesterId: user.id }, query);
    res.json(result);
  });

  router.get("/matching", requireRole("donor"), async (req, res) => {
    const donor = getAuthenticatedUser(req);
    if (!donor.bloodGroup) {
      res.json({ requests: [] });
      return;
    }

    const collection = donationRequestsCollection(db);
    const base: Filter<DonationRequestDocument> = {
      status: "pending",
      bloodGroup: donor.bloodGroup,
      requesterId: { $ne: donor.id },
    };

    const tiers: Filter<DonationRequestDocument>[] = [];
    if (donor.district && donor.upazila) {
      tiers.push({
        $and: [
          base,
          {
            recipientDistrict: donor.district,
            recipientUpazila: donor.upazila,
          },
        ],
      });
    }
    if (donor.district) {
      tiers.push({
        $and: [base, { recipientDistrict: donor.district }],
      });
    }
    tiers.push(base);

    const seen = new Set<string>();
    const matched: DonationRequestDocument[] = [];
    for (const tier of tiers) {
      if (matched.length >= MATCHING_REQUESTS_LIMIT) break;
      const documents = await collection
        .find(tier)
        .sort({ createdAt: -1, _id: -1 })
        .limit(MATCHING_REQUESTS_LIMIT)
        .toArray();
      for (const document of documents) {
        const id = String(document._id);
        if (seen.has(id)) continue;
        seen.add(id);
        matched.push(document);
        if (matched.length >= MATCHING_REQUESTS_LIMIT) break;
      }
    }

    res.json({ requests: matched.map(toPublicDonationRequest) });
  });

  router.get(
    "/mine/commitments",
    requireRole("donor"),
    async (req, res) => {
      const donor = getAuthenticatedUser(req);
      const query = parseListQuery(req);
      const result = await listCommitments(db, donor.id, query);
      res.json(result);
    },
  );

  router.get(
    "/mine/commitments/:id/calendar",
    requireRole("donor"),
    async (req, res) => {
      const donor = getAuthenticatedUser(req);
      const requestId = readRequestObjectId(req);
      const document = await donationRequestsCollection(db).findOne({
        _id: requestId,
      });
      if (!document) requestNotFound();
      if (document.donorId !== donor.id) {
        throw forbidden(
          "You can only download calendar files for your own donation commitments.",
          "FORBIDDEN",
        );
      }

      const commitment: DonationCommitment = toDonationCommitment(document);
      if (
        !isCalendarDate(commitment.donationDate) ||
        !isValidLocalTime(commitment.donationTime)
      ) {
        throw conflict(
          "This commitment does not have a valid donation schedule.",
          "INVALID_COMMITMENT_SCHEDULE",
        );
      }

      const calendar = buildDonationCommitmentIcs(commitment);
      res.setHeader("Content-Type", "text/calendar; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="rokto-donation-${requestId.toHexString()}.ics"`,
      );
      res.setHeader("Cache-Control", "no-store");
      res.status(200).send(calendar);
    },
  );

  router.get("/all", requireRole("admin", "volunteer"), async (req, res) => {
    const query = parseListQuery(req);
    const result = await listRequests(db, {}, query);
    res.json(result);
  });

  router.get("/browse/:id", async (req, res) => {
    const user = getAuthenticatedUser(req);
    const document = await donationRequestsCollection(db).findOne({ _id: readRequestObjectId(req) });
    if (!document) requestNotFound();
    if (document.status !== "pending" && !canViewRequest(user, document)) {
      throw forbidden("This request is no longer available.", "FORBIDDEN");
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ request: toPublicDonationRequest(document) });
  });

  router.get("/:id", async (req, res) => {
    const user = getAuthenticatedUser(req);
    const document = await donationRequestsCollection(db).findOne({
      _id: readRequestObjectId(req),
    });
    if (!document) requestNotFound();
    if (!canViewRequest(user, document)) {
      throw forbidden(
        "You can only view your own requests, requests you accepted, or pending requests matching your blood group.",
        "FORBIDDEN",
      );
    }
    res.json({ request: toPublicDonationRequest(document) });
  });

  router.post("/:id/accept", requireRole("donor"), async (req, res) => {
    const donor = getAuthenticatedUser(req);
    const requestId = readRequestObjectId(req);
    const collection = donationRequestsCollection(db);

    const existing = await collection.findOne({ _id: requestId });
    if (!existing) requestNotFound();
    if (existing.requesterId === donor.id) {
      throw forbidden(
        "You cannot accept your own donation request.",
        "SELF_ACCEPT_FORBIDDEN",
      );
    }
    if (normalizeDonationRequestStatus(existing.status) !== "pending") {
      throw conflict(
        "This request is no longer pending and cannot be accepted.",
        "REQUEST_NOT_PENDING",
      );
    }

    const updated = await collection.findOneAndUpdate(
      {
        _id: requestId,
        status: "pending",
        requesterId: { $ne: donor.id },
      },
      {
        $set: {
          status: "inprogress",
          donorId: donor.id,
          donorName: donor.name,
          donorEmail: donor.email,
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after" },
    );
    if (!updated) {
      // Another donor won the race or the request changed between reads.
      throw conflict(
        "This request is no longer pending and cannot be accepted.",
        "REQUEST_NOT_PENDING",
      );
    }

    res.json({ request: toPublicDonationRequest(updated) });
  });

  router.patch("/:id/status", async (req, res) => {
    const user = getAuthenticatedUser(req);
    const requestId = readRequestObjectId(req);
    const collection = donationRequestsCollection(db);
    const document = await collection.findOne({ _id: requestId });
    if (!document) requestNotFound();
    if (!canUpdateRequestStatus(user, document)) {
      throw forbidden(
        "You can only update the status of your own donation requests.",
        "FORBIDDEN",
      );
    }

    const parsed = updateDonationRequestStatusSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw validationError(formatZodIssues(parsed.error));
    }
    const { status } = parsed.data;

    const currentStatus = normalizeDonationRequestStatus(document.status);
    const isValidTransition =
      currentStatus === "inprogress" &&
      (status === "done" || status === "canceled");
    if (!isValidTransition) {
      throw conflict(
        currentStatus === "pending"
          ? "Pending requests must be accepted by a donor before they can be completed or canceled."
          : "Only in-progress requests can be marked as done or canceled, and completed or canceled requests are final.",
        "INVALID_STATUS_TRANSITION",
      );
    }

    const now = new Date();
    const updated = await collection.findOneAndUpdate(
      { _id: requestId, status: "inprogress" },
      { $set: { status, updatedAt: now } },
      { returnDocument: "after" },
    );
    if (!updated) {
      throw conflict(
        "This request changed while you were updating it. Refresh and try again.",
        "INVALID_STATUS_TRANSITION",
      );
    }

    res.json({ request: toPublicDonationRequest(updated) });
  });

  router.patch("/:id", async (req, res) => {
    const user = getAuthenticatedUser(req);
    const requestId = readRequestObjectId(req);
    const collection = donationRequestsCollection(db);
    const document = await collection.findOne({ _id: requestId });
    if (!document) requestNotFound();
    if (!canEditOrDeleteRequest(user, document)) {
      throw forbidden(
        "You do not have permission to edit this donation request.",
        "FORBIDDEN",
      );
    }

    const parsed = updateDonationRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw validationError(formatZodIssues(parsed.error));
    }
    const updates = parsed.data;

    if (
      updates.recipientDistrict !== undefined ||
      updates.recipientUpazila !== undefined
    ) {
      const nextDistrict = updates.recipientDistrict ?? document.recipientDistrict;
      const nextUpazila = updates.recipientUpazila ?? document.recipientUpazila;
      if (!isValidUpazilaForDistrict(nextUpazila, nextDistrict)) {
        throw validationError([
          {
            field: "recipientUpazila",
            message: "Select a valid upazila in the chosen district.",
          },
        ]);
      }
    }

    const updated = await collection.findOneAndUpdate(
      { _id: requestId },
      { $set: { ...updates, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!updated) requestNotFound();

    res.json({ request: toPublicDonationRequest(updated) });
  });

  router.delete("/:id", async (req, res) => {
    const user = getAuthenticatedUser(req);
    const requestId = readRequestObjectId(req);
    const collection = donationRequestsCollection(db);
    const document = await collection.findOne({ _id: requestId });
    if (!document) requestNotFound();
    if (!canEditOrDeleteRequest(user, document)) {
      throw forbidden(
        "You do not have permission to delete this donation request.",
        "FORBIDDEN",
      );
    }

    const result = await collection.deleteOne({ _id: requestId });
    if (result.deletedCount === 0) requestNotFound();

    res.json({ deleted: true, id: String(requestId) });
  });

  return router;
}
