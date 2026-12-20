import assert from "node:assert/strict";
import type { webcrypto } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { ObjectId, type Db } from "mongodb";
import { createApp } from "../src/app.js";
import { loadEnv, resetEnvCache } from "../src/config/env.js";
import {
  ensureDonationRequestIndexes,
  type DonationRequestDocument,
} from "../src/lib/donation.js";
import {
  createDonationRequestSchema,
  listDonationRequestsQuerySchema,
  updateDonationRequestSchema,
  updateDonationRequestStatusSchema,
} from "../src/lib/donation-schemas.js";
import { formatZodIssues } from "../src/lib/schemas.js";
import { FakeDb, type StoredDocument } from "./helpers/fake-db.js";

interface ErrorPayload {
  code: string;
  message: string;
  details?: { field: string; message: string }[];
}

interface RequestView {
  id: string;
  requesterId: string;
  requesterName: string;
  requesterEmail: string;
  recipientName: string;
  recipientDistrict: string;
  recipientUpazila: string;
  hospitalName: string;
  fullAddress: string;
  bloodGroup: string;
  donationDate: string;
  donationTime: string;
  requestMessage: string;
  status: string;
  donorId: string | null;
  donorName: string | null;
  donorEmail: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

interface RequestsListView {
  requests: RequestView[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

interface ApiResponse {
  status: number;
  body: Record<string, unknown> | null;
}

interface RequestOptions {
  method?: string;
  token?: string;
  body?: unknown;
}

const KID = "donation-test-jwk";
const fakeDb = new FakeDb();
let httpServer: Server;
let jwksServer: Server;
let appUrl = "";
let baseUrl = "";
let privateKey: webcrypto.CryptoKey;

function seedUser(input: {
  name: string;
  email: string;
  role?: string;
  status?: string;
  bloodGroup?: string | null;
  district?: string | null;
  upazila?: string | null;
}): { id: string; objectId: ObjectId; doc: StoredDocument; name: string; email: string } {
  const objectId = new ObjectId();
  const now = new Date("2026-12-01T08:00:00.000Z");
  const doc: StoredDocument = {
    _id: objectId,
    name: input.name,
    email: input.email,
    role: input.role ?? "donor",
    status: input.status ?? "active",
    bloodGroup: input.bloodGroup ?? "O+",
    district: input.district ?? "Dhaka",
    upazila: input.upazila ?? "Savar",
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  };
  fakeDb.collection("user").docs.push(doc);
  return { id: objectId.toHexString(), objectId, doc, name: input.name, email: input.email };
}

async function signToken(
  subject: string,
  claims: Record<string, unknown> = {},
): Promise<string> {
  return new SignJWT({
    name: "Spoofed Token Name",
    email: "spoofed@example.com",
    role: "admin",
    status: "blocked",
    ...claims,
  })
    .setProtectedHeader({ alg: "EdDSA", kid: KID })
    .setIssuer(baseUrl)
    .setAudience(baseUrl)
    .setIssuedAt()
    .setExpirationTime("15m")
    .setSubject(subject)
    .sign(privateKey);
}

async function tokenFor(
  user: { id: string },
  claims: Record<string, unknown> = {},
): Promise<string> {
  return signToken(user.id, claims);
}

async function api(
  path: string,
  options: RequestOptions = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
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
    parsed = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, body: parsed };
}

function errorOf(response: ApiResponse): ErrorPayload {
  const body = response.body;
  assert.ok(body, "expected an error JSON body");
  const error = body.error;
  assert.ok(error && typeof error === "object", "expected an error object");
  return error as ErrorPayload;
}

function requestOf(response: ApiResponse): RequestView {
  const body = response.body;
  assert.ok(body, "expected a JSON body");
  const request = body.request;
  assert.ok(request && typeof request === "object", "expected a request object");
  return request as RequestView;
}

function listOf(response: ApiResponse): RequestsListView {
  const body = response.body;
  assert.ok(body && Array.isArray(body.requests), "expected a requests array");
  return body as unknown as RequestsListView;
}

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    recipientName: "Rahima Begum",
    recipientDistrict: "Dhaka",
    recipientUpazila: "Savar",
    hospitalName: "Savar Upazila Health Complex",
    fullAddress: "House 12, Road 4, Savar, Dhaka",
    bloodGroup: "A+",
    donationDate: "2026-12-25",
    donationTime: "09:30",
    requestMessage: "Urgent blood needed for a scheduled surgery.",
    ...overrides,
  };
}

function seedRequest(
  requester: { id: string; name: string; email: string },
  overrides: Partial<DonationRequestDocument> & { createdAt?: Date } = {},
): { id: string; doc: StoredDocument } {
  const objectId = new ObjectId();
  const createdAt = overrides.createdAt ?? new Date("2026-12-10T08:00:00.000Z");
  const doc: StoredDocument = {
    _id: objectId,
    requesterId: requester.id,
    requesterName: requester.name,
    requesterEmail: requester.email,
    ...validPayload(),
    status: "pending",
    donorId: null,
    donorName: null,
    donorEmail: null,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
  fakeDb.collection("donationRequests").docs.push(doc);
  return { id: objectId.toHexString(), doc };
}

before(async () => {
  const keyPair = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
    extractable: true,
  });
  privateKey = keyPair.privateKey;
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
  await new Promise<void>((resolve) =>
    jwksServer.listen(0, "127.0.0.1", resolve),
  );
  baseUrl = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}`;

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
  await new Promise<void>((resolve) =>
    httpServer.listen(0, "127.0.0.1", resolve),
  );
  appUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
});

beforeEach(() => {
  fakeDb.reset();
});

describe("donation request schemas", () => {
  it("accepts valid create payloads and preserves date/time strings", () => {
    const parsed = createDonationRequestSchema.parse(validPayload());
    assert.equal(parsed.donationDate, "2026-12-25");
    assert.equal(parsed.donationTime, "09:30");
  });

  it("rejects invalid locations, dates, times, blood groups and extra keys", () => {
    const invalidPayloads: Array<[Record<string, unknown>, string]> = [
      [validPayload({ recipientDistrict: "Atlantis" }), "recipientDistrict"],
      [validPayload({ recipientDistrict: "Khulna", recipientUpazila: "Savar" }), "recipientUpazila"],
      [validPayload({ recipientUpazila: "Dhanmondi" }), "recipientUpazila"],
      [validPayload({ bloodGroup: "Z+" }), "bloodGroup"],
      [validPayload({ donationDate: "2026-02-30" }), "donationDate"],
      [validPayload({ donationDate: "25-12-2026" }), "donationDate"],
      [validPayload({ donationTime: "9:30" }), "donationTime"],
      [validPayload({ donationTime: "24:00" }), "donationTime"],
      [validPayload({ requestMessage: "tiny" }), "requestMessage"],
      [validPayload({ requesterId: "attacker" }), "body"],
      [validPayload({ status: "done" }), "body"],
      [validPayload({ donorId: "someone" }), "body"],
      [validPayload({ createdAt: "2020-01-01" }), "body"],
    ];
    for (const [payload, field] of invalidPayloads) {
      const result = createDonationRequestSchema.safeParse(payload);
      assert.equal(result.success, false, `expected ${JSON.stringify(payload)} to fail`);
      if (result.success) continue;
      assert.equal(
        formatZodIssues(result.error).some((detail) => detail.field === field),
        true,
        `expected a detail for ${field}, got ${JSON.stringify(formatZodIssues(result.error))}`,
      );
    }
  });

  it("validates strict update and status payloads", () => {
    assert.equal(updateDonationRequestSchema.safeParse({}).success, false);
    assert.equal(
      updateDonationRequestSchema.safeParse({ recipientName: "New Name" }).success,
      true,
    );
    for (const field of ["status", "donorId", "donorName", "donorEmail", "requesterId", "requesterEmail", "createdAt"]) {
      assert.equal(
        updateDonationRequestSchema.safeParse({ [field]: "x" }).success,
        false,
        `expected ${field} to be rejected`,
      );
    }
    assert.equal(
      updateDonationRequestSchema.safeParse({ recipientName: "Valid Name", status: "done" }).success,
      false,
    );
    assert.equal(updateDonationRequestStatusSchema.safeParse({ status: "done" }).success, true);
    assert.equal(updateDonationRequestStatusSchema.safeParse({ status: "pending", extra: true }).success, false);
    assert.equal(updateDonationRequestStatusSchema.safeParse({}).success, false);
  });

  it("parses list query defaults and rejects bad pagination", () => {
    assert.deepEqual(listDonationRequestsQuerySchema.parse({}), {
      page: 1,
      limit: 10,
    });
    assert.deepEqual(
      listDonationRequestsQuerySchema.parse({ page: "2", limit: "50", status: "inprogress" }),
      { page: 2, limit: 50, status: "inprogress" },
    );
    for (const payload of [{ page: "0" }, { page: "1.5" }, { limit: "51" }, { status: "deleted" }]) {
      assert.equal(listDonationRequestsQuerySchema.safeParse(payload).success, false);
    }
  });

  it("declares indexes for requester, donor, status and createdAt", async () => {
    const db = new FakeDb();
    await ensureDonationRequestIndexes(db as unknown as Db);
    const keys = db.collection("donationRequests").indexes.map((index) => index.key);
    assert.deepEqual(keys, [
      { requesterId: 1, createdAt: -1 },
      { status: 1, createdAt: -1 },
      { donorId: 1, createdAt: -1 },
      { createdAt: -1 },
    ]);
  });
});

describe("POST /api/donation-requests", () => {
  it("creates a pending request for the authenticated active donor", async () => {
    const donor = seedUser({ name: "Ayesha Rahman", email: "ayesha@example.com" });
    const token = await tokenFor(donor, { name: "Token Spoof", email: "spoof@example.com" });

    const response = await api("/api/donation-requests", {
      method: "POST",
      token,
      body: validPayload(),
    });

    assert.equal(response.status, 201);
    const view = requestOf(response);
    assert.equal(view.requesterId, donor.id);
    assert.equal(view.requesterName, "Ayesha Rahman");
    assert.equal(view.requesterEmail, "ayesha@example.com");
    assert.equal(view.status, "pending");
    assert.equal(view.donorId, null);
    assert.equal(view.donorName, null);
    assert.equal(view.donorEmail, null);
    assert.equal(view.donationDate, "2026-12-25");
    assert.equal(view.donationTime, "09:30");
    assert.equal(view.recipientDistrict, "Dhaka");
    assert.equal(view.recipientUpazila, "Savar");
    assert.equal(typeof view.createdAt, "string");
    assert.equal(typeof view.updatedAt, "string");

    const stored = fakeDb.collection("donationRequests").docs[0];
    assert.ok(stored, "expected an inserted donation request document");
    assert.equal(stored.requesterId, donor.id);
    assert.equal(stored.status, "pending");
    assert.ok(stored.createdAt instanceof Date);
    assert.ok(stored.updatedAt instanceof Date);
    assert.equal("password" in view, false);
  });

  it("rejects blocked, non-donor and unauthenticated callers", async () => {
    const blocked = seedUser({ name: "Blocked Donor", email: "blocked@example.com", status: "blocked" });
    const blockedResponse = await api("/api/donation-requests", {
      method: "POST",
      token: await tokenFor(blocked),
      body: validPayload(),
    });
    assert.equal(blockedResponse.status, 403);
    assert.equal(errorOf(blockedResponse).code, "ACCOUNT_BLOCKED");

    for (const role of ["volunteer", "admin"]) {
      const user = seedUser({ name: `${role} user`, email: `${role}@example.com`, role });
      const response = await api("/api/donation-requests", {
        method: "POST",
        token: await tokenFor(user),
        body: validPayload(),
      });
      assert.equal(response.status, 403);
      assert.equal(errorOf(response).code, "FORBIDDEN");
    }

    const anonymous = await api("/api/donation-requests", {
      method: "POST",
      body: validPayload(),
    });
    assert.equal(anonymous.status, 401);
    assert.equal(errorOf(anonymous).code, "UNAUTHENTICATED");
    assert.equal(fakeDb.collection("donationRequests").docs.length, 0);
  });

  it("rejects privilege and ownership mass assignment and invalid values", async () => {
    const donor = seedUser({ name: "Mass Assign", email: "mass@example.com" });
    const token = await tokenFor(donor);

    for (const extra of [
      { requesterId: "someone-else" },
      { requesterEmail: "other@example.com" },
      { status: "done" },
      { donorId: "attacker" },
      { donorName: "Attacker" },
      { donorEmail: "attacker@example.com" },
      { createdAt: "2020-01-01T00:00:00.000Z" },
      { _id: new ObjectId().toHexString() },
    ]) {
      const response = await api("/api/donation-requests", {
        method: "POST",
        token,
        body: validPayload(extra),
      });
      assert.equal(response.status, 400, `expected ${JSON.stringify(extra)} to be rejected`);
      const error = errorOf(response);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.equal(error.details?.some((detail) => detail.field === "body"), true);
    }

    const badDate = await api("/api/donation-requests", {
      method: "POST",
      token,
      body: validPayload({ donationDate: "2026-02-30" }),
    });
    assert.equal(badDate.status, 400);
    assert.equal(errorOf(badDate).details?.some((detail) => detail.field === "donationDate"), true);

    const badLocation = await api("/api/donation-requests", {
      method: "POST",
      token,
      body: validPayload({ recipientDistrict: "Khulna", recipientUpazila: "Savar" }),
    });
    assert.equal(badLocation.status, 400);
    assert.equal(errorOf(badLocation).details?.some((detail) => detail.field === "recipientUpazila"), true);

    assert.equal(fakeDb.collection("donationRequests").docs.length, 0);
  });
});

describe("donation request listing and ownership", () => {
  it("returns only the signed-in user's own requests with filter and pagination", async () => {
    const donorA = seedUser({ name: "Donor A", email: "a@example.com" });
    const donorB = seedUser({ name: "Donor B", email: "b@example.com" });
    const tokenA = await tokenFor(donorA);

    seedRequest(donorA, { createdAt: new Date("2026-12-01T10:00:00.000Z"), status: "pending" });
    seedRequest(donorA, { createdAt: new Date("2026-12-03T10:00:00.000Z"), status: "inprogress", donorId: donorB.id, donorName: donorB.doc.name as string, donorEmail: donorB.doc.email as string });
    seedRequest(donorA, { createdAt: new Date("2026-12-02T10:00:00.000Z"), status: "done" });
    seedRequest(donorB, { createdAt: new Date("2026-12-04T10:00:00.000Z"), status: "pending" });

    const own = await api("/api/donation-requests/mine?limit=2&page=1", { token: tokenA });
    assert.equal(own.status, 200);
    const ownList = listOf(own);
    assert.equal(ownList.pagination.total, 3);
    assert.equal(ownList.pagination.totalPages, 2);
    assert.equal(ownList.requests.length, 2);
    assert.equal(ownList.requests.every((item) => item.requesterId === donorA.id), true);
    assert.equal(ownList.requests[0]?.status, "inprogress");
    assert.equal(ownList.requests[1]?.status, "done");

    const pageTwo = await api("/api/donation-requests/mine?limit=2&page=2", { token: tokenA });
    assert.equal(listOf(pageTwo).requests.length, 1);
    assert.equal(listOf(pageTwo).requests[0]?.status, "pending");

    const filtered = await api("/api/donation-requests/mine?status=inprogress", { token: tokenA });
    assert.equal(listOf(filtered).requests.length, 1);
    assert.equal(listOf(filtered).pagination.total, 1);

    // A page past the end is clamped to the last page.
    const clamped = await api("/api/donation-requests/mine?limit=2&page=99", { token: tokenA });
    assert.equal(listOf(clamped).pagination.page, 2);
    assert.equal(listOf(clamped).requests.length, 1);

    const badQuery = await api("/api/donation-requests/mine?limit=100", { token: tokenA });
    assert.equal(badQuery.status, 400);
  });

  it("lets donors read, edit and delete only their own requests", async () => {
    const owner = seedUser({ name: "Owner Donor", email: "owner@example.com" });
    const other = seedUser({ name: "Other Donor", email: "other@example.com" });
    const stranger = seedUser({ name: "Stranger Donor", email: "stranger@example.com" });
    const ownerToken = await tokenFor(owner);
    const otherToken = await tokenFor(other);
    const strangerToken = await tokenFor(stranger);
    const request = seedRequest(owner, { status: "inprogress", donorId: other.id, donorName: other.doc.name as string, donorEmail: other.doc.email as string });

    const ownView = await api(`/api/donation-requests/${request.id}`, { token: ownerToken });
    assert.equal(ownView.status, 200);
    assert.equal(requestOf(ownView).id, request.id);

    // The donor assigned to the request may view their commitment...
    const assignedView = await api(`/api/donation-requests/${request.id}`, { token: otherToken });
    assert.equal(assignedView.status, 200);
    assert.equal(requestOf(assignedView).id, request.id);

    // ...but an unrelated donor still cannot view it.
    const forbiddenView = await api(`/api/donation-requests/${request.id}`, { token: strangerToken });
    assert.equal(forbiddenView.status, 403);
    assert.equal(errorOf(forbiddenView).code, "FORBIDDEN");

    // The assigned donor never gets requester-only edit/delete/status rights.
    const forbiddenEdit = await api(`/api/donation-requests/${request.id}`, {
      method: "PATCH",
      token: otherToken,
      body: { hospitalName: "Hacked Hospital" },
    });
    assert.equal(forbiddenEdit.status, 403);

    const forbiddenDelete = await api(`/api/donation-requests/${request.id}`, {
      method: "DELETE",
      token: otherToken,
    });
    assert.equal(forbiddenDelete.status, 403);

    const forbiddenStatus = await api(`/api/donation-requests/${request.id}/status`, {
      method: "PATCH",
      token: otherToken,
      body: { status: "done" },
    });
    assert.equal(forbiddenStatus.status, 403);

    const edit = await api(`/api/donation-requests/${request.id}`, {
      method: "PATCH",
      token: ownerToken,
      body: { hospitalName: "  Updated Hospital  ", fullAddress: "  New address line 5  " },
    });
    assert.equal(edit.status, 200);
    const edited = requestOf(edit);
    assert.equal(edited.hospitalName, "Updated Hospital");
    assert.equal(edited.fullAddress, "New address line 5");
    assert.equal(edited.requesterId, owner.id);
    assert.equal(edited.status, "inprogress");

    const deleteOwn = await api(`/api/donation-requests/${request.id}`, {
      method: "DELETE",
      token: ownerToken,
    });
    assert.equal(deleteOwn.status, 200);
    assert.deepEqual(deleteOwn.body, { deleted: true, id: request.id });
    assert.equal(fakeDb.collection("donationRequests").docs.length, 0);
  });

  it("rejects status, donor, requester and timestamp fields on edit", async () => {
    const owner = seedUser({ name: "Field Guard", email: "guard@example.com" });
    const token = await tokenFor(owner);
    const request = seedRequest(owner);
    const forbiddenFields: Record<string, unknown>[] = [
      { status: "done" },
      { donorId: "someone" },
      { donorName: "Someone" },
      { donorEmail: "someone@example.com" },
      { requesterId: "someone" },
      { requesterName: "Someone" },
      { requesterEmail: "someone@example.com" },
      { createdAt: "2020-01-01T00:00:00.000Z" },
      { updatedAt: "2020-01-01T00:00:00.000Z" },
      { recipientName: "Valid Name", status: "done" },
    ];
    for (const body of forbiddenFields) {
      const response = await api(`/api/donation-requests/${request.id}`, {
        method: "PATCH",
        token,
        body,
      });
      assert.equal(response.status, 400, `expected ${JSON.stringify(body)} to be rejected`);
      assert.equal(errorOf(response).details?.some((detail) => detail.field === "body"), true);
    }

    const stored = fakeDb.collection("donationRequests").docs[0];
    assert.ok(stored);
    assert.equal(stored.status, "pending");
    assert.equal(stored.donorId, null);
    assert.equal(stored.requesterId, owner.id);
  });

  it("validates district/upazila pairs against the existing request on edit", async () => {
    const owner = seedUser({ name: "Location Owner", email: "location@example.com" });
    const token = await tokenFor(owner);
    const request = seedRequest(owner);

    const badPair = await api(`/api/donation-requests/${request.id}`, {
      method: "PATCH",
      token,
      body: { recipientDistrict: "Khulna" },
    });
    assert.equal(badPair.status, 400);
    assert.equal(errorOf(badPair).details?.some((detail) => detail.field === "recipientUpazila"), true);

    const both = await api(`/api/donation-requests/${request.id}`, {
      method: "PATCH",
      token,
      body: { recipientDistrict: "Khulna", recipientUpazila: "Dumuria" },
    });
    assert.equal(both.status, 200);
    assert.equal(requestOf(both).recipientDistrict, "Khulna");
    assert.equal(requestOf(both).recipientUpazila, "Dumuria");
  });

  it("allows admins and volunteers to list all requests and view details", async () => {
    const donor = seedUser({ name: "List Donor", email: "listdonor@example.com" });
    const other = seedUser({ name: "Second Donor", email: "second@example.com" });
    const admin = seedUser({ name: "List Admin", email: "listadmin@example.com", role: "admin" });
    const volunteer = seedUser({ name: "List Volunteer", email: "listvol@example.com", role: "volunteer" });
    seedRequest(donor, { createdAt: new Date("2026-12-01T10:00:00.000Z"), status: "pending" });
    seedRequest(other, { createdAt: new Date("2026-12-02T10:00:00.000Z"), status: "done" });

    for (const user of [admin, volunteer]) {
      const token = await tokenFor(user);
      const all = await api("/api/donation-requests/all?limit=1&page=1", { token });
      assert.equal(all.status, 200);
      const list = listOf(all);
      assert.equal(list.pagination.total, 2);
      assert.equal(list.requests.length, 1);
      assert.equal(list.requests[0]?.status, "done");

      const filtered = await api("/api/donation-requests/all?status=pending", { token });
      assert.equal(filtered.status, 200);
      assert.equal(listOf(filtered).requests.length, 1);
      assert.equal(listOf(filtered).requests[0]?.requesterId, donor.id);

      const details = await api(`/api/donation-requests/${listOf(filtered).requests[0]?.id}`, { token });
      assert.equal(details.status, 200);
    }

    const donorToken = await tokenFor(donor);
    const denied = await api("/api/donation-requests/all", { token: donorToken });
    assert.equal(denied.status, 403);
    assert.equal(errorOf(denied).code, "FORBIDDEN");
  });

  it("returns 404 for missing or malformed request ids", async () => {
    const admin = seedUser({ name: "Lookup Admin", email: "lookup@example.com", role: "admin" });
    const token = await tokenFor(admin);
    for (const path of [
      "/api/donation-requests/not-an-object-id",
      `/api/donation-requests/${new ObjectId().toHexString()}`,
    ]) {
      const response = await api(path, { token });
      assert.equal(response.status, 404);
      assert.equal(errorOf(response).code, "REQUEST_NOT_FOUND");
    }
  });
});

describe("acceptance and status lifecycle", () => {
  it("atomically accepts a pending request with the authenticated donor identity", async () => {
    const requester = seedUser({ name: "Requester", email: "requester@example.com" });
    const donor = seedUser({ name: "Accepting Donor", email: "acceptor@example.com", bloodGroup: "B+" });
    const token = await tokenFor(donor, { name: "Fake Name", email: "fake@example.com" });
    const request = seedRequest(requester);

    const response = await api(`/api/donation-requests/${request.id}/accept`, {
      method: "POST",
      token,
      body: { donorId: "attacker", donorName: "Fake Name", donorEmail: "fake@example.com", status: "done" },
    });
    assert.equal(response.status, 200);
    const accepted = requestOf(response);
    assert.equal(accepted.status, "inprogress");
    assert.equal(accepted.donorId, donor.id);
    assert.equal(accepted.donorName, "Accepting Donor");
    assert.equal(accepted.donorEmail, "acceptor@example.com");

    const stored = fakeDb.collection("donationRequests").docs[0];
    assert.ok(stored);
    assert.equal(stored.status, "inprogress");
    assert.equal(stored.donorId, donor.id);
    assert.equal(stored.requesterId, requester.id);

    // A second acceptance is rejected and does not overwrite the first donor.
    const third = seedUser({ name: "Third Donor", email: "third@example.com" });
    const duplicate = await api(`/api/donation-requests/${request.id}/accept`, {
      method: "POST",
      token: await tokenFor(third),
    });
    assert.equal(duplicate.status, 409);
    assert.equal(errorOf(duplicate).code, "REQUEST_NOT_PENDING");
    assert.equal(fakeDb.collection("donationRequests").docs[0]?.donorId, donor.id);
  });

  it("lets only one of two racing donors accept", async () => {
    const requester = seedUser({ name: "Race Requester", email: "race@example.com" });
    const donorOne = seedUser({ name: "Race One", email: "race1@example.com" });
    const donorTwo = seedUser({ name: "Race Two", email: "race2@example.com" });
    const request = seedRequest(requester);
    const [tokenOne, tokenTwo] = await Promise.all([tokenFor(donorOne), tokenFor(donorTwo)]);

    const responses = await Promise.all([
      api(`/api/donation-requests/${request.id}/accept`, { method: "POST", token: tokenOne }),
      api(`/api/donation-requests/${request.id}/accept`, { method: "POST", token: tokenTwo }),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    assert.deepEqual(statuses, [200, 409]);
    const stored = fakeDb.collection("donationRequests").docs[0];
    assert.ok(stored);
    assert.equal(stored.status, "inprogress");
    assert.ok([donorOne.id, donorTwo.id].includes(stored.donorId as string));
  });

  it("prevents self-acceptance and rejects blocked or non-donor acceptors", async () => {
    const requester = seedUser({ name: "Self Requester", email: "self@example.com" });
    const requesterToken = await tokenFor(requester);
    const request = seedRequest(requester);

    const self = await api(`/api/donation-requests/${request.id}/accept`, {
      method: "POST",
      token: requesterToken,
    });
    assert.equal(self.status, 403);
    assert.equal(errorOf(self).code, "SELF_ACCEPT_FORBIDDEN");

    const blocked = seedUser({ name: "Blocked Acceptor", email: "blockedacceptor@example.com", status: "blocked" });
    const blockedResponse = await api(`/api/donation-requests/${request.id}/accept`, {
      method: "POST",
      token: await tokenFor(blocked),
    });
    assert.equal(blockedResponse.status, 403);
    assert.equal(errorOf(blockedResponse).code, "ACCOUNT_BLOCKED");

    for (const role of ["volunteer", "admin"]) {
      const user = seedUser({ name: `${role} acceptor`, email: `${role}.accept@example.com`, role });
      const response = await api(`/api/donation-requests/${request.id}/accept`, {
        method: "POST",
        token: await tokenFor(user),
      });
      assert.equal(response.status, 403);
      assert.equal(errorOf(response).code, "FORBIDDEN");
    }

    const anonymous = await api(`/api/donation-requests/${request.id}/accept`, { method: "POST" });
    assert.equal(anonymous.status, 401);
    assert.equal(fakeDb.collection("donationRequests").docs[0]?.status, "pending");
  });

  it("rejects accepting requests that are not pending", async () => {
    const requester = seedUser({ name: "Terminal Requester", email: "terminal@example.com" });
    const donor = seedUser({ name: "Late Donor", email: "late@example.com" });
    const token = await tokenFor(donor);
    for (const status of ["inprogress", "done", "canceled"] as const) {
      const request = seedRequest(requester, { status });
      const response = await api(`/api/donation-requests/${request.id}/accept`, {
        method: "POST",
        token,
      });
      assert.equal(response.status, 409);
      assert.equal(errorOf(response).code, "REQUEST_NOT_PENDING");
    }
  });

  it("enforces inprogress -> done|canceled transitions for owners, volunteers and admins", async () => {
    const owner = seedUser({ name: "Lifecycle Owner", email: "lifecycle@example.com" });
    const otherDonor = seedUser({ name: "Lifecycle Other", email: "lifecycleother@example.com" });
    const volunteer = seedUser({ name: "Lifecycle Volunteer", email: "lifecyclevol@example.com", role: "volunteer" });
    const admin = seedUser({ name: "Lifecycle Admin", email: "lifecycleadmin@example.com", role: "admin" });
    const ownerToken = await tokenFor(owner);
    const volunteerToken = await tokenFor(volunteer);
    const adminToken = await tokenFor(admin);
    const donorToken = await tokenFor(otherDonor);

    // pending cannot be completed or canceled directly
    const pending = seedRequest(owner, { status: "pending" });
    for (const token of [ownerToken, volunteerToken, adminToken]) {
      const response = await api(`/api/donation-requests/${pending.id}/status`, {
        method: "PATCH",
        token,
        body: { status: "done" },
      });
      assert.equal(response.status, 409);
      assert.equal(errorOf(response).code, "INVALID_STATUS_TRANSITION");
    }

    // owner marks in-progress request done
    const first = seedRequest(owner, { status: "inprogress" });
    const done = await api(`/api/donation-requests/${first.id}/status`, {
      method: "PATCH",
      token: ownerToken,
      body: { status: "done" },
    });
    assert.equal(done.status, 200);
    assert.equal(requestOf(done).status, "done");
    assert.equal(requestOf(done).donorName, null);

    // done and canceled are terminal
    for (const next of ["canceled", "done", "inprogress", "pending"]) {
      const response = await api(`/api/donation-requests/${first.id}/status`, {
        method: "PATCH",
        token: adminToken,
        body: { status: next },
      });
      assert.equal(response.status, 409, `expected done -> ${next} to be rejected`);
      assert.equal(errorOf(response).code, "INVALID_STATUS_TRANSITION");
    }

    // volunteer marks in-progress request canceled; canceled is terminal
    const second = seedRequest(owner, { status: "inprogress" });
    const canceled = await api(`/api/donation-requests/${second.id}/status`, {
      method: "PATCH",
      token: volunteerToken,
      body: { status: "canceled" },
    });
    assert.equal(canceled.status, 200);
    assert.equal(requestOf(canceled).status, "canceled");

    const terminal = await api(`/api/donation-requests/${second.id}/status`, {
      method: "PATCH",
      token: volunteerToken,
      body: { status: "done" },
    });
    assert.equal(terminal.status, 409);

    // same-state and unknown statuses are rejected
    const third = seedRequest(owner, { status: "inprogress" });
    const same = await api(`/api/donation-requests/${third.id}/status`, {
      method: "PATCH",
      token: adminToken,
      body: { status: "inprogress" },
    });
    assert.equal(same.status, 409);
    const bogus = await api(`/api/donation-requests/${third.id}/status`, {
      method: "PATCH",
      token: adminToken,
      body: { status: "archived" },
    });
    assert.equal(bogus.status, 400);

    // unrelated donor cannot update status; admin can mark it done
    const otherStatus = await api(`/api/donation-requests/${third.id}/status`, {
      method: "PATCH",
      token: donorToken,
      body: { status: "done" },
    });
    assert.equal(otherStatus.status, 403);
    const adminDone = await api(`/api/donation-requests/${third.id}/status`, {
      method: "PATCH",
      token: adminToken,
      body: { status: "done" },
    });
    assert.equal(adminDone.status, 200);
    assert.equal(requestOf(adminDone).status, "done");
  });
});

describe("admin and volunteer request management", () => {
  it("lets admins edit and delete any request but blocks volunteers from editing and deleting", async () => {
    const owner = seedUser({ name: "Managed Owner", email: "managed@example.com" });
    const admin = seedUser({ name: "Managing Admin", email: "manager@example.com", role: "admin" });
    const volunteer = seedUser({ name: "Managing Volunteer", email: "managervol@example.com", role: "volunteer" });
    const adminToken = await tokenFor(admin);
    const volunteerToken = await tokenFor(volunteer);
    const request = seedRequest(owner, { status: "pending" });

    const volunteerEdit = await api(`/api/donation-requests/${request.id}`, {
      method: "PATCH",
      token: volunteerToken,
      body: { recipientName: "Volunteer Edit" },
    });
    assert.equal(volunteerEdit.status, 403);

    const volunteerDelete = await api(`/api/donation-requests/${request.id}`, {
      method: "DELETE",
      token: volunteerToken,
    });
    assert.equal(volunteerDelete.status, 403);

    const adminEdit = await api(`/api/donation-requests/${request.id}`, {
      method: "PATCH",
      token: adminToken,
      body: { recipientName: "Admin Edited", bloodGroup: "O-", donationTime: "23:59" },
    });
    assert.equal(adminEdit.status, 200);
    const edited = requestOf(adminEdit);
    assert.equal(edited.recipientName, "Admin Edited");
    assert.equal(edited.bloodGroup, "O-");
    assert.equal(edited.donationTime, "23:59");
    assert.equal(edited.status, "pending");

    const adminDelete = await api(`/api/donation-requests/${request.id}`, {
      method: "DELETE",
      token: adminToken,
    });
    assert.equal(adminDelete.status, 200);
    assert.equal(fakeDb.collection("donationRequests").docs.length, 0);
  });

  it("derives donor visibility only while in progress", async () => {
    const owner = seedUser({ name: "Visibility Owner", email: "visibility@example.com" });
    const donor = seedUser({ name: "Visibility Donor", email: "visibilitydonor@example.com" });
    const admin = seedUser({ name: "Visibility Admin", email: "visibilityadmin@example.com", role: "admin" });
    const request = seedRequest(owner);
    await api(`/api/donation-requests/${request.id}/accept`, {
      method: "POST",
      token: await tokenFor(donor),
    });
    const inProgress = await api(`/api/donation-requests/${request.id}`, {
      token: await tokenFor(admin),
    });
    assert.equal(requestOf(inProgress).donorName, "Visibility Donor");
    assert.equal(requestOf(inProgress).donorEmail, "visibilitydonor@example.com");

    await api(`/api/donation-requests/${request.id}/status`, {
      method: "PATCH",
      token: await tokenFor(admin),
      body: { status: "done" },
    });
    const done = await api(`/api/donation-requests/${request.id}`, {
      token: await tokenFor(admin),
    });
    assert.equal(requestOf(done).donorName, null);
    assert.equal(requestOf(done).donorEmail, null);
  });
});

describe("GET /api/dashboard/stats", () => {
  it("returns live donor and request counts with zero funding to admins and volunteers", async () => {
    const donorOne = seedUser({ name: "Count Donor One", email: "count1@example.com", role: "donor" });
    const donorTwo = seedUser({ name: "Count Donor Two", email: "count2@example.com", role: "donor", status: "blocked" });
    seedUser({ name: "Count Volunteer", email: "countvol@example.com", role: "volunteer" });
    const admin = seedUser({ name: "Count Admin", email: "countadmin@example.com", role: "admin" });
    const volunteer = seedUser({ name: "Stats Volunteer", email: "statsvol@example.com", role: "volunteer" });
    seedRequest(donorOne, { createdAt: new Date("2026-12-01T10:00:00.000Z") });
    seedRequest(donorOne, { createdAt: new Date("2026-12-02T10:00:00.000Z"), status: "done" });
    seedRequest(donorTwo, { createdAt: new Date("2026-12-03T10:00:00.000Z"), status: "canceled" });

    for (const user of [admin, volunteer]) {
      const token = await tokenFor(user);
      const response = await api("/api/dashboard/stats", { token });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, {
        stats: {
          totalDonors: 2,
          totalFunding: 0,
          currency: "BDT",
          totalRequests: 3,
        },
      });
    }

    // A new donor and request are reflected without any cache.
    const donorThree = seedUser({ name: "Count Donor Three", email: "count3@example.com", role: "donor" });
    seedRequest(donorThree);
    const adminToken = await tokenFor(admin);
    const refreshed = await api("/api/dashboard/stats", { token: adminToken });
    assert.equal(refreshed.status, 200);
    const stats = refreshed.body?.stats as Record<string, unknown>;
    assert.equal(stats.totalDonors, 3);
    assert.equal(stats.totalRequests, 4);
  });

  it("denies donors and unauthenticated callers", async () => {
    const donor = seedUser({ name: "Stats Donor", email: "statsdonor@example.com", role: "donor" });
    const donorResponse = await api("/api/dashboard/stats", { token: await tokenFor(donor) });
    assert.equal(donorResponse.status, 403);
    assert.equal(errorOf(donorResponse).code, "FORBIDDEN");

    const anonymous = await api("/api/dashboard/stats");
    assert.equal(anonymous.status, 401);
    assert.equal(errorOf(anonymous).code, "UNAUTHENTICATED");

    const blockedAdmin = seedUser({ name: "Blocked Stats Admin", email: "blockedstats@example.com", role: "admin", status: "blocked" });
    const blocked = await api("/api/dashboard/stats", { token: await tokenFor(blockedAdmin) });
    assert.equal(blocked.status, 403);
    assert.equal(errorOf(blocked).code, "ACCOUNT_BLOCKED");
  });
});
