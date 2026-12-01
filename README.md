# paraclete-support-desk

Optional multi-inbox support ticketing, AI copilot, and tamper-evident security audit add-on for [Paraclete](https://github.com/Tachin-ai-Corporation/paraclete).

## Architecture

- **Co-hosted & isolated:** Installs into an existing Paraclete GCP project using its own Cloud Run services (`support-desk` behind Direct IAP for org users, and `support-desk-worker` behind OIDC IAM auth for the agent VM, Pub/Sub push, and Cloud Scheduler), a dedicated Firestore named database (`support-desk`), and a dedicated GCS bucket (`<project>-support-desk`).
- **Paraclete discovery:** Reads `agent/instance`, `config/workspace_account`, `users`, and `projects/support` from the host Paraclete `(default)` database, and registers itself under `config/addons.support_desk` so Paraclete's dashboard links straight to it.
- **Multi-inbox Gmail routing:** Watches the agent's Workspace routing mailbox (or per-inbox mailboxes) via `users.watch` + Cloud Pub/Sub, routes Google Group deliveries by `List-Id`, `Mailing-list`, `Delivered-To`, `To`, and `Cc`, unwraps web-form `Reply-To` and DMARC `X-Original-Sender`, sweeps Spam/Trash for false positives, and replies via verified `Send-As` aliases.
- **Security Policy & Hash-Chained Audit Engine:** Built-in policy packs (SOC 2, HIPAA/PHI, GDPR/DSAR, Incident Response, AI HITL Governance) with code-enforced guardrails, SHA-256 hash-chained `audit_events` archived to GCS, and an agent-first `/api/v1/audit/*` API.
- **Workspace Team & Work Queues:** Google Workspace colleague invitations with automatic Cloud Run IAP access sync, assignable ticket queues (`Open`, `Mine`, `Unassigned`, `Waiting`, `Done`), and aging sort with External vs. Internal last-action tracking.
- **Contextual Slide-Out Agent Copilot:** Persistent slide-out chat drawer backed by the host Paraclete `messages` / `threads` / `work` collections that automatically sees whichever ticket, queue, policy, or settings screen the user has open.

## Install into a Paraclete project

```bash
./install/install.sh --project <gcp-project> --region us-central1 [--domain desk.example.com]
```
