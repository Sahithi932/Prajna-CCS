# Module 28 — Security & Audit Trail: Design Brief for Sahithi (Cross-Cutting / Security)

**Prepared by:** Bhanu Teja (BL Lead) · **Date:** 2026-07-15
**Source of truth:** `docs/PRAJNA_HLD.md` (v1.1), `docs/CODING_STANDARDS.md`, `docs/BL_STATUS_AND_BLOCKERS.md`, and the BL-layer integration contracts.
**Audience:** Sahithi Ghali — owner of the Cross-Cutting Security & Audit module (M28). Also relevant to M29 Monitoring (Karthik) and M30 Data Migration.

> **TL;DR:** Your module (M28) makes PRAJNA *provably* secure and auditable. The platform already emits every business event **with the acting user inside the event** (see `actor`, B-042 below) and isolates data by campus. Your job is to capture those events immutably, enforce RBAC/tenant-isolation on any audit query API you expose, and never introduce the classic mistakes (IDOR, trusting the request body for identity, logging PII, hardcoding SSM paths). This doc tells you exactly what to build and the constraints you must respect.

---

## 0. Visual overview

```mermaid
flowchart LR
  subgraph BL["M13–M18 Business Logic"]
    E["Emits prajna.* events\nwith detail.actor"]
  end

  BUS(("EventBridge Bus\nprajna-{stage}-\nfoundation-bus-platform"))
  E --> BUS

  BL -. "DynamoDB Streams\n(item images)" .-> DS[("Streams on\nPrajna_* tables")]
  DS --> AI["AuditIngest Lambda\n+ DLQ + Alarm"]
  BUS --> AI

  AI --> AUD[("Prajna_Audit\nPK CAMPUS# / SK TS#\nPITR · immutable")]
  AUD -->|"compliance query\n(via M4 GW)"| API["IQAC / Admin API"]
  AUD -->|"7-yr archive"| S3["S3 + Glacier"]

  AI --> XR["AWS X-Ray"]
  AI --> CW["CloudWatch Logs / Metrics"]
  CW --> LI["Logs Insights"]
  CW --> AL["Alarms → M29"]
  CT["AWS CloudTrail"] --> SEC["Security Hub /\nGuardDuty"]
```

---

## 1. Your responsibilities (what M28 owns)

From HLD §9.28 — **Security & Audit Trail**: *"DynamoDB streams for audit log, data change tracking, compliance reporting."* Dependencies listed: **M4 (API Gateway)** and **M5 (Database)**.

Concretely, you own:

| Responsibility | What it means |
|---|---|
| **Immutable audit trail** | Capture every meaningful data/state change as an append-only, tamper-evident record. No update/delete paths for audit entries. |
| **Data-change tracking** | Know *who* changed *what*, *when*, and *in which campus*. Drive this from the event stream (carries `actor`) and/or DynamoDB Streams on the BL tables. |
| **Compliance reporting** | Answer "show me all approvals by HoD X in Vizag in June" or "export the audit log for NAAC". This is a **read API** that must be RBAC + campus-scoped. |
| **Security guardrails (cross-cutting)** | Least-privilege IAM for your own Lambdas, secrets-in-SSM-only, encryption, and feeding anomaly signals (e.g., blocked unauthorized attempts) to Monitoring (M29). |

You do **not** own: auth itself (M3/Balaji), the API Gateway (M4/Neha), the databases (M5/Harini), or business logic (M13–M18). You *consume* from them.

> **Assignment note:** HLD §9 groups M28+M29+M30 under "Cross-Cutting — Sahithi", but the assignment tracker lists M29=Karthik, M30=unassigned. Confirm with the architect who owns Monitoring vs you, but the security/audit scope (M28) is unambiguously yours.

---

## 2. Architecture constraints you MUST respect

These are non-negotiable (HLD §3, §7, plus the BL foundation rules):

| # | Constraint | Why / detail |
|---|---|---|
| C1 | **TypeScript only** | All code + CDK infra in TS. No other language. |
| C2 | **AWS Serverless only** | Lambda, API Gateway, DynamoDB, EventBridge, S3, SSM, Secrets Manager, CloudWatch. Any exception → written architect approval. |
| C3 | **Your own CDK stack** | `lib/modules/audit-...-stack.ts` (or similar). Deploy independently. Apply the 8 mandatory `PrajnaTags` (see §5). |
| C4 | **Encryption at rest + in transit** | DynamoDB/S3 encrypt at rest with AWS-managed keys; TLS 1.3 in transit. Don't disable it. |
| C5 | **Lambda IAM = least privilege** | Your execution roles get **only** the tables/streams/bus/SSM your code touches. No `*` wildcards on resources. |
| C6 | **No secrets in code or logs** | DB secrets, API keys → SSM Parameter Store / Secrets Manager. Never hardcode; never log them. |
| C7 | **Consume names from SSM, never hardcode** | Bus name, table names, API endpoint — all resolved from `/prajna/{stage}/...` (see §4). |
| C8 | **Stage-scoped, not flat** | Paths use `{stage}` ∈ `dev / qa / prod`. (Architect ruling pending on `qa` vs `staging` — B-047; follow Balaji's `dev/qa/prod`.) |
| C9 | **Hexagonal architecture** | Pure-TS services (no `@aws-sdk` imports); AWS calls only in adapter files. (CODING_STANDARDS §1.) |
| C10 | **Structured JSON logging, no PII** | Log `userId`/`campus` as context, never passwords/PII. WARN-level on blocked unauthorized attempts. (CODING_STANDARDS §5.) |
| C11 | **DLQ + alarm on every EventBridge consumer** | Your audit ingest rule must have a DLQ + CloudWatch alarm, like the BL modules. (BL_STATUS B-019/T-6.) |

---

## 3. How the platform already helps you (use it, don't rebuild it)

### 3.1 The `actor` field — your "who" — is already solved (B-042)
Balaji's M3 audit found that BL was dropping the `actor` on every emitted event. **Fixed:** every BL event now carries the actor **inside the event `Detail`**:

```jsonc
// event put on the bus by any BL module
{
  "source": "prajna.approval",
  "detail": {
    "...business fields...": "...",
    "actor": { "userId": "u_123", "role": "HOD", "campus": "VIZAG" }
    // actor is SYSTEM_ACTOR (sentinel) for cron/consumer paths with no user
  }
}
```

➡️ **Your audit record should read `detail.actor`.** If `actor` is the system sentinel, log it as a system/cron action (still auditable, just not a person). This was fixed *specifically for your M28 audit contract* — don't re-derive identity from anywhere else.

### 3.2 Identity comes from the JWT, never the body (B-041 lesson)
If you expose any audit *query* API (compliance reporting), extract `role`/`campus` from the **Cognito/JWT claims**, never from the request body. A past bug let users act as any faculty by sending `facultyId`/`campus` in the body (IDOR). Claims shape your module will receive (M3 Lambda authorizer, flattened):

```
requestContext.authorizer = { userId, role, campusId, departmentId, facultyId, campus }
```
(BL's `src/shared/auth.ts` reads the same shape — reuse the pattern.)

### 3.3 Campus-isolation is the tenant model
- Campuses: **`BENGALURU`, `VIZAG`, `HYDERABAD`** (uppercase — locked; Faculty Data enforces uppercase at boundaries).
- Every BL record is keyed by campus; every repo method filters by campus.
- **Your audit data must also be campus-partitioned**, and every query must enforce: Faculty→own, HoD→own dept, Director→own school, IQAC→inspection data across depts, Pro-VC→own campus, **Admin→all campuses**.

### 3.4 EventBridge bus contract (what you subscribe to)
- Bus name resolved from SSM: `/prajna/{stage}/foundation/event-bus-name` (value like `prajna-dev-foundation-bus-platform`).
- Event **sources** you can subscribe to: `prajna.approval`, `prajna.score`, `prajna.leaderboard`, `prajna.notification`, `prajna.reports`, `prajna.apar`.
- `ApprovalFinalized` v1.0 is **frozen** and carries `campus` + `department` — do not expect changes without a 2-day cross-team notice.

---

## 4. Recommended architecture for M28

### 4.1 Two ingest paths (pick primary = EventBridge)
HLD says "DynamoDB streams", but streams alone **don't carry `actor`** (they show old/new item images, not who acted). So:

| Path | Carries `actor`? | Use for |
|---|---|---|
| **EventBridge events** (recommended primary) | ✅ yes (inside `detail`) | "Who did what, when" — the real audit trail |
| **DynamoDB Streams** on BL tables (M5) | ❌ no (item images only) | Low-level data-change diffs / tamper evidence / catch changes not emitted as events |

➡️ **Design:** subscribe your `AuditIngest` Lambda to the EventBridge bus (all `prajna.*` sources) as the primary audit source. Optionally also attach DynamoDB Streams on the four BL tables (`Prajna_Approvals`, `Prajna_Scores`, `Prajna_Notifications`, `Prajna_APAR`) for change-data-capture diffs. Coordinate with Harini (M5) for stream ARNs + read grants.

**Ingest flow (sequence):**

```mermaid
sequenceDiagram
  participant U as "User (JWT)"
  participant M as BL Module
  participant B as EventBridge
  participant A as AuditIngest
  participant D as Prajna_Audit
  U->>M: Action (e.g., approve)
  M->>B: prajna.approval event (detail.actor = U)
  B->>A: Deliver event
  A->>D: PutItem(actor, campus, detailHash)
  A-->>B: ACK
  Note over B,A: On failure → DLQ + CloudWatch Alarm
```

### 4.2 Immutable audit store (data model)
A dedicated `Prajna_Audit` DynamoDB table:

| Key | Value | Notes |
|---|---|---|
| **PK** | `CAMPUS#<campus>` | Tenant isolation; matches BL convention |
| **SK** | `TS#<iso8601>#<eventId>` | Chronological, unique |
| Attributes | `eventSource`, `eventType`, `actor` (userId/role/campus), `detailHash`, `changedTable` (if stream), `receivedAt`, `stage` | GSI on `actor.userId` + `eventType` for "show me X's actions" / "all approvals" |

Immutability rules:
- **No UpdateItem / DeleteItem** paths in your service layer (or guard them out).
- Enable **Point-in-Time Recovery (PITR)** + continuous backups.
- Optionally archive to S3 (lifecycle) for the 7-year retention the HLD implies for compliance artifacts (HLD §4.9).

**Tenant isolation (who can see what):**

```mermaid
flowchart TD
  JWT["JWT claim: role + campus"] --> Q{"Audit query"}
  Q -->|Faculty| F["own records only"]
  Q -->|HoD| H["own department"]
  Q -->|Director| DIR["own school"]
  Q -->|IQAC| I["inspection data\nacross departments"]
  Q -->|Pro-VC| P["own campus"]
  Q -->|Admin| AD["ALL campuses"]
  style F stroke:#2c7
  style AD stroke:#c33
```

### 4.3 Compliance reporting API (the only part you expose)
If you expose a query API, it **must** go through M4's shared gateway (M4 owns routing/auth/throttling/WAF — don't stand up your own API). It needs:
- M3/Lambda authorizer (JWT) — role restricted to **IQAC / Admin** (and Pro-VC scoped to own campus).
- Campus scoping enforced server-side from the JWT claim (never the query param).
- Throttling + WAF inherited from M4.
- Structured JSON responses; never return raw PII beyond what the role permits.

### 4.4 Stack shape (follow the BL pattern)
- `lib/modules/audit-stack.ts`: own stack, applies `PrajnaTags.applyToStack()`, imports table/bus names from SSM via the shared helpers, wires the EventBridge rule → `AuditIngest` Lambda (SharedLambda) → `Prajna_Audit` table, with **DLQ + alarm**.
- Use Balaji's `SharedLambda` construct (pre-built `dist/` via `npm run build:handlers`) like the BL modules do — that's why CI needs the build step (see `docs/DIAGNOSIS_AND_FIXES.md` M4).

---

## 5. Design constraints — security specifics

| Area | Requirement for M28 |
|---|---|
| **IAM** | Least privilege: `ddb:PutItem` on `Prajna_Audit` only; `events:Receive`/`Put` scoped to the bus; `ssm:GetParameter` on the specific `/prajna/{stage}/...` paths; stream read per table. No broad `*` resources. |
| **Secrets** | None should be needed in M28 itself; if you later read Aurora for cross-checks, pull the ARN from SSM (`/prajna/{stage}/database/rds-secret-arn`) and `secretsmanager:GetSecretValue` on that exact ARN only (pattern from M17). |
| **Encryption** | DynamoDB/S3 default AWS-managed KMS is fine. Do not store secrets in the audit table. |
| **RBAC** | Enforce role checks in the handler (not the body). Export APIs: IQAC/Admin/Pro-VC only, campus-scoped. |
| **Tenant isolation** | Every write keys by `CAMPUS#`; every read filters by campus from JWT. |
| **Immutability** | Append-only; PITR on; no delete API. |
| **Observability** | Structured logs (CODING_STANDARDS §5); emit a WARN when an unauthorized audit-query attempt is blocked; surface a CloudWatch alarm to M29. |
| **Tagging** | Apply the 8 mandatory `PrajnaTags` to your stack (Balaji's foundation standard, already done by all BL stacks). |

---

## 6. Anti-patterns to avoid (learned the hard way by other modules)

| Mistake | What happened | Your guardrail |
|---|---|---|
| **IDOR — trust body for identity** | M18 let users pass `facultyId`/`campus` in body → act as anyone (B-041) | Always read identity/role/campus from JWT claims. |
| **Route on proxy `resource`** | M16 `/count` misrouted under REST v1 proxy because `event.resource` is the pattern, not the path (M1 in DIAGNOSIS doc) | If you parse paths, use the resolved path (`rawPath`/`path`), not the proxy pattern. |
| **Drop the `actor`** | BL emitted events without `actor` → audit trail had no "who" (B-042) | Read `detail.actor`; if system, label it, but never omit. |
| **Hardcode SSM/table names** | Flat `/prajna/approvals-table-name` collided across stages (B-043) | Use stage-scoped SSM helpers; never inline names. |
| **No DLQ on event consumers** | Failures silently lost (B-019/T-6) | DLQ + alarm on your EventBridge rule. |
| **PII / secrets in logs** | Leak risk | Log `userId`/`campus` only; secrets via SSM; never log tokens. |
| **Secrets in code** | Credential leak | SSM/Secrets Manager exclusively (C-6). |

---

## 7. Dependencies & who to coordinate with

| Team / Module | What you need from them | Owner |
|---|---|---|
| **M1 Balaji (Foundation)** | `SharedLambda` construct, `PrajnaTags`, stage config, SSM helpers | Balaji |
| **M3 Balaji (Auth)** | JWT/Lambda-authorizer claim shape (`userId, role, campusId, …`); MFA for admin | Balaji |
| **M4 Neha (API GW)** | Route your compliance-query API; attach authorizer + throttling + WAF | Neha |
| **M5 Harini (Database)** | DynamoDB table names (SSM), stream ARNs on BL tables, read grants | Harini |
| **M19 Foundation (EventBus)** | Bus name in SSM; permission to subscribe to `prajna.*` | Balaji/M19 |
| **BL (M13–M18, Bhanu)** | Event `actor` contract, frozen `ApprovalFinalized` shape, campus enum | Bhanu |
| **M29 Karthik (Monitoring)** | Consume your WARN/error metrics + audit alarms | Karthik |

---

## 8. Build checklist (in order)

- [ ] Scaffold `audit-stack.ts` with `PrajnaTags` + stage config (reuse Balaji's `SharedLambda`).
- [ ] Create `Prajna_Audit` table (PK `CAMPUS#`, SK `TS#`, GSIs) with PITR on.
- [ ] `AuditIngest` Lambda: subscribe to EventBridge bus (all `prajna.*`); write immutable record from `detail` + `detail.actor`.
- [ ] Add **DLQ + CloudWatch alarm** to the ingest rule.
- [ ] (Optional) Attach DynamoDB Streams on the 4 BL tables for change-data diffs; coordinate with Harini.
- [ ] (If exposing queries) Define compliance-query handler: JWT role-check (IQAC/Admin/Pro-VC) + campus scoping from claims; route via M4.
- [ ] Structured logging; emit WARN on blocked unauthorized query.
- [ ] Unit tests with mocked adapters (≥80% on services); `npm run build` + `npm test` green before PR.
- [ ] Confirm SSM paths are stage-scoped; no hardcoded names/secrets.

---

## 9. Recommended AWS tooling to make M28 better

M28 is a *security & observability* module, so lean hard on AWS native tools. The platform already uses CloudWatch + X-Ray (HLD §4.10); extend that to your audit pipeline.

### 9.1 Tool → where it fits

| Tool | Fits M28 where | What it gives you |
|---|---|---|
| **AWS X-Ray** | Enable `Tracing: true` on `AuditIngest` (SharedLambda) | Distributed trace of each event: latency per source (`prajna.approval` vs `prajna.score`), cold-start, throttles. Annotate segments with `campus` + `actor.userId` for filtering. |
| **CloudWatch Logs + Logs Insights** | `AuditIngest` structured logs (CODING_STANDARDS §5) | Query the audit trail directly: *"all approvals by HoD X in VIZAG in June"*, *"any actor=SYSTEM_ACTOR writes"*. No code change — just log well. |
| **CloudWatch Metrics + Alarms** | Emit custom metrics: `Ingested`, `Failed→DLQ`, `Throttled`, `PerCampusVolume` | Alarms feed **M29 (Monitoring)**. DLQ-depth alarm = page on audit gap. |
| **CloudWatch Dashboards** | Aggregate the above | Live "audit health" board: volume by campus/event-type, ingest success %, DLQ depth. |
| **AWS CloudTrail** | Account-level API calls | Complements your *app* audit with an *AWS* audit: proves nobody tampered with `Prajna_Audit` via console/SDK. Turn on for the audit account. |
| **AWS Config** | Your stack resources | Detect drift from the secure baseline (encryption on? PITR on? tags present?). Great for compliance evidence. |
| **Amazon GuardDuty** | Account/VPC | Threat detection — odd IAM use, credential probing, unusual data access. |
| **AWS Security Hub** | Aggregator | Single pane for GuardDuty + Config + IAM Access Analyzer findings. |
| **IAM Access Analyzer** | Your execution roles | Validate least-privilege (constraint C-5) — confirms no `*"` resource grants. |
| **AWS KMS (CMK)** | `Prajna_Audit` encryption | Encrypt audit at rest with a customer-managed key; optional **per-campus key** for stronger tenant separation. |
| **DynamoDB PITR + AWS Backup** | `Prajna_Audit` | Recover from accidental corruption; satisfy retention. |
| **S3 + S3 Glacier / Deep Archive** | 7-year audit archive | Immutable, cheap long-term store for compliance (NAAC/NBA). Use Object Lock for write-once. |
| **Amazon Macie** | S3 audit archives | Scans archives for PII leakage — guards against logging sensitive data. |
| **EventBridge Archive + Replay** | Your ingest rule | Replay missed events after a DLQ incident to reconstruct the audit trail. |
| **WAF (at M4)** | Compliance-query API | Already on the shared gateway; protects your read API from abuse. |

### 9.2 Observability pipeline (diagram)

```mermaid
flowchart LR
  A["AuditIngest Lambda\n(X-Ray tracing on)"] -->|structured logs| L["CloudWatch Logs"]
  A -->|custom metrics| M["CloudWatch Metrics"]
  L --> LI["Logs Insights\n(ad-hoc audit queries)"]
  M --> D["Dashboards"]
  M --> AL["Alarms"]
  AL --> N["M29 Monitoring"]
  A -->|on failure| DLQ["DLQ"]
  DLQ --> AL
  CT["CloudTrail"] --> SH["Security Hub"]
  GD["GuardDuty"] --> SH
  CFG["AWS Config"] --> SH
  SH --> N
```

### 9.3 Quick wins (do these first)
1. Turn on **X-Ray** for `AuditIngest` (1 line in SharedLambda props) + annotate with `campus`/`actor`.
2. Emit **2 custom metrics** (`Ingested`, `Failed`) → **1 alarm** (DLQ depth) → M29.
3. Enable **PITR** on `Prajna_Audit` + **CloudTrail** in the account.
4. Add a **Logs Insights** saved query for the top compliance ask ("approvals by campus/role/date").

---

## 11. Patterns & snippets to make M28 easy

These are starter skeletons — mirror the BL modules' style (hexagonal, SharedLambda, SSM, PrajnaTags). Don't copy blindly; adapt to Balaji's `SharedLambda` prop names.

### 11.1 Event contract you consume
Subscribe to **every** BL source with one prefix pattern (don't hardcode a list — new modules may appear):

```ts
new Rule(this, 'AuditCaptureRule', {
  eventBus: sharedBus,
  eventPattern: { source: [{ prefix: 'prajna.' }] }, // approval, score, leaderboard, notification, reports, apar
});
```

The bus name comes from SSM (never hardcode):
```ts
const busName = ssm.StringParameter.valueForStringParameter(this, `/prajna/${stage}/foundation/event-bus-name`);
const bus = events.EventBus.fromEventBusName(this, 'Bus', busName);
```

### 11.2 Read `actor` safely (tolerant consumer)
```ts
interface Actor { userId?: string; role?: string; campus?: string }

// Every BL event carries actor inside detail (B-042). If absent → system/cron.
function extractActor(detail: any): Actor {
  return detail?.actor ?? { userId: 'SYSTEM', role: 'SYSTEM', campus: 'UNKNOWN' };
}
```

### 11.3 Audit record + hexagonal service
Store the **raw detail opaquely** (`rawDetail`) so a module adding a field never breaks your writer (forward-compatible).

```ts
export interface PrajnaAudit {
  pk: string;          // CAMPUS#<campus>
  sk: string;          // TS#<iso>#<eventId>
  eventSource: string; // prajna.approval ...
  eventType: string;   // detail-type
  actor: Actor;
  detailHash: string;  // sha256 of detail (tamper evidence)
  receivedAt: string;
  stage: string;
  rawDetail: unknown;  // opaque — do NOT tightly parse module-specific shapes
}

// services/AuditService.ts — PURE TypeScript, no @aws-sdk
export class AuditService {
  constructor(private readonly repo: IAuditRepository) {}
  async write(a: PrajnaAudit): Promise<void> {
    if (!a.pk.startsWith('CAMPUS#')) throw new Error('audit must be campus-scoped');
    await this.repo.put(a); // adapter does the DynamoDB write
  }
}
```

### 11.4 Handler skeleton (idempotent, campus-scoped)
```ts
export const handler = async (event: any) => {
  const actor = extractActor(event.detail);
  const campus = actor.campus ?? 'UNKNOWN';
  const eventId = event.id ?? crypto.randomUUID();
  const audit: PrajnaAudit = {
    pk: `CAMPUS#${campus}`,
    sk: `TS#${new Date().toISOString()}#${eventId}`, // eventId ⇒ natural dedupe key
    eventSource: event.source,
    eventType: event['detail-type'],
    actor,
    detailHash: sha256(JSON.stringify(event.detail)),
    receivedAt: new Date().toISOString(),
    stage: process.env.STAGE!,
    rawDetail: event.detail,
  };
  await service.write(audit); // re-delivery with same eventId overwrites same SK ⇒ idempotent
};
```

### 11.5 CDK stack (mirror BL stacks)
```ts
const table = new Table(this, 'PrajnaAudit', {
  partitionKey: { name: 'pk', type: 'S' },
  sortKey: { name: 'sk', type: 'S' },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecovery: true,           // immutability/recovery
});
const fn = new SharedLambda(this, 'AuditIngest', {
  // entry: dist/audit/ingest, runtime Node 20/22, tracing: Tracing.ACTIVE
});
table.grantWriteData(fn);
bus.grantPutEventsTo(fn);

const dlq = new Queue(this, 'AuditDLQ', { retentionPeriod: Duration.days(14) });
new Rule(this, 'AuditRule', { eventBus: bus, eventPattern: { source: [{ prefix: 'prajna.' }] } })
  .addTargets(new LambdaFunction(fn, { deadLetterQueue: dlq, retryAttempts: 3 }));

new Alarm(this, 'AuditDLQAlarm', {
  metric: dlq.metricApproximateNumberOfMessagesVisible(),
  threshold: 1, evaluationPeriods: 1,
  alarmName: `${stage}-AuditIngest-DLQ`,
});

PrajnaTags.applyToStack(this); // 8 mandatory tags (Balaji standard)
```

### 11.6 Metrics + X-Ray (one-line tracing + annotations)
```ts
// in handler, after extractActor:
const seg = AWSXRay.getSegment();
seg.addAnnotation('campus', campus);
seg.addAnnotation('actor', actor.userId ?? 'SYSTEM');

// emit a custom metric (CloudWatch EMF) for M29:
console.log(JSON.stringify({
  _aws: { metrics: [{ name: 'AuditIngested', unit: 'Count' }] },
  campus, level: 'INFO', module: 'audit',
}));
```

### 11.7 Structured log + Logs Insights queries
Log format (CODING_STANDARDS §5) — `userId`/`campus` only, never PII:
```json
{ "message": "audit record written", "level": "INFO", "module": "audit",
  "actor": "u_123", "campus": "VIZAG", "eventSource": "prajna.approval" }
```
Saved Logs Insights query (top compliance ask):
```
fields @timestamp, actor, eventSource
| filter eventSource = "prajna.approval" and campus = "VIZAG"
| sort @timestamp desc
| limit 100
```

### 11.8 Least-privilege IAM (example)
```json
{
  "Effect": "Allow",
  "Action": ["dynamodb:PutItem"],
  "Resource": "arn:aws:dynamodb:*:*:table/Prajna_Audit"
},
{ "Effect": "Allow", "Action": ["ssm:GetParameter"],
  "Resource": "arn:aws:ssm:*:*:parameter/prajna/*/foundation/event-bus-name" }
```
No `*` resources. Validate with **IAM Access Analyzer** (§9.1).

### 11.9 Local dev (no real AWS needed)
- Use Balaji's **MockShared** + **LocalStack** exactly like the BL modules: `npm run test:integration:local`.
- Run `npm run build:handlers` first (SharedLambda needs pre-built `dist/`).
- Unit-test the service with a **mocked** `IAuditRepository` (≥80% coverage, no network).

---

## 12. Compatibility with all modules (do-no-harm rules)

Your module sits *across* M13–M18. Follow these so you never break another team's module:

| # | Rule | Why |
|---|---|---|
| D1 | **Only touch your folder + stack** (`src/modules/<yours>/`, `lib/modules/<yours>-stack.ts`). | Monorepo boundary (CODING_STANDARDS §7). Changes to `src/shared/` need Bhanu's approval. |
| D2 | **Events only — no cross-module imports.** | Hard rule: modules never import each other's services. You read the bus; you don't call M13/M14/… |
| D3 | **Tolerant consumer:** store `rawDetail` opaque, dedupe by `eventId`, default missing `actor` → SYSTEM. | A module adding a field or a new module emitting a new source must NOT crash your ingest. |
| D4 | **Don't whitelist event types.** | If you hardcode `prajna.approval|score|…`, a future module (e.g., M8–M12) silently won't be audited. Use `prefix: 'prajna.'`. |
| D5 | **Same foundation primitives as BL** (SharedLambda, PrajnaTags, stage-scoped SSM). | You behave like "just another module" — same deploy, same tags, same bus resolution. |
| D6 | **Stage-scoped everything** (`dev/qa/prod`). | Works in every environment; no flat SSM paths (B-043 lesson). |
| D7 | **Read API only via M4 gateway** (authorizer + throttling + WAF). | Don't stand up your own API — that's M4's job and would bypass security controls. |
| D8 | **DLQ + idempotency on your consumer.** | A malformed/late event goes to DLQ + replays — it must never block or corrupt another module's flow. |
| D9 | **Respect the frozen `ApprovalFinalized` v1.0 shape** (campus + department required). | Don't expect changes without 2-day cross-team notice; if you parse it, be ready for the frozen contract. |
| D10 | **Campus-isolation parity.** | Your PK `CAMPUS#` + server-side campus scoping must match BL's tenant model exactly (BENGALURU/VIZAG/HYDERABAD, uppercase). |

**Module → event source matrix (what you'll see on the bus):**

| Module | Source | Example events | Campus in |
|---|---|---|---|
| M13 Approval | `prajna.approval` | `ApprovalFinalized`, `ApprovalAction` | `detail.campus` |
| M14 Score | `prajna.score` | `ScoreRecalculated` | `detail.campus` |
| M15 Leaderboard | `prajna.leaderboard` | `LeaderboardUpdated` | `detail.campus` |
| M16 Notification | `prajna.notification` | `NotificationDelivered` | `detail.campus` |
| M17 Reports | `prajna.reports` | `ReportGenerated` | `detail.campus` |
| M18 APAR | `prajna.apar` | `AppraisalCycleCompleted` | `detail.campus` |

All of them already put `actor` inside `detail` — so one ingest path covers all six, and any future module that emits `prajna.<x>` with `detail.actor` is audited automatically (D3/D4).

---

## 13. References (read these)

- `docs/PRAJNA_HLD.md` — §3 constraints, §4.2/4.3 API+Auth, §6 multi-tenancy, §7 Security, §9.28 your module.
- `docs/CODING_STANDARDS.md` — hexagonal arch, JWT identity, structured logging, no-PII, error handling.
- `docs/BL_STATUS_AND_BLOCKERS.md` — B-042 (`actor`), B-041 (IDOR), B-043 (SSM), B-019/T-6 (DLQ), B-001b (claims verified).
- `docs/DIAGNOSIS_AND_FIXES.md` — concrete mistakes/fixes (M1 routing, M4 CI) for pattern reference.
- `docs/CROSS_TEAM_ACTION_ITEMS.md` — bus name, SSM paths, claim-key mapping.

*Questions? Ping Bhanu (BL Lead, `#team-business-logic`) before any change to `src/shared/` or the event contract.*
