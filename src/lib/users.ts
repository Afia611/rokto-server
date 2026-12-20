import {
  ObjectId,
  type Collection,
  type Db,
  type Filter,
} from "mongodb";
import { normalizeRole, normalizeStatus } from "./blood.js";
import {
  getDocumentId,
  toPublicUser,
  type PublicUser,
  type UserDocument,
} from "./serialize-user.js";

/** Collection names created by Better Auth's MongoDB adapter. */
export const USER_COLLECTION = "user";
export const SESSION_COLLECTION = "session";

const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;
const MAX_USER_ID_LENGTH = 128;

export function usersCollection(db: Db): Collection<UserDocument> {
  return db.collection<UserDocument>(USER_COLLECTION);
}

/**
 * Matches documents created by the Better Auth adapter (ObjectId `_id`), plus
 * string `_id` and legacy `id` fields so either representation resolves.
 */
export function buildUserIdFilter(id: string): Filter<UserDocument> {
  const clauses: Filter<UserDocument>[] = [{ id }, { _id: id }];
  if (OBJECT_ID_PATTERN.test(id)) {
    clauses.unshift({ _id: new ObjectId(id) });
  }
  return { $or: clauses };
}

export function isObjectIdString(value: string): boolean {
  return OBJECT_ID_PATTERN.test(value);
}

export async function findUserDocumentById(
  db: Db,
  id: string,
): Promise<UserDocument | null> {
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > MAX_USER_ID_LENGTH) return null;
  return usersCollection(db).findOne(buildUserIdFilter(trimmed));
}

export async function findUserDocumentByEmail(
  db: Db,
  email: string,
): Promise<UserDocument | null> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  return usersCollection(db).findOne({
    email: { $regex: `^${escapeRegex(normalized)}$`, $options: "i" },
  });
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when the target is a non-blocked administrator. */
export function isActiveAdmin(doc: UserDocument): boolean {
  return normalizeRole(doc.role) === "admin" && normalizeStatus(doc.status) === "active";
}

/**
 * Counts active administrators other than `except`. A missing status counts
 * as active, matching `normalizeStatus`.
 */
export async function countOtherActiveAdmins(
  db: Db,
  except: UserDocument,
): Promise<number> {
  return usersCollection(db).countDocuments({
    _id: { $ne: except._id },
    role: "admin",
    status: { $ne: "blocked" },
  });
}

/**
 * Deletes every Better Auth session belonging to a user so a blocked account
 * is signed out everywhere immediately.
 */
export async function revokeUserSessions(db: Db, user: PublicUser): Promise<number> {
  const candidates: (ObjectId | string)[] = [user.id];
  if (isObjectIdString(user.id)) {
    candidates.push(new ObjectId(user.id));
  }
  const result = await db
    .collection(SESSION_COLLECTION)
    .deleteMany({ userId: { $in: candidates } });
  return result.deletedCount;
}

export { getDocumentId, toPublicUser };
export type { PublicUser, UserDocument };
