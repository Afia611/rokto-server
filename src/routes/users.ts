import { Router, type Request } from "express";
import type { Db, Filter } from "mongodb";
import { conflict, forbidden, notFound, validationError } from "../lib/http-error.js";
import {
  formatZodIssues,
  listUsersQuerySchema,
  updateRoleSchema,
  updateStatusSchema,
} from "../lib/schemas.js";
import { toPublicUser, type UserDocument } from "../lib/serialize-user.js";
import {
  countOtherActiveAdmins,
  escapeRegex,
  findUserDocumentById,
  isActiveAdmin,
  revokeUserSessions,
  usersCollection,
} from "../lib/users.js";
import {
  createRequireAuth,
  getAuthenticatedUser,
  requireActive,
  requireRole,
} from "../middleware/auth.js";

function readUserId(req: Request): string {
  const id = req.params.id;
  if (typeof id !== "string" || id.trim().length === 0) {
    throw notFound("That user could not be found.", "USER_NOT_FOUND");
  }
  return id.trim();
}

export function createUsersRouter(db: Db): Router {
  const usersRouter = Router();
  const requireAuth = createRequireAuth(db);

  // User management is limited to active administrators. The role is re-read
  // from the database on every request by requireAuth.
  usersRouter.use(requireAuth, requireActive, requireRole("admin"));

  /**
   * GET /api/users — paginated directory for administrators.
   * Query: page (default 1), limit (default 10, max 50), search, role, status.
   */
  usersRouter.get("/", async (req, res) => {
    const parsed = listUsersQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw validationError(formatZodIssues(parsed.error));
    }
    const { page, limit, search, role, status, available } = parsed.data;

    const filters: Filter<UserDocument>[] = [];
    if (available === "true") {
      // Available-donor directory filter: must be an active donor who is both
      // currently available and has explicitly consented to be listed.
      filters.push({ role: "donor" });
      filters.push({ status: { $ne: "blocked" } });
      filters.push({ availableForDonation: true });
      filters.push({ directoryConsent: true });
    }
    if (role) {
      filters.push({ role });
    }
    if (status === "blocked") {
      filters.push({ status: "blocked" });
    } else if (status === "active") {
      // Missing or unknown status values count as active everywhere else too.
      filters.push({ status: { $ne: "blocked" } });
    }
    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      filters.push({ $or: [{ name: pattern }, { email: pattern }] });
    }

    const filter: Filter<UserDocument> =
      filters.length === 0
        ? {}
        : filters.length === 1
          ? (filters[0] ?? {})
          : { $and: filters };

    const collection = usersCollection(db);
    const total = await collection.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const currentPage = Math.min(page, totalPages);

    const documents = await collection
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((currentPage - 1) * limit)
      .limit(limit)
      .toArray();

    res.json({
      users: documents.map(toPublicUser),
      pagination: {
        page: currentPage,
        limit,
        total,
        totalPages,
      },
    });
  });

  /**
   * PATCH /api/users/:id/role — promote or demote an account.
   * - self role changes are rejected (403 SELF_ROLE_CHANGE)
   * - the last active administrator cannot be demoted (409 LAST_ACTIVE_ADMIN)
   */
  usersRouter.patch("/:id/role", async (req, res) => {
    const authUser = getAuthenticatedUser(req);

    const parsed = updateRoleSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw validationError(formatZodIssues(parsed.error));
    }
    const { role } = parsed.data;

    const target = await findUserDocumentById(db, readUserId(req));
    if (!target) {
      throw notFound("That user could not be found.", "USER_NOT_FOUND");
    }
    const current = toPublicUser(target);

    if (current.id === authUser.id) {
      throw forbidden(
        "You cannot change your own role. Ask another administrator to do it.",
        "SELF_ROLE_CHANGE",
      );
    }

    if (current.role === role) {
      res.json({ user: current });
      return;
    }

    if (isActiveAdmin(target) && role !== "admin") {
      const remaining = await countOtherActiveAdmins(db, target);
      if (remaining === 0) {
        throw conflict(
          "Rokto needs at least one active administrator. Promote or unblock another administrator first.",
          "LAST_ACTIVE_ADMIN",
        );
      }
    }

    const updated = await usersCollection(db).findOneAndUpdate(
      { _id: target._id },
      { $set: { role, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!updated) {
      throw notFound("That user could not be found.", "USER_NOT_FOUND");
    }

    res.json({ user: toPublicUser(updated) });
  });

  /**
   * PATCH /api/users/:id/status — block or unblock an account.
   * - blocking yourself is rejected (403 SELF_BLOCK_NOT_ALLOWED)
   * - the last active administrator cannot be blocked (409 LAST_ACTIVE_ADMIN)
   * - blocking deletes all of the user's Better Auth sessions immediately
   */
  usersRouter.patch("/:id/status", async (req, res) => {
    const authUser = getAuthenticatedUser(req);

    const parsed = updateStatusSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw validationError(formatZodIssues(parsed.error));
    }
    const { status } = parsed.data;

    const target = await findUserDocumentById(db, readUserId(req));
    if (!target) {
      throw notFound("That user could not be found.", "USER_NOT_FOUND");
    }
    const current = toPublicUser(target);

    if (current.id === authUser.id && status === "blocked") {
      throw forbidden(
        "You cannot block your own account. Ask another administrator to do it.",
        "SELF_BLOCK_NOT_ALLOWED",
      );
    }

    if (current.status === status) {
      res.json({ user: current });
      return;
    }

    if (status === "blocked" && isActiveAdmin(target)) {
      const remaining = await countOtherActiveAdmins(db, target);
      if (remaining === 0) {
        throw conflict(
          "Rokto needs at least one active administrator. Promote or unblock another administrator first.",
          "LAST_ACTIVE_ADMIN",
        );
      }
    }

    const updated = await usersCollection(db).findOneAndUpdate(
      { _id: target._id },
      { $set: { status, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!updated) {
      throw notFound("That user could not be found.", "USER_NOT_FOUND");
    }

    const user = toPublicUser(updated);
    if (status === "blocked") {
      await revokeUserSessions(db, user);
    }

    res.json({ user });
  });

  return usersRouter;
}
