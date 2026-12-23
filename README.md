# FundPath frontend

Responsive React frontend for discovering scholarships and financial-assistance schemes. This project uses Create React App and React Router.

## Requirements

- Node.js 18 or newer
- npm
- A FundPath API service. By default the frontend expects `http://localhost:5000/api`.

## Run locally

```sh
npm install
npm start
```

Set `REACT_APP_API_BASE_URL` before starting the development server to use a different API base URL, for example `http://localhost:5000/api`.

## Build

```sh
npm run build
```

## Firebase Hosting and Google sign-in

The Firebase Hosting target is `fundpath-app` and serves the production build
at `https://fundpath-app.web.app`. Configure these values in
`.env.production.local` before building; do not commit that file:

```text
PUBLIC_URL=/
REACT_APP_API_BASE_URL=https://scholarsetu-api-lf7c.onrender.com/api
REACT_APP_FIREBASE_API_KEY=<Firebase web app API key>
REACT_APP_FIREBASE_AUTH_DOMAIN=<Firebase auth domain>
REACT_APP_FIREBASE_PROJECT_ID=scholarsetu-idt
REACT_APP_FIREBASE_APP_ID=<Firebase web app ID>
```

In Firebase Console, enable **Authentication → Sign-in method → Google** and
add `fundpath-app.web.app` to Authentication authorized domains. Then build
and deploy from this directory:

```powershell
npm.cmd run build
firebase.cmd deploy --only hosting --project scholarsetu-idt
```

Google sign-in uses Firebase's browser popup and exchanges its ID token with
the backend. The backend must be deployed with Firebase Admin credentials and
must allow the Hosting origin in CORS. Existing email/password accounts remain
available.

## Deploy the backend to Render

The backend is included in this repository under `backend/` so Render can
build it from the same GitHub repository as the frontend. Create a **Web
Service** in Render (not a Blueprint) connected to this repository, then set:

- Root Directory: `backend`
- Runtime: Node
- Build Command: `npm ci`
- Start Command: `npm start`
- Instance Type: **Free** (`$0/month`, 512 MB RAM)
- Health Check Path: `/api/health`

In the service's **Environment** settings, add `NODE_ENV=production`,
`FIREBASE_PROJECT_ID=<your Firebase project ID>`,
`GOOGLE_APPLICATION_CREDENTIALS=/etc/secrets/service-account.json`, and
`FRONTEND_ORIGINS=https://ysmathapathi.github.io`. Upload the Firebase service
account JSON as a Render **Secret File** named `service-account.json`; never
commit that file to Git. Grant that service account only the Firestore access
the API needs.

The GitHub Pages workflow is configured to use the deployed API URL. If you
change the Render service URL, set the GitHub repository Actions variable
`REACT_APP_API_BASE_URL` to the new HTTPS URL ending in `/api`. Render's free
web services sleep while idle, so the first request after a quiet period may
take longer.

## GitHub Pages demo

The GitHub Actions workflow deploys the site to
`https://ysmathapathi.github.io/scholarsetu-idt/` when changes are pushed to
`main`. In the repository settings, set **Pages → Build and deployment → Source**
to **GitHub Actions**. The first deployment can also be started from the
workflow's **Run workflow** button.

The frontend uses hash-based routes so direct navigation works on GitHub Pages.
The deployment uses the `REACT_APP_API_BASE_URL` Actions variable described
above. If the API is unavailable, data, authentication, and account-only
features will not work.

## API integration

Requests are centralized in `src/services/api.js`. The UI expects a backend to provide the endpoints described in the FundPath frontend specification, including `/auth/me`, `/auth/login`, `/auth/register`, `/auth/logout`, `/auth/forgot-password`, `/scholarships`, `/users/profile`, `/eligibility/results`, `/saved`, `/applications`, `/notifications`, `/contact`, and the `/admin/*` endpoints. Exact response shapes should be agreed with the backend; list responses may be arrays or objects containing `items` or `results`.

No sample scholarship records are bundled. When the API is unavailable, the UI shows an explicit loading, empty, or error state rather than invented opportunities. Authentication and administrator authorization must be enforced by the backend; client-side route checks are only for user experience.

## Known limitations

- Firebase credentials are kept out of this repository. Login and registration require the configured backend API.
- Password-reset delivery requires an external email provider; the backend returns a privacy-preserving acknowledgement until it is configured.
- Profile, eligibility, application tracker, notifications, contact, and admin actions require their suggested API endpoints.
- The privacy page is explicitly a draft for product-owner and legal review.
- Some advanced record fields and admin source/discovery actions require matching backend contracts before they can be fully enabled.
