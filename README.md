# M28 — Security & Audit Trail

> **PRAJNA** — AI-Powered Faculty Companion · Module 28 of 30 · Cross-Cutting

---

## What This Module Does

Module 28 provides two things to the entire PRAJNA platform:

1. **Immutable Audit Trail** — every data change across all PRAJNA modules is permanently recorded with full context (who, what, when, before/after values). Built on two complementary pipelines; see [Architecture](#architecture) below.

2. **Compliance Query API** — `GET /compliance/audit` lets IQAC, PROVC, and ADMIN roles paginate through audit records, filtered by campus, actor, event type, and date range. Protected by M3's authorizer.

---

## Architecture

Two pipelines run in parallel — they are **not** redundant. They answer different questions.

### Pipeline A — Data-Change Forensics (DynamoDB Streams)

```
DynamoDB Streams (faculty tables)
  └── Lambda: audit-consumer
        ├── Raw JSON → forensic S3 bucket  (7-year WORM archive)
        └── Normalized NormalizedAuditRecord → Prajna_Audit table
```

- **Authoritative for:** *"What changed?"* — row-level before/after diff
- **Source:** DynamoDB Streams from all faculty data tables (Modules 7–12, enabled by M5)
- **Output:** Raw stream record in S3 + structured `NormalizedAuditRecord` in DynamoDB

### Pipeline B — Business-Event Audit (EventBridge)

```
EventBridge Bus (prajna.*)  ←  M19 owns the bus
  └── SQS Audit Queue  (+ DLQ)
        └── Lambda: archive-handler
              ├── Structured event → archive S3 bucket  (7-year WORM archive)
              └── Indexed record   → Prajna_Audit table
```

- **Authoritative for:** *"Who did what?"* — semantic business events with full actor context
- **Source:** `prajna.*` events on the M19 EventBridge bus
- **Output:** Event JSON in S3 + indexed `PrajnaAuditRecord` in DynamoDB

### Compliance Query

```
GET /compliance/audit
  → API Gateway (M4) + M3 Authorizer
        └── Lambda: compliance-query
              └── DynamoDB: Prajna_Audit table
                    (campus-scoped, paginated, role-filtered)
```

---

## Deployment

### Prerequisites

- Node.js 20+
- AWS CDK v2 (`npm install -g aws-cdk@2`)
- AWS credentials configured (`aws configure` or SSO)
- Repo at a path with **no special characters** (no `&` in directory name — esbuild will fail)

### Install

```bash
npm ci
```

### Local Tests

```bash
# Unit tests
npm test

# Unit tests + coverage report
npm run test:coverage
```

### Deploy

```bash
# Dev
cdk deploy --context stage=dev

# Staging
cdk deploy --context stage=staging

# Production
cdk deploy --context stage=prod
```

Account and region are resolved from `CDK_DEFAULT_ACCOUNT` / `CDK_DEFAULT_REGION` (set by `cdk bootstrap`) or via `--context account=<id> --context region=<region>`.

### CI/CD

M2 (Chethan's CodePipeline) consumes `buildspec.yml` at the repo root. The pipeline runs:
1. Type-check (`tsc --noEmit`)
2. Unit tests + 80% coverage gate
3. `cdk synth`
4. `cdk deploy` (manual approval gate before staging → prod)

---

## RBAC

| Role | Campus scope | Can query `/compliance/audit` |
|---|---|---|
| `ADMIN` | All campuses | ✅ |
| `PROVC` | Single campus (from token) | ✅ |
| `IQAC` | One or more campuses (CSV in token) | ✅ |
| `DIRECTOR` | Own school only | ❌ — excluded per HLD §6 |
| `HOD` | Own department only | ❌ — excluded per HLD §6 |
| `FACULTY` | Own records only | ❌ |

Role strings are confirmed canonical from M3 (Balaji, commit `38657ea`). `PROVC` is always emitted regardless of whether the Cognito group is named `PVC` or `PROVC`.

---

## Key Design Decisions

| Decision | Why |
|---|---|
| No `Scan` on the audit table | Campus is the RBAC boundary — querying by actor index first would let a filter leak across campuses |
| `ConditionExpression` on DynamoDB writes | SQS redelivery is guaranteed — without it, the first SQS retry overwrites `receivedAt` and mutates an immutable record |
| S3 HEAD before PUT | Object Lock COMPLIANCE means every duplicate write is locked and billed for 7 years |
| Identity from `requestContext.authorizer` only | Never from query string or body (HLD §5.1 / B-041) |
| Canonical JSON hash over full envelope | `JSON.stringify` key order is non-deterministic — same event from different modules would hash differently without key sorting |

---

## External Dependencies

| Module | What we need | Owner |
|---|---|---|
| M3 (Auth) | Authorizer Lambda ARN (via SSM) | Balaji |
| M4 (API Gateway) | Route `/compliance/audit` bound | Neha |
| M5 (Platform Foundation) | DynamoDB Stream ARNs for faculty tables | Harini |
| M19 (EventBridge) | `prajna.*` bus contract frozen | Vaishnavi |

---

## Environment Variables (Lambda)

| Variable | Used by | Description |
|---|---|---|
| `PRAJNA_AUDIT_TABLE_NAME` | `archive-handler` | DynamoDB table for business-event audit records |
| `AUDIT_TABLE_NAME` | `compliance-query` | Same table, read path |
| `AUDIT_S3_BUCKET` | `archive-handler` | S3 bucket for business-event archive |
| `FORENSIC_S3_BUCKET` | `audit-consumer` | S3 bucket for raw stream archive |
| `DYNAMODB_LOCAL_ENDPOINT` | All adapters (local dev) | Points to local DynamoDB Docker container |
| `AWS_XRAY_CONTEXT_MISSING` | X-Ray SDK | Set to `LOG_ERROR` — tracing never fails an audit record |

---

## Documents

| Document | Purpose |
|---|---|
| [`lld-module-28-security-audit.md`](documents/lld-module-28-security-audit.md) | Full Low-Level Design |
| [`M28_Compliance_Query_API_Consolidated.md`](documents/M28_Compliance_Query_API_Consolidated.md) | Compliance Query API contract (published to M4) |
| [`dynamodb_design.md`](documents/dynamodb_design.md) | DynamoDB table schema, GSI design, access patterns |
| [`SAHITHI_M28_SECURITY_AUDIT_REVIEW.md`](documents/SAHITHI_M28_SECURITY_AUDIT_REVIEW.md) | Bhanu Teja's M28 code review (fix list) |
| [`foundation-rules.md`](documents/foundation-rules.md) | Platform foundation rules and known risks |

---

## Local Development

Start local DynamoDB and LocalStack:

```bash
cd local-testing-infra
docker compose up -d
```

Run integration tests against local containers:

```bash
npm run test:integration
```

> ⚠️ `local-testing-infra/` requires Docker Desktop. Port 8000 (DynamoDB) and 4566 (LocalStack) must be free.
