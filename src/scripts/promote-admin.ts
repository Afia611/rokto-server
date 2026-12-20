import { loadEnv } from "../config/env.js";
import { closeDatabase, connectToDatabase } from "../db/mongo.js";
import { toPublicUser } from "../lib/serialize-user.js";
import { findUserDocumentByEmail, usersCollection } from "../lib/users.js";

/**
 * Safely promotes an EXISTING account to administrator.
 *
 *   npm run promote-admin -- person@example.com
 *
 * - never creates users or sets passwords
 * - only changes `role` (and `updatedAt`), leaving status and profile intact
 * - matching is case-insensitive on the stored email address
 * - safe to run more than once
 */
async function main(): Promise<void> {
  const rawEmail = process.argv
    .slice(2)
    .find((argument) => !argument.startsWith("--"));

  if (!rawEmail || !rawEmail.includes("@")) {
    throw new Error(
      "Usage: npm run promote-admin -- <email-of-an-existing-user>",
    );
  }

  const email = rawEmail.trim().toLowerCase();
  loadEnv();
  const db = await connectToDatabase();

  const existing = await findUserDocumentByEmail(db, email);
  if (!existing) {
    throw new Error(
      `No account found for ${email}. Ask the person to register in the app first; this script never creates accounts.`,
    );
  }

  const user = toPublicUser(existing);

  if (user.role === "admin") {
    console.log(`[promote-admin] ${user.email} is already an administrator.`);
    return;
  }

  await usersCollection(db).updateOne(
    { _id: existing._id },
    { $set: { role: "admin", updatedAt: new Date() } },
  );

  console.log(
    `[promote-admin] Promoted ${user.email} (${user.id}) from ${user.role} to admin.`,
  );
  if (user.status !== "active") {
    console.log(
      "[promote-admin] Note: this account is currently blocked. Unblock it from the admin UI before it can use administrator access.",
    );
  }
}

main()
  .catch((error: unknown) => {
    console.error(
      `[promote-admin] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase().catch(() => undefined);
  });
