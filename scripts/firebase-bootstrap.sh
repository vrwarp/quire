#!/usr/bin/env bash
#
# One-time Google Cloud setup so GitHub Actions can deploy Quire to Firebase.
#
# Usage:
#   scripts/firebase-bootstrap.sh <firebase-project-id> <github-owner/repo>
#
# Run it in Google Cloud Shell (gcloud and firebase are preinstalled and signed in), or locally
# after `gcloud auth login` and `firebase login`. It is safe to run more than once.
#
# What it does:
#   1. Enables the Google Cloud APIs the deploy and the Drive backup need.
#   2. Adds Firebase to the project if it is not a Firebase project yet.
#   3. Creates a deploy service account with the roles `firebase deploy` needs.
#   4. Sets up keyless sign-in from GitHub Actions (Workload Identity Federation), limited to
#      the main branch of the given repository. No long-lived key is created.
#   5. Stores the resulting values as GitHub repository variables when the `gh` CLI is signed
#      in, or prints them for you to paste.
#
# What it cannot do (see docs/FIREBASE.md): put the project on the Blaze plan, and create the
# OAuth consent screen and client, which Google only offers in the console.

set -euo pipefail

PROJECT_ID="${1:-}"
GITHUB_REPO="${2:-}"

if [[ -z "$PROJECT_ID" || -z "$GITHUB_REPO" || "$GITHUB_REPO" != */* ]]; then
  echo "Usage: $0 <firebase-project-id> <github-owner/repo>" >&2
  exit 64
fi

for tool in gcloud firebase; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "error: '$tool' is not installed. Google Cloud Shell has both." >&2
    exit 69
  fi
done

SA_NAME="quire-github-deploy"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
POOL_ID="github-actions"
PROVIDER_ID="github-oidc"

say() { printf '\n==> %s\n' "$*"; }

say "Checking project ${PROJECT_ID}"
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
echo "Project number: ${PROJECT_NUMBER}"

billing="$(gcloud billing projects describe "$PROJECT_ID" --format='value(billingEnabled)' 2>/dev/null || echo unknown)"
if [[ "$billing" == "False" ]]; then
  echo "error: billing is not enabled on ${PROJECT_ID}." >&2
  echo "Cloud Functions needs the pay-as-you-go Blaze plan. Upgrade at:" >&2
  echo "  https://console.firebase.google.com/project/${PROJECT_ID}/usage/details" >&2
  exit 1
elif [[ "$billing" != "True" ]]; then
  echo "warning: could not confirm billing; continuing. Cloud Functions needs the Blaze plan."
fi

say "Enabling APIs (this can take a minute)"
gcloud services enable --project "$PROJECT_ID" \
  cloudresourcemanager.googleapis.com \
  serviceusage.googleapis.com \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com \
  firebase.googleapis.com \
  firebasehosting.googleapis.com \
  cloudfunctions.googleapis.com \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  eventarc.googleapis.com \
  pubsub.googleapis.com \
  storage.googleapis.com \
  drive.googleapis.com

say "Making sure ${PROJECT_ID} is a Firebase project"
firebase_projects="$(firebase projects:list --json 2>/dev/null || true)"
if grep -q "\"projectId\": *\"${PROJECT_ID}\"" <<<"$firebase_projects"; then
  echo "Already a Firebase project."
else
  firebase projects:addfirebase "$PROJECT_ID"
fi

say "Creating deploy service account ${SA_EMAIL}"
if ! gcloud iam service-accounts describe "$SA_EMAIL" --project "$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$SA_NAME" --project "$PROJECT_ID" \
    --display-name "Quire GitHub Actions deploy"
  # A new service account takes a few seconds to become visible to IAM.
  for _ in 1 2 3 4 5 6; do
    gcloud iam service-accounts describe "$SA_EMAIL" --project "$PROJECT_ID" >/dev/null 2>&1 && break
    sleep 5
  done
fi

# Hosting releases, 2nd gen function deploys (Cloud Functions + Cloud Run + Artifact Registry),
# acting as the function's runtime account, and managing the OAuth client secret.
DEPLOY_ROLES=(
  roles/firebase.viewer
  roles/firebasehosting.admin
  roles/cloudfunctions.admin
  roles/run.admin
  roles/iam.serviceAccountUser
  roles/artifactregistry.admin
  roles/cloudbuild.builds.editor
  roles/secretmanager.admin
  roles/serviceusage.serviceUsageAdmin
)
for role in "${DEPLOY_ROLES[@]}"; do
  echo "Granting ${role}"
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member "serviceAccount:${SA_EMAIL}" --role "$role" --condition=None --quiet >/dev/null
done

# 2nd gen functions build and run as the Compute Engine default service account. On projects
# where it does not get broad access automatically, builds fail without the builder role.
COMPUTE_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
if gcloud iam service-accounts describe "$COMPUTE_SA" --project "$PROJECT_ID" >/dev/null 2>&1; then
  for role in roles/cloudbuild.builds.builder roles/logging.logWriter; do
    echo "Granting ${role} to the function runtime account"
    gcloud projects add-iam-policy-binding "$PROJECT_ID" \
      --member "serviceAccount:${COMPUTE_SA}" --role "$role" --condition=None --quiet >/dev/null
  done
else
  echo "note: ${COMPUTE_SA} does not exist yet; Google creates it on first use."
  echo "      If the first deploy fails with a build permission error, run this script again."
fi

say "Setting up keyless sign-in for GitHub Actions (${GITHUB_REPO}, main branch only)"
if ! gcloud iam workload-identity-pools describe "$POOL_ID" \
  --project "$PROJECT_ID" --location global >/dev/null 2>&1; then
  gcloud iam workload-identity-pools create "$POOL_ID" \
    --project "$PROJECT_ID" --location global --display-name "GitHub Actions"
fi
if ! gcloud iam workload-identity-pools providers describe "$PROVIDER_ID" \
  --project "$PROJECT_ID" --location global --workload-identity-pool "$POOL_ID" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools providers create-oidc "$PROVIDER_ID" \
    --project "$PROJECT_ID" --location global --workload-identity-pool "$POOL_ID" \
    --display-name "GitHub OIDC" \
    --issuer-uri "https://token.actions.githubusercontent.com" \
    --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
    --attribute-condition "assertion.repository == '${GITHUB_REPO}' && assertion.ref == 'refs/heads/main'"
fi
gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" --project "$PROJECT_ID" \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/attribute.repository/${GITHUB_REPO}" \
  --quiet >/dev/null

WIF_PROVIDER="projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/providers/${PROVIDER_ID}"

say "GitHub repository variables"
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  gh variable set FIREBASE_PROJECT_ID --repo "$GITHUB_REPO" --body "$PROJECT_ID"
  gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --repo "$GITHUB_REPO" --body "$WIF_PROVIDER"
  gh variable set GCP_DEPLOY_SERVICE_ACCOUNT --repo "$GITHUB_REPO" --body "$SA_EMAIL"
  echo "Set FIREBASE_PROJECT_ID, GCP_WORKLOAD_IDENTITY_PROVIDER and GCP_DEPLOY_SERVICE_ACCOUNT on ${GITHUB_REPO}."
else
  cat <<EOF
The gh CLI is not signed in here, so add these yourself under
https://github.com/${GITHUB_REPO}/settings/variables/actions

  FIREBASE_PROJECT_ID             ${PROJECT_ID}
  GCP_WORKLOAD_IDENTITY_PROVIDER  ${WIF_PROVIDER}
  GCP_DEPLOY_SERVICE_ACCOUNT      ${SA_EMAIL}
EOF
fi

cat <<EOF

==> Still to do by hand (details in docs/FIREBASE.md)

1. Create the OAuth consent screen and a "Web application" OAuth client:
     https://console.cloud.google.com/auth/clients?project=${PROJECT_ID}
   Authorized redirect URIs:
     https://${PROJECT_ID}.web.app/api/auth/callback
     https://${PROJECT_ID}.firebaseapp.com/api/auth/callback
   Add the scope  https://www.googleapis.com/auth/drive.file  and publish the app
   ("In production"); in "Testing" mode Google expires Drive access after 7 days.

2. Give GitHub the client:
     variable  GOOGLE_OAUTH_CLIENT_ID      = the client ID
     secret    GOOGLE_OAUTH_CLIENT_SECRET  = the client secret

3. Merge to main (or run the "Deploy to Firebase" workflow). The site will be at
     https://${PROJECT_ID}.web.app
EOF
