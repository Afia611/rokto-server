# blood-donation-server

Express + TypeScript API for **Rokto**, a blood donation platform. It verifies short-lived JWTs issued by the companion Next.js app (`blood-donation-client`, Better Auth with the JWT plugin) against Better Auth's public JWKS, and serves profile, user-management, blood donation request and dashboard statistics endpoints backed by the shared MongoDB database.

Phase 1 delivered authentication verification, the current-user profile API and role-aware user management. Phase 2 adds the `donationRequests` data model, owner/admin/volunteer request workflows, the atomic donor acceptance transition and live dashboard statistics. Lightweight donor enhancements add blood-group request matching, read-only donation commitments with downloadable `.ics` calendar files, donor availability with a separate directory-consent opt-in, and a privacy-minimal public share endpoint for pending requests. A full public request listing, donor search, homepage content and payments/funding remain intentionally out of scope.

## Features

- **JWT verification with `jose`** — signature (EdDSA / Ed25519 via remote JWKS at `${BETTER_AUTH_URL}/api/auth/jwks`), expiry, issuer, audience and required `sub`/`exp`/`iat` claims.
- **Fresh authorization on every request** — `role` and `status` are always read from the shared MongoDB `user` collection, never trusted from token claims. Changes take effect on the user's next request.
- **Reusable, lazy MongoDB connection** and a strict, validated environment loader.
- **Role guards** — `requireAuth`, `requireActive`, `requireRole(...roles)`; users created by Better Auth default to `donor` + `active` and cannot set `role`/`status` themselves.
- **Endpoints**
  - `GET /health` — liveness + database ping (`200 ok` / `503 degraded`).
  - `GET /api/me`, `PATCH /api/me` — read/update the signed-in user's profile; only validated profile fields (`name`, `avatarUrl`, `bloodGroup`, `district`, `upazila`, `availableForDonation`, `directoryConsent`) are accepted. Both flags default conservatively to `false` and are independent of each other.
  - `GET /api/users` — admin-only paginated directory with `page`, `limit`, `search`, `role`, `status` filters, plus `available=true` to narrow to active donors who are both available and have explicitly consented to directory listing.
  - `PATCH /api/users/:id/role`, `PATCH /api/users/:id/status` — admin-only role/status changes with safeguards:
    - no self role changes (`403 SELF_ROLE_CHANGE`) or self-blocking (`403 SELF_BLOCK_NOT_ALLOWED`),
    - the last active administrator cannot be demoted or blocked (`409 LAST_ACTIVE_ADMIN`),
    - blocking deletes the target's Better Auth sessions immediately.
  - `POST /api/donation-requests`, `GET /api/donation-requests/mine` — active donors create requests (requester identity, `pending` status, donor fields and timestamps are server-assigned) and list their own requests newest first.
  - `GET /api/donation-requests/matching` — active donors get up to three pending requests matching their registered blood group (excluding their own), prioritized by same upazila, then same district, then newest. Matching is based only on the recorded blood group and makes no medical compatibility claim.
  - `GET /api/donation-requests/mine/commitments` — active donors list the requests they accepted (`donorId` = caller) with optional `status` filter and pagination, using a read-only projection with no requester contact fields or request messages.
  - `GET /api/donation-requests/mine/commitments/:id/calendar` — the assigned donor downloads an `.ics` appointment (Asia/Dhaka timezone, hospital location only, no patient/requester/donor details). Accepting a request never grants edit/delete/status permissions.
  - `GET /api/donation-requests/all` — admin/volunteer review queue across every request, with server-side pagination and status filtering.
  - `GET /api/donation-requests/:id`, `PATCH /api/donation-requests/:id`, `DELETE /api/donation-requests/:id` — owners, administrators, volunteers, the assigned donor and same-blood-group donors (for pending requests) can view; only the owner or an administrator can edit or delete. Volunteers receive `403 FORBIDDEN` for edit/delete.
  - `GET /api/public/donation-requests/:id` — unauthenticated, shareable view of a **pending** request returning only `id`, `bloodGroup`, `recipientDistrict`, `recipientUpazila` and `donationDate`; non-pending, missing or malformed ids return `404 REQUEST_NOT_FOUND`.
  - `PATCH /api/donation-requests/:id/status` — in-progress requests can be marked `done` or `canceled` by the owner, a volunteer or an administrator; every other transition is rejected with `409 INVALID_STATUS_TRANSITION`.
  - `POST /api/donation-requests/:id/accept` — active donors accept a `pending` request. A single conditional `findOneAndUpdate` records the authenticated donor's id, name and email atomically; duplicate acceptance, self-acceptance and non-pending requests are rejected.
  - `GET /api/dashboard/stats` — admin/volunteer live counts: total donors (users with role `donor`), total blood donation requests and total funding (intentionally `0 BDT` because no payments/funding exist in this phase).
  - `POST /api/chat` — public, unauthenticated **Rokto Guide** blood donation education chatbot backed by Google Gemini (`@google/genai`) with a curated WHO knowledge base, English + Bangla support, and built-in privacy/cost safeguards (see below). Returns `503 AI_UNAVAILABLE` when `GEMINI_API_KEY` is not configured so the client falls back to its static FAQ.
- **Validated Bangladesh geography** — Bundled Bangladesh GeoCode supplies 64 districts and 497 source upazila rows, plus one legacy location; donation requests and profile location changes validate district/upazila pairs server-side.
- **Donation request indexes** — `requesterId + createdAt`, `status + createdAt`, `donorId + createdAt` and `createdAt` created safely on startup.
- **Safe `promote-admin` CLI** that only promotes an existing registered account, never creates users or handles passwords.
- **Hardening** — Helmet security headers, explicit CORS allowlist (no wildcard, no credentials), 32 kB JSON body limit, strict Zod schemas, JSON 404/error envelope, generic 500s without leaking internals, graceful shutdown on `SIGTERM`/`SIGINT`.

## Tech stack

- Node.js >= 20.19 (ESM, `"type": "module"`)
- Express 5, TypeScript 5.9 (strict, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`)
- MongoDB Node driver 7 (native driver, no ODM), Zod 4, `jose` 6, `cors`, `helmet`, `dotenv`, `@google/genai` (Rokto Guide only)
- ESLint 10 + typescript-eslint, `tsx`, Node's built-in test runner

## Environment variables

Copy `.env.example` to `.env` and replace placeholders. Real secrets are never committed.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `NODE_ENV` | No | `development` | `development`, `test` or `production`. Render sets this to `production`. |
| `PORT` | No | `5000` | Port the HTTP server listens on (1–65535). Render injects `PORT` automatically. |
| `MONGODB_URI` | Yes | — | MongoDB Atlas connection string. Must point to the same cluster as `blood-donation-client`. |
| `MONGODB_DB_NAME` | Yes | — | Database name. **Must be identical** to the client's `MONGODB_DB_NAME` (e.g. `blood_donation`) so both apps share the `user`/`session` collections. |
| `BETTER_AUTH_URL` | Yes | — | Origin of the client app **without** a trailing slash (local `http://localhost:3000`, production `https://<your-app>.vercel.app`). Used as the expected JWT `iss` and `aud`, and as the base of the JWKS URL (`${BETTER_AUTH_URL}/api/auth/jwks`). Must match the client's `BETTER_AUTH_URL` exactly. |
| `CORS_ORIGINS` | Yes | — | Comma-separated browser origins allowed to call the API, e.g. `http://localhost:3000,https://<your-app>.vercel.app`. Entries are normalized to origins; `*` and non-http(s) values are rejected. |
| `GEMINI_API_KEY` | No | — | Server-only Google Gemini API key for Rokto Guide. Optional: when missing/blank, `POST /api/chat` responds `503 AI_UNAVAILABLE`, the client switches to its static WHO-based FAQ, and every other endpoint keeps working. Never commit or expose this key. |
| `GEMINI_MODEL` | No | `gemini-3.5-flash-lite` | Gemini model used by Rokto Guide. Override to change model without code changes. |

`BETTER_AUTH_SECRET`, `MONGODB_URI` credentials, `GEMINI_API_KEY` and Better Auth's private JWT key stay only in the server/client processes; the server needs only the public JWKS. No secret variable is exposed to the browser.

## Commands

```bash
npm install                 # install dependencies
cp .env.example .env        # then fill in real values (PowerShell: Copy-Item .env.example .env)

npm run dev                 # start with tsx watch on http://localhost:5000
npm run build               # compile TypeScript to dist/
npm start                   # run the compiled server (node dist/index.js)
npm run typecheck           # tsc --noEmit across src/ and test/
npm run lint                # eslint .
npm test                    # unit + HTTP integration tests (in-memory fake DB, real JWKS/JWT)
npm run promote-admin -- person@example.com   # promote an existing registered user to admin
```

Local development requires the client app running on `http://localhost:3000` (see `blood-donation-client/README.md`) and a shared MongoDB database.

## API reference

All routes return JSON. Protected routes require `Authorization: Bearer <jwt>`; the client obtains a fresh 15-minute JWT per call from its same-origin `/api/auth/token` endpoint.

### Success shapes

```jsonc
// User object returned inside responses
{
  "id": "665f1c2ab8f1e2a4d5c6b7a8",
  "name": "Ayesha Rahman",
  "email": "ayesha@example.com",
  "avatarUrl": "https://cdn.example.com/ayesha.jpg", // or null
  "bloodGroup": "O+",                               // or null
  "district": "Dhaka",                               // or null
  "upazila": "Dhanmondi",                            // or null
  "role": "donor",                                   // donor | volunteer | admin
  "status": "active",                                // active | blocked
  "emailVerified": true,
  "createdAt": "2026-01-15T10:30:00.000Z",
  "updatedAt": "2026-01-15T10:30:00.000Z"
}

// Donation request object returned inside `{ "request": ... }` / `requests: [...]`
{
  "id": "665f1c2ab8f1e2a4d5c6b7a9",
  "requesterId": "665f1c2ab8f1e2a4d5c6b7a8",
  "requesterName": "Ayesha Rahman",
  "requesterEmail": "ayesha@example.com",
  "recipientName": "Rahima Begum",
  "recipientDistrict": "Dhaka",
  "recipientUpazila": "Savar",
  "hospitalName": "Savar Upazila Health Complex",
  "fullAddress": "House 12, Road 4, Savar, Dhaka",
  "bloodGroup": "O+",
  "donationDate": "2026-02-10",                       // Bangladesh local date (YYYY-MM-DD)
  "donationTime": "10:30",                            // Bangladesh local 24h time (HH:mm)
  "requestMessage": "Required for an upcoming surgery.",
  "status": "inprogress",                             // pending | inprogress | done | canceled
  "donorId": "665f1c2ab8f1e2a4d5c6b7aa",              // null unless status is inprogress
  "donorName": "Tanvir Ahmed",                        // null unless status is inprogress
  "donorEmail": "tanvir@example.com",                 // null unless status is inprogress
  "createdAt": "2026-01-15T10:30:00.000Z",
  "updatedAt": "2026-01-15T10:30:00.000Z"
}
```

### Error shape

```jsonc
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Some of the submitted details are invalid.",
    "details": [{ "field": "bloodGroup", "message": "Choose a valid blood group." }]
  }
}
```

`details` is present for `VALIDATION_ERROR` only. Codes: `INVALID_JSON`, `BAD_REQUEST`, `PAYLOAD_TOO_LARGE`, `UNAUTHENTICATED`, `INVALID_TOKEN`, `ACCOUNT_NOT_FOUND`, `AUTH_UNAVAILABLE`, `ACCOUNT_BLOCKED`, `FORBIDDEN`, `VALIDATION_ERROR`, `SELF_ROLE_CHANGE`, `SELF_BLOCK_NOT_ALLOWED`, `LAST_ACTIVE_ADMIN`, `USER_NOT_FOUND`, `REQUEST_NOT_FOUND`, `SELF_ACCEPT_FORBIDDEN`, `REQUEST_NOT_PENDING`, `INVALID_STATUS_TRANSITION`, `NOT_FOUND`, `INTERNAL_ERROR`.

### `GET /health`

Public. Pings MongoDB. Returns `200 { "status": "ok", "database": "connected", "timestamp": "..." }` or `503 { "status": "degraded", "database": "disconnected", "timestamp": "..." }`.

### `GET /api/me`

Requires auth + active account. Returns `{ "user": User }` loaded fresh from MongoDB.

| Status | When |
| --- | --- |
| `200` | Valid token, active account. |
| `401` | Missing/malformed `Authorization` (`UNAUTHENTICATED`), bad/expired/wrong-audience token (`INVALID_TOKEN`), or the token subject no longer exists (`ACCOUNT_NOT_FOUND`). |
| `403` | Account is blocked (`ACCOUNT_BLOCKED`). |
| `503` | JWKS endpoint could not be reached (`AUTH_UNAVAILABLE`). |

### `PATCH /api/me`

Requires auth + active account. Body: any non-empty subset of:

| Field | Rules |
| --- | --- |
| `name` | String, trimmed, 2–80 characters. |
| `avatarUrl` | `http(s)` URL up to 2048 characters; `""` or `null` clears it. Mirrored into Better Auth's `image` field. |
| `bloodGroup` | One of `A+`, `A-`, `B+`, `B-`, `AB+`, `AB-`, `O+`, `O-`. |
| `district` | String, trimmed, 2–64 characters. |
| `upazila` | String, trimmed, 2–64 characters. |
| `availableForDonation` | Boolean. Donor self-reported availability; never implies medical eligibility. Defaults to `false`. |
| `directoryConsent` | Boolean. Explicit opt-in for the available-donor directory filter, independent of `availableForDonation`. Defaults to `false`. |

Unknown keys (including `role`, `status`, `email`, `password`) are rejected with `400 VALIDATION_ERROR` (`field: "body"`). Non-boolean values for the two flags are rejected. Returns `200 { "user": User }` with the updated document.

### `GET /api/users`

Requires auth + active account + `admin` role. Any other role gets `403 FORBIDDEN`; blocked accounts get `403 ACCOUNT_BLOCKED`.

Query parameters (validated with Zod):

| Param | Default | Rules |
| --- | --- | --- |
| `page` | `1` | Positive integer. Values past the last page are clamped to `totalPages`. |
| `limit` | `10` | Integer 1–50. |
| `search` | — | Up to 100 characters; case-insensitive escaped-regex match on `name` or `email`. |
| `role` | — | `donor`, `volunteer` or `admin`. |
| `status` | — | `active` (includes accounts with a missing/unknown status) or `blocked`. |
| `available` | — | Only `"true"` is accepted. Narrows to active (non-blocked) `donor` accounts with `availableForDonation: true` **and** `directoryConsent: true`; combines with the other filters. |

Results are sorted newest first (`createdAt` desc, `_id` desc).

```jsonc
{
  "users": [ /* User[] */ ],
  "pagination": { "page": 1, "limit": 10, "total": 42, "totalPages": 5 }
}
```

### `PATCH /api/users/:id/role`

Admin only. Body `{ "role": "donor" | "volunteer" | "admin" }` (strict).

- `200 { "user": User }` on success (idempotent if the role is unchanged).
- `400 VALIDATION_ERROR` for invalid or extra fields.
- `403 SELF_ROLE_CHANGE` when targeting your own account (even with the same role).
- `404 USER_NOT_FOUND` when the id does not resolve.
- `409 LAST_ACTIVE_ADMIN` when demoting the last active administrator.

Role changes take effect on the target's next API request because authorization reads the database row.

### `PATCH /api/users/:id/status`

Admin only. Body `{ "status": "active" | "blocked" }` (strict).

- `200 { "user": User }` on success (idempotent if the status is unchanged).
- `400 VALIDATION_ERROR` for invalid or extra fields.
- `403 SELF_BLOCK_NOT_ALLOWED` when trying to block your own account.
- `404 USER_NOT_FOUND` when the id does not resolve.
- `409 LAST_ACTIVE_ADMIN` when blocking the last active administrator.

Blocking deletes the target's Better Auth `session` documents immediately, so their browser session is revoked; the client's session hook also refuses existing sessions for blocked accounts. Unblocking restores access without re-registration.

### Donation request endpoints

Every `/api/donation-requests` route requires a verified token for an active account; role and ownership checks use the fresh database row, never token claims.

#### `POST /api/donation-requests`

Active `donor` only. Body is strict — only these fields are accepted (unknown keys such as `requesterId`, `requesterName`, `requesterEmail`, `status`, `donorId`, `donorName`, `donorEmail`, `createdAt` or `updatedAt` are rejected with `400 VALIDATION_ERROR`):

| Field | Rules |
| --- | --- |
| `recipientName` | String, trimmed, 2–80 characters. |
| `recipientDistrict` | Stable district value from the bundled Bangladesh GeoCode dataset. |
| `recipientUpazila` | Upazila belonging to that district. |
| `hospitalName` | String, trimmed, 2–120 characters. |
| `fullAddress` | String, trimmed, 5–250 characters. |
| `bloodGroup` | One of the 8 supported groups. |
| `donationDate` | Real calendar date `YYYY-MM-DD`, stored without UTC conversion. |
| `donationTime` | 24-hour `HH:mm`. |
| `requestMessage` | String, trimmed, 5–500 characters. |

Requester identity is copied from the authenticated user, `status` is always initialized to `pending` and donor fields start as `null`. Returns `201 { "request": DonationRequest }`. Non-donors get `403 FORBIDDEN`.

#### `GET /api/donation-requests/mine`

Any active authenticated account; returns only requests where `requesterId` is the caller. Query: `page` (default `1`), `limit` (default `10`, max `50`), optional `status`. Sorted newest first (`createdAt` desc, `_id` desc); pages past the end are clamped to the last page. Returns `{ "requests": DonationRequest[], "pagination": { "page", "limit", "total", "totalPages" } }`.

#### `GET /api/donation-requests/matching`

Active `donor` only (`403 FORBIDDEN` for other roles). Returns up to three `pending` requests where `bloodGroup` equals the caller's registered blood group and `requesterId` is not the caller. Ordering: same district **and** upazila first, then same district, then remaining matches, newest first within each tier. Donors without a registered blood group get `{ "requests": [] }`. The response uses the normal `DonationRequest` serializer; it makes no medical compatibility or eligibility claim.

#### `GET /api/donation-requests/mine/commitments`

Active `donor` only. Lists requests whose stored `donorId` is the caller, newest first. Query: `page` (default `1`), `limit` (default `10`, max `50`), optional `status`. Returns `{ "commitments": DonationCommitment[], "pagination": { "page", "limit", "total", "totalPages" } }`. `DonationCommitment` is a strict allowlist: `id`, `bloodGroup`, `recipientName`, `recipientDistrict`, `recipientUpazila`, `hospitalName`, `fullAddress`, `donationDate`, `donationTime`, `status`, `createdAt`, `updatedAt` — never `requesterId`/`requesterName`/`requesterEmail`, `requestMessage` or donor contact fields.

#### `GET /api/donation-requests/mine/commitments/:id/calendar`

Active `donor` only, and only when `donorId` is the caller (`403 FORBIDDEN` otherwise). Returns `200` with `Content-Type: text/calendar; charset=utf-8`, `Content-Disposition: attachment; filename="rokto-donation-<id>.ics"` and `Cache-Control: no-store`. The ICS file uses `Asia/Dhaka` (`TZID=Asia/Dhaka` plus a `VTIMEZONE`), preserves the stored local date/time as `DTSTART` with a one-hour `DTEND`, includes hospital name/address as `LOCATION`, and contains no recipient/requester/donor names, emails or request messages. Missing/malformed ids return `404 REQUEST_NOT_FOUND`.

#### `GET /api/donation-requests/all`

`admin` or `volunteer` only (`403 FORBIDDEN` for donors). Same query parameters, ordering and response shape as `/mine`, across every request.

#### `GET /api/donation-requests/:id`

Owners (donors whose `requesterId` matches), administrators, volunteers, the assigned donor (`donorId` matches) and donors whose registered blood group matches a `pending` request can view. Other donors get `403 FORBIDDEN`. Missing or malformed ids return `404 REQUEST_NOT_FOUND`. Returns `{ "request": DonationRequest }`. Donor identity fields are serialized only while `status === "inprogress"` and are `null` otherwise.

#### `PATCH /api/donation-requests/:id`

Owner or administrator only; volunteers, the assigned donor and other donors get `403 FORBIDDEN`. Body is a strict subset of the create fields above with at least one field; requester identity, status, donor fields and timestamps are rejected. District/upazila pairs are validated against the merged values. Returns `{ "request": DonationRequest }`.

#### `DELETE /api/donation-requests/:id`

Owner or administrator only; volunteers, the assigned donor and other donors get `403 FORBIDDEN`. Returns `200 { "deleted": true, "id": "<id>" }`; missing ids return `404 REQUEST_NOT_FOUND`.

#### `PATCH /api/donation-requests/:id/status`

Owner, volunteer or administrator. Body `{ "status": "done" | "canceled" }` (strict; any other status or extra field is a `400 VALIDATION_ERROR`). Only `inprogress -> done|canceled` is allowed; `pending -> inprogress` exists only through `/accept`, and `done`/`canceled` are terminal, so every other transition returns `409 INVALID_STATUS_TRANSITION`. Returns `{ "request": DonationRequest }`.

#### `POST /api/donation-requests/:id/accept`

Active `donor` only; the body is ignored. Records `donorId`, `donorName` and `donorEmail` from the authenticated user and moves the request from `pending` to `inprogress` in a single conditional `findOneAndUpdate` (`{ _id, status: "pending", requesterId: { $ne: donorId } }`), so two donors cannot both accept the same request.

| Status | When |
| --- | --- |
| `200` | Accepted; returns `{ "request": DonationRequest }` with donor fields populated. |
| `403 SELF_ACCEPT_FORBIDDEN` | The requester tries to accept their own request. |
| `404 REQUEST_NOT_FOUND` | Missing or malformed id. |
| `409 REQUEST_NOT_PENDING` | Already accepted, done or canceled. |

#### `GET /api/public/donation-requests/:id`

Public (no authentication). Returns `{ "request": { "id", "bloodGroup", "recipientDistrict", "recipientUpazila", "donationDate" } }` for **pending** requests only, with `Cache-Control: no-store`. This is the privacy-minimal projection used by the client's share link: it never includes recipient/requester names or emails, hospital address, messages, time or donor fields. Non-pending, missing or malformed ids all return `404 REQUEST_NOT_FOUND` so non-pending requests cannot be enumerated.

### `POST /api/chat` (Rokto Guide)

Public (no authentication), JSON body: `{ "messages": [{ "role": "user" | "assistant", "content": string }] }`.

- **System instructions** — Rokto Guide is a blood donation education assistant only: it answers general questions about eligibility, preparation, procedures and aftercare; never diagnoses, prescribes, decides personal eligibility or recommends individual treatment; explains that local criteria vary and final screening must be by qualified medical personnel; directs urgent symptoms to urgent care; and politely redirects unrelated questions.
- **Knowledge base** — curated WHO-based guidance with links to [Who can give blood?](https://www.who.int/campaigns/world-blood-donor-day/who-can-give-blood) and [Blood products: Blood donation Q&A](https://www.who.int/news-room/questions-and-answers/item/blood-products-why-should-i-donate-blood).
- **Success (`200`)** — `{ "mode": "ai", "reply": string, "suggestedQuestions": { "en": string[], "bn": string[] }, "sources": [{ "title", "url" }] }`.
- **Privacy & cost safeguards** — the API key stays server-side; only the validated conversation messages are sent to Gemini (no account data, JWT claims, headers or database rows are read or forwarded); nothing is stored in MongoDB (no transcripts); strict input limits (≤ 1000 chars/message, ≤ 10 messages, ≤ 4000 total chars, user message last, strict schema rejecting extra fields such as `userId`); output is capped at 6000 chars and scrubbed of control characters; replies echoing the system prompt or the API key are discarded; 15 s request timeout with provider abort; in-memory per-IP rate limit of 12 requests/minute (`429 CHAT_RATE_LIMITED` + `Retry-After`); raw provider errors are never returned.
- **Errors** — `400 VALIDATION_ERROR`, `429 CHAT_RATE_LIMITED`, `502 AI_PROVIDER_ERROR` (empty/leaked reply or generic provider failure), `503 AI_QUOTA_EXCEEDED` (provider quota/429), `503 AI_UNAVAILABLE` (no `GEMINI_API_KEY` configured), `504 AI_TIMEOUT`.

### `GET /api/dashboard/stats`

`admin` or `volunteer` only (`403 FORBIDDEN` otherwise). Counts are read live from MongoDB with no cache:

```jsonc
{
  "stats": {
    "totalDonors": 12,   // user documents whose role is donor
    "totalFunding": 0,   // placeholders until payments/funding exist
    "currency": "BDT",
    "totalRequests": 7   // every donation request across all statuses
  }
}
```

### Authentication flow

1. The user signs in on the client (Better Auth email/password session cookie, httpOnly).
2. Before each API call, the client fetches `GET /api/auth/token` (same-origin) to mint a fresh 15-minute JWT and sends it as `Authorization: Bearer <token>`.
3. This server verifies the JWT with the cached remote JWKS (`createRemoteJWKSet`), then loads the user document by `sub` (supporting ObjectId, string `_id` and legacy `id` fields) and attaches the normalized public user to `req.auth.user`.
4. `requireActive` and `requireRole` decide access from that database row.

Tokens and passwords are never persisted in browser storage or logged by either app.

## Promoting the first administrator

New registrations are always `donor` + `active`; there is no hardcoded admin. After the person has registered through the client:

```bash
npm run promote-admin -- person@example.com
```

The script loads `.env`, finds the existing user by email (case-insensitive, never creates an account), sets `role: "admin"` and leaves everything else untouched. It is idempotent, prints a reminder if the account is blocked, and exits non-zero if the user does not exist. The promoted user may need to sign out and back in on the client so the UI reflects the new role (the API recognizes it immediately).

## Project structure

```text
src/
  app.ts                  Express app factory (helmet, CORS allowlist, JSON limit, routes, error handlers)
  index.ts                Startup, DB connection, listen on env PORT, graceful shutdown
  config/env.ts           Lazy dotenv loading + Zod validation + URL/origin normalization
  db/mongo.ts             Reusable MongoClient connection helpers
  middleware/auth.ts      JWKS cache, JWT verification, requireAuth / requireActive / requireRole
  middleware/error-handler.ts  JSON 404 + centralized error mapping
  routes/health.ts        GET /health
  routes/me.ts            GET/PATCH /api/me
  routes/users.ts         GET /api/users, PATCH /api/users/:id/role, PATCH /api/users/:id/status
  routes/donation-requests.ts  Donation request create/list/view/edit/delete/status/accept, matching, commitments and calendar endpoints
  routes/public.ts        GET /api/public/donation-requests/:id (unauthenticated share projection)
  routes/dashboard.ts     GET /api/dashboard/stats
  routes/chat.ts          POST /api/chat (public Rokto Guide chat route)
  lib/chat.ts             Rokto Guide prompt, WHO knowledge base, limits, rate limiter, Gemini provider, output sanitizer
  lib/blood.ts            Blood group / role / status constants
  lib/donation.ts         Donation request document, statuses, serializer and indexes
  lib/donation-schemas.ts Strict Zod create/update/status/list schemas + date/time checks
  lib/geography.ts        Bundled Bangladesh GeoCode district/upazila lookup
  lib/ics.ts              RFC 5545 .ics generation for accepted commitments (Asia/Dhaka, escaped + folded)
  lib/http-error.ts       HttpError + helpers
  lib/schemas.ts          Zod request schemas and issue formatter
  lib/serialize-user.ts   Public user shape (never exposes password or internal fields)
  lib/users.ts            User lookup/filter helpers, active-admin counting, session revocation
  scripts/promote-admin.ts  CLI to promote an existing user
  types/express.d.ts      Request.auth typing
test/
  core.test.ts            Env validation, serialization, lookup helpers and Zod schemas
  api.test.ts             End-to-end HTTP tests (real EdDSA JWT + local JWKS, in-memory fake DB)
  donation.test.ts        Donation request lifecycle, ownership, validation, pagination/filtering and stats
  chat.test.ts            Rokto Guide env config, prompt/safety helpers, input limits, provider errors/timeouts/rate limits and no-storage checks
  helpers/fake-db.ts      Minimal MongoDB driver stand-in for tests (users, sessions, donation requests)
```

## Security notes

- Server-owned fields (`role`, `status`) are `input: false` in Better Auth and rejected by the strict `PATCH /api/me` schema.
- Donation request writes use strict Zod schemas: requester identity, status, donor fields and timestamps are never accepted from client input. Acceptance records donor identity only from the verified database user inside a single conditional update, preventing duplicate acceptance and self-acceptance.
- Donor contact fields are serialized only while a request is `inprogress`; completed and canceled requests hide them. Donation dates and times are validated/stored as local `YYYY-MM-DD` / `HH:mm` strings, never converted through UTC.
- Responses are built from explicit allowlists (`toPublicUser`, `toPublicDonationRequest`), so hashed passwords, tokens and unknown document fields never leave the server.
- CORS uses an origin allowlist from `CORS_ORIGINS`; requests from other origins receive no CORS headers. `credentials` is disabled because the API authenticates with Bearer tokens only.
- Error responses never include stack traces; unexpected errors are logged server-side and returned as `500 INTERNAL_ERROR`.
- `.env` files are git-ignored; `.env.example` contains placeholders only.

## Deploying to Render

1. Create a **Web Service** pointing at this repository.
2. Build command: `npm install && npm run build` (or `npm ci && npm run build`).
3. Start command: `npm start`.
4. Health check path: `/health`.
5. Set environment variables in the Render dashboard: `MONGODB_URI`, `MONGODB_DB_NAME`, `BETTER_AUTH_URL` (the Vercel production URL, no trailing slash), `CORS_ORIGINS` (same origin, plus any preview origins you use). Optionally add `GEMINI_API_KEY` (and `GEMINI_MODEL` if you want a different model) to enable Rokto Guide AI answers; without it the chatbot gracefully serves its static FAQ. Do **not** set `PORT`; Render injects it and the server binds to it.
6. Set the same `MONGODB_URI` database and `MONGODB_DB_NAME` on the Vercel client, and point the client's `NEXT_PUBLIC_API_URL` at this service's `https://<service>.onrender.com` URL.
7. If MongoDB Atlas restricts network access, allow Render's outbound IPs (or `0.0.0.0/0` for a demo cluster).

## Testing

`npm test` runs the full suite with no external services:

- `test/core.test.ts` covers environment parsing/normalization, user serialization, lookup filters, regex escaping, active-admin counting and every request schema.
- `test/api.test.ts` boots the real Express app on an ephemeral port with a local JWKS server and real EdDSA-signed tokens, then exercises `/health`, CORS, 404/JSON errors, token failures (expired, wrong key, wrong issuer/audience, missing subject, HS256 downgrade, unreachable JWKS), database-backed role/status checks, profile updates, admin listing/filtering/pagination and all role/status safeguards.
- `test/donation.test.ts` uses the same real-token harness to cover default `pending` status, authenticated creation, blocked-account denial, self-acceptance and duplicate acceptance, atomic acceptance, donor ownership vs admin all-access vs volunteer status-only access, forbidden edit/delete, invalid transitions, pagination and status filtering, strict rejection of spoofed identity/status/donor/timestamp fields and real DB-backed dashboard stats.
- `test/chat.test.ts` covers optional Gemini env parsing (`GEMINI_MODEL` default), the required education-only system instructions and WHO source links, strict input/history limits, output sanitization (control chars, truncation, leaked prompt/key rejection), provider timeout/quota/generic error mapping without leaking details, per-IP rate limiting with `Retry-After`, `503 AI_UNAVAILABLE` without credentials, and asserts no request/auth data reaches the provider and no transcripts are stored in the database.

A live end-to-end smoke test against MongoDB Atlas and the running client still requires real credentials (see the root assignment checklist).

### Public discovery and contact
GET /api/public/donation-requests lists pending requests (recipient name, date/time, location and group). GET /api/public/donors requires bloodGroup, district and upazila and returns only active donors with explicit directory consent; email is not exposed. GET /api/donation-requests/browse/:id requires verified JWT and active account. POST /api/public/contact stores validated inquiries in contactMessages. GET /api/public/contact-inbox requires an active administrator. Public lists are paginated.

### Sandbox funding
Configure SSLCOMMERZ_STORE_ID, SSLCOMMERZ_STORE_PASSWORD, SSLCOMMERZ_IS_LIVE=false and SERVER_URL. The hosted sandbox gateway uses /api/funding/success, /fail, /cancel and /ipn. SERVER_URL must be a publicly reachable HTTPS server for deployed IPN callbacks. Only server-validated BDT amounts with a matching transaction ID, validation ID and safe risk status become paid, and repeated callbacks cannot double-count. Risky payments remain in review. Failed/canceled browser returns never mark a payment paid. All funding is simulated, not real money. The authenticated listing contains paid transactions only; transaction detail is owner/admin-only.

### Bangladesh GeoCode data
Location options and validation use the assignment-supplied [Bangladesh GeoCode](https://github.com/nuhil/bangladesh-geocode) JSON snapshot (64 districts and 497 upazila rows). Stable internal values preserve earlier Rokto records; updated source labels are shown in dropdowns, with one corrected district typo. Mokamtola is retained as a clearly labeled legacy location for existing records. The two new Thakurgaon entries have no BBS code in the supplied dataset; the app includes them as supplied, without claiming independent official verification. No database migration is required for values previously selected in Rokto. See `GEOCODE-LICENSE.txt`. Both repositories bundle the same data; no runtime geography service is called.
