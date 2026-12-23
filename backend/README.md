# FundPath backend

Node.js API for the FundPath frontend, backed by Firebase Cloud Firestore.
The API is served under `/api`.

## Requirements and startup

- Node.js 22.13 or newer.
- A Firebase project with Cloud Firestore enabled.
- Firebase Admin service-account credentials available as a local JSON file.

Install dependencies and configure the service-account path:

```powershell
npm.cmd install
$env:FIREBASE_PROJECT_ID = "scholarsetu-idt"
$env:FIREBASE_SERVICE_ACCOUNT_PATH = "C:\secure\path\service-account.json"
```

For local development, the backend also checks for `service-account.json` in
its root directory if `FIREBASE_SERVICE_ACCOUNT_PATH` is unset. That filename
is git-ignored; never commit the file or place its contents in source code.
The service identity needs the minimum Firestore access required by this
service. For Render, keep the credential in a Secret File and set
`GOOGLE_APPLICATION_CREDENTIALS` to its path. `FIREBASE_PROJECT_ID` may be
omitted; it defaults to the project ID in the service-account file.

## Render Web Service

This directory is the backend deployment root in the `scholarsetu-idt`
repository. In Render, create a **Web Service** (not a Blueprint) from that
repository with root directory `backend`, Node runtime, build command `npm ci`,
start command `npm start`, Free instance type (`$0/month`, 512 MB RAM), and
health check path `/api/health`.

Set `NODE_ENV=production`, `FIREBASE_PROJECT_ID`, and
`GOOGLE_APPLICATION_CREDENTIALS=/etc/secrets/service-account.json` in the
service environment. Upload the Firebase service-account JSON as a Render
Secret File named `service-account.json`; do not commit it. Set
`FRONTEND_ORIGINS` to the exact deployed frontend origin (for GitHub Pages,
`https://ysmathapathi.github.io`). The GitHub Pages workflow is configured for
the current Render API URL; if that URL changes, set the repository Actions
variable `REACT_APP_API_BASE_URL` to the new HTTPS API URL ending in `/api`.
Free Render services sleep when idle, which can make the first request slow.

Start the API:

```powershell
npm.cmd start
```

The API listens on `http://localhost:5000`; `GET /api/health` is a liveness
check. Set `PORT`, `FIREBASE_PROJECT_ID` (or `GOOGLE_CLOUD_PROJECT`),
`FRONTEND_ORIGINS`, and `NODE_ENV` through the process environment as needed.
`FRONTEND_ORIGINS` is a comma-separated exact origin allowlist and defaults to
`http://localhost:3000`. Add the deployed frontend origin explicitly; wildcard
origins are not allowed with credentialed CORS.

## Administrator bootstrap

Public registration always creates a student account. To create an admin,
provide credentials and run:

```powershell
$env:ADMIN_EMAIL = "admin@example.com"
$env:ADMIN_PASSWORD = "a-strong-password-with-a-number-2026"
npm.cmd run create-admin
Remove-Item Env:ADMIN_EMAIL
Remove-Item Env:ADMIN_PASSWORD
```

If that email already belongs to an account, the command promotes it without
changing its password. Do not use shared/default credentials. Admin-only
actions are checked by the API, not by the frontend.

## Firestore data

The service uses these top-level collections: `users`, `profiles`, `sessions`,
`scholarships`, `saved_scholarships`, `applications`, `notifications`,
`sources`, `discoveries`, `audit_log`, and `contact_messages`. No sample
scholarships are inserted. Records published by an administrator must include
a valid HTTP(S) source URL and verified source status. The Firestore security
boundary is the Admin SDK service identity and the API's server-side
authentication/authorization; never expose Admin credentials in the browser.

## Import official scholarship leads

With the API's Firebase credentials configured in the current PowerShell
session, run:

```powershell
npm.cmd run import:official-scholarships
```

The source-specific importer reads India's National Scholarship Portal,
Global Affairs Canada's EduCanada JSON feed, the UK Chevening country-page
sitemap, and the European Commission's Erasmus Mundus catalogue. It checks
each origin's `robots.txt`, uses HTTPS, stays on each source's domain while
crawling, and applies a delay between requests. New entries are written to
Firestore's `discoveries` collection with `pending_review` state and source
links; it does not publish records or claim missing age/eligibility details.
Imports are idempotent. Verify each official program page and its current
eligibility before approving a discovery to a scholarship draft.

These catalogs contain far fewer than 5,000 entries. Chevening's
country-specific pages can describe the same award with different eligibility,
so discovery counts must not be interpreted as counts of distinct awards.
Reaching a larger verified catalog requires additional official university,
government, and foundation sources plus continued review.

## API

Successful collections return `{ "items": [...] }`; authentication returns
`{ "token": "...", "user": {...} }`. Errors return `{ "message": "..." }`.
Authentication accepts the returned bearer token and sets an HttpOnly session
cookie. Tokens expire after seven days; logout revokes the active token.

- `GET /api/health`
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/google`,
  `GET /api/auth/me`,
  `POST /api/auth/logout`
- `POST /api/auth/forgot-password` (returns a privacy-preserving acknowledgement
  until an email-delivery integration is configured)
- `GET /api/scholarships`, `GET /api/scholarships/:id`
- `GET|PUT /api/users/profile`, `GET /api/dashboard`
- `GET /api/eligibility/results`, `POST /api/eligibility/check`
- `GET|POST /api/saved`, `DELETE /api/saved/:id`
- `GET|POST /api/applications`, `PUT /api/applications/:id`
- `GET /api/notifications`, `PUT /api/notifications/read-all`,
  `PUT /api/notifications/:id/read`
- `POST /api/contact`
- Admin-only: `GET /api/admin/overview`,
  `GET|POST /api/admin/scholarships`,
  `GET|PUT /api/admin/scholarships/:id`,
  `GET /api/admin/discovered`,
  `POST /api/admin/discovered/:id/(approve|reject|duplicate)`,
  `GET /api/admin/sources`, `PUT /api/admin/sources/:id`,
  `GET /api/admin/audit`

Eligibility comparisons are indicative only, not provider decisions.
Password-reset delivery still requires an email provider integration; the API
returns a privacy-preserving response until that provider is configured.
Contact email delivery, scholarship ingestion, backups, data-retention
policy, HTTPS, and production operational controls still need deployment
configuration and review.

## Tests

```powershell
npm.cmd test
```

With the API running and Firebase credentials configured in the current
PowerShell session, run the live endpoint suite:

```powershell
npm.cmd run test:endpoints
```

It exercises every API route, redacts passwords and access tokens, and removes
the temporary Firestore test records afterward. The request/status/response log
is written to `test-results/api-endpoints.log`; an Excel workbook with summary,
endpoint results, and cleanup sheets is written to
`test-results/api-endpoints.xlsx`. The Google endpoint checks missing and
invalid tokens; a real browser sign-in additionally requires Google to be
enabled in Firebase Authentication and its Hosting domain to be authorized.
