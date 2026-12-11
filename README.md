# ScholarSetu frontend

Responsive React frontend for discovering scholarships and financial-assistance schemes. This project uses Create React App and React Router.

## Requirements

- Node.js 18 or newer
- npm
- A ScholarSetu API service. By default the frontend expects `http://localhost:5000/api`.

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

After the service deploys, set the GitHub repository Actions variable
`REACT_APP_API_BASE_URL` to `https://<your-render-service>.onrender.com/api`
and redeploy the GitHub Pages workflow. The API URL must include `/api`.
Render's free web services sleep while idle, so the first request after a quiet
period may take longer.

## GitHub Pages demo

The GitHub Actions workflow deploys the site to
`https://ysmathapathi.github.io/scholarsetu-idt/` when changes are pushed to
`main`. In the repository settings, set **Pages → Build and deployment → Source**
to **GitHub Actions**. The first deployment can also be started from the
workflow's **Run workflow** button.

The frontend uses hash-based routes so direct navigation works on GitHub Pages.
The deployment uses the `REACT_APP_API_BASE_URL` Actions variable described
above. Without an API, the public interface can be demonstrated, but data,
authentication, and account-only features will not work.

## API integration

Requests are centralized in `src/services/api.js`. The UI expects a backend to provide the endpoints described in the ScholarSetu frontend specification, including `/auth/me`, `/auth/login`, `/auth/register`, `/auth/logout`, `/auth/forgot-password`, `/scholarships`, `/users/profile`, `/eligibility/results`, `/saved`, `/applications`, `/notifications`, `/contact`, and the `/admin/*` endpoints. Exact response shapes should be agreed with the backend; list responses may be arrays or objects containing `items` or `results`.

No sample scholarship records are bundled. When the API is unavailable, the UI shows an explicit loading, empty, or error state rather than invented opportunities. Authentication and administrator authorization must be enforced by the backend; client-side route checks are only for user experience.

## Known limitations

- Firebase is not configured in this repository. Login, registration, and password reset require the corresponding backend API.
- Profile, eligibility, application tracker, notifications, contact, and admin actions require their suggested API endpoints.
- The privacy page is explicitly a draft for product-owner and legal review.
- Some advanced record fields and admin source/discovery actions require matching backend contracts before they can be fully enabled.
