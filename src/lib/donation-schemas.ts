import { z } from "zod";
import { BLOOD_GROUPS } from "./blood.js";
import {
  DONATION_REQUEST_STATUSES,
  type DonationRequestStatus,
} from "./donation.js";
import { isValidDistrictName, isValidUpazilaForDistrict } from "./geography.js";

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const trimmedText = (label: string, min: number, max: number) =>
  z
    .string({ error: `${label} is required.` })
    .trim()
    .min(min, `${label} must be at least ${min} characters.`)
    .max(max, `${label} must be ${max} characters or fewer.`);

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Validates a real calendar date without converting it through a timezone. */
export function isCalendarDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2999) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function isValidLocalTime(value: string): boolean {
  return TIME_PATTERN.test(value);
}

const recipientDistrictSchema = z
  .string({ error: "Select a recipient district." })
  .trim()
  .refine(isValidDistrictName, "Select a valid Bangladesh district.");

const recipientUpazilaSchema = z
  .string({ error: "Select a recipient upazila." })
  .trim()
  .min(2, "Select a recipient upazila.")
  .max(80, "Recipient upazila must be 80 characters or fewer.");

const donationDateSchema = z
  .string({ error: "Enter a donation date." })
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the YYYY-MM-DD date format.")
  .refine(isCalendarDate, "Enter a valid calendar date.");

const donationTimeSchema = z
  .string({ error: "Enter a donation time." })
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use the 24-hour HH:mm time format.");

const bloodGroupSchema = z.enum(BLOOD_GROUPS, {
  error: "Select a valid blood group.",
});

const requestFields = {
  recipientName: trimmedText("Recipient name", 2, 80),
  recipientDistrict: recipientDistrictSchema,
  recipientUpazila: recipientUpazilaSchema,
  hospitalName: trimmedText("Hospital name", 2, 120),
  fullAddress: trimmedText("Full address", 5, 250),
  bloodGroup: bloodGroupSchema,
  donationDate: donationDateSchema,
  donationTime: donationTimeSchema,
  requestMessage: trimmedText("Request message", 5, 500),
};

function addLocationIssue(
  value: { recipientDistrict: string; recipientUpazila: string },
  context: z.RefinementCtx,
): void {
  if (!isValidUpazilaForDistrict(value.recipientUpazila, value.recipientDistrict)) {
    context.addIssue({
      code: "custom",
      path: ["recipientUpazila"],
      message: "Select a valid upazila in the chosen district.",
    });
  }
}

/**
 * Strict create payload. Identity (`requesterId`, requester name/email),
 * status, donor fields and timestamps are rejected as unknown keys so they
 * can only be assigned by the server.
 */
export const createDonationRequestSchema = z
  .object(requestFields)
  .strict()
  .superRefine(addLocationIssue);

/**
 * Strict edit payload for the general request fields. Status transitions,
 * donor assignment and ownership changes have dedicated server-only paths.
 */
export const updateDonationRequestSchema = z
  .object({
    recipientName: requestFields.recipientName.optional(),
    recipientDistrict: requestFields.recipientDistrict.optional(),
    recipientUpazila: requestFields.recipientUpazila.optional(),
    hospitalName: requestFields.hospitalName.optional(),
    fullAddress: requestFields.fullAddress.optional(),
    bloodGroup: requestFields.bloodGroup.optional(),
    donationDate: requestFields.donationDate.optional(),
    donationTime: requestFields.donationTime.optional(),
    requestMessage: requestFields.requestMessage.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "Provide at least one field to update.",
  });

export const updateDonationRequestStatusSchema = z
  .object({
    status: z.enum(DONATION_REQUEST_STATUSES, {
      error: "Status must be pending, inprogress, done or canceled.",
    }),
  })
  .strict();

export const listDonationRequestsQuerySchema = z.object({
  page: z.preprocess(
    emptyToUndefined,
    z.coerce
      .number({ error: "Page must be a number." })
      .int("Page must be a whole number.")
      .min(1, "Page must be at least 1.")
      .default(1),
  ),
  limit: z.preprocess(
    emptyToUndefined,
    z.coerce
      .number({ error: "Limit must be a number." })
      .int("Limit must be a whole number.")
      .min(1, "Limit must be at least 1.")
      .max(50, "Limit must be 50 or fewer.")
      .default(10),
  ),
  status: z.preprocess(
    emptyToUndefined,
    z
      .enum(DONATION_REQUEST_STATUSES, {
        error: "Status filter must be pending, inprogress, done or canceled.",
      })
      .optional(),
  ),
});

export type CreateDonationRequestInput = z.infer<
  typeof createDonationRequestSchema
>;
export type UpdateDonationRequestInput = z.infer<
  typeof updateDonationRequestSchema
>;
export type UpdateDonationRequestStatusInput = z.infer<
  typeof updateDonationRequestStatusSchema
>;
export type ListDonationRequestsQuery = z.infer<
  typeof listDonationRequestsQuerySchema
>;

export type { DonationRequestStatus };
