#!/usr/bin/env bash
# install/install.sh: installs or upgrades the optional paraclete-support-desk add-on inside an
# existing Paraclete GCP project without disturbing paraclete=managed resources or (default) collections.
set -euo pipefail

PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
REGION="us-central1"
CUSTOM_DOMAIN=""
REPO="Tachin-ai-Corporation/paraclete-support-desk"
REF="main"
SKIP_BUILD=0

usage() {
  cat <<'EOF'
Usage: install/install.sh --project <gcp-project> [--region us-central1] [--domain desk.example.com] [--repo owner/name] [--ref main]
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project) PROJECT="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --domain) CUSTOM_DOMAIN="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

[[ -n "$PROJECT" ]] || { echo "--project is required" >&2; exit 2; }
export CLOUDSDK_CORE_DISABLE_PROMPTS=1

PROJECT_NUMBER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
COMMIT="$(git -C "$ROOT_DIR" rev-parse HEAD 2>/dev/null || echo "main")"
if [[ "$REF" != "main" ]]; then
  COMMIT="$REF"
fi

SA_ID="support-desk"
SA_EMAIL="${SA_ID}@${PROJECT}.iam.gserviceaccount.com"
AGENT_SA="paraclete-agent@${PROJECT}.iam.gserviceaccount.com"
DWD_SA="paraclete-dwd@${PROJECT}.iam.gserviceaccount.com"
PUBSUB_SA="service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com"
IAP_SA="service-${PROJECT_NUMBER}@gcp-sa-iap.iam.gserviceaccount.com"

DB_NAME="support-desk"
BUCKET="${PROJECT}-support-desk"
AR_REPO="support-desk"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/${AR_REPO}/app:${COMMIT}"
TOPIC="support-desk-gmail-push"
SUB="support-desk-gmail-push-sub"
UI_SVC="support-desk"
WORKER_SVC="support-desk-worker"

echo "=== [1/7] Service account & IAM ==="
if ! gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$SA_ID" --project="$PROJECT" \
    --display-name="Paraclete Support Desk" \
    --description="Runtime service account for the optional Support Desk add-on" --quiet
fi

for role in roles/datastore.user roles/logging.logWriter roles/artifactregistry.writer roles/cloudbuild.builds.editor; do
  gcloud projects add-iam-policy-binding "$PROJECT" \
    --member="serviceAccount:${SA_EMAIL}" --role="$role" --condition=None --quiet >/dev/null
done
gcloud iam service-accounts add-iam-policy-binding "$DWD_SA" --project="$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" --role="roles/iam.serviceAccountTokenCreator" --quiet >/dev/null
gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" --project="$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" --role="roles/iam.serviceAccountTokenCreator" --quiet >/dev/null
gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" --project="$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" --role="roles/iam.serviceAccountUser" --quiet >/dev/null

echo "=== [2/7] Firestore ($DB_NAME) & GCS ($BUCKET) ==="
if ! gcloud firestore databases describe --database="$DB_NAME" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud firestore databases create --database="$DB_NAME" --location="$REGION" \
    --type=firestore-native --delete-protection --project="$PROJECT" --quiet
fi
if ! gcloud storage buckets describe "gs://${BUCKET}" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://${BUCKET}" --project="$PROJECT" --location="$REGION" \
    --uniform-bucket-level-access --public-access-prevention --quiet
fi
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET}" \
  --member="serviceAccount:${SA_EMAIL}" --role="roles/storage.objectAdmin" --quiet >/dev/null

echo "=== [3/7] Artifact Registry & Cloud Build ==="
if ! gcloud artifacts repositories describe "$AR_REPO" --location="$REGION" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud artifacts repositories create "$AR_REPO" --repository-format=docker --location="$REGION" \
    --description="Paraclete Support Desk container images" --project="$PROJECT" --quiet
fi
if [[ "$SKIP_BUILD" != "1" ]]; then
  gcloud builds submit "https://github.com/${REPO}" \
    --git-source-revision="${COMMIT}" \
    --config="$ROOT_DIR/cloudbuild.json" \
    --substitutions="_IMAGE=${REGION}-docker.pkg.dev/${PROJECT}/${AR_REPO}/app,_COMMIT=${COMMIT}" \
    --service-account="projects/${PROJECT}/serviceAccounts/${SA_EMAIL}" \
    --region="$REGION" --project="$PROJECT" --quiet
fi

echo "=== [4/7] Discover host Paraclete Workspace domain & agent metadata ==="
TOKEN="$(gcloud auth print-access-token)"
WS_DOC="$(curl -sSf -H "Authorization: Bearer ${TOKEN}" "https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/config/workspace_account" || true)"
WS_EMAIL="$(node -e "const d = JSON.parse(process.argv[1]||'{}'); console.log(d?.fields?.account?.stringValue || '');" "$WS_DOC" 2>/dev/null || true)"
WS_DOMAIN="${WS_EMAIL#*@}"

PARACLETE_SVC_JSON="$(gcloud run services describe paraclete --region="$REGION" --project="$PROJECT" --format=json 2>/dev/null || true)"
readarray -t HOST_META < <(node -e "
  const svc = JSON.parse(process.argv[1] || '{}');
  const env = svc?.spec?.template?.spec?.containers?.[0]?.env || [];
  const get = (k) => (env.find((e) => e.name === k)?.value || '');
  console.log(get('PARACLETE_AGENT_NAME'));
  console.log(svc?.status?.url || '');
  console.log(get('PARACLETE_BUCKET') || (process.argv[2] ? process.argv[2] + '-paraclete' : ''));
" "$PARACLETE_SVC_JSON" "$PROJECT" 2>/dev/null || true)
PARACLETE_AGENT_NAME="${HOST_META[0]:-}"
PARACLETE_DASHBOARD_URL="${HOST_META[1]:-}"
PARACLETE_BUCKET="${HOST_META[2]:-${PROJECT}-paraclete}"

if gcloud storage buckets describe "gs://${PARACLETE_BUCKET}" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud storage buckets add-iam-policy-binding "gs://${PARACLETE_BUCKET}" \
    --member="serviceAccount:${SA_EMAIL}" --role="roles/storage.objectViewer" --quiet >/dev/null || true
fi

ENV_VARS="SUPPORT_DESK_PROJECT=${PROJECT},SUPPORT_DESK_PROJECT_NUMBER=${PROJECT_NUMBER},SUPPORT_DESK_REGION=${REGION},SUPPORT_DESK_DB=${DB_NAME},SUPPORT_DESK_BUCKET=${BUCKET},SUPPORT_DESK_DWD_SA=${DWD_SA},SUPPORT_DESK_SA=${SA_EMAIL},PARACLETE_AGENT_SA=${AGENT_SA},SUPPORT_DESK_PUBSUB_TOPIC=projects/${PROJECT}/topics/${TOPIC},SUPPORT_DESK_SERVICE=${UI_SVC},PARACLETE_BUCKET=${PARACLETE_BUCKET}"
if [[ -n "$PARACLETE_AGENT_NAME" ]]; then
  ENV_VARS="${ENV_VARS},PARACLETE_AGENT_NAME=${PARACLETE_AGENT_NAME}"
fi
if [[ -n "$PARACLETE_DASHBOARD_URL" ]]; then
  ENV_VARS="${ENV_VARS},PARACLETE_DASHBOARD_URL=${PARACLETE_DASHBOARD_URL}"
fi

echo "=== [5/7] Deploy Cloud Run worker ($WORKER_SVC) & IAP web UI ($UI_SVC) ==="
gcloud run deploy "$WORKER_SVC" --image="$IMAGE" --region="$REGION" --project="$PROJECT" \
  --service-account="$SA_EMAIL" --no-allow-unauthenticated --ingress=all \
  --cpu=1 --memory=1Gi --max-instances=3 --set-env-vars="$ENV_VARS" --quiet

WORKER_URL="$(gcloud run services describe "$WORKER_SVC" --region="$REGION" --project="$PROJECT" --format='value(status.url)')"

gcloud beta services identity create --service=iap.googleapis.com --project="$PROJECT" --quiet >/dev/null 2>&1 || true
gcloud run deploy "$UI_SVC" --image="$IMAGE" --region="$REGION" --project="$PROJECT" \
  --service-account="$SA_EMAIL" --no-allow-unauthenticated --iap --ingress=all \
  --cpu=1 --memory=1Gi --max-instances=3 --set-env-vars="${ENV_VARS},SUPPORT_DESK_WORKER_URL=${WORKER_URL}" --quiet

UI_URL="$(gcloud run services describe "$UI_SVC" --region="$REGION" --project="$PROJECT" --format='value(status.url)')"
gcloud run services update "$WORKER_SVC" --region="$REGION" --project="$PROJECT" \
  --update-env-vars="SUPPORT_DESK_WORKER_URL=${WORKER_URL},SUPPORT_DESK_URL=${UI_URL}" --quiet
gcloud run services update "$UI_SVC" --region="$REGION" --project="$PROJECT" \
  --update-env-vars="SUPPORT_DESK_WORKER_URL=${WORKER_URL},SUPPORT_DESK_URL=${UI_URL}" --quiet

# Worker IAM: allow Agent VM, Pub/Sub, Scheduler, and Support Desk SA
for member in "serviceAccount:${AGENT_SA}" "serviceAccount:${SA_EMAIL}"; do
  gcloud run services add-iam-policy-binding "$WORKER_SVC" --region="$REGION" --project="$PROJECT" \
    --member="$member" --role="roles/run.invoker" --quiet >/dev/null
done

# UI IAP IAM: allow IAP service agent, installer, support-desk admin SA, and Workspace domain / staff
INSTALLER_EMAIL="$(gcloud config get-value account 2>/dev/null || true)"
gcloud run services add-iam-policy-binding "$UI_SVC" --region="$REGION" --project="$PROJECT" \
  --member="serviceAccount:${IAP_SA}" --role="roles/run.invoker" --quiet >/dev/null
gcloud iap web add-iam-policy-binding --resource-type=cloud-run --region="$REGION" --service="$UI_SVC" \
  --project="$PROJECT" --member="serviceAccount:${SA_EMAIL}" --role="roles/iap.admin" --quiet >/dev/null || true
if [[ -n "$INSTALLER_EMAIL" && "$INSTALLER_EMAIL" == *@* ]]; then
  gcloud iap web add-iam-policy-binding --resource-type=cloud-run --region="$REGION" --service="$UI_SVC" \
    --project="$PROJECT" --member="user:${INSTALLER_EMAIL}" --role="roles/iap.httpsResourceAccessor" --quiet >/dev/null || true
fi
if [[ -n "$WS_DOMAIN" && "$WS_DOMAIN" == *.* ]]; then
  if ! gcloud iap web add-iam-policy-binding --resource-type=cloud-run --region="$REGION" --service="$UI_SVC" \
    --project="$PROJECT" --member="domain:${WS_DOMAIN}" --role="roles/iap.httpsResourceAccessor" --quiet >/dev/null 2>&1; then
    echo "Notice: domain:${WS_DOMAIN} IAP binding failed; granting individual staff emails from host config."
    STAFF_EMAILS="$(node -e "
      const ws = JSON.parse(process.argv[1]||'{}');
      const apis = ws?.fields?.last_check?.mapValue?.fields?.apis?.arrayValue?.values || [];
      const g = apis.find(a => a?.mapValue?.fields?.api?.stringValue === 'gmail')?.mapValue?.fields;
      const ma = g?.mail_access?.arrayValue?.values || [];
      for (const u of ma) { const e = u?.mapValue?.fields?.email?.stringValue; if (e) console.log(e); }
    " "$WS_DOC" 2>/dev/null || true)"
    for staff in $STAFF_EMAILS; do
      gcloud iap web add-iam-policy-binding --resource-type=cloud-run --region="$REGION" --service="$UI_SVC" \
        --project="$PROJECT" --member="user:${staff}" --role="roles/iap.httpsResourceAccessor" --quiet >/dev/null || true
    done
  fi
fi

echo "=== [6/7] Pub/Sub topic & Cloud Scheduler cron ==="
if ! gcloud pubsub topics describe "$TOPIC" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud pubsub topics create "$TOPIC" --project="$PROJECT" --quiet
fi
gcloud pubsub topics add-iam-policy-binding "$TOPIC" --project="$PROJECT" \
  --member="serviceAccount:gmail-api-push@system.gserviceaccount.com" --role="roles/pubsub.publisher" --quiet >/dev/null
gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" --project="$PROJECT" \
  --member="serviceAccount:${PUBSUB_SA}" --role="roles/iam.serviceAccountTokenCreator" --quiet >/dev/null || true

if ! gcloud pubsub subscriptions describe "$SUB" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud pubsub subscriptions create "$SUB" --topic="$TOPIC" --project="$PROJECT" \
    --push-endpoint="${WORKER_URL}/api/internal/webhooks/gmail" \
    --push-auth-service-account="$SA_EMAIL" --push-auth-token-audience="$WORKER_URL" --quiet
else
  gcloud pubsub subscriptions modify-push-config "$SUB" --project="$PROJECT" \
    --push-endpoint="${WORKER_URL}/api/internal/webhooks/gmail" \
    --push-auth-service-account="$SA_EMAIL" --push-auth-token-audience="$WORKER_URL" --quiet
fi

ensure_cron() {
  local name="$1" sched="$2" uri="$3"
  if gcloud scheduler jobs describe "$name" --location="$REGION" --project="$PROJECT" >/dev/null 2>&1; then
    gcloud scheduler jobs update http "$name" --location="$REGION" --project="$PROJECT" \
      --schedule="$sched" --uri="$uri" --http-method=POST \
      --oidc-service-account-email="$SA_EMAIL" --oidc-token-audience="$WORKER_URL" --quiet
  else
    gcloud scheduler jobs create http "$name" --location="$REGION" --project="$PROJECT" \
      --schedule="$sched" --uri="$uri" --http-method=POST \
      --oidc-service-account-email="$SA_EMAIL" --oidc-token-audience="$WORKER_URL" --quiet
  fi
}
ensure_cron "support-desk-reconcile" "*/5 * * * *" "${WORKER_URL}/api/internal/cron/reconcile"
ensure_cron "support-desk-watch-renew" "0 6 * * *" "${WORKER_URL}/api/internal/cron/renew-watch"

echo "=== [7/7] Register config/addons in host Paraclete Firestore ==="
ACTIVE_URL="$UI_URL"
if [[ -n "$CUSTOM_DOMAIN" ]]; then
  ACTIVE_URL="https://${CUSTOM_DOMAIN}"
fi
NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ADDON_JSON="$(node -e "console.log(JSON.stringify({fields:{support_desk:{mapValue:{fields:{installed:{booleanValue:true},status:{stringValue:'ready'},version:{stringValue:process.argv[1]},service:{stringValue:process.argv[2]},default_url:{stringValue:process.argv[3]},worker_url:{stringValue:process.argv[4]},...(process.argv[5]?{custom_domain:{stringValue:process.argv[5]}}:{}),url:{stringValue:process.argv[6]},updated_at:{stringValue:process.argv[7]}}}}}}))" \
  "v0.3.0" "$UI_SVC" "$UI_URL" "$WORKER_URL" "$CUSTOM_DOMAIN" "$ACTIVE_URL" "$NOW_ISO")"
curl -sSf -X PATCH \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -d "$ADDON_JSON" \
  "https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/config/addons?updateMask.fieldPaths=support_desk" >/dev/null

echo "=== Triggering initial watch registration & backfill reconcile ==="
gcloud scheduler jobs run "support-desk-watch-renew" --location="$REGION" --project="$PROJECT" --quiet || true
gcloud scheduler jobs run "support-desk-reconcile" --location="$REGION" --project="$PROJECT" --quiet || true

echo "Support Desk deployed:"
echo "  Portal URL (IAP): $ACTIVE_URL"
echo "  Worker URL (OIDC): $WORKER_URL"
