import type { Collection, Db, ObjectId } from "mongodb";
import type { BloodGroup } from "./blood.js";

/**
 * Blood donation request domain. Keep statuses and collection names in sync
 * with blood-donation-client (`src/lib/donation.ts`).
 */

export const DONATION_REQUESTS_COLLECTION = "donationRequests";

export const DONATION_REQUEST_STATUSES = [
  "pending",
  "inprogress",
  "done",
  "canceled",
] as const;

export type DonationRequestStatus = (typeof DONATION_REQUEST_STATUSES)[number];

export function isDonationRequestStatus(
  value: unknown,
): value is DonationRequestStatus {
  return (
    typeof value === "string" &&
    (DONATION_REQUEST_STATUSES as readonly string[]).includes(value)
  );
}

/** Unknown or malformed statuses fail closed to the initial `pending` state. */
export function normalizeDonationRequestStatus(
  value: unknown,
): DonationRequestStatus {
  return isDonationRequestStatus(value) ? value : "pending";
}

/**
 * Shape stored in the shared `donationRequests` collection.
 * Identity, ownership, donor details and timestamps are server-owned.
 */
export interface DonationRequestDocument {
  _id: ObjectId;
  requesterId: string;
  requesterName: string;
  requesterEmail: string;
  recipientName: string;
  recipientDistrict: string;
  recipientUpazila: string;
  hospitalName: string;
  fullAddress: string;
  bloodGroup: BloodGroup;
  /** Bangladesh local calendar date in `YYYY-MM-DD` format. */
  donationDate: string;
  /** Bangladesh local 24-hour time in `HH:mm` format. */
  donationTime: string;
  requestMessage: string;
  status: DonationRequestStatus;
  donorId: string | null;
  donorName: string | null;
  donorEmail: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PublicDonationRequest {
  id: string;
  requesterId: string;
  requesterName: string;
  requesterEmail: string;
  recipientName: string;
  recipientDistrict: string;
  recipientUpazila: string;
  hospitalName: string;
  fullAddress: string;
  bloodGroup: BloodGroup;
  donationDate: string;
  donationTime: string;
  requestMessage: string;
  status: DonationRequestStatus;
  donorId: string | null;
  donorName: string | null;
  donorEmail: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/**
 * Minimal public projection for shareable pending requests. Deliberately
 * contains only the blood group, district/upazila and donation date (plus the
 * id used in the URL): never recipient names, requester identity or contact
 * details, hospital address, messages or donor information.
 */
export interface PublicDonationShare {
  id: string;
  bloodGroup: BloodGroup;
  recipientDistrict: string;
  recipientUpazila: string;
  donationDate: string;
}

/**
 * Read-only projection for a donor's accepted commitments. Shows recipient,
 * hospital/location, schedule and status, but never requester contact
 * details, request messages or donor contact fields.
 */
export interface DonationCommitment {
  id: string;
  bloodGroup: BloodGroup;
  recipientName: string;
  recipientDistrict: string;
  recipientUpazila: string;
  hospitalName: string;
  fullAddress: string;
  donationDate: string;
  donationTime: string;
  status: DonationRequestStatus;
  createdAt: string | null;
  updatedAt: string | null;
}

export function donationRequestsCollection(
  db: Db,
): Collection<DonationRequestDocument> {
  return db.collection<DonationRequestDocument>(DONATION_REQUESTS_COLLECTION);
}

function readText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readNullableText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function readIsoDate(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string" && value.trim().length > 0) return value;
  return null;
}

/**
 * Explicit allowlist serializer. Never spreads raw documents, so unexpected
 * fields added by other tools or older versions are not exposed.
 */
export function toPublicDonationRequest(
  doc: DonationRequestDocument,
): PublicDonationRequest {
  const status = normalizeDonationRequestStatus(doc.status);
  // Donor identity is only meaningful while a donor is actively assigned.
  // Leaving in-progress hides it for terminal requests as an extra guard.
  const hasDonor = status === "inprogress";
  return {
    id: String(doc._id),
    requesterId: readText(doc.requesterId),
    requesterName: readText(doc.requesterName),
    requesterEmail: readText(doc.requesterEmail),
    recipientName: readText(doc.recipientName),
    recipientDistrict: readText(doc.recipientDistrict),
    recipientUpazila: readText(doc.recipientUpazila),
    hospitalName: readText(doc.hospitalName),
    fullAddress: readText(doc.fullAddress),
    bloodGroup: doc.bloodGroup,
    donationDate: readText(doc.donationDate),
    donationTime: readText(doc.donationTime),
    requestMessage: readText(doc.requestMessage),
    status,
    donorId: hasDonor ? readNullableText(doc.donorId) : null,
    donorName: hasDonor ? readNullableText(doc.donorName) : null,
    donorEmail: hasDonor ? readNullableText(doc.donorEmail) : null,
    createdAt: readIsoDate(doc.createdAt),
    updatedAt: readIsoDate(doc.updatedAt),
  };
}

/** Explicit allowlist serializer for public pending-request sharing. */
export function toPublicDonationShare(
  doc: DonationRequestDocument,
): PublicDonationShare {
  return {
    id: String(doc._id),
    bloodGroup: doc.bloodGroup,
    recipientDistrict: readText(doc.recipientDistrict),
    recipientUpazila: readText(doc.recipientUpazila),
    donationDate: readText(doc.donationDate),
  };
}

/** Explicit allowlist serializer for the signed-in donor's commitments. */
export function toDonationCommitment(
  doc: DonationRequestDocument,
): DonationCommitment {
  return {
    id: String(doc._id),
    bloodGroup: doc.bloodGroup,
    recipientName: readText(doc.recipientName),
    recipientDistrict: readText(doc.recipientDistrict),
    recipientUpazila: readText(doc.recipientUpazila),
    hospitalName: readText(doc.hospitalName),
    fullAddress: readText(doc.fullAddress),
    donationDate: readText(doc.donationDate),
    donationTime: readText(doc.donationTime),
    status: normalizeDonationRequestStatus(doc.status),
    createdAt: readIsoDate(doc.createdAt),
    updatedAt: readIsoDate(doc.updatedAt),
  };
}

/**
 * Creates the query indexes used by the request lists. Safe to call on every
 * startup; MongoDB treats identical index definitions as a no-op.
 */
export async function ensureDonationRequestIndexes(db: Db): Promise<void> {
  await donationRequestsCollection(db).createIndexes([
    {
      key: { requesterId: 1, createdAt: -1 },
      name: "requesterId_createdAt",
    },
    {
      key: { status: 1, createdAt: -1 },
      name: "status_createdAt",
    },
    {
      key: { donorId: 1, createdAt: -1 },
      name: "donorId_createdAt",
    },
    {
      key: { createdAt: -1 },
      name: "createdAt",
    },
  ]);
}
