# CampusDrive

## 1. Project overview

- **Project** — CampusDrive
- **Student** — Uday Jain
- **Roll number** — `2500320101255`
- **Problem** — 3 — CampusDrive
- **Summary** — Multi-tenant file vault with quotas, versioning, deduplication, and expiring share links.

## 2. System parameters

The application parameters are in [lib/config.ts](lib/config.ts). This implementation uses decimal MB.

| Parameter | Value |
| --- | --- |
| Tenant quota and maximum upload | 15,000,000 bytes (15 MB) |
| Share-link expiry | 10 minutes |
| Versions retained | 3 |
| Allowed types | PDF, PNG, JPG, DOCX |

Quota is counted over distinct stored objects within each tenant. Versions referencing an identical hash share storage.

## 3. Technical architecture

![CampusDrive architecture](docs/architecture.png)

| Layer | Hosting and service model | Purpose |
| --- | --- | --- |
| Frontend | Vercel static hosting, PaaS | Plain HTML, CSS and JavaScript served from the CDN |
| API | Vercel Node.js serverless functions, PaaS | Stateless authentication, authorization and file coordination |
| Authentication | Supabase Auth, managed BaaS | Email/password sessions and JWTs |
| Database | Supabase PostgreSQL, managed database | Tenant membership, RLS, quotas, versions and activity |
| Storage | Supabase Storage, managed object storage | Private file objects and signed uploads |

The browser sends file bytes directly to a signed Supabase Storage URL. The API verifies the user's tenant membership, validates the uploaded bytes and registers the file with a SHA-256 hash. The database serializes quota checks per tenant. Private downloads require tenant authorization, except for an unexpired share token. The service-role key stays on the server.

## 4. Proof of zero cost

The project uses Vercel hosting/functions and Supabase Auth, PostgreSQL and Storage. The prior project declaration records free plans with no card entered and no paid plan started. The Supabase dashboard showed the Free plan during the audit. Vercel billing and the no-card declaration require the student's own confirmation.

## 5. Scaling to 800 users

Vercel can scale stateless functions horizontally, and the CDN serves static assets. At 800 simultaneous users, database request throughput, connection capacity, storage egress and validation memory can become bottlenecks. Direct uploads reduce function ingress. Monitor provider limits and use pooling, bounded concurrency, caching and rate limits where needed. An 800-user load test has not been verified.

## 6. Setup and API documentation

Install Node.js 22 and run `npm install`. Copy `.env.example` to `.env.local` and configure the following names for a dedicated local or staging environment.

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY` — server only
- `SUPABASE_STORAGE_BUCKET` — `campusdrive-files`
- `VERCEL_GIT_COMMIT_SHA` — provided by Vercel in deployment

Use `vercel dev` for local development. Never commit environment values. For a fresh isolated Supabase project, apply [schema.sql](supabase/schema.sql) followed by the migrations in filename order. Existing installations require review of the applicable migrations. Production application of the decimal quota migration has not been verified and requires separate authorization and deadline review.

Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run build` for local checks. Tests use local mocks and an in-memory PostgreSQL instance.

### Signed upload flow

1. Send `POST /api/files` with a bearer access token and JSON such as `{"filename":"notes.pdf","mimeType":"application/pdf","size":5000000}`.
2. A successful HTTP 201 response contains `uploadId`, `signedUrl` and `mimeType`. The alias `POST /api/uploads/prepare` accepts the same JSON.
3. Send the binary with HTTP PUT directly to `signedUrl`, using the returned MIME type as Content-Type. Never send file bytes to the API route.
4. Send `POST /api/uploads/complete` with the bearer token and `{"uploadId":"<id>"}`. The server verifies size and format, hashes and registers the file. HTTP 201 returns `file` and `usage`.
5. On quota rejection HTTP 413 includes `details.used_bytes`, `requested_bytes`, `remaining_bytes` and `quota_bytes`. The dashboard displays the exact byte counts. Non-JSON upload preparation requests are rejected.

### API endpoints

All endpoints marked Bearer require a valid Supabase access token.

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| GET | `/health` | Public | Roll number, problem and commit |
| GET | `/api/auth/config` | Public | Public auth configuration and parameters |
| GET | `/api/me` | Bearer | Current user, workspace and usage |
| POST | `/api/auth/signup-tenant` | Bearer | Create workspace as owner |
| POST | `/api/auth/join-tenant` | Bearer | Join using invite code |
| GET | `/api/files` | Bearer | List workspace files |
| POST | `/api/files` | Bearer | Prepare signed upload from JSON metadata |
| POST | `/api/uploads/prepare` | Bearer | Compatible upload preparation alias |
| POST | `/api/uploads/complete` | Bearer | Validate and register uploaded object |
| GET | `/api/files/{id}` | Bearer | File metadata and versions |
| DELETE | `/api/files/{id}` | Bearer | Delete file and unreferenced storage |
| GET | `/api/files/{id}/download` | Bearer | Download, with optional `versionId` or `preview=1` |
| GET | `/api/files/{id}/versions` | Bearer | List retained versions |
| POST | `/api/files/{id}/versions/{versionId}/restore` | Bearer | Restore an older version |
| POST | `/api/files/{id}/share` | Bearer | Create a 10-minute share link |
| GET | `/s/{token}` | Public | Download while valid, HTTP 410 after expiry |
| GET | `/api/tenants/{id}/usage` | Bearer | Quota and usage history |
| GET | `/api/tenants/{id}/activity` | Bearer | Workspace activity |
| GET | `/api/tenants/{id}/members` | Bearer | Workspace members |
| POST | `/api/tenants/{id}/invite/rotate` | Owner | Rotate invite code |

## 7. Important links

- [Live frontend](https://campusdrive-one.vercel.app/)
- [Backend health](https://campusdrive-one.vercel.app/health)
- [Public GitHub repository](https://github.com/udayjain06/Campusdrive)
- [Open or download the 2:57 demo video (MP4)](https://raw.githubusercontent.com/udayjain06/Campusdrive/main/demo-video/CampusDrive-demo.mp4)
- [Demo video in the repository](demo-video/CampusDrive-demo.mp4) — a narrated local screen recording using simulated workspace data.

## 8. Declaration and AI tools

The project was previously declared as individual work. The student must confirm the final declaration and be able to explain the code during the viva.

AI tools declared during development include Antigravity for scaffolding, TypeScript, SQL and documentation. OpenAI Codex assisted with submission changes, tests, documentation, the architecture diagram, UI updates and the screen demo. The demo uses synthetic English narration.
