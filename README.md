# blood-donation-server

Express + TypeScript API for **Rokto**, a blood donation platform. It verifies short-lived JWTs issued by the companion Next.js app (`blood-donation-client`, Better Auth with the JWT plugin) against Better Auth's public JWKS, and serves profile and administrator-only user-management endpoints backed by the shared MongoDB database.

Phase 1 scope: authentication verification, the current-user profile API and role-aware user management. Blood requests and content management are intentionally out of scope.

## Features

- **JWT verification with `jose`** — signature (EdDSA / Ed25519 via remote JWKS at `${BETTER_AUTH_URL}/api/auth/jwks`), expiry, issuer, audience and required `sub`/`exp`/`iat` claims.
- **Fresh authorization on every request** — `role` and `status` are always read from the shared MongoDB `user` collection, never trusted from token claims. Changes take effect on the user's next request.
- **Reusable, lazy MongoDB connection** and a strict, validated environment loader.
- **Role guards** — `requireAuth`, `requireActive`, `requireRole(...roles)`; users created by Better Auth default to `donor` + `active` and cannot set `role`/`status` themselves.
- **Endpoints**
  - `GET /health` — liveness + database ping (`200 ok` / `503 degraded`).
  - `GET /api/me`, `PATCH /api/me` — read/update the signed-in user's profile; only validated profile fields (`name`, `avatarUrl`, `bloodGroup`, `district`, `upazila`) are accepted.
  - `GET /api/users` — admin-only paginated directory with `page`, `limit`, `search`, `role`, `status` filters.
  - `PATCH /api/users/:id/role`, `PATCH /api/users/:id/status` — admin-only role/status changes with safeguards:
    - no self role changes (`403 SELF_ROLE_CHANGE`) or self-blocking (`403 SELF_BLOCK_NOT_ALLOWED`),
    - the last active administrator cannot be demoted or blocked (`409 LAST_ACTIVE_ADMIN`),
    - blocking deletes the target's Better Auth sessions immediately.
- **Safe `promote-admin` CLI** that only promotes an existing registered account, never creates users or handles passwords.
- **Hardening** — Helmet security headers, explicit CORS allowlist (no wildcard, no credentials), 32 kB JSON body limit, JSON 404/error envelope, generic 500s without leaking internals, graceful shutdown on `SIGTERM`/`SIGINT`.

## Tech stack

- Node.js >= 20.19 (ESM, `"type": "module"`)
- Express 5, TypeScript 5.9 (strict, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`)
- MongoDB Node driver 7 (native driver, no ODM), Zod 4, `jose` 6, `cors`, `helmet`, `dotenv`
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

`BETTER_AUTH_SECRET`, `MONGODB_URI` credentials and Better Auth's private JWT key stay only in the client; the server needs only the public JWKS. No variable here is exposed to the browser.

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

`details` is present for `VALIDATION_ERROR` only. Codes: `INVALID_JSON`, `BAD_REQUEST`, `PAYLOAD_TOO_LARGE`, `UNAUTHENTICATED`, `INVALID_TOKEN`, `ACCOUNT_NOT_FOUND`, `AUTH_UNAVAILABLE`, `ACCOUNT_BLOCKED`, `FORBIDDEN`, `VALIDATION_ERROR`, `SELF_ROLE_CHANGE`, `SELF_BLOCK_NOT_ALLOWED`, `LAST_ACTIVE_ADMIN`, `USER_NOT_FOUND`, `NOT_FOUND`, `INTERNAL_ERROR`.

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

Unknown keys (including `role`, `status`, `email`, `password`) are rejected with `400 VALIDATION_ERROR` (`field: "body"`). Returns `200 { "user": User }` with the updated document.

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
  lib/blood.ts            Blood group / role / status constants
  lib/http-error.ts       HttpError + helpers
  lib/schemas.ts          Zod request schemas and issue formatter
  lib/serialize-user.ts   Public user shape (never exposes password or internal fields)
  lib/users.ts            User lookup/filter helpers, active-admin counting, session revocation
  scripts/promote-admin.ts  CLI to promote an existing user
  types/express.d.ts      Request.auth typing
test/
  core.test.ts            Env validation, serialization, lookup helpers and Zod schemas
  api.test.ts             End-to-end HTTP tests (real EdDSA JWT + local JWKS, in-memory fake DB)
  helpers/fake-db.ts      Minimal MongoDB driver stand-in for tests
```

## Security notes

- Server-owned fields (`role`, `status`) are `input: false` in Better Auth and rejected by the strict `PATCH /api/me` schema.
- Responses are built from an explicit allowlist (`toPublicUser`), so hashed passwords, tokens and unknown adapter fields never leave the server.
- CORS uses an origin allowlist from `CORS_ORIGINS`; requests from other origins receive no CORS headers. `credentials` is disabled because the API authenticates with Bearer tokens only.
- Error responses never include stack traces; unexpected errors are logged server-side and returned as `500 INTERNAL_ERROR`.
- `.env` files are git-ignored; `.env.example` contains placeholders only.

## Deploying to Render

1. Create a **Web Service** pointing at this repository.
2. Build command: `npm install && npm run build` (or `npm ci && npm run build`).
3. Start command: `npm start`.
4. Health check path: `/health`.
5. Set environment variables in the Render dashboard: `MONGODB_URI`, `MONGODB_DB_NAME`, `BETTER_AUTH_URL` (the Vercel production URL, no trailing slash), `CORS_ORIGINS` (same origin, plus any preview origins you use). Do **not** set `PORT`; Render injects it and the server binds to it.
6. Set the same `MONGODB_URI` database and `MONGODB_DB_NAME` on the Vercel client, and point the client's `NEXT_PUBLIC_API_URL` at this service's `https://<service>.onrender.com` URL.
7. If MongoDB Atlas restricts network access, allow Render's outbound IPs (or `0.0.0.0/0` for a demo cluster).

## Testing

`npm test` runs 57 tests with no external services:

- `test/core.test.ts` covers environment parsing/normalization, user serialization, lookup filters, regex escaping, active-admin counting and every request schema.
- `test/api.test.ts` boots the real Express app on an ephemeral port with a local JWKS server and real EdDSA-signed tokens, then exercises `/health`, CORS, 404/JSON errors, token failures (expired, wrong key, wrong issuer/audience, missing subject, HS256 downgrade, unreachable JWKS), database-backed role/status checks, profile updates, admin listing/filtering/pagination and all role/status safeguards.

A live end-to-end smoke test against MongoDB Atlas and the running client still requires real credentials (see the root assignment checklist).
