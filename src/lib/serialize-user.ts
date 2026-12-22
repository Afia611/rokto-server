import { ObjectId } from "mongodb";
import {
  normalizeBloodGroup,
  normalizeRole,
  normalizeStatus,
  type AccountStatus,
  type BloodGroup,
  type UserRole,
} from "./blood.js";


export interface UserDocument {
  _id: ObjectId | string;
  id?: string;
  name?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  image?: string | null;
  bloodGroup?: string | null;
  district?: string | null;
  upazila?: string | null;
  availableForDonation?: boolean | null;
  directoryConsent?: boolean | null;
  role?: string | null;
  status?: string | null;
  emailVerified?: boolean | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

export interface PublicUser {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  bloodGroup: BloodGroup | null;
  district: string | null;
  upazila: string | null;
  availableForDonation: boolean;
  directoryConsent: boolean;
  role: UserRole;
  status: AccountStatus;
  emailVerified: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readIsoDate(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string" && value.trim().length > 0) return value;
  return null;
}

export function getDocumentId(doc: Pick<UserDocument, "_id" | "id">): string {
  if (doc._id instanceof ObjectId) return doc._id.toHexString();
  if (typeof doc._id === "string" && doc._id.length > 0) return doc._id;
  if (typeof doc.id === "string" && doc.id.length > 0) return doc.id;
  return String(doc._id);
}

export function toPublicUser(doc: UserDocument): PublicUser {
  return {
    id: getDocumentId(doc),
    name: readText(doc.name) ?? "",
    email: readText(doc.email) ?? "",
    avatarUrl: readText(doc.avatarUrl) ?? readText(doc.image),
    bloodGroup: normalizeBloodGroup(doc.bloodGroup),
    district: readText(doc.district),
    upazila: readText(doc.upazila),
    availableForDonation: doc.availableForDonation === true,
    directoryConsent: doc.directoryConsent === true,
    role: normalizeRole(doc.role),
    status: normalizeStatus(doc.status),
    emailVerified: doc.emailVerified === true,
    createdAt: readIsoDate(doc.createdAt),
    updatedAt: readIsoDate(doc.updatedAt),
  };
}
