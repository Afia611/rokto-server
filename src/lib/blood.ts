/**
 * Domain constants shared with blood-donation-client (`src/lib/blood.ts`).
 * Keep both copies in sync.
 */

export const BLOOD_GROUPS = [
  "A+",
  "A-",
  "B+",
  "B-",
  "AB+",
  "AB-",
  "O+",
  "O-",
] as const;

export type BloodGroup = (typeof BLOOD_GROUPS)[number];

export const USER_ROLES = ["donor", "volunteer", "admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const ACCOUNT_STATUSES = ["active", "blocked"] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export function isBloodGroup(value: unknown): value is BloodGroup {
  return (
    typeof value === "string" &&
    (BLOOD_GROUPS as readonly string[]).includes(value)
  );
}

export function isUserRole(value: unknown): value is UserRole {
  return (
    typeof value === "string" && (USER_ROLES as readonly string[]).includes(value)
  );
}

/** Unknown or legacy role values fall back to the least-privileged role. */
export function normalizeRole(value: unknown): UserRole {
  return isUserRole(value) ? value : "donor";
}

/** Only an explicit "blocked" value blocks an account. */
export function normalizeStatus(value: unknown): AccountStatus {
  return value === "blocked" ? "blocked" : "active";
}

export function normalizeBloodGroup(value: unknown): BloodGroup | null {
  return isBloodGroup(value) ? value : null;
}
