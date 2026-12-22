import type { Collection, Db, ObjectId } from "mongodb";
import type { BloodGroup } from "./blood.js";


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

export function normalizeDonationRequestStatus(
  value: unknown,
): DonationRequestStatus {
  return isDonationRequestStatus(value) ? value : "pending";
}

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
  donationDate: string;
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

export interface PublicDonationShare {
  id: string;
  bloodGroup: BloodGroup;
  recipientDistrict: string;
  recipientUpazila: string;
  donationDate: string;
}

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

export function toPublicDonationRequest(
  doc: DonationRequestDocument,
): PublicDonationRequest {
  const status = normalizeDonationRequestStatus(doc.status);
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
