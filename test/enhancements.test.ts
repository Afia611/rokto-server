import assert from "node:assert/strict";
import type { webcrypto } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { ObjectId, type Db } from "mongodb";
import { createApp } from "../src/app.js";
import { loadEnv, resetEnvCache } from "../src/config/env.js";
import type { DonationRequestDocument } from "../src/lib/donation.js";
import {
  buildDonationCommitmentIcs,
  escapeIcsText,
  ICS_TIMEZONE,
} from "../src/lib/ics.js";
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

interface CommitmentView {
  id: string;
  bloodGroup: string;
  recipientName: string;
  recipientDistrict: string;
  recipientUpazila: string;
  hospitalName: string;
  fullAddress: string;
  donationDate: string;
  donationTime: string;
  status: string;
  createdAt: string | null;
  updatedAt: string | null;
}

interface ListEnvelope<T> {
  pagination: { page: number; limit: number; total: number; totalPages: number };
  requests?: T[];
  commitments?: T[];
  users?: T[];
}

interface ApiResponse {
  status: number;
  headers: Headers;
  text: string;
  body: Record<string, unknown> | null;
}

interface RequestOptions {
  method?: string;
  token?: string;
  body?: unknown;
}

const KID = "enhancements-test-jwk";
const fakeDb = new FakeDb();
let httpServer: Server;
let jwksServer: Server;
let appUrl = "";
let baseUrl = "";
let privateKey: webcrypto.CryptoKey;

interface SeededUser {
  id: string;
  objectId: ObjectId;
  doc: StoredDocument;
  name: string;
  email: string;
}

function seedUser(input: {
  name: string;
  email: string;
  role?: string;
  status?: string;
  bloodGroup?: string | null;
  district?: string | null;
  upazila?: string | null;
  availableForDonation?: boolean;
  directoryConsent?: boolean;
}): SeededUser {
  const objectId = new ObjectId();
  const now = new Date("2026-12-01T08:00:00.000Z");
  const doc: StoredDocument = {
    _id: objectId,
    name: input.name,
    email: input.email,
    role: input.role ?? "donor",
    status: input.status ?? "active",
    bloodGroup: input.bloodGroup === undefined ? "O+" : input.bloodGroup,
    district: input.district === undefined ? "Dhaka" : input.district,
    upazila: input.upazila === undefined ? "Savar" : input.upazila,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  };
  if (input.availableForDonation !== undefined) {
    doc.availableForDonation = input.availableForDonation;
  }
  if (input.directoryConsent !== undefined) {
    doc.directoryConsent = input.directoryConsent;
  }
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
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  return { status: response.status, headers: response.headers, text, body: parsed };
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

function requestsOf(response: ApiResponse): RequestView[] {
  assert.ok(response.body && Array.isArray(response.body.requests));
  return response.body.requests as RequestView[];
}

function commitmentsOf(response: ApiResponse): ListEnvelope<CommitmentView> {
  const body = response.body;
  assert.ok(body && Array.isArray(body.commitments), "expected a commitments array");
  return body as unknown as ListEnvelope<CommitmentView>;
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

function docById(id: string): StoredDocument {
  const found = fakeDb
    .collection("donationRequests")
    .docs.find((doc) => String(doc._id) === id);
  assert.ok(found, `expected seeded request ${id}`);
  return found;
}

function unfoldIcs(body: string): string {
  return body.replace(/\r\n[ \t]/g, "");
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

describe("GET /api/donation-requests/matching", () => {
  it("returns at most three pending same-group requests, prioritizing upazila then district then newest", async () => {
    const donor = seedUser({
      name: "Matching Donor",
      email: "matcher@example.com",
      bloodGroup: "A+",
      district: "Dhaka",
      upazila: "Savar",
    });
    const requester = seedUser({
      name: "Requester",
      email: "requester@example.com",
      bloodGroup: "B+",
    });
    const token = await tokenFor(donor);

    const upazila = seedRequest(requester, {
      bloodGroup: "A+",
      recipientDistrict: "Dhaka",
      recipientUpazila: "Savar",
      createdAt: new Date("2026-12-03T08:00:00.000Z"),
    });
    const districtOlder = seedRequest(requester, {
      bloodGroup: "A+",
      recipientDistrict: "Dhaka",
      recipientUpazila: "Keraniganj",
      createdAt: new Date("2026-12-02T08:00:00.000Z"),
    });
    const districtNewer = seedRequest(requester, {
      bloodGroup: "A+",
      recipientDistrict: "Dhaka",
      recipientUpazila: "Keraniganj",
      createdAt: new Date("2026-12-08T08:00:00.000Z"),
    });
    const otherDistrictNewest = seedRequest(requester, {
      bloodGroup: "A+",
      recipientDistrict: "Khulna",
      recipientUpazila: "Terokhada",
      createdAt: new Date("2026-12-09T08:00:00.000Z"),
    });
    // Excluded: other blood group, own request, non-pending requests.
    seedRequest(requester, { bloodGroup: "B+", createdAt: new Date("2026-12-11T08:00:00.000Z") });
    seedRequest(donor, { bloodGroup: "A+", createdAt: new Date("2026-12-12T08:00:00.000Z") });
    seedRequest(requester, { bloodGroup: "A+", status: "inprogress", donorId: donor.id, createdAt: new Date("2026-12-13T08:00:00.000Z") });
    seedRequest(requester, { bloodGroup: "A+", status: "done", donorId: donor.id, createdAt: new Date("2026-12-14T08:00:00.000Z") });
    seedRequest(requester, { bloodGroup: "A+", status: "canceled", createdAt: new Date("2026-12-15T08:00:00.000Z") });

    const response = await api("/api/donation-requests/matching", { token });
    assert.equal(response.status, 200);
    const requests = requestsOf(response);
    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests.map((item) => item.id),
      [upazila.id, districtNewer.id, districtOlder.id],
    );
    assert.equal(requests.every((item) => item.status === "pending"), true);
    assert.equal(requests.every((item) => item.bloodGroup === "A+"), true);
    assert.equal(requests.some((item) => item.requesterId === donor.id), false);
    assert.equal(requests.some((item) => item.id === otherDistrictNewest.id), false);
    // Pending requests never carry donor fields.
    assert.equal(requests.every((item) => item.donorId === null && item.donorName === null && item.donorEmail === null), true);

    // Once the upazila request is no longer pending, the next tier fills in.
    docById(upazila.id).status = "canceled";
    const afterChange = requestsOf(await api("/api/donation-requests/matching", { token }));
    assert.equal(afterChange.length, 3);
    assert.deepEqual(
      afterChange.map((item) => item.id),
      [districtNewer.id, districtOlder.id, otherDistrictNewest.id],
    );
  });

  it("does not drop a third match when a broader tier overlaps narrower tiers", async () => {
    const donor = seedUser({
      name: "Overlap Donor",
      email: "overlap@example.com",
      bloodGroup: "A+",
      district: "Dhaka",
      upazila: "Savar",
    });
    const requester = seedUser({ name: "Requester", email: "r@example.com" });
    const token = await tokenFor(donor);

    // Two district matches (same district, different upazila).
    const districtNewest = seedRequest(requester, {
      recipientDistrict: "Dhaka",
      recipientUpazila: "Keraniganj",
      createdAt: new Date("2026-12-09T08:00:00.000Z"),
    });
    const districtOlder = seedRequest(requester, {
      recipientDistrict: "Dhaka",
      recipientUpazila: "Keraniganj",
      createdAt: new Date("2026-12-08T08:00:00.000Z"),
    });
    // An older request outside the donor's district must still be returned as #3.
    const otherDistrict = seedRequest(requester, {
      recipientDistrict: "Khulna",
      recipientUpazila: "Terokhada",
      createdAt: new Date("2026-12-01T08:00:00.000Z"),
    });

    const requests = requestsOf(await api("/api/donation-requests/matching", { token }));
    assert.deepEqual(
      requests.map((item) => item.id),
      [districtNewest.id, districtOlder.id, otherDistrict.id],
    );
  });

  it("returns an empty list without a registered blood group and restricts the route to active donors", async () => {
    const noBloodGroup = seedUser({ name: "No Group", email: "nogroup@example.com", bloodGroup: null });
    const requester = seedUser({ name: "Req", email: "req@example.com" });
    const admin = seedUser({ name: "Admin", email: "admin@example.com", role: "admin" });
    const volunteer = seedUser({ name: "Volunteer", email: "vol@example.com", role: "volunteer" });
    seedRequest(requester, { bloodGroup: "A+" });

    const empty = await api("/api/donation-requests/matching", {
      token: await tokenFor(noBloodGroup),
    });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body, { requests: [] });

    for (const user of [admin, volunteer]) {
      const denied = await api("/api/donation-requests/matching", {
        token: await tokenFor(user),
      });
      assert.equal(denied.status, 403);
    }

    const anonymous = await api("/api/donation-requests/matching");
    assert.equal(anonymous.status, 401);
  });
});

describe("matched and assigned donor detail access", () => {
  it("lets same-group donors view pending requests but not after the request leaves pending", async () => {
    const requester = seedUser({ name: "Requester", email: "requester@example.com" });
    const matchedDonor = seedUser({ name: "Matched Donor", email: "matched@example.com", bloodGroup: "A+" });
    const otherGroup = seedUser({ name: "Other Group", email: "other@example.com", bloodGroup: "O-" });
    const request = seedRequest(requester, { bloodGroup: "A+", status: "pending" });

    const matchedView = await api(`/api/donation-requests/${request.id}`, {
      token: await tokenFor(matchedDonor),
    });
    assert.equal(matchedView.status, 200);
    assert.equal(requestOf(matchedView).id, request.id);

    const otherGroupView = await api(`/api/donation-requests/${request.id}`, {
      token: await tokenFor(otherGroup),
    });
    assert.equal(otherGroupView.status, 403);

    // Once assigned to someone else, the matched donor loses detail access.
    docById(request.id).status = "inprogress";
    docById(request.id).donorId = otherGroup.id;
    const afterAssignment = await api(`/api/donation-requests/${request.id}`, {
      token: await tokenFor(matchedDonor),
    });
    assert.equal(afterAssignment.status, 403);
  });
});

describe("GET /api/donation-requests/mine/commitments", () => {
  it("lists only the donor's own commitments with filter, pagination and a safe projection", async () => {
    const donor = seedUser({ name: "Commitment Donor", email: "donor@example.com", bloodGroup: "A+" });
    const otherDonor = seedUser({ name: "Other Donor", email: "other@example.com", bloodGroup: "A+" });
    const requester = seedUser({ name: "Requester Secret", email: "requester-secret@example.com" });
    const token = await tokenFor(donor);

    const inprogress = seedRequest(requester, {
      status: "inprogress",
      donorId: donor.id,
      donorName: donor.name,
      donorEmail: donor.email,
      requestMessage: "PRIVATE-MESSAGE-INPROGRESS",
      createdAt: new Date("2026-12-03T08:00:00.000Z"),
    });
    const done = seedRequest(requester, {
      status: "done",
      donorId: donor.id,
      donorName: donor.name,
      donorEmail: donor.email,
      requestMessage: "PRIVATE-MESSAGE-DONE",
      createdAt: new Date("2026-12-05T08:00:00.000Z"),
    });
    // Not the signed-in donor's commitments.
    seedRequest(requester, {
      status: "inprogress",
      donorId: otherDonor.id,
      donorName: otherDonor.name,
      donorEmail: otherDonor.email,
    });
    seedRequest(requester, { status: "pending" });

    const all = await api("/api/donation-requests/mine/commitments", { token });
    assert.equal(all.status, 200);
    const list = commitmentsOf(all);
    assert.equal(list.pagination.total, 2);
    assert.equal(list.pagination.totalPages, 1);
    assert.deepEqual(
      list.commitments?.map((item) => item.id),
      [done.id, inprogress.id],
    );

    const sample = list.commitments?.[0];
    assert.ok(sample);
    assert.deepEqual(Object.keys(sample).sort(), [
      "bloodGroup",
      "createdAt",
      "donationDate",
      "donationTime",
      "fullAddress",
      "hospitalName",
      "id",
      "recipientDistrict",
      "recipientName",
      "recipientUpazila",
      "status",
      "updatedAt",
    ]);
    assert.equal(sample.recipientName, "Rahima Begum");
    assert.equal(sample.hospitalName, "Savar Upazila Health Complex");
    assert.equal(sample.fullAddress, "House 12, Road 4, Savar, Dhaka");
    assert.equal(sample.donationDate, "2026-12-25");
    assert.equal(sample.donationTime, "09:30");
    assert.equal(JSON.stringify(list).includes("requester-secret@example.com"), false);
    assert.equal(JSON.stringify(list).includes("Requester Secret"), false);
    assert.equal(JSON.stringify(list).includes("PRIVATE-MESSAGE"), false);
    assert.equal(JSON.stringify(list).includes(donor.email), false);
    for (const forbidden of ["requesterId", "requesterName", "requesterEmail", "requestMessage", "donorId", "donorName", "donorEmail"]) {
      assert.equal(forbidden in sample, false, `commitment must not expose ${forbidden}`);
    }

    const filtered = commitmentsOf(
      await api("/api/donation-requests/mine/commitments?status=done", { token }),
    );
    assert.equal(filtered.pagination.total, 1);
    assert.equal(filtered.commitments?.[0]?.id, done.id);
    assert.equal(filtered.commitments?.[0]?.status, "done");

    const paginated = commitmentsOf(
      await api("/api/donation-requests/mine/commitments?limit=1&page=1", { token }),
    );
    assert.equal(paginated.pagination.totalPages, 2);
    assert.equal(paginated.commitments?.[0]?.id, done.id);
    const secondPage = commitmentsOf(
      await api("/api/donation-requests/mine/commitments?limit=1&page=2", { token }),
    );
    assert.equal(secondPage.commitments?.[0]?.id, inprogress.id);
    const clamped = commitmentsOf(
      await api("/api/donation-requests/mine/commitments?limit=1&page=99", { token }),
    );
    assert.equal(clamped.pagination.page, 2);
    assert.equal(clamped.commitments?.length, 1);

    const badQuery = await api("/api/donation-requests/mine/commitments?status=deleted", { token });
    assert.equal(badQuery.status, 400);
    const badLimit = await api("/api/donation-requests/mine/commitments?limit=100", { token });
    assert.equal(badLimit.status, 400);

    const volunteer = seedUser({ name: "Vol", email: "vol@example.com", role: "volunteer" });
    const admin = seedUser({ name: "Admin", email: "admin@example.com", role: "admin" });
    assert.equal((await api("/api/donation-requests/mine/commitments", { token: await tokenFor(volunteer) })).status, 403);
    assert.equal((await api("/api/donation-requests/mine/commitments", { token: await tokenFor(admin) })).status, 403);
    assert.equal((await api("/api/donation-requests/mine/commitments")).status, 401);

    // Another donor's commitment list stays empty.
    const otherList = commitmentsOf(
      await api("/api/donation-requests/mine/commitments", { token: await tokenFor(otherDonor) }),
    );
    assert.equal(otherList.pagination.total, 1);
    assert.equal(otherList.commitments?.[0]?.status, "inprogress");
  });

  it("accepting a request creates a commitment without granting requester-only permissions", async () => {
    const requester = seedUser({ name: "Requester", email: "requester@example.com" });
    const acceptor = seedUser({ name: "Acceptor", email: "acceptor@example.com", bloodGroup: "A+" });
    const requesterToken = await tokenFor(requester);
    const acceptorToken = await tokenFor(acceptor);
    const request = seedRequest(requester, { bloodGroup: "A+" });

    const accepted = await api(`/api/donation-requests/${request.id}/accept`, {
      method: "POST",
      token: acceptorToken,
    });
    assert.equal(accepted.status, 200);
    assert.equal(requestOf(accepted).status, "inprogress");
    assert.equal(requestOf(accepted).donorId, acceptor.id);

    const commitments = commitmentsOf(
      await api("/api/donation-requests/mine/commitments", { token: acceptorToken }),
    );
    assert.equal(commitments.pagination.total, 1);
    assert.equal(commitments.commitments?.[0]?.id, request.id);
    assert.equal(commitments.commitments?.[0]?.status, "inprogress");

    // The assigned donor can read their commitment...
    const detail = await api(`/api/donation-requests/${request.id}`, { token: acceptorToken });
    assert.equal(detail.status, 200);

    // ...but never edit, delete, or change the status as the acceptor.
    const edit = await api(`/api/donation-requests/${request.id}`, {
      method: "PATCH",
      token: acceptorToken,
      body: { hospitalName: "Changed By Acceptor" },
    });
    assert.equal(edit.status, 403);
    assert.equal(errorOf(edit).code, "FORBIDDEN");

    const remove = await api(`/api/donation-requests/${request.id}`, {
      method: "DELETE",
      token: acceptorToken,
    });
    assert.equal(remove.status, 403);

    const statusChange = await api(`/api/donation-requests/${request.id}/status`, {
      method: "PATCH",
      token: acceptorToken,
      body: { status: "done" },
    });
    assert.equal(statusChange.status, 403);

    // The requester completes it; the commitment stays listed for the donor.
    const completed = await api(`/api/donation-requests/${request.id}/status`, {
      method: "PATCH",
      token: requesterToken,
      body: { status: "done" },
    });
    assert.equal(completed.status, 200);
    assert.equal(requestOf(completed).status, "done");

    const afterCompletion = commitmentsOf(
      await api("/api/donation-requests/mine/commitments?status=done", { token: acceptorToken }),
    );
    assert.equal(afterCompletion.pagination.total, 1);
    assert.equal(afterCompletion.commitments?.[0]?.id, request.id);

    // Terminal commitments are still viewable by the assigned donor, with
    // donor identity hidden in the normal request projection.
    const terminalDetail = await api(`/api/donation-requests/${request.id}`, { token: acceptorToken });
    assert.equal(terminalDetail.status, 200);
    assert.equal(requestOf(terminalDetail).donorId, null);
    assert.equal(requestOf(terminalDetail).donorEmail, null);

    // Still no requester-only rights after completion.
    const deleteAfter = await api(`/api/donation-requests/${request.id}`, {
      method: "DELETE",
      token: acceptorToken,
    });
    assert.equal(deleteAfter.status, 403);
  });
});

describe("GET /api/donation-requests/mine/commitments/:id/calendar", () => {
  it("returns an owned commitment as a downloadable Asia/Dhaka .ics without sensitive fields", async () => {
    const donor = seedUser({ name: "Donor Secret", email: "donor-secret@example.com", bloodGroup: "A+" });
    const otherDonor = seedUser({ name: "Other Donor", email: "other@example.com", bloodGroup: "A+" });
    const requester = seedUser({ name: "Requester Secret", email: "requester-secret@example.com" });
    const admin = seedUser({ name: "Admin", email: "admin@example.com", role: "admin" });
    const token = await tokenFor(donor);

    const request = seedRequest(requester, {
      status: "inprogress",
      donorId: donor.id,
      donorName: donor.name,
      donorEmail: donor.email,
      recipientName: "Rahima Begum",
      hospitalName: "Savar Upazila Health Complex; Unit 2, Block A",
      fullAddress: "House 12, Road 4\\Savar, Dhaka",
      requestMessage: "SECRET-MEDICAL-MESSAGE",
      donationDate: "2026-12-25",
      donationTime: "09:30",
    });

    const response = await api(
      `/api/donation-requests/mine/commitments/${request.id}/calendar`,
      { token },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/calendar; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    const disposition = response.headers.get("content-disposition") ?? "";
    assert.match(disposition, /^attachment; filename="rokto-donation-[0-9a-f]{24}\.ics"$/);
    assert.equal(disposition.includes(request.id), true);

    // RFC 5545 requires CRLF line endings and no bare LF.
    assert.equal(/\r?\n/.test(response.text), true);
    assert.equal(/(?<!\r)\n/.test(response.text), false);
    assert.equal(response.text.endsWith("\r\n"), true);

    const unfolded = unfoldIcs(response.text);
    assert.equal(unfolded.includes("BEGIN:VCALENDAR"), true);
    assert.equal(unfolded.includes("VERSION:2.0"), true);
    assert.equal(unfolded.includes("PRODID:-//Rokto//Blood Donation Commitment//EN"), true);
    assert.equal(unfolded.includes("BEGIN:VTIMEZONE"), true);
    assert.equal(unfolded.includes(`TZID:${ICS_TIMEZONE}`), true);
    assert.equal(unfolded.includes("TZOFFSETFROM:+0600"), true);
    assert.equal(unfolded.includes("TZOFFSETTO:+0600"), true);
    assert.equal(unfolded.includes("BEGIN:VEVENT"), true);
    assert.equal(unfolded.includes(`UID:rokto-donation-commitment-${request.id}@rokto`), true);
    assert.equal(unfolded.includes("DTSTART;TZID=Asia/Dhaka:20261225T093000"), true);
    assert.equal(unfolded.includes("DTEND;TZID=Asia/Dhaka:20261225T103000"), true);
    assert.equal(unfolded.includes("SUMMARY:Blood donation appointment"), true);
    assert.equal(
      unfolded.includes(
        "LOCATION:Savar Upazila Health Complex\\; Unit 2\\, Block A\\, House 12\\, Road 4\\\\Savar\\, Dhaka\\, Savar\\, Dhaka",
      ),
      true,
    );
    assert.match(unfolded, /DTSTAMP:\d{8}T\d{6}Z/);

    // No recipient, requester or donor identifying details.
    for (const secret of [
      "Rahima",
      "Requester Secret",
      "requester-secret@example.com",
      "Donor Secret",
      "donor-secret@example.com",
      "SECRET-MEDICAL-MESSAGE",
      "scheduled surgery",
    ]) {
      assert.equal(response.text.includes(secret), false, `calendar must not include ${secret}`);
    }

    // Every physical line respects the 75-octet folding limit.
    const encoder = new TextEncoder();
    for (const line of response.text.split("\r\n")) {
      assert.equal(encoder.encode(line).length <= 75, true, `line too long: ${line}`);
    }

    // Ownership enforcement: only the assigned donor may download it.
    const otherResponse = await api(
      `/api/donation-requests/mine/commitments/${request.id}/calendar`,
      { token: await tokenFor(otherDonor) },
    );
    assert.equal(otherResponse.status, 403);
    assert.equal(errorOf(otherResponse).code, "FORBIDDEN");

    const requesterResponse = await api(
      `/api/donation-requests/mine/commitments/${request.id}/calendar`,
      { token: await tokenFor(requester) },
    );
    assert.equal(requesterResponse.status, 403);

    const adminResponse = await api(
      `/api/donation-requests/mine/commitments/${request.id}/calendar`,
      { token: await tokenFor(admin) },
    );
    assert.equal(adminResponse.status, 403);

    const anonymous = await api(
      `/api/donation-requests/mine/commitments/${request.id}/calendar`,
    );
    assert.equal(anonymous.status, 401);

    const missing = await api(
      `/api/donation-requests/mine/commitments/${new ObjectId().toHexString()}/calendar`,
      { token },
    );
    assert.equal(missing.status, 404);
    assert.equal(errorOf(missing).code, "REQUEST_NOT_FOUND");

    const malformed = await api(
      "/api/donation-requests/mine/commitments/not-an-id/calendar",
      { token },
    );
    assert.equal(malformed.status, 404);
    assert.equal(errorOf(malformed).code, "REQUEST_NOT_FOUND");

    // A pending request that was never accepted has no owner.
    const unaccepted = seedRequest(requester, { status: "pending" });
    const unacceptedResponse = await api(
      `/api/donation-requests/mine/commitments/${unaccepted.id}/calendar`,
      { token },
    );
    assert.equal(unacceptedResponse.status, 403);
  });

  it("generates calendar content with correct escaping and hour rollover", () => {
    assert.equal(escapeIcsText("a\\b;c,d\ne\r\nf"), "a\\\\b\\;c\\,d\\ne\\nf");

    const ics = unfoldIcs(
      buildDonationCommitmentIcs(
        {
          id: "abc123",
          hospitalName: "Dhaka Medical College Hospital",
          fullAddress: "Bakshibazar, Dhaka",
          recipientUpazila: "Savar",
          recipientDistrict: "Dhaka",
          donationDate: "2026-12-31",
          donationTime: "23:30",
        },
        new Date("2026-12-20T10:05:06.000Z"),
      ),
    );
    assert.equal(ics.includes("DTSTART;TZID=Asia/Dhaka:20261231T233000"), true);
    assert.equal(ics.includes("DTEND;TZID=Asia/Dhaka:20270101T003000"), true);
    assert.equal(ics.includes("DTSTAMP:20261220T100506Z"), true);
    assert.equal(ics.includes("LOCATION:Dhaka Medical College Hospital\\, Bakshibazar\\, Dhaka\\, Savar\\, Dhaka"), true);

    assert.throws(
      () =>
        buildDonationCommitmentIcs({
          id: "abc",
          hospitalName: "H",
          fullAddress: "A",
          recipientUpazila: "Savar",
          recipientDistrict: "Dhaka",
          donationDate: "2026-02-30",
          donationTime: "09:30",
        }),
      RangeError,
    );
    assert.throws(
      () =>
        buildDonationCommitmentIcs({
          id: "abc",
          hospitalName: "H",
          fullAddress: "A",
          recipientUpazila: "Savar",
          recipientDistrict: "Dhaka",
          donationDate: "2026-02-20",
          donationTime: "25:00",
        }),
      RangeError,
    );
  });
});

describe("GET /api/public/donation-requests/:id", () => {
  it("returns only the minimal safe projection for pending requests without authentication", async () => {
    const requester = seedUser({ name: "Requester Secret", email: "requester-secret@example.com" });
    const request = seedRequest(requester, {
      status: "pending",
      recipientName: "Rahima Begum",
      hospitalName: "Savar Upazila Health Complex",
      fullAddress: "House 12, Road 4, Savar, Dhaka",
      bloodGroup: "AB-",
      recipientDistrict: "Dhaka",
      recipientUpazila: "Savar",
      donationDate: "2026-12-25",
      requestMessage: "PRIVATE-REQUEST-MESSAGE",
    });

    const response = await api(`/api/public/donation-requests/${request.id}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = response.body;
    assert.ok(body);
    const shared = body.request as Record<string, unknown>;
    assert.ok(shared && typeof shared === "object");
    assert.deepEqual(Object.keys(shared).sort(), [
      "bloodGroup",
      "donationDate",
      "id",
      "recipientDistrict",
      "recipientUpazila",
    ]);
    assert.deepEqual(shared, {
      id: request.id,
      bloodGroup: "AB-",
      recipientDistrict: "Dhaka",
      recipientUpazila: "Savar",
      donationDate: "2026-12-25",
    });
    for (const secret of [
      "Rahima",
      "Requester Secret",
      "requester-secret@example.com",
      "Savar Upazila Health Complex",
      "House 12",
      "PRIVATE-REQUEST-MESSAGE",
      "09:30",
    ]) {
      assert.equal(response.text.includes(secret), false, `public share must not include ${secret}`);
    }
  });

  it("returns 404 REQUEST_NOT_FOUND for non-pending, missing or malformed requests", async () => {
    const requester = seedUser({ name: "Requester", email: "requester@example.com" });
    for (const status of ["inprogress", "done", "canceled"] as const) {
      const request = seedRequest(requester, { status });
      const response = await api(`/api/public/donation-requests/${request.id}`);
      assert.equal(response.status, 404, `expected ${status} to be hidden`);
      assert.equal(errorOf(response).code, "REQUEST_NOT_FOUND");
    }

    const missing = await api(`/api/public/donation-requests/${new ObjectId().toHexString()}`);
    assert.equal(missing.status, 404);
    assert.equal(errorOf(missing).code, "REQUEST_NOT_FOUND");

    for (const id of ["not-an-id", "123", `${new ObjectId().toHexString()}extra`]) {
      const malformed = await api(`/api/public/donation-requests/${encodeURIComponent(id)}`);
      assert.equal(malformed.status, 404);
      assert.equal(errorOf(malformed).code, "REQUEST_NOT_FOUND");
    }
  });
});

describe("donor availability and directory consent", () => {
  it("defaults both flags to false and lets a donor toggle them independently", async () => {
    const donor = seedUser({ name: "Toggle Donor", email: "toggle@example.com" });
    const token = await tokenFor(donor);

    const initial = await api("/api/me", { token });
    assert.equal(initial.status, 200);
    const initialUser = initial.body?.user as Record<string, unknown>;
    assert.equal(initialUser.availableForDonation, false);
    assert.equal(initialUser.directoryConsent, false);

    // Availability does not imply directory consent.
    const available = await api("/api/me", {
      method: "PATCH",
      token,
      body: { availableForDonation: true },
    });
    assert.equal(available.status, 200);
    const availableUser = available.body?.user as Record<string, unknown>;
    assert.equal(availableUser.availableForDonation, true);
    assert.equal(availableUser.directoryConsent, false);
    assert.equal(docByIdUser(donor).availableForDonation, true);
    assert.equal(docByIdUser(donor).directoryConsent, undefined);

    const consentOnly = await api("/api/me", {
      method: "PATCH",
      token,
      body: { directoryConsent: true, availableForDonation: false },
    });
    assert.equal(consentOnly.status, 200);
    const consentUser = consentOnly.body?.user as Record<string, unknown>;
    assert.equal(consentUser.availableForDonation, false);
    assert.equal(consentUser.directoryConsent, true);
    assert.equal(docByIdUser(donor).availableForDonation, false);
    assert.equal(docByIdUser(donor).directoryConsent, true);

    for (const [payload, field] of [
      [{ availableForDonation: "true" }, "availableForDonation"],
      [{ directoryConsent: "yes" }, "directoryConsent"],
      [{ availableForDonation: 1 }, "availableForDonation"],
      [{ directoryConsent: null }, "directoryConsent"],
    ] as Array<[Record<string, unknown>, string]>) {
      const invalid = await api("/api/me", { method: "PATCH", token, body: payload });
      assert.equal(invalid.status, 400, `expected ${JSON.stringify(payload)} to fail`);
      const error = errorOf(invalid);
      assert.equal(
        error.details?.some((detail) => detail.field === field),
        true,
        `expected detail for ${field}`,
      );
    }

    // Privilege and profile fields remain rejected alongside the new flags.
    const escalated = await api("/api/me", {
      method: "PATCH",
      token,
      body: { availableForDonation: true, role: "admin" },
    });
    assert.equal(escalated.status, 400);
    assert.equal(docByIdUser(donor).role, "donor");
  });

  it("filters the directory to available consenting active donors for administrators only", async () => {
    const listed = seedUser({
      name: "Listed Donor",
      email: "listed@example.com",
      bloodGroup: "O+",
      availableForDonation: true,
      directoryConsent: true,
    });
    seedUser({
      name: "No Consent",
      email: "noconsent@example.com",
      availableForDonation: true,
      directoryConsent: false,
    });
    seedUser({
      name: "Unavailable",
      email: "unavailable@example.com",
      availableForDonation: false,
      directoryConsent: true,
    });
    seedUser({
      name: "Blocked Donor",
      email: "blocked@example.com",
      status: "blocked",
      availableForDonation: true,
      directoryConsent: true,
    });
    seedUser({
      name: "Legacy Donor",
      email: "legacy@example.com",
    });
    const volunteer = seedUser({
      name: "Available Volunteer",
      email: "vol@example.com",
      role: "volunteer",
      availableForDonation: true,
      directoryConsent: true,
    });
    const admin = seedUser({
      name: "Admin",
      email: "admin@example.com",
      role: "admin",
      availableForDonation: true,
      directoryConsent: true,
    });
    const adminToken = await tokenFor(admin);

    const filtered = await api("/api/users?available=true", { token: adminToken });
    assert.equal(filtered.status, 200);
    const body = filtered.body as unknown as ListEnvelope<Record<string, unknown>>;
    assert.equal(body.pagination.total, 1);
    assert.deepEqual(
      body.users?.map((user) => user.id),
      [listed.id],
    );
    assert.equal(body.users?.[0]?.availableForDonation, true);
    assert.equal(body.users?.[0]?.directoryConsent, true);
    assert.equal(JSON.stringify(body).includes("noconsent@example.com"), false);
    assert.equal(JSON.stringify(body).includes("unavailable@example.com"), false);
    assert.equal(JSON.stringify(body).includes("blocked@example.com"), false);
    assert.equal(JSON.stringify(body).includes("legacy@example.com"), false);
    assert.equal(JSON.stringify(body).includes("vol@example.com"), false);

    // Combined filters intersect.
    const combinedRole = await api("/api/users?available=true&role=admin", { token: adminToken });
    assert.equal(combinedRole.status, 200);
    assert.equal((combinedRole.body as unknown as ListEnvelope<unknown>).pagination.total, 0);
    const combinedStatus = await api("/api/users?available=true&status=blocked", { token: adminToken });
    assert.equal((combinedStatus.body as unknown as ListEnvelope<unknown>).pagination.total, 0);

    // The unfiltered admin directory still lists everyone.
    const unfiltered = await api("/api/users?limit=50", { token: adminToken });
    assert.equal(unfiltered.status, 200);
    assert.equal((unfiltered.body as unknown as ListEnvelope<unknown>).pagination.total, 7);

    const badFilter = await api("/api/users?available=yes", { token: adminToken });
    assert.equal(badFilter.status, 400);
    assert.equal(
      errorOf(badFilter).details?.some((detail) => detail.field === "available"),
      true,
    );

    // Directory listing remains an admin-only capability.
    for (const user of [listed, volunteer]) {
      const denied = await api("/api/users?available=true", { token: await tokenFor(user) });
      assert.equal(denied.status, 403);
    }
    assert.equal((await api("/api/users?available=true")).status, 401);
  });
});

function docByIdUser(user: SeededUser): StoredDocument {
  const found = fakeDb
    .collection("user")
    .docs.find((doc) => String(doc._id) === user.id);
  assert.ok(found, "expected seeded user");
  return found;
}
