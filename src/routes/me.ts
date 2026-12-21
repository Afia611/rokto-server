import { Router } from "express";
import type { Db } from "mongodb";
import { notFound, validationError } from "../lib/http-error.js";
import { formatZodIssues, updateMeSchema } from "../lib/schemas.js";
import { isValidDistrictName, isValidUpazilaForDistrict } from "../lib/geography.js";
import { toPublicUser, type UserDocument } from "../lib/serialize-user.js";
import { findUserDocumentById, usersCollection } from "../lib/users.js";
import {
  createRequireAuth,
  getAuthenticatedUser,
  requireActive,
} from "../middleware/auth.js";

export function createMeRouter(db: Db): Router {
  const meRouter = Router();
  const requireAuth = createRequireAuth(db);

  // Every /api/me route requires a verified JWT for an active account.
  meRouter.use(requireAuth, requireActive);

  /** GET /api/me — current user loaded fresh from MongoDB. */
  meRouter.get("/", (req, res) => {
    res.json({ user: getAuthenticatedUser(req) });
  });

  /**
   * PATCH /api/me — updates validated profile fields only. Role, status,
   * email and password are rejected by the strict schema.
   */
  meRouter.patch("/", async (req, res) => {
    const authUser = getAuthenticatedUser(req);

    const parsed = updateMeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw validationError(formatZodIssues(parsed.error));
    }
    const input = parsed.data;

    const existing = await findUserDocumentById(db, authUser.id);
    if (!existing) {
      throw notFound(
        "Your account could not be found. Please sign in again.",
        "ACCOUNT_NOT_FOUND",
      );
    }

    if (input.district !== undefined || input.upazila !== undefined) {
      const district = input.district ?? existing.district ?? "";
      const upazila = input.upazila ?? existing.upazila ?? "";
      if (!isValidDistrictName(district)) {
        throw validationError([{ field: "district", message: "Select a valid Bangladesh district." }]);
      }
      if (!isValidUpazilaForDistrict(upazila, district)) {
        throw validationError([{ field: "upazila", message: "Select an upazila in the chosen district." }]);
      }
    }

    const setFields: Partial<
      Pick<
        UserDocument,
        | "name"
        | "avatarUrl"
        | "image"
        | "bloodGroup"
        | "district"
        | "upazila"
        | "availableForDonation"
        | "directoryConsent"
        | "updatedAt"
      >
    > = { updatedAt: new Date() };
    if (input.name !== undefined) setFields.name = input.name;
    if (input.avatarUrl !== undefined) {
      // Keep Better Auth's `image` field in sync with the app-level avatarUrl.
      setFields.avatarUrl = input.avatarUrl;
      setFields.image = input.avatarUrl;
    }
    if (input.bloodGroup !== undefined) setFields.bloodGroup = input.bloodGroup;
    if (input.district !== undefined) setFields.district = input.district;
    if (input.upazila !== undefined) setFields.upazila = input.upazila;
    if (input.availableForDonation !== undefined) {
      setFields.availableForDonation = input.availableForDonation;
    }
    if (input.directoryConsent !== undefined) {
      setFields.directoryConsent = input.directoryConsent;
    }

    const updated = await usersCollection(db).findOneAndUpdate(
      { _id: existing._id },
      { $set: setFields },
      { returnDocument: "after" },
    );
    if (!updated) {
      throw notFound(
        "Your account could not be found. Please sign in again.",
        "ACCOUNT_NOT_FOUND",
      );
    }

    res.json({ user: toPublicUser(updated) });
  });

  return meRouter;
}
