import assert from "node:assert/strict";
import type { webcrypto } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { ObjectId, type Db } from "mongodb";
import { createApp } from "../src/app.js";
import { loadEnv, resetEnvCache } from "../src/config/env.js";
import { FakeDb, type StoredDocument } from "./helpers/fake-db.js";

interface ErrorPayload {
  code: string;
  message: string;
  details?: { field: string; message: string }[];
}

interface UserView {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  bloodGroup: string | null;
  district: string | null;
  upazila: string | null;
  role: string;
  status: string;
  emailVerified: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

interface UsersView {
  users: UserView[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

interface ApiResponse {
  status: number;
  headers: Headers;
  body: Record<string, unknown> | null;
}

interface RequestOptions {
  method?: string;
  token?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

const KID = "test-jwk-1";

const fakeDb = new FakeDb();
let httpServer: Server;
let jwksServer: Server;
let appUrl = "";
let baseUrl = "";
let privateKey: webcrypto.CryptoKey;
let attackerKey: webcrypto.CryptoKey;

async function api(path: string, options: RequestOptions = {}): Promise<ApiResponse> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...options.headers,
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    headers["Content-Type"] ??= "application/json";
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${appUrl}${path}`, {
    method: options.method ?? "GET",
    headers,
    body,
  });
  const text = await response.text();
  let parsed: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  return { status: response.status, headers: response.headers, body: parsed };
}

function errorOf(response: ApiResponse): ErrorPayload {
  const body = response.body;
  assert.ok(body, "expected a JSON error body");
  const error = body.error;
  assert.ok(error && typeof error === "object", "expected an `error` object");
  return error as ErrorPayload;
}

function userOf(response: ApiResponse): UserView {
  const body = response.body;
  assert.ok(body, "expected a JSON body");
  const user = body.user;
  assert.ok(user && typeof user === "object", "expected a `user` object");
  return user as UserView;
}

function listOf(response: ApiResponse): UsersView {
  const body = response.body;
  assert.ok(body && Array.isArray(body.users), "expected a `users` array");
  return body as unknown as UsersView;
}

type SeedInput = {
  name: string;
  email: string;
  role?: string;
  status?: string | null;
  bloodGroup?: string | null;
  district?: string | null;
  upazila?: string | null;
  avatarUrl?: string | null;
  image?: string | null;
  createdAt?: Date;
  extra?: Record<string, unknown>;
};

function seedUser(input: SeedInput): {
  id: string;
  objectId: ObjectId;
  doc: StoredDocument;
} {
  const objectId = new ObjectId();
  const createdAt = input.createdAt ?? new Date();
  const doc: StoredDocument = {
    _id: objectId,
    name: input.name,
    email: input.email,
    role: input.role ?? "donor",
    ...(input.status === null ? {} : { status: input.status ?? "active" }),
    bloodGroup: input.bloodGroup ?? null,
    district: input.district ?? null,
    upazila: input.upazila ?? null,
    emailVerified: true,
    createdAt,
    updatedAt: createdAt,
    ...(input.avatarUrl !== undefined ? { avatarUrl: input.avatarUrl } : {}),
    ...(input.image !== undefined ? { image: input.image } : {}),
    ...(input.extra ?? {}),
  };
  fakeDb.collection("user").docs.push(doc);
  return { id: objectId.toHexString(), objectId, doc };
}

function seedLegacyUser(id: string, input: Omit<SeedInput, "email"> & { email?: string }): void {
  const createdAt = input.createdAt ?? new Date();
  fakeDb.collection("user").docs.push({
    _id: id,
    id,
    name: input.name,
    email: input.email ?? `${id}@example.com`,
    role: input.role ?? "donor",
    status: input.status ?? "active",
    bloodGroup: input.bloodGroup ?? null,
    district: input.district ?? null,
    upazila: input.upazila ?? null,
    emailVerified: true,
    createdAt,
    updatedAt: createdAt,
  });
}

function storedUser(id: string): StoredDocument {
  const found = fakeDb.collection("user").docs.find((document) =>
    document._id instanceof ObjectId
      ? document._id.toHexString() === id
      : document._id === id || document.id === id,
  );
  assert.ok(found, `expected user ${id} in the fake database`);
  return found;
}

function seedSession(userId: ObjectId | string): string {
  const objectId = new ObjectId();
  fakeDb.collection("session").docs.push({
    _id: objectId,
    userId,
    token: `session-token-${objectId.toHexString()}`,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return objectId.toHexString();
}

async function signToken(
  subject: string | null,
  options: {
    issuer?: string;
    audience?: string;
    expiresIn?: string | number;
    kid?: string;
    claims?: Record<string, unknown>;
    key?: webcrypto.CryptoKey;
  } = {},
): Promise<string> {
  const jwt = new SignJWT({
    name: "Claim Name",
    email: "claim@example.com",
    role: "donor",
    status: "active",
    ...options.claims,
  })
    .setProtectedHeader({ alg: "EdDSA", kid: options.kid ?? KID })
    .setIssuer(options.issuer ?? baseUrl)
    .setAudience(options.audience ?? baseUrl)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? "15m");
  if (subject !== null) jwt.setSubject(subject);
  return jwt.sign(options.key ?? privateKey);
}

async function createAdmin(name = "Admin User"): Promise<{ user: ReturnType<typeof seedUser>; token: string }> {
  const user = seedUser({ name, email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.com`, role: "admin" });
  return { user, token: await signToken(user.id) };
}

before(async () => {
  const keyPair = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keyPair.privateKey;
  const attackerPair = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  attackerKey = attackerPair.privateKey;

  const publicJwk: JWK = {
    ...(await exportJWK(keyPair.publicKey)),
    kid: KID,
    alg: "EdDSA",
    use: "sig",
  };

  jwksServer = createServer((request, response) => {
    if (request.url === "/api/auth/jwks") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  const jwksPort = (jwksServer.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${jwksPort}`;

  process.env.NODE_ENV = "test";
  delete process.env.PORT;
  process.env.MONGODB_URI = "mongodb://127.0.0.1:1/unused";
  process.env.MONGODB_DB_NAME = "rokt_test";
  process.env.BETTER_AUTH_URL = baseUrl;
  process.env.CORS_ORIGINS = "https://allowed.example, http://localhost:3000";
  resetEnvCache();
  loadEnv({ loadDotenv: false });

  const app = createApp(fakeDb as unknown as Db);
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  appUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
});

beforeEach(() => {
  fakeDb.reset();
});

describe("platform endpoints", () => {
  it("reports healthy when the database responds to ping", async () => {
    const response = await api("/health");
    assert.equal(response.status, 200);
    assert.equal(response.body?.status, "ok");
    assert.equal(response.body?.database, "connected");
    assert.equal(typeof response.body?.timestamp, "string");
  });

  it("reports degraded with 503 when the database ping fails", async () => {
    fakeDb.pingFails = true;
    const response = await api("/health");
    assert.equal(response.status, 503);
    assert.equal(response.body?.status, "degraded");
    assert.equal(response.body?.database, "disconnected");
  });

  it("returns JSON 404 for unknown routes and hides x-powered-by", async () => {
    const response = await api("/api/does-not-exist");
    assert.equal(response.status, 404);
    assert.equal(errorOf(response).code, "NOT_FOUND");
    assert.equal(response.headers.get("x-powered-by"), null);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  });

  it("returns 400 INVALID_JSON for malformed JSON bodies", async () => {
    const response = await api("/api/me", { method: "PATCH", rawBody: "{ not json" });
    assert.equal(response.status, 400);
    assert.equal(errorOf(response).code, "INVALID_JSON");
  });

  it("only sends CORS headers to configured origins", async () => {
    const allowed = await api("/health", { headers: { Origin: "https://allowed.example" } });
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://allowed.example");

    const local = await api("/health", { headers: { Origin: "http://localhost:3000" } });
    assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:3000");

    const disallowed = await api("/health", { headers: { Origin: "https://evil.example" } });
    assert.equal(disallowed.headers.get("access-control-allow-origin"), null);

    const trailingSlash = await api("/health", { headers: { Origin: "https://allowed.example/" } });
    assert.equal(trailingSlash.headers.get("access-control-allow-origin"), null);
  });

  it("answers CORS preflight requests for allowed origins", async () => {
    const response = await api("/api/me", {
      method: "OPTIONS",
      headers: {
        Origin: "https://allowed.example",
        "Access-Control-Request-Method": "PATCH",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://allowed.example");
    assert.match(response.headers.get("access-control-allow-methods") ?? "", /PATCH/);
    assert.match(response.headers.get("access-control-allow-headers") ?? "", /authorization/i);
    assert.equal(response.headers.get("access-control-allow-credentials"), null);
  });
});

describe("authentication middleware", () => {
  it("rejects missing, malformed and non-JWT credentials with 401", async () => {
    const missing = await api("/api/me");
    assert.equal(missing.status, 401);
    assert.equal(errorOf(missing).code, "UNAUTHENTICATED");

    const basic = await api("/api/me", { headers: { Authorization: "Basic dXNlcjpwYXNz" } });
    assert.equal(basic.status, 401);
    assert.equal(errorOf(basic).code, "UNAUTHENTICATED");

    const garbage = await api("/api/me", { token: "not-a-jwt" });
    assert.equal(garbage.status, 401);
    assert.equal(errorOf(garbage).code, "INVALID_TOKEN");
  });

  it("rejects expired, misaddressed, unsigned-algorithm and wrongly signed tokens", async () => {
    const user = seedUser({ name: "Token Target", email: "token@example.com" });
    const expired = await signToken(user.id, { expiresIn: Math.floor(Date.now() / 1000) - 60 });
    const wrongIssuer = await signToken(user.id, { issuer: "https://other.example" });
    const wrongAudience = await signToken(user.id, { audience: "https://other.example" });
    const noSubject = await signToken(null);
    const wrongKey = await signToken(user.id, { key: attackerKey });
    const hmacKey = new TextEncoder().encode("a-symmetric-secret-that-should-not-be-accepted");
    const wrongAlgorithm = await new SignJWT({ role: "donor" })
      .setProtectedHeader({ alg: "HS256", kid: KID })
      .setSubject(user.id)
      .setIssuer(baseUrl)
      .setAudience(baseUrl)
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(hmacKey);

    for (const token of [expired, wrongIssuer, wrongAudience, noSubject, wrongKey, wrongAlgorithm]) {
      const response = await api("/api/me", { token });
      assert.equal(response.status, 401);
      assert.equal(errorOf(response).code, "INVALID_TOKEN");
    }
  });

  it("returns 503 AUTH_UNAVAILABLE when the JWKS endpoint is unreachable", async () => {
    const user = seedUser({ name: "Offline Check", email: "offline@example.com" });
    const unreachableBaseUrl = "http://127.0.0.1:1";
    process.env.BETTER_AUTH_URL = unreachableBaseUrl;
    resetEnvCache();
    loadEnv({ loadDotenv: false });
    try {
      const token = await signToken(user.id, { issuer: unreachableBaseUrl, audience: unreachableBaseUrl });
      const response = await api("/api/me", { token });
      assert.equal(response.status, 503);
      assert.equal(errorOf(response).code, "AUTH_UNAVAILABLE");
    } finally {
      process.env.BETTER_AUTH_URL = baseUrl;
      resetEnvCache();
      loadEnv({ loadDotenv: false });
    }
  });

  it("uses the database row for role and status, ignoring token claims", async () => {
    const user = seedUser({
      name: "Database Row",
      email: "db-row@example.com",
      role: "volunteer",
      status: "active",
      bloodGroup: "B+",
      district: "Sylhet",
      upazila: "Zindabazar",
      extra: { password: "hash-that-must-not-leak" },
    });
    // The token claims claim admin + blocked; the database says volunteer + active.
    const token = await signToken(user.id, { claims: { role: "admin", status: "blocked", name: "Claim Name" } });
    const response = await api("/api/me", { token });
    assert.equal(response.status, 200);
    const view = userOf(response);
    assert.equal(view.id, user.id);
    assert.equal(view.name, "Database Row");
    assert.equal(view.role, "volunteer");
    assert.equal(view.status, "active");
    assert.deepEqual(Object.keys(view).sort(), [
      "availableForDonation",
      "avatarUrl",
      "bloodGroup",
      "createdAt",
      "directoryConsent",
      "district",
      "email",
      "emailVerified",
      "id",
      "name",
      "role",
      "status",
      "upazila",
      "updatedAt",
    ]);
  });

  it("returns 401 ACCOUNT_NOT_FOUND when the database user no longer exists", async () => {
    const token = await signToken(new ObjectId().toHexString());
    const response = await api("/api/me", { token });
    assert.equal(response.status, 401);
    assert.equal(errorOf(response).code, "ACCOUNT_NOT_FOUND");
  });

  it("returns 403 ACCOUNT_BLOCKED for blocked accounts", async () => {
    const user = seedUser({ name: "Blocked User", email: "blocked@example.com", status: "blocked" });
    const token = await signToken(user.id);
    const me = await api("/api/me", { token });
    assert.equal(me.status, 403);
    assert.equal(errorOf(me).code, "ACCOUNT_BLOCKED");

    const patch = await api("/api/me", { method: "PATCH", token, body: { name: "New Name" } });
    assert.equal(patch.status, 403);
    assert.equal(errorOf(patch).code, "ACCOUNT_BLOCKED");
  });

  it("resolves legacy string _id documents", async () => {
    seedLegacyUser("legacy-user-1", { name: "Legacy User", email: "legacy@example.com", role: "volunteer" });
    const token = await signToken("legacy-user-1");
    const response = await api("/api/me", { token });
    assert.equal(response.status, 200);
    assert.equal(userOf(response).id, "legacy-user-1");
    assert.equal(userOf(response).role, "volunteer");

    const patch = await api("/api/me", {
      method: "PATCH",
      token,
      body: { name: "Legacy Renamed", bloodGroup: "A-" },
    });
    assert.equal(patch.status, 200);
    assert.equal(userOf(patch).name, "Legacy Renamed");
    assert.equal(storedUser("legacy-user-1").bloodGroup, "A-");
  });
});

describe("PATCH /api/me", () => {
  it("updates validated profile fields and leaves server-owned fields untouched", async () => {
    const user = seedUser({
      name: "Old Name",
      email: "old@example.com",
      role: "donor",
      status: "active",
      extra: { password: "hash" },
    });
    const token = await signToken(user.id, { claims: { role: "admin" } });

    const response = await api("/api/me", {
      method: "PATCH",
      token,
      body: {
        name: "  Ayesha Rahman  ",
        avatarUrl: " https://cdn.example.com/a.jpg ",
        bloodGroup: "O+",
        district: " Dhaka ",
        upazila: " Dhanmondi ",
      },
    });

    assert.equal(response.status, 200);
    const view = userOf(response);
    assert.equal(view.name, "Ayesha Rahman");
    assert.equal(view.email, "old@example.com");
    assert.equal(view.avatarUrl, "https://cdn.example.com/a.jpg");
    assert.equal(view.bloodGroup, "O+");
    assert.equal(view.district, "Dhaka");
    assert.equal(view.upazila, "Dhanmondi");
    assert.equal(view.role, "donor");
    assert.equal(view.status, "active");
    assert.equal("password" in view, false);

    const stored = storedUser(user.id);
    assert.equal(stored.name, "Ayesha Rahman");
    assert.equal(stored.avatarUrl, "https://cdn.example.com/a.jpg");
    assert.equal(stored.image, "https://cdn.example.com/a.jpg");
    assert.equal(stored.bloodGroup, "O+");
    assert.equal(stored.role, "donor");
    assert.equal(stored.status, "active");
    assert.ok(stored.updatedAt instanceof Date);
  });

  it("supports partial updates without overwriting other fields", async () => {
    const user = seedUser({
      name: "Partial User",
      email: "partial@example.com",
      bloodGroup: "A+",
      district: "Khulna",
      upazila: "Sonadanga",
      avatarUrl: "https://cdn.example.com/p.png",
    });
    const token = await signToken(user.id);

    const response = await api("/api/me", { method: "PATCH", token, body: { district: "Jashore" } });
    assert.equal(response.status, 200);
    const view = userOf(response);
    assert.equal(view.district, "Jashore");
    assert.equal(view.name, "Partial User");
    assert.equal(view.bloodGroup, "A+");
    assert.equal(view.upazila, "Sonadanga");
    assert.equal(view.avatarUrl, "https://cdn.example.com/p.png");
  });

  it("clears the avatar with an empty string or null, including legacy image", async () => {
    const user = seedUser({
      name: "Avatar User",
      email: "avatar@example.com",
      image: "https://cdn.example.com/legacy.png",
    });
    const token = await signToken(user.id);

    const first = await api("/api/me", { method: "PATCH", token, body: { avatarUrl: "" } });
    assert.equal(first.status, 200);
    assert.equal(userOf(first).avatarUrl, null);
    assert.equal(storedUser(user.id).avatarUrl, null);
    assert.equal(storedUser(user.id).image, null);

    const second = await api("/api/me", { method: "PATCH", token, body: { avatarUrl: null } });
    assert.equal(second.status, 200);
    assert.equal(userOf(second).avatarUrl, null);
  });

  it("rejects attempts to change role, status, email or password", async () => {
    const user = seedUser({ name: "Secure User", email: "secure@example.com" });
    const token = await signToken(user.id);

    for (const payload of [
      { role: "admin" },
      { status: "blocked" },
      { name: "Secure User", role: "admin" },
      { email: "new@example.com" },
      { password: "new-password-1" },
    ]) {
      const response = await api("/api/me", { method: "PATCH", token, body: payload });
      assert.equal(response.status, 400, `expected ${JSON.stringify(payload)} to fail`);
      const error = errorOf(response);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.equal(error.details?.[0]?.field, "body");
      assert.match(error.details?.[0]?.message ?? "", /Unrecognized key/);
    }

    const stored = storedUser(user.id);
    assert.equal(stored.role, "donor");
    assert.equal(stored.status, "active");
    assert.equal(stored.email, "secure@example.com");
    assert.equal(stored.name, "Secure User");
  });

  it("rejects invalid values and empty update bodies", async () => {
    const user = seedUser({ name: "Valid User", email: "valid@example.com" });
    const token = await signToken(user.id);

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ bloodGroup: "Z+" }, "bloodGroup"],
      [{ name: "A" }, "name"],
      [{ district: " D " }, "district"],
      [{ upazila: "x".repeat(65) }, "upazila"],
      [{ avatarUrl: "javascript:alert(1)" }, "avatarUrl"],
      [{}, "body"],
    ];
    for (const [payload, field] of cases) {
      const response = await api("/api/me", { method: "PATCH", token, body: payload });
      assert.equal(response.status, 400, `expected ${JSON.stringify(payload)} to fail`);
      const error = errorOf(response);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.equal(error.details?.some((detail) => detail.field === field), true);
    }

    const stored = storedUser(user.id);
    assert.equal(stored.name, "Valid User");
    assert.equal(stored.bloodGroup, null);
    assert.equal(stored.avatarUrl, undefined);
  });
});

describe("GET /api/users", () => {
  it("forbids donors, volunteers and blocked admins", async () => {
    const donor = seedUser({ name: "Donor", email: "donor@example.com", role: "donor" });
    const volunteer = seedUser({ name: "Volunteer", email: "volunteer@example.com", role: "volunteer" });
    const blockedAdmin = seedUser({ name: "Blocked Admin", email: "blocked-admin@example.com", role: "admin", status: "blocked" });

    for (const [id, expectedCode] of [
      [donor.id, "FORBIDDEN"],
      [volunteer.id, "FORBIDDEN"],
      [blockedAdmin.id, "ACCOUNT_BLOCKED"],
    ] as const) {
      const response = await api("/api/users", { token: await signToken(id) });
      assert.equal(response.status, 403);
      assert.equal(errorOf(response).code, expectedCode);
    }
  });

  it("lists accounts newest first with pagination and clamps out-of-range pages", async () => {
    const admin = await createAdmin();
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    for (let index = 0; index < 11; index += 1) {
      seedUser({
        name: `Member ${String(index).padStart(2, "0")}`,
        email: `member${index}@example.com`,
        createdAt: new Date(base + index * 60_000),
      });
    }

    const firstPage = await api("/api/users?limit=5&page=1", { token: admin.token });
    assert.equal(firstPage.status, 200);
    const pageOne = listOf(firstPage);
    assert.equal(pageOne.users.length, 5);
    assert.equal(pageOne.pagination.page, 1);
    assert.equal(pageOne.pagination.limit, 5);
    assert.equal(pageOne.pagination.total, 12);
    assert.equal(pageOne.pagination.totalPages, 3);
    // Newest first: requester (now) then Member 10, 09, 08, 07.
    assert.equal(pageOne.users[0]?.id, admin.user.id);
    assert.deepEqual(
      pageOne.users.slice(1).map((member) => member.name),
      ["Member 10", "Member 09", "Member 08", "Member 07"],
    );

    const secondPage = listOf(await api("/api/users?limit=5&page=2", { token: admin.token }));
    assert.deepEqual(
      secondPage.users.map((member) => member.name),
      ["Member 06", "Member 05", "Member 04", "Member 03", "Member 02"],
    );

    const clamped = listOf(await api("/api/users?limit=5&page=99", { token: admin.token }));
    assert.equal(clamped.pagination.page, 3);
    assert.equal(clamped.users.length, 2);
    assert.deepEqual(clamped.users.map((member) => member.name), ["Member 01", "Member 00"]);

    const defaults = listOf(await api("/api/users", { token: admin.token }));
    assert.equal(defaults.pagination.limit, 10);
    assert.equal(defaults.pagination.page, 1);
    assert.equal(defaults.users.length, 10);
  });

  it("validates pagination and filter query parameters", async () => {
    const admin = await createAdmin();
    const cases: Array<[string, string]> = [
      ["limit=500", "limit"],
      ["limit=0", "limit"],
      ["limit=abc", "limit"],
      ["page=0", "page"],
      ["page=1.5", "page"],
      ["role=superuser", "role"],
      ["status=deleted", "status"],
      [`search=${"x".repeat(101)}`, "search"],
    ];
    for (const [query, field] of cases) {
      const response = await api(`/api/users?${query}`, { token: admin.token });
      assert.equal(response.status, 400, `expected ?${query} to fail`);
      const error = errorOf(response);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.equal(error.details?.some((detail) => detail.field === field), true);
    }
  });

  it("filters by role, status and escaped search terms", async () => {
    const admin = await createAdmin();
    seedUser({ name: "Ayesha Rahman", email: "ayesha@example.com", role: "donor", status: "active", bloodGroup: "O+" });
    seedUser({ name: "Bashir Ahmed", email: "bashir@example.com", role: "volunteer", status: "active" });
    seedUser({ name: "Charu Das", email: "charu@example.com", role: "donor", status: "blocked" });
    seedUser({ name: "Dilruba Missing Status", email: "dilruba@example.com", role: "donor", status: null });
    seedUser({ name: "C++ Lab", email: "plus+tag@example.com", role: "donor", status: "active" });

    const donors = listOf(await api("/api/users?role=donor", { token: admin.token }));
    assert.equal(donors.pagination.total, 4);
    assert.equal(donors.users.every((member) => member.role === "donor"), true);

    const active = listOf(await api("/api/users?status=active&limit=50", { token: admin.token }));
    assert.equal(active.pagination.total, 5);
    assert.equal(active.users.some((member) => member.name === "Charu Das"), false);
    assert.equal(active.users.some((member) => member.name === "Dilruba Missing Status"), true);

    const blocked = listOf(await api("/api/users?status=blocked", { token: admin.token }));
    assert.deepEqual(blocked.users.map((member) => member.name), ["Charu Das"]);

    const byEmail = listOf(await api("/api/users?search=AYESHA%40EXAMPLE", { token: admin.token }));
    assert.deepEqual(byEmail.users.map((member) => member.name), ["Ayesha Rahman"]);

    const byName = listOf(await api("/api/users?search=rahman", { token: admin.token }));
    assert.deepEqual(byName.users.map((member) => member.name), ["Ayesha Rahman"]);

    const regexChars = listOf(await api(`/api/users?search=${encodeURIComponent("C++")}`, { token: admin.token }));
    assert.deepEqual(regexChars.users.map((member) => member.name), ["C++ Lab"]);

    const unmatched = listOf(await api("/api/users?search=%28", { token: admin.token }));
    assert.equal(unmatched.users.length, 0);

    const combined = listOf(
      await api("/api/users?role=donor&status=active&search=example&limit=50", { token: admin.token }),
    );
    assert.equal(combined.pagination.total, 3);
    assert.equal(combined.users.every((member) => member.role === "donor" && member.status === "active"), true);

    const blankSearch = listOf(await api("/api/users?search=&role=&status=", { token: admin.token }));
    assert.equal(blankSearch.pagination.total, 6);
  });

  it("returns an empty page when nothing matches", async () => {
    const admin = await createAdmin();
    const response = await api("/api/users?search=no-such-person", { token: admin.token });
    assert.equal(response.status, 200);
    const list = listOf(response);
    assert.deepEqual(list.users, []);
    assert.deepEqual(list.pagination, { page: 1, limit: 10, total: 0, totalPages: 1 });
  });
});

describe("PATCH /api/users/:id/role", () => {
  it("lets an admin change another role, effective on the user's next request", async () => {
    const admin = await createAdmin();
    const member = seedUser({ name: "Member One", email: "member1@example.com", role: "donor" });
    const memberToken = await signToken(member.id);

    const demoteToVolunteer = await api(`/api/users/${member.id}/role`, {
      method: "PATCH",
      token: admin.token,
      body: { role: "volunteer" },
    });
    assert.equal(demoteToVolunteer.status, 200);
    assert.equal(userOf(demoteToVolunteer).role, "volunteer");
    assert.equal(storedUser(member.id).role, "volunteer");
    assert.equal(userOf(await api("/api/me", { token: memberToken })).role, "volunteer");

    // The same already-issued token unlocks admin access once promoted; no re-login needed.
    const promoted = await api(`/api/users/${member.id}/role`, {
      method: "PATCH",
      token: admin.token,
      body: { role: "admin" },
    });
    assert.equal(promoted.status, 200);
    assert.equal(userOf(promoted).role, "admin");
    assert.equal((await api("/api/users", { token: memberToken })).status, 200);

    // ...and loses it immediately when demoted again by the original admin.
    const demoted = await api(`/api/users/${member.id}/role`, {
      method: "PATCH",
      token: admin.token,
      body: { role: "donor" },
    });
    assert.equal(demoted.status, 200);
    assert.equal(userOf(demoted).role, "donor");
    const forbidden = await api("/api/users", { token: memberToken });
    assert.equal(forbidden.status, 403);
    assert.equal(errorOf(forbidden).code, "FORBIDDEN");
    assert.equal(userOf(await api("/api/me", { token: memberToken })).role, "donor");
  });

  it("rejects self role changes even when the role is unchanged", async () => {
    const admin = await createAdmin();
    for (const role of ["donor", "admin"]) {
      const response = await api(`/api/users/${admin.user.id}/role`, {
        method: "PATCH",
        token: admin.token,
        body: { role },
      });
      assert.equal(response.status, 403);
      assert.equal(errorOf(response).code, "SELF_ROLE_CHANGE");
    }
    assert.equal(storedUser(admin.user.id).role, "admin");
  });

  it("allows demoting another admin while keeping the requester active", async () => {
    const adminA = await createAdmin("Admin Alpha");
    const adminB = seedUser({ name: "Admin Beta", email: "beta@example.com", role: "admin" });
    const betaToken = await signToken(adminB.id);

    const response = await api(`/api/users/${adminB.id}/role`, {
      method: "PATCH",
      token: adminA.token,
      body: { role: "volunteer" },
    });
    assert.equal(response.status, 200);
    assert.equal(userOf(response).role, "volunteer");
    const betaUsers = await api("/api/users", { token: betaToken });
    assert.equal(betaUsers.status, 403);
    assert.equal(errorOf(betaUsers).code, "FORBIDDEN");
    assert.equal(storedUser(adminA.user.id).role, "admin");
  });

  it("rejects invalid payloads and unknown users", async () => {
    const admin = await createAdmin();
    const member = seedUser({ name: "Payload Target", email: "payload@example.com" });

    const invalid: Array<Record<string, unknown>> = [
      {},
      { role: "superuser" },
      { role: "Admin" },
      { role: "donor", extra: true },
      { role: null },
    ];
    for (const body of invalid) {
      const response = await api(`/api/users/${member.id}/role`, {
        method: "PATCH",
        token: admin.token,
        body,
      });
      assert.equal(response.status, 400, `expected ${JSON.stringify(body)} to fail`);
      assert.equal(errorOf(response).code, "VALIDATION_ERROR");
    }
    assert.equal(storedUser(member.id).role, "donor");

    for (const unknownId of [new ObjectId().toHexString(), "not-a-real-id"]) {
      const response = await api(`/api/users/${unknownId}/role`, {
        method: "PATCH",
        token: admin.token,
        body: { role: "volunteer" },
      });
      assert.equal(response.status, 404);
      assert.equal(errorOf(response).code, "USER_NOT_FOUND");
    }
  });

  it("resolves legacy string-id users", async () => {
    const admin = await createAdmin();
    seedLegacyUser("legacy-42", { name: "Legacy Forty Two", role: "donor" });
    const response = await api("/api/users/legacy-42/role", {
      method: "PATCH",
      token: admin.token,
      body: { role: "volunteer" },
    });
    assert.equal(response.status, 200);
    assert.equal(userOf(response).id, "legacy-42");
    assert.equal(userOf(response).role, "volunteer");
    assert.equal(storedUser("legacy-42").role, "volunteer");
  });
});

describe("PATCH /api/users/:id/status", () => {
  it("blocks a user, revokes only their sessions and denies further API access", async () => {
    const admin = await createAdmin();
    const target = seedUser({ name: "Target User", email: "target@example.com", role: "volunteer" });
    const bystander = seedUser({ name: "Bystander", email: "bystander@example.com", role: "donor" });
    const targetToken = await signToken(target.id);
    const bystanderToken = await signToken(bystander.id);

    seedSession(target.objectId);
    seedSession(target.objectId);
    seedSession(target.id); // legacy string userId form
    const bystanderSession = seedSession(bystander.objectId);

    const response = await api(`/api/users/${target.id}/status`, {
      method: "PATCH",
      token: admin.token,
      body: { status: "blocked" },
    });
    assert.equal(response.status, 200);
    const view = userOf(response);
    assert.equal(view.status, "blocked");
    assert.equal(view.role, "volunteer");
    assert.equal(storedUser(target.id).status, "blocked");

    const remainingSessions = fakeDb.collection("session").docs;
    assert.equal(remainingSessions.length, 1);
    assert.equal(String(remainingSessions[0]?._id), bystanderSession);

    const denied = await api("/api/me", { token: targetToken });
    assert.equal(denied.status, 403);
    assert.equal(errorOf(denied).code, "ACCOUNT_BLOCKED");
    const deniedPatch = await api("/api/me", { method: "PATCH", token: targetToken, body: { name: "Still Blocked" } });
    assert.equal(deniedPatch.status, 403);
    assert.equal(errorOf(deniedPatch).code, "ACCOUNT_BLOCKED");

    const allowed = await api("/api/me", { token: bystanderToken });
    assert.equal(allowed.status, 200);
    assert.equal(userOf(allowed).id, bystander.id);
  });

  it("unblocks a user so their existing token works again", async () => {
    const admin = await createAdmin();
    const target = seedUser({ name: "Reinstated User", email: "reinstated@example.com", status: "blocked", role: "volunteer" });
    const targetToken = await signToken(target.id);

    assert.equal((await api("/api/me", { token: targetToken })).status, 403);

    const response = await api(`/api/users/${target.id}/status`, {
      method: "PATCH",
      token: admin.token,
      body: { status: "active" },
    });
    assert.equal(response.status, 200);
    assert.equal(userOf(response).status, "active");
    assert.equal(userOf(response).role, "volunteer");

    const allowed = await api("/api/me", { token: targetToken });
    assert.equal(allowed.status, 200);
    assert.equal(userOf(allowed).status, "active");
  });

  it("rejects blocking yourself and treats self-unblock as a no-op", async () => {
    const admin = await createAdmin();
    const blocked = await api(`/api/users/${admin.user.id}/status`, {
      method: "PATCH",
      token: admin.token,
      body: { status: "blocked" },
    });
    assert.equal(blocked.status, 403);
    assert.equal(errorOf(blocked).code, "SELF_BLOCK_NOT_ALLOWED");
    assert.equal(storedUser(admin.user.id).status, "active");

    const noop = await api(`/api/users/${admin.user.id}/status`, {
      method: "PATCH",
      token: admin.token,
      body: { status: "active" },
    });
    assert.equal(noop.status, 200);
    assert.equal(userOf(noop).id, admin.user.id);
    assert.equal(userOf(noop).status, "active");
  });

  it("allows blocking another admin while the requester stays active", async () => {
    const adminA = await createAdmin("Admin Alpha");
    const adminB = seedUser({ name: "Admin Beta", email: "beta@example.com", role: "admin" });
    const betaSession = seedSession(adminB.objectId);
    const betaToken = await signToken(adminB.id);

    const response = await api(`/api/users/${adminB.id}/status`, {
      method: "PATCH",
      token: adminA.token,
      body: { status: "blocked" },
    });
    assert.equal(response.status, 200);
    assert.equal(userOf(response).status, "blocked");
    assert.equal(fakeDb.collection("session").docs.some((session) => String(session._id) === betaSession), false);

    const betaUsers = await api("/api/users", { token: betaToken });
    assert.equal(betaUsers.status, 403);
    assert.equal(errorOf(betaUsers).code, "ACCOUNT_BLOCKED");

    const activeAdmins = listOf(await api("/api/users?role=admin&status=active", { token: adminA.token }));
    assert.deepEqual(activeAdmins.users.map((member) => member.id), [adminA.user.id]);
  });

  it("rejects invalid payloads and unknown users", async () => {
    const admin = await createAdmin();
    const member = seedUser({ name: "Status Target", email: "status@example.com" });

    for (const body of [{}, { status: "deleted" }, { status: "Blocked" }, { status: "blocked", note: "x" }]) {
      const response = await api(`/api/users/${member.id}/status`, {
        method: "PATCH",
        token: admin.token,
        body,
      });
      assert.equal(response.status, 400, `expected ${JSON.stringify(body)} to fail`);
      assert.equal(errorOf(response).code, "VALIDATION_ERROR");
    }
    assert.equal(storedUser(member.id).status, "active");

    const unknown = await api(`/api/users/${new ObjectId().toHexString()}/status`, {
      method: "PATCH",
      token: admin.token,
      body: { status: "blocked" },
    });
    assert.equal(unknown.status, 404);
    assert.equal(errorOf(unknown).code, "USER_NOT_FOUND");
  });
});
