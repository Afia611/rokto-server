import { z } from "zod";
import { ACCOUNT_STATUSES, BLOOD_GROUPS, USER_ROLES } from "./blood.js";
import type { ErrorDetail } from "./http-error.js";

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      Boolean(url.hostname)
    );
  } catch {
    return false;
  }
}

const nameSchema = z
  .string()
  .trim()
  .min(2, "Name must be at least 2 characters.")
  .max(80, "Name must be 80 characters or fewer.");

const localitySchema = (label: string) =>
  z
    .string()
    .trim()
    .min(2, `${label} must be at least 2 characters.`)
    .max(64, `${label} must be 64 characters or fewer.`);

/**
 * Optional avatar URL. An empty string or `null` clears the stored value;
 * otherwise only http(s) URLs up to 2048 characters are accepted.
 */
const avatarUrlSchema = z
  .union([
    z.literal(""),
    z.null(),
    z
      .string()
      .trim()
      .max(2048, "Avatar URL is too long.")
      .refine(isHttpUrl, "Avatar URL must be a valid http:// or https:// URL."),
  ])
  .transform((value) => (value === "" || value === null ? null : value));

/**
 * Editable profile fields only. `.strict()` rejects anything else (including
 * `role`, `status`, `email` and `password`) so privilege fields can never be
 * changed through this endpoint.
 */
export const updateMeSchema = z
  .object({
    name: nameSchema.optional(),
    avatarUrl: avatarUrlSchema.optional(),
    bloodGroup: z
      .enum(BLOOD_GROUPS, { error: "Select a valid blood group." })
      .optional(),
    district: localitySchema("District").optional(),
    upazila: localitySchema("Upazila").optional(),
    availableForDonation: z
      .boolean({ error: "Availability must be true or false." })
      .optional(),
    directoryConsent: z
      .boolean({ error: "Directory consent must be true or false." })
      .optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "Provide at least one profile field to update.",
  });

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

export const listUsersQuerySchema = z.object({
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
  search: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .max(100, "Search must be 100 characters or fewer.")
      .optional(),
  ),
  role: z.preprocess(
    emptyToUndefined,
    z
      .enum(USER_ROLES, { error: "Role filter must be donor, volunteer or admin." })
      .optional(),
  ),
  status: z.preprocess(
    emptyToUndefined,
    z
      .enum(ACCOUNT_STATUSES, { error: "Status filter must be active or blocked." })
      .optional(),
  ),
  /**
   * When `"true"`, narrows the directory to active donors who are both
   * available and have explicitly consented to directory listing.
   */
  available: z.preprocess(
    emptyToUndefined,
    z
      .literal("true", { error: "Available filter must be true." })
      .optional(),
  ),
});

export const updateRoleSchema = z
  .object({
    role: z.enum(USER_ROLES, { error: "Role must be donor, volunteer or admin." }),
  })
  .strict();

export const updateStatusSchema = z
  .object({
    status: z.enum(ACCOUNT_STATUSES, { error: "Status must be active or blocked." }),
  })
  .strict();

export type UpdateMeInput = z.infer<typeof updateMeSchema>;
export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
export type UpdateRoleInput = z.infer<typeof updateRoleSchema>;
export type UpdateStatusInput = z.infer<typeof updateStatusSchema>;

/** Converts Zod issues into the API's `{ field, message }` error details. */
export function formatZodIssues(error: z.ZodError): ErrorDetail[] {
  return error.issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.map(String).join(".") : "body",
    message: issue.message,
  }));
}
