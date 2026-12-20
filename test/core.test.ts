import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { ObjectId, type Db } from "mongodb";
import {
  loadEnv,
  normalizeBaseUrl,
  resetEnvCache,
} from "../src/config/env.js";
import {
  formatZodIssues,
  listUsersQuerySchema,
  updateMeSchema,
  updateRoleSchema,
  updateStatusSchema,
} from "../src/lib/schemas.js";
import { getDocumentId, toPublicUser } from "../src/lib/serialize-user.js";
import {
  buildUserIdFilter,
  countOtherActiveAdmins,
  escapeRegex,
  isActiveAdmin,
} from "../src/lib/users.js";
import { FakeDb } from "./helpers/fake-db.js";

const ENV_KEYS = [
  "NODE_ENV",
  "PORT",
  "MONGODB_URI",
  "MONGODB_DB_NAME",
  "BETTER_AUTH_URL",
  "CORS_ORIGINS",
] as const;

const ORIGINAL_ENV: Record<string, string | undefined> = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}): void {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, {
    MONGODB_URI: "mongodb://user:pass@localhost:27017/blood_donation",
    MONGODB_DB_NAME: "blood_donation",
    BETTER_AUTH_URL: "https://app.example.com/",
    CORS_ORIGINS: "https://app.example.com, http://localhost:3000/",
    ...overrides,
  });
  resetEnvCache();
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = ORIGINAL_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
});

describe("environment validation", () => {
  it("parses a valid environment with defaults and normalization", () => {
    setEnv();
    const env = loadEnv({ loadDotenv: false });
    assert.equal(env.nodeEnv, "development");
    assert.equal(env.port, 5000);
    assert.equal(env.mongodbUri, "mongodb://user:pass@localhost:27017/blood_donation");
    assert.equal(env.mongodbDbName, "blood_donation");
    assert.equal(env.betterAuthUrl, "https://app.example.com");
    assert.deepEqual(env.corsOrigins, [
      "https://app.example.com",
      "http://localhost:3000",
    ]);
  });

  it("honors PORT and NODE_ENV, and normalizes CORS entries to origins", () => {
    setEnv({
      NODE_ENV: "production",
      PORT: "8080",
      BETTER_AUTH_URL: "  https://blood.example.org/base/  ",
      CORS_ORIGINS:
        "https://blood.example.org/some/path,https://blood.example.org/some/path/, http://localhost:3000",
    });
    const env = loadEnv({ loadDotenv: false });
    assert.equal(env.nodeEnv, "production");
    assert.equal(env.port, 8080);
    assert.equal(env.betterAuthUrl, "https://blood.example.org/base");
    assert.deepEqual(env.corsOrigins, [
      "https://blood.example.org",
      "http://localhost:3000",
    ]);
  });

  it("lists every missing required variable", () => {
    for (const key of ENV_KEYS) delete process.env[key];
    resetEnvCache();
    assert.throws(
      () => loadEnv({ loadDotenv: false }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        for (const missing of [
          "MONGODB_URI",
          "MONGODB_DB_NAME",
          "BETTER_AUTH_URL",
          "CORS_ORIGINS",
        ]) {
          assert.match(error.message, new RegExp(missing));
        }
        return true;
      },
    );
  });

  it("rejects non-numeric and out-of-range PORT values", () => {
    for (const port of ["abc", "0", "70000", "12.5"]) {
      setEnv({ PORT: port });
      assert.throws(() => loadEnv({ loadDotenv: false }), /Invalid environment configuration/);
    }
  });

  it("rejects invalid Better Auth URLs", () => {
    for (const url of ["not a url", "ftp://example.com", "javascript:alert(1)"]) {
      setEnv({ BETTER_AUTH_URL: url });
      assert.throws(() => loadEnv({ loadDotenv: false }), /BETTER_AUTH_URL/);
    }
  });

  it("refuses wildcard or empty CORS allowlists and non-http origins", () => {
    for (const origins of ["*", "https://app.example.com,*", " , ", "ftp://app.example.com"]) {
      setEnv({ CORS_ORIGINS: origins });
      assert.throws(() => loadEnv({ loadDotenv: false }), /CORS_ORIGINS|explicit origins/);
    }
  });

  it("normalizes base URLs like the client does", () => {
    assert.equal(normalizeBaseUrl(" https://example.com/// "), "https://example.com");
    assert.equal(normalizeBaseUrl("http://localhost:3000/"), "http://localhost:3000");
    assert.throws(() => normalizeBaseUrl("mailto:someone@example.com"), /Only http and https/);
  });
});

describe("user serialization", () => {
  it("maps a Better Auth MongoDB document to the public shape", () => {
    const objectId = new ObjectId();
    const createdAt = new Date("2026-01-15T10:30:00.000Z");
    const doc = {
      _id: objectId,
      name: "  Ayesha Rahman  ",
      email: "ayesha@example.com",
      avatarUrl: " https://cdn.example.com/ayesha.jpg ",
      bloodGroup: "O+",
      district: "Dhaka",
      upazila: "Dhanmondi",
      availableForDonation: true,
      directoryConsent: true,
      role: "admin",
      status: "active",
      emailVerified: true,
      createdAt,
      updatedAt: createdAt,
      // Sensitive/extra fields must never be copied to the response.
      password: "hashed-password",
    };

    const user = toPublicUser(doc);
    assert.deepEqual(user, {
      id: objectId.toHexString(),
      name: "Ayesha Rahman",
      email: "ayesha@example.com",
      avatarUrl: "https://cdn.example.com/ayesha.jpg",
      bloodGroup: "O+",
      district: "Dhaka",
      upazila: "Dhanmondi",
      availableForDonation: true,
      directoryConsent: true,
      role: "admin",
      status: "active",
      emailVerified: true,
      createdAt: "2026-01-15T10:30:00.000Z",
      updatedAt: "2026-01-15T10:30:00.000Z",
    });
    assert.equal("password" in user, false);
    // Missing or non-boolean availability/consent values default to false.
    assert.equal(toPublicUser({ _id: "x" }).availableForDonation, false);
    assert.equal(toPublicUser({ _id: "x" }).directoryConsent, false);
    assert.equal(
      toPublicUser({ _id: "x", availableForDonation: "yes" as never, directoryConsent: 1 as never })
        .availableForDonation,
      false,
    );
    assert.equal(
      toPublicUser({ _id: "x", availableForDonation: "yes" as never, directoryConsent: 1 as never })
        .directoryConsent,
      false,
    );
  });

  it("defaults unknown roles to donor and unknown statuses to active", () => {
    const user = toPublicUser({
      _id: "legacy-user-1",
      id: "legacy-user-1",
      name: "Legacy User",
      email: "legacy@example.com",
      role: "superadmin",
      status: "suspended",
      bloodGroup: "Z+",
    });

    assert.equal(user.id, "legacy-user-1");
    assert.equal(user.role, "donor");
    assert.equal(user.status, "active");
    assert.equal(user.bloodGroup, null);
    assert.equal(user.avatarUrl, null);
    assert.equal(user.emailVerified, false);
    assert.equal(user.createdAt, null);
    assert.equal(user.updatedAt, null);
  });

  it("recognizes blocked accounts and uses legacy fields as fallbacks", () => {
    const user = toPublicUser({
      _id: new ObjectId(),
      name: "Blocked User",
      email: "blocked@example.com",
      role: "volunteer",
      status: "blocked",
      image: "https://cdn.example.com/legacy.png",
      createdAt: "2025-12-01T00:00:00.000Z",
    });

    assert.equal(user.role, "volunteer");
    assert.equal(user.status, "blocked");
    assert.equal(user.avatarUrl, "https://cdn.example.com/legacy.png");
    assert.equal(user.createdAt, "2025-12-01T00:00:00.000Z");
  });

  it("prefers avatarUrl over the legacy image field", () => {
    const user = toPublicUser({
      _id: new ObjectId(),
      name: "Avatar User",
      email: "avatar@example.com",
      avatarUrl: "https://cdn.example.com/new.png",
      image: "https://cdn.example.com/old.png",
    });
    assert.equal(user.avatarUrl, "https://cdn.example.com/new.png");
  });

  it("falls back to the id field when _id is empty", () => {
    assert.equal(getDocumentId({ _id: "", id: "stored-id" }), "stored-id");
  });
});

describe("user lookup helpers", () => {
  it("builds a lookup filter that accepts ObjectId, string _id and id", () => {
    const objectId = new ObjectId();
    const filter = buildUserIdFilter(objectId.toHexString()) as {
      $or: Record<string, unknown>[];
    };
    assert.equal(filter.$or.length, 3);
    assert.ok(filter.$or[0]?._id instanceof ObjectId);
    assert.ok((filter.$or[0]?._id as ObjectId).equals(objectId));
    assert.deepEqual(filter.$or[1], { id: objectId.toHexString() });
    assert.deepEqual(filter.$or[2], { _id: objectId.toHexString() });
  });

  it("does not coerce arbitrary or 12-character strings into ObjectIds", () => {
    for (const id of ["legacy-user-1", "123456789012", "zzzzzzzzzzzzzzzzzzzzzzzz"]) {
      const filter = buildUserIdFilter(id) as { $or: Record<string, unknown>[] };
      assert.equal(filter.$or.length, 2);
      assert.equal(Object.values(filter.$or[0] ?? {})[0] instanceof ObjectId, false);
    }
  });

  it("escapes regular expression metacharacters for search", () => {
    const pattern = new RegExp(escapeRegex("a+b(c)[d].*"), "i");
    assert.equal(pattern.test("prefix A+B(C)[D].* suffix"), true);
    assert.equal(pattern.test("aaaaabccccd"), false);
  });

  it("identifies active administrators only", () => {
    assert.equal(isActiveAdmin({ _id: new ObjectId(), role: "admin", status: "active" }), true);
    assert.equal(isActiveAdmin({ _id: new ObjectId(), role: "admin" }), true);
    assert.equal(isActiveAdmin({ _id: new ObjectId(), role: "admin", status: "blocked" }), false);
    assert.equal(isActiveAdmin({ _id: new ObjectId(), role: "donor", status: "active" }), false);
    assert.equal(isActiveAdmin({ _id: new ObjectId(), role: "volunteer", status: "active" }), false);
    assert.equal(isActiveAdmin({ _id: new ObjectId(), status: "active" }), false);
  });

  it("counts only other active administrators", async () => {
    const fakeDb = new FakeDb();
    const users = fakeDb.collection("user");
    const adminA = { _id: new ObjectId(), name: "A", email: "a@example.com", role: "admin", status: "active" };
    const adminB = { _id: new ObjectId(), name: "B", email: "b@example.com", role: "admin", status: "active" };
    const blockedAdmin = { _id: new ObjectId(), name: "C", email: "c@example.com", role: "admin", status: "blocked" };
    const legacyAdmin = { _id: "legacy-admin", name: "D", email: "d@example.com", role: "admin" };
    const donor = { _id: new ObjectId(), name: "E", email: "e@example.com", role: "donor", status: "active" };
    users.docs.push(adminA, adminB, blockedAdmin, legacyAdmin, donor);

    const db = fakeDb as unknown as Db;
    assert.equal(await countOtherActiveAdmins(db, adminA), 2);
    assert.equal(await countOtherActiveAdmins(db, adminB), 2);
    assert.equal(await countOtherActiveAdmins(db, legacyAdmin), 2);
    assert.equal(await countOtherActiveAdmins(db, donor), 3);
  });
});

describe("request validation schemas", () => {
  it("accepts and trims valid profile updates", () => {
    const result = updateMeSchema.safeParse({
      name: "  Ayesha Rahman  ",
      avatarUrl: " https://cdn.example.com/a.jpg ",
      bloodGroup: "AB-",
      district: " Dhaka ",
      upazila: " Dhanmondi ",
    });
    assert.equal(result.success, true);
    if (!result.success) return;
    assert.deepEqual(result.data, {
      name: "Ayesha Rahman",
      avatarUrl: "https://cdn.example.com/a.jpg",
      bloodGroup: "AB-",
      district: "Dhaka",
      upazila: "Dhanmondi",
    });
  });

  it("normalizes empty and null avatar URLs to null", () => {
    const empty = updateMeSchema.safeParse({ avatarUrl: "" });
    const explicitNull = updateMeSchema.safeParse({ avatarUrl: null });
    assert.equal(empty.success && empty.data.avatarUrl, null);
    assert.equal(explicitNull.success && explicitNull.data.avatarUrl, null);
    assert.equal(empty.success && "name" in empty.data, false);
  });

  it("rejects server-owned or unknown fields with a body-level detail", () => {
    for (const payload of [
      { role: "admin" },
      { status: "blocked" },
      { email: "attacker@example.com" },
      { password: "a-new-password-1" },
      { name: "Valid Name", role: "admin" },
    ]) {
      const result = updateMeSchema.safeParse(payload);
      assert.equal(result.success, false);
      if (result.success) continue;
      const details = formatZodIssues(result.error);
      assert.equal(details.some((detail) => detail.field === "body" && /Unrecognized key/.test(detail.message)), true);
    }
  });

  it("rejects invalid profile values and empty updates", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ bloodGroup: "Z+" }, "bloodGroup"],
      [{ bloodGroup: "o+" }, "bloodGroup"],
      [{ name: "A" }, "name"],
      [{ name: "   " }, "name"],
      [{ district: " D " }, "district"],
      [{ upazila: "x".repeat(65) }, "upazila"],
      [{ avatarUrl: "javascript:alert(1)" }, "avatarUrl"],
      [{ avatarUrl: "ftp://example.com/a.png" }, "avatarUrl"],
      [{ avatarUrl: "https://example.com/" + "a".repeat(2048) }, "avatarUrl"],
    ];
    for (const [payload, field] of cases) {
      const result = updateMeSchema.safeParse(payload);
      assert.equal(result.success, false, `expected ${JSON.stringify(payload)} to fail`);
      if (result.success) continue;
      const details = formatZodIssues(result.error);
      assert.equal(details.some((detail) => detail.field === field), true);
    }

    const empty = updateMeSchema.safeParse({});
    assert.equal(empty.success, false);
    if (!empty.success) {
      assert.match(formatZodIssues(empty.error)[0]?.message ?? "", /at least one profile field/);
    }
  });

  it("parses list query defaults, coercions and filters", () => {
    const defaults = listUsersQuerySchema.parse({});
    assert.deepEqual(defaults, { page: 1, limit: 10 });

    const parsed = listUsersQuerySchema.parse({
      page: "2",
      limit: "25",
      search: "  Ayesha  ",
      role: "donor",
      status: "blocked",
    });
    assert.deepEqual(parsed, {
      page: 2,
      limit: 25,
      search: "Ayesha",
      role: "donor",
      status: "blocked",
    });

    const blanks = listUsersQuerySchema.parse({ search: "  ", role: "", status: "" });
    assert.equal(blanks.page, 1);
    assert.equal(blanks.limit, 10);
    assert.equal(blanks.search, undefined);
    assert.equal(blanks.role, undefined);
    assert.equal(blanks.status, undefined);
  });

  it("rejects invalid list query values", () => {
    const invalid: Array<[Record<string, unknown>, string]> = [
      [{ page: "0" }, "page"],
      [{ page: "-1" }, "page"],
      [{ page: "1.5" }, "page"],
      [{ page: "abc" }, "page"],
      [{ limit: "0" }, "limit"],
      [{ limit: "51" }, "limit"],
      [{ limit: "abc" }, "limit"],
      [{ role: "owner" }, "role"],
      [{ status: "deleted" }, "status"],
      [{ search: "x".repeat(101) }, "search"],
      [{ role: ["admin", "donor"] }, "role"],
    ];
    for (const [payload, field] of invalid) {
      const result = listUsersQuerySchema.safeParse(payload);
      assert.equal(result.success, false, `expected ${JSON.stringify(payload)} to fail`);
      if (result.success) continue;
      assert.equal(
        formatZodIssues(result.error).some((detail) => detail.field === field),
        true,
      );
    }
  });

  it("validates strict role and status payloads", () => {
    for (const role of ["donor", "volunteer", "admin"]) {
      assert.equal(updateRoleSchema.safeParse({ role }).success, true);
    }
    for (const payload of [{}, { role: "owner" }, { role: "admin", extra: true }, { role: null }]) {
      assert.equal(updateRoleSchema.safeParse(payload).success, false);
    }

    for (const status of ["active", "blocked"]) {
      assert.equal(updateStatusSchema.safeParse({ status }).success, true);
    }
    for (const payload of [{}, { status: "deleted" }, { status: "active", note: "x" }]) {
      assert.equal(updateStatusSchema.safeParse(payload).success, false);
    }
  });
});
