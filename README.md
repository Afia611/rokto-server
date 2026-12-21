# Rokto — Backend API

Rokto's Express and TypeScript backend supports a blood donation coordination platform for Bangladesh. It manages donor profiles, role-based authorization, blood donation requests, privacy-conscious donor discovery, community funding, analytics and an AI education assistant. It shares a MongoDB database with the Next.js frontend, which hosts Better Auth.

## Live links

- [Live application](https://rokto-client.vercel.app/)
- [Backend base URL](https://rokto-server.onrender.com)
- [API health endpoint](https://rokto-server.onrender.com/health)
- [Frontend repository](https://github.com/Afia611/rokto-client)
- [Backend repository](https://github.com/Afia611/rokto-server)

The root API URL does not serve an HTML webpage. Use `/health` to check API readiness and MongoDB connectivity.

## Key features

- Better Auth JWT verification using public JWKS, signature, issuer, audience and expiration checks.
- Server-side role-based access for active donors, volunteers and administrators, with role and account status read from MongoDB rather than trusted from client input.
- User profile updates with validated fields, read-only email, donor availability and directory consent.
- Admin-only user management, active/blocked filters, pagination, role promotion and last-active-admin protection.
- Blood donation request creation, editing, deletion, pagination, filtering and an atomic acceptance workflow that prevents multiple donors from claiming the same request.
- Donation request lifecycle: `pending` → `inprogress` → `done` or `canceled`; blocked users cannot create requests.
- Donor matching based on recorded blood group and location, read-only commitment listing and calendar downloads.
- Public pending request browsing, consent-based donor search, privacy-minimal share links, and an admin contact inbox.
- SSLCommerz sandbox funding with server-side verification of transaction ID, currency, amount and risk status, plus protection against duplicate payment recording.
- Admin/volunteer dashboard statistics for donors, donation requests and verified sandbox contributions, plus daily/weekly/monthly analytics.
- Gemini-powered Rokto Guide chatbot with bilingual educational answers, rate limiting and an unavailable-response path for the frontend's FAQ fallback.
- Validated district/upazila data, structured error responses, MongoDB indexes and health monitoring.

## Tech stack and npm packages

| Area | Packages / services |
| --- | --- |
| Runtime and framework | Node.js, `express`, `typescript`, `tsx` |
| Database | `mongodb`, MongoDB Atlas |
| Authorization | `jose` (Better Auth JWT verification) |
| Validation | `zod` |
| HTTP security | `helmet`, `cors` |
| Environment configuration | `dotenv` |
| AI | `@google/genai` |
| Payment integration | SSLCommerz sandbox HTTP API |
| Geography | Bundled Bangladesh GeoCode data; `@bangladeshi/bangladesh-address` remains in the package manifest |
| Development | `eslint`, `@eslint/js`, `typescript-eslint`, `globals`, TypeScript type packages |
| Hosting | Render |

## Getting started

Requires Node.js 20.19 or later (use a supported LTS release), npm, MongoDB and the companion frontend.

```bash
git clone https://github.com/Afia611/rokto-server.git
cd rokto-server
npm ci
```

Create `.env` from `.env.example` and fill in your own credentials:

```dotenv
NODE_ENV=development
PORT=5000
MONGODB_URI=your_mongodb_connection_string
MONGODB_DB_NAME=blood_donation
BETTER_AUTH_URL=http://localhost:3000
CORS_ORIGINS=http://localhost:3000
GEMINI_API_KEY=your_gemini_key
GEMINI_MODEL=gemini-3.5-flash-lite
SSLCOMMERZ_STORE_ID=your_sandbox_store_id
SSLCOMMERZ_STORE_PASSWORD=your_sandbox_store_password
SSLCOMMERZ_IS_LIVE=false
SERVER_URL=http://localhost:5000
```

The Gemini model may be overridden with a supported model available to your API key. Gemini and SSLCommerz credentials are needed for those integrations; the rest of the API can run without them. Both repositories must use the same MongoDB database. `BETTER_AUTH_URL` must match the frontend's authentication origin exactly.

```bash
npm run dev
```

Check <http://localhost:5000/health>.

### Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start development server with watch mode |
| `npm run build` | Compile TypeScript into `dist/` |
| `npm start` | Run compiled API |
| `npm run lint` | Run ESLint |
| `npm run promote-admin -- person@example.com` | Promote an already registered account to administrator |

## Selected API endpoints

Protected routes require `Authorization: Bearer <jwt>` issued by the frontend's Better Auth service. Access is subject to account status and role checks.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/health` | Health and database status |
| GET/PATCH | `/api/me` | Read/update authenticated profile |
| GET | `/api/users` | Paginated admin user directory |
| PATCH | `/api/users/:id/role` | Admin role management |
| PATCH | `/api/users/:id/status` | Admin block/unblock |
| POST | `/api/donation-requests` | Create a donation request |
| GET | `/api/donation-requests/mine` | Own requests |
| GET | `/api/donation-requests/matching` | Matching request suggestions |
| GET | `/api/donation-requests/mine/commitments` | Accepted donation commitments |
| GET | `/api/donation-requests/all` | Admin/volunteer request queue |
| GET/PATCH/DELETE | `/api/donation-requests/:id` | Authorized details, edit and delete |
| POST | `/api/donation-requests/:id/accept` | Accept pending request |
| PATCH | `/api/donation-requests/:id/status` | Authorized status update |
| GET | `/api/public/donation-requests` | Public pending requests |
| GET | `/api/public/donation-requests/:id` | Privacy-minimal public share data |
| GET | `/api/public/donors` | Public donor search |
| POST | `/api/public/contact` | Send contact message |
| GET | `/api/public/contact-inbox` | Admin contact inbox |
| GET | `/api/dashboard/stats` | Admin/volunteer totals |
| GET | `/api/dashboard/analytics` | Admin/volunteer request charts |
| GET | `/api/funding` | Verified sandbox contributions |
| POST | `/api/funding/checkout` | Create sandbox payment session |
| GET | `/api/funding/transaction/:id` | Authorized transaction status |
| POST | `/api/funding/success`, `/fail`, `/cancel`, `/ipn` (under `/api/funding`) | Payment gateway callbacks |
| POST | `/api/chat` | Rokto Guide educational chatbot |

## Production deployment

Render Web Service settings:

- Build: `npm ci --include=dev && npm run build`
- Start: `npm start`
- Health check: `/health`
- `NODE_ENV=production`
- `BETTER_AUTH_URL=https://rokto-client.vercel.app`
- `CORS_ORIGINS=https://rokto-client.vercel.app`
- `SERVER_URL=https://rokto-server.onrender.com`
- Use Render's automatically supplied port.

Store private credentials in Render environment variables. Configure the frontend on Vercel to use the same authentication origin and database, and the Render API origin. Keep SSLCommerz in sandbox mode.

## Security and responsible use

- Explicit CORS origins, Helmet headers, Zod validation and request size limits.
- JWT signature and claim validation via JWKS, followed by database-backed authorization for private endpoints.
- Payment callback data is not trusted without verification against SSLCommerz; only verified, low-risk sandbox transactions contribute to funding totals.
- Public donor search respects consent. Public share links expose limited request information.
- Never commit `.env`, keys, gateway passwords, database credentials or tokens.
- Rokto Guide provides general education, not medical advice. This educational demo is not a medical service or an emergency contact channel. No real payments are collected.

Geographic data: [nuhil/bangladesh-geocode](https://github.com/nuhil/bangladesh-geocode). Attribution and license terms are included in `GEOCODE-LICENSE.txt`.

**Developer:** [Afia Zahin](https://github.com/Afia611)
