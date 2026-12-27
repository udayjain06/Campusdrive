# CampusDrive

## 1. Project overview
- **Project name:** CampusDrive
- **Roll number:** `2500320101255`
- **Problem chosen:** Problem 3 — CampusDrive (Cloud Hackathon 2026)
- **Summary:** Multi-tenant file vault with quotas, versioning, deduplication, and expiring share links.

## 2. System parameters
All parameters live in one single config file: [`lib/config.ts`](lib/config.ts).

| Parameter | Value |
| --- | --- |
| Quota per tenant and maximum file size | `15 * 1024 * 1024` bytes (15 MiB) |
| Share-link expiry | `10` minutes |
| Versions kept | `3` (older versions deleted automatically) |
| Allowed file types | `PDF`, `PNG`, `JPG`, and `DOCX` |

## 3. Technical architecture

```mermaid
flowchart LR
  U["Browser (ABES Student / Evaluator)"] --> FE["Vercel Static Hosting (frontend/)"]
  U --> API["Vercel Serverless Functions (api/index.ts & api/health.js)"]
  U -->|Public Anon Key Auth| AUTH["Supabase Auth"]
  API -->|Service Role Key - Server Only| DB["Supabase Postgres + RLS"]
  API -->|Service Role Key - Server Only| ST["Supabase Private Storage Bucket"]
```

| Layer | Where it runs | Service model | Why |
| --- | --- | --- | --- |
| Frontend (`frontend/`) | Vercel static hosting (plain HTML/CSS/JS) | PaaS | Zero-config global CDN deployment with no build step or server management |
| Backend (`api/health.js`, `api/index.ts`) | Vercel Serverless Functions (Node.js runtime) | PaaS / Serverless | Stateless, auto-scaling API routes with zero idle cost; never writes files to local disk |
| Auth | Supabase Auth | SaaS / BaaS | Managed email/password authentication issuing JWT access tokens |
| Database (`supabase/schema.sql`) | Supabase Postgres | PaaS / DBaaS | Managed relational database with Row Level Security (RLS) for multi-tenant isolation |
| Object Storage | Supabase private Storage bucket (`campusdrive-files`) | PaaS / Object Storage | Durable cloud object storage for file blobs; survives serverless cold starts and redeploys |

**Statelessness & Security:**
- Uploaded files are held temporarily in function memory for validation. No files are written to local disk.
- `SUPABASE_SERVICE_ROLE_KEY` is strictly server-side only (never sent to `frontend/`).
- Every API route verifies the Supabase JWT and filters strictly by `tenant_id`.
- Deduplication (SHA-256) is scoped per tenant so no tenant can probe another tenant's files.

## 4. Proof of zero cost
- **Vercel Hobby (Free):** Static frontend hosting + Node.js serverless functions (100 GB bandwidth / 100,000 invocations/month).
- **Supabase Free Tier:** Managed Postgres (500 MB), Auth, and Private Object Storage (1 GB).
- **No Supabase Edge Functions** are used.
- **Confirmation:** Free plans only. No credit/debit card was entered and no paid plan was started.

## 5. Scaling to 800 users
- **What happens at 800 concurrent users:**
  - Static frontend (`frontend/`) is cached at Vercel's edge CDN and serves effortlessly.
  - Serverless API functions (`api/index.ts`) scale horizontally by spinning up parallel invocations.
- **What fails first:**
  - The **Supabase Free Postgres connection pool** and **free-tier egress/bandwidth limits** during simultaneous large PDF uploads or downloads.
  - Concurrent file validation can increase function memory usage.
- **How elasticity handles it:**
  - Stateless serverless functions allow automatic horizontal scaling with zero downtime.
  - Adding **PgBouncer / Supabase Transaction Pooler** prevents connection exhaustion.
  - Moving large binary transfers to **short-lived signed upload/download URLs** offloads bytes directly between browser and object storage.
  - Rate limiting and caching tenant usage summaries reduce read load on Postgres.

## 6. Setup and API

### Local Setup
1. Clone the repository and install dependencies:
   ```bash
   npm install
   ```
2. For a new Supabase project, run [`supabase/schema.sql`](supabase/schema.sql) in the SQL Editor, then run the migration below. For an existing project, run only the migration.
3. Copy `.env.example` to `.env.local` and fill in your credentials:
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY` (server-side only)
   - `SUPABASE_STORAGE_BUCKET` (default: `campusdrive-files`)
   - `VERCEL_GIT_COMMIT_SHA` (auto-populated by Vercel in production)
4. Deploy with Vercel (`vercel`) or test locally with `vercel dev`.

### Authentication migration and deployment

Before deploying this version, run [`supabase/migrations/202612270001_auth_membership.sql`](supabase/migrations/202612270001_auth_membership.sql) as `postgres` in the Supabase SQL Editor. The script is transactional and can be rerun. It preserves existing accounts and tenant data. It updates grants and RLS, adds transactional onboarding and upload registration functions, and makes the storage bucket private. Review the [read-only diagnostics](supabase/diagnostics/auth_membership.sql) before and after applying it. Do not rerun the original schema on an existing database.

The server verifies each access token with Supabase Auth and reads memberships through a request-scoped client. Administrative credentials stay on the server. Workspace creation and joining are serialized per user and committed atomically. Users without a membership see onboarding. The dashboard offers a retry when membership loading fails.

Uploads use a short-lived signed storage URL and a server-side completion step. The server checks the file size and format, computes the hash, and registers the file and version in a transaction. Temporary upload reservations are cleaned opportunistically when another upload starts. For regular cleanup during periods of low traffic, arrange a scheduled server-side cleanup of expired reservations and their storage objects. Storage access to the private bucket is restricted to the server and signed URLs.

The browser sends file bytes directly to Supabase Storage. Vercel receives only small JSON requests. The legacy multipart upload endpoint returns HTTP 410 for authenticated callers that reach the function. Reload the app if it reports an outdated client. The optional, manually authorized [bucket alignment script](supabase/manual/align_upload_limit.sql) sets the private bucket's limit to 15 MiB. Verify the Supabase project-wide limit is at least that value.

Run `npm run check` for TypeScript, ESLint, local automated tests, and the production server bundle. Tests use a local PostgreSQL WASM instance and mocked Auth, API and browser requests. They do not contact production Supabase. Set the four environment variables in the Vercel project and verify the deployed commit with `/health`. Never commit `.env.local`.

### API Endpoints
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/health` (rewritten to `/api/health`) | Public | Returns `{ "roll_no": "2500320101255", "problem": 3, "commit": "<7-char sha>" }` |
| `GET` | `/api/auth/config` | Public | Returns public `supabaseUrl`, `supabaseAnonKey`, and system parameters |
| `GET` | `/api/me` | Bearer JWT | Returns current user, tenant, role, and usage summary |
| `POST` | `/api/auth/signup-tenant` | Bearer JWT | Creates a new tenant and assigns caller as `owner` |
| `POST` | `/api/auth/join-tenant` | Bearer JWT | Joins an existing tenant using an invite code as `member` |
| `GET` | `/api/files` | Bearer JWT | Lists all files in the caller's tenant |
| `POST` | `/api/files` | Bearer JWT | Returns HTTP 410 for legacy multipart clients |
| `POST` | `/api/uploads/prepare` | Bearer JWT | Authorizes a signed storage upload |
| `POST` | `/api/uploads/complete` | Bearer JWT | Validates and registers a signed upload |
| `GET` | `/api/files/{id}` | Bearer JWT | Returns file metadata and versions (tenant-isolated) |
| `DELETE` | `/api/files/{id}` | Bearer JWT | Deletes file, versions, and frees unreferenced storage immediately |
| `GET` | `/api/files/{id}/download` | Bearer JWT | Streams file (`?versionId=...&preview=1` supported) |
| `GET` | `/api/files/{id}/versions` | Bearer JWT | Lists retained versions (latest 3) |
| `POST` | `/api/files/{id}/versions/{versionId}/restore` | Bearer JWT | Restores an old version as a new latest version |
| `POST` | `/api/files/{id}/share` | Bearer JWT | Creates an expiring share link (10 minutes) |
| `GET` | `/s/{token}` | Public | Downloads a shared file; returns HTTP `410 Gone` after expiry |
| `GET` | `/api/tenants/{id}/usage` | Bearer JWT | Returns quota used/remaining, dedup savings, and usage history |
| `GET` | `/api/tenants/{id}/activity` | Bearer JWT | Returns tenant activity log |
| `GET` | `/api/tenants/{id}/members` | Bearer JWT | Lists tenant members and roles |
| `POST` | `/api/tenants/{id}/invite/rotate` | Bearer JWT (owner) | Rotates the tenant invite code |

## 7. Important links
- **Live demo:** _Add Vercel deployment URL after deploy_
- **Health endpoint:** _Add `<live-url>/health` after deploy_
- **GitHub repository:** _Add public GitHub repository URL_
- **Demo video:** _Add unlisted YouTube / Drive link_

## 8. Declaration
This project is my own individual work built for Cloud Hackathon 2026 (Problem 3: CampusDrive), and I can explain every file and make live changes during the viva.
- **AI tools used:** Antigravity (code scaffolding, TypeScript router/helpers, SQL schema, and documentation drafting).
