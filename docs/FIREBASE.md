# Quire on Firebase: hosting and Google Drive backup

Quire stays a local-first app: notes live in the browser's private on-device storage (OPFS) and
work offline. Hosting it on Firebase adds one thing a static page cannot do by itself: stay
connected to Google Drive, so the library is backed up automatically to the user's own Drive.

- [How it fits together](#how-it-fits-together)
- [One-time setup](#one-time-setup)
- [Deploying](#deploying)
- [Moving from GitHub Pages](#moving-from-github-pages)
- [How backup and restore behave](#how-backup-and-restore-behave)
- [Security notes](#security-notes)
- [Local development](#local-development)
- [Troubleshooting](#troubleshooting)

## How it fits together

```
 iPad / browser                         Firebase                          Google
┌──────────────────────┐   static    ┌──────────────────┐
│ Quire PWA            │◀────────────│ Hosting (dist/)  │
│  notes in OPFS       │             │                  │
│                      │  /api/*     │  rewrite ──▶ Cloud Function `api`  │
│  token (in memory) ◀─┼─────────────┼──────────────────┼──── refresh ───▶ OAuth
│                      │             └──────────────────┘
│  uploads / downloads ┼──────────────────────────────────────────────────▶ Drive API
└──────────────────────┘                (note data never touches Firebase)
```

| Piece | Where | What it does |
| --- | --- | --- |
| App | Firebase Hosting, `dist/` | The same Vite build, with `VITE_DRIVE_BACKUP=1` |
| Token broker | Cloud Function `api` (2nd gen, `functions/`) | Runs Google's OAuth code flow and trades the refresh token for short-lived Drive access tokens |
| Session | `__session` cookie | The refresh token, encrypted; `HttpOnly`, `Secure`, `SameSite=Lax`, scoped to `/api` |
| Backups | The user's Google Drive | A `Quire Backup` folder, written straight from the browser |

Why a function at all: Google only issues refresh tokens to web clients that present a client
secret, and a static page cannot keep one. Without the broker the user would have to reconnect
Drive roughly every hour.

There is no database. The refresh token is sealed (AES-256-GCM, key derived from the client
secret) into the session cookie, so the only state Firebase holds is the client secret in Secret
Manager.

## One-time setup

You need a Google account, and `owner` access to this GitHub repository.

### 1. Create the project and put it on the Blaze plan

1. Create a project at <https://console.firebase.google.com> and note its **project ID**.
2. Upgrade it to the pay-as-you-go **Blaze** plan (Project settings → Usage and billing). Cloud
   Functions requires it. Quire's usage should stay within the free allowance, but set a budget
   alert while you are there.

### 2. Run the bootstrap script

Open [Google Cloud Shell](https://shell.cloud.google.com) (it has `gcloud` and `firebase` signed
in), clone this repository, and run:

```bash
scripts/firebase-bootstrap.sh <project-id> <github-owner>/<repo>
```

It enables the required APIs (including the Drive API), creates a deploy service account, and
sets up keyless sign-in for GitHub Actions limited to this repository's `main` branch. No
service-account key is created. It is safe to run again.

At the end it either stores three repository variables for you (when the `gh` CLI is signed in)
or prints them to paste into **Settings → Secrets and variables → Actions → Variables**:

| Variable | Value |
| --- | --- |
| `FIREBASE_PROJECT_ID` | the project ID |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/<number>/locations/global/workloadIdentityPools/github-actions/providers/github-oidc` |
| `GCP_DEPLOY_SERVICE_ACCOUNT` | `quire-github-deploy@<project-id>.iam.gserviceaccount.com` |

### 3. Create the OAuth client (console only)

Google does not offer an API for this step. In
[Google Auth Platform](https://console.cloud.google.com/auth/overview) for the project:

1. **Branding / Audience**: user type **External**. Fill in the app name and your email.
2. **Data access**: add the scope `https://www.googleapis.com/auth/drive.file`. It only lets
   Quire see files Quire created, and it is a non-sensitive scope, so Google does not require a
   security review for it.
3. **Audience → Publish app** so the status is **In production**. While an app is in *Testing*,
   Google expires its Drive access after 7 days and only listed test users can connect.
4. **Clients → Create client → Web application**, with these **Authorized redirect URIs**:

   ```
   https://<project-id>.web.app/api/auth/callback
   https://<project-id>.firebaseapp.com/api/auth/callback
   ```

5. Copy the client ID and client secret into the repository:

   | Kind | Name | Value |
   | --- | --- | --- |
   | Variable | `GOOGLE_OAUTH_CLIENT_ID` | the client ID |
   | Secret | `GOOGLE_OAUTH_CLIENT_SECRET` | the client secret |

### 4. Deploy

Merge to `main`, or run **Actions → Deploy to Firebase → Run workflow**. The site appears at
`https://<project-id>.web.app`.

Optional variables:

| Variable | Purpose |
| --- | --- |
| `QUIRE_APP_ORIGINS` | Extra origins the app is served from, comma-separated, e.g. `https://notes.example.com`. Needed for a custom domain, together with a matching redirect URI on the OAuth client. |
| `QUIRE_FIREBASE_URL` | Set to the new site's URL to show a "Quire has a new home" notice on the GitHub Pages build. |

## Deploying

`.github/workflows/deploy-firebase.yml` runs on every push to `main` (and on demand). It is
skipped entirely until `FIREBASE_PROJECT_ID` exists, so merging it before the project is ready
does nothing.

1. Lint, unit tests, and the function's typecheck, build and tests.
2. Build the bundle with `VITE_BASE_PATH=/` and `VITE_DRIVE_BACKUP=1`.
3. Run `tests/e2e_drive.py`: the real bundle and function on the Firebase emulators, with
   Google replaced by stand-ins. A failure stops the deploy.
4. Sign in to Google Cloud without a stored key (Workload Identity Federation).
5. Write `functions/.env` from the repository variables and copy the client secret into Secret
   Manager, adding a new version only when the value changed.
6. Create the default Hosting site if the project has none.
7. `firebase deploy --only hosting,functions`.
8. Smoke-test the live site: `/api/health`, the Drive-enabled CSP, and `/api/drive/status`.

To use a service-account key instead of keyless sign-in, leave
`GCP_WORKLOAD_IDENTITY_PROVIDER` unset and store the key JSON as the secret
`FIREBASE_SERVICE_ACCOUNT`.

The GitHub Pages workflow still runs and keeps deploying the fully local build (no Drive, no
server calls).

## Moving from GitHub Pages

Browser storage is tied to a site's address, so notes saved at `…github.io/quire/` do **not**
appear at `…web.app`. On each device:

1. Open the old site → Settings → **Export Full-Library .quire Backup**.
2. Open the new site → Settings → **Restore / Merge .quire Backup**.
3. Connect Google Drive there, and add the new site to the Home Screen.

Keep GitHub Pages running until every device has moved. Setting `QUIRE_FIREBASE_URL` makes the
old site show a banner with these steps.

## How backup and restore behave

In the user's Drive:

```
Quire Backup/
  library.json                   folder tree
  Notes/<Title> [<note id>].quire   ink, text and page layout (a normal .quire archive, no attachments)
  Attachments/<blob key>.<ext>   PDFs, images and audio, each uploaded once
```

- **Incremental.** One Drive listing per run shows what is already there. A pen stroke
  re-uploads that note's small archive; its PDF and audio are not sent again.
- **Automatic.** About 15 seconds after the last edit, when the page is hidden, and when the
  device comes back online. Failures retry with backoff. It can be switched off in Settings;
  **Back Up Now** always works.
- **Never overwrites newer work.** If another device uploaded a newer version of a note, this
  device leaves it and reports "N notes are newer in Drive".
- **Restore merges.** **Restore from Drive** downloads what this device lacks or what changed
  elsewhere, using the same conflict-safe merge as `.quire` import: divergent edits become a
  conflict copy instead of being lost.
- **Deletions.** Missing locally never means "delete from Drive". A note is removed from Drive
  only after you permanently delete it on a connected device, or its 30-day trash window has
  passed. Removal means the Drive trash, which Google keeps for 30 days.
- **Recording.** Audio being recorded is skipped until the recording is saved.

Known limits:

- It is backup with manual restore, not live multi-device sync.
- Settings and tool presets are not backed up to Drive (they are in the `.quire` full backup).
- Disconnecting forgets the session on that device only. To revoke Quire's access entirely, use
  <https://myaccount.google.com/connections>.
- Connecting Drive needs to be online; everything else keeps working offline.

## Security notes

- **Scope:** `drive.file` only. Quire cannot read anything else in the user's Drive.
- **What Firebase sees:** the OAuth handshake and token refreshes. Notes, PDFs and audio go
  from the browser directly to `www.googleapis.com`.
- **Cookie:** `__session` (the only cookie Firebase Hosting forwards to functions) holds the
  refresh token as ciphertext. It is `HttpOnly`, so page scripts cannot read it.
- **Login CSRF:** the OAuth `state` and PKCE verifier are bound to the browser through the same
  sealed cookie, so a forged callback cannot attach someone else's Drive to a victim's device.
- **CSRF:** `POST /api/*` requires a custom header and a same-origin `Origin`; the function
  sends no CORS headers.
- **Open redirects:** the function only redirects to allow-listed origins
  (`<project>.web.app`, `<project>.firebaseapp.com`, and `QUIRE_APP_ORIGINS`) and same-origin
  paths.
- **CSP:** the Firebase build adds exactly one host, `https://www.googleapis.com`, to
  `connect-src`. Other builds keep `connect-src 'self' blob: data:`.
- **Rotating the client secret** invalidates every session cookie; each device reconnects once.

## Local development

```bash
npm ci && npm --prefix functions ci

# Unit tests
npm test
npm --prefix functions test

# The whole stack on the emulators, Google replaced by stand-ins
VITE_DRIVE_BACKUP=1 npm run build
npm --prefix functions run build
python3 tests/e2e_drive.py          # needs: pip install playwright && playwright install chromium
```

To click around by hand against real Google, add `http://127.0.0.1:5000/api/auth/callback` to
the OAuth client's redirect URIs, then:

```bash
printf 'GOOGLE_OAUTH_CLIENT_ID=<client id>\n' > functions/.env.local
printf 'GOOGLE_OAUTH_CLIENT_SECRET=<client secret>\n' > functions/.secret.local
VITE_DRIVE_BACKUP=1 npm run build && npm --prefix functions run build
npx firebase-tools@16.0.1 emulators:start --only hosting,functions --project <project-id>
```

Both files are git-ignored. `npm run dev` (plain Vite) has no `/api`, so the Drive panel only
appears in builds made with `VITE_DRIVE_BACKUP=1` and served behind Hosting or its emulator.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Google shows `redirect_uri_mismatch` | The address you opened is not among the client's redirect URIs. Add `<origin>/api/auth/callback` exactly. |
| "Could not connect Google Drive (no_refresh_token)" | Google returned no refresh token. Remove Quire at <https://myaccount.google.com/connections> and connect again. |
| "…(state_missing)" or "(expired)" | The consent screen took over 10 minutes, or cookies are blocked for the site. Try again. |
| Backups stop after a week | The OAuth app is still in *Testing*. Publish it (step 3.3). |
| Connect returns `origin_not_allowed` | The site is on a custom domain. Set `QUIRE_APP_ORIGINS` and redeploy. |
| Deploy fails with a permission error naming a role | Grant that role to the deploy service account, or re-run the bootstrap script. |
| Deploy fails: "no Hosting site" | The deploy account lacks `roles/firebasehosting.admin`, so it could not create the site. |
| Smoke test: `"configured":false` | `GOOGLE_OAUTH_CLIENT_ID` or the secret is empty. Check the repository variable and secret. |
