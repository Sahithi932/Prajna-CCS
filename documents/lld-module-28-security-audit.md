# [LLD] Security & Audit Trail — Module 28

## PRAJNA — AI-Powered Faculty Companion

**Version:** 1.1
**Date:** 12 June 2026
**Author:** Sahithi Ghali
**Reviewer:** Harini C (PRAJNA Project Lead)
**Status:** Draft

---

## Architecture Constraints (Read Before You Start)

All technology choices in this LLD follow the project-wide constraints defined in the HLD.

**Language & Libraries**
- TypeScript only — all Lambda functions, CDK stacks, and scripts
- All libraries must have TypeScript type definitions (`@types/...`)

**Infrastructure**
- AWS Serverless only — Lambda, API Gateway, DynamoDB, S3, SQS, SNS, EventBridge, Cognito, WAF, CloudTrail
- No EC2, ECS, EKS, or self-managed servers

**CDK**
- All infrastructure defined using AWS CDK (TypeScript)
- This module owns one CDK stack: `PrajnaSecurityAuditStack`

---

## 1. Module Overview

### What Does This Module Do?

Module 28 — Security & Audit Trail — is responsible for two things:

1. **Security Enforcement Layer** — Protecting the entire PRAJNA platform by enforcing WAF rules on API Gateway, configuring per-role throttling, enforcing MFA for privileged roles, providing IAM least-privilege CDK constructs for all 30 module Lambdas, and detecting security anomalies in real time.

2. **Audit Trail** — Maintaining an immutable, append-only record of every data change across all PRAJNA modules, captured passively via DynamoDB Streams. Every CREATE, UPDATE, and DELETE operation across all faculty data tables is permanently logged with full context — who did it, when, from where, and what changed.

### Why Does It Exist in PRAJNA?

PRAJNA handles sensitive faculty data and directly supports NAAC and NBA accreditation inspections. During an inspection, GITAM must prove that data is authentic, untampered, and traceable. Without this module:
- There is no proof of who changed a faculty record or when
- There is no protection against malicious requests at the API level
- There is no centralized security control — each of 30 modules would implement their own (inconsistently)
- Compliance evidence for NAAC cannot be generated from trusted, verified data

This module makes security and auditability automatic — other module owners benefit without writing any extra code.

### Who Are the End Users?

| User | How They Use This Module |
|------|------------------------|
| **Admin** | Queries audit logs, generates compliance reports via `/audit/logs` and `/audit/reports` APIs |
| **IQAC Officers** | Views audit trail and inspection readiness data inside Module 26 (Command Centre), which calls this module's API |
| **Director / Pro VC** | Views compliance data for their school/campus via Module 26 |
| **Architect / Tech Lead** | Uses IAM CDK constructs exported by this module to secure all 30 module Lambdas |
| **All Module Owners** | Import IAM policy constructs from this stack — they never write their own IAM policies |

> **Note:** Faculty Members are protected by this module but are NOT direct users of it. Faculty never open an "audit trail" screen.

---

## 2. Scope

### In Scope

- **AWS WAF** — Web ACL with SQL injection, XSS, known bad inputs, and rate-based rules attached to API Gateway
- **API Gateway Throttling** — Usage plans with per-role rate limits (Faculty, HoD, Director, Admin)
- **Cognito MFA Enforcement** — MFA required for Director, Pro VC, IQAC, and Admin roles
- **IAM CDK Constructs** — Reusable least-privilege IAM policy constructs for every Lambda type across all 30 modules
- **Encryption in Transit** — HTTPS-only enforcement on API Gateway (TLS 1.2 minimum)
- **Encryption at Rest** — Verification of AWS-managed key encryption on all DynamoDB tables and S3 buckets
- **DynamoDB Streams Subscription** — Stream Processor Lambda subscribed to all faculty data table streams (Modules 7–12)
- **Audit Log DynamoDB Table** — Append-only table; no UPDATE or DELETE allowed via IAM
- **Audit Query API** — Lambda + API Gateway endpoints for Admin and IQAC to query audit records
- **S3 Audit Archive** — Nightly export of audit records to S3, lifecycle to Glacier after 1 year, retained for 7 years
- **AWS CloudTrail** — Account-level API activity logging stored in S3
- **Security Anomaly Detection** — CloudWatch metric filters on unusual access patterns with SNS alerts
- **Security Config Table** — DynamoDB table storing WAF thresholds and throttle limits per role

### Out of Scope

| Item | Owned By |
|------|---------|
| User authentication lifecycle (login, logout, OTP, password reset) | Module 3 — Auth & User Management |
| JWT token generation and Lambda Authorizer logic | Module 4 — API Gateway & Middleware |
| RBAC data filtering inside business logic | Module 4 — API Gateway & Middleware |
| DynamoDB table creation and schema for faculty data | Module 5 — Database Layer |
| NAAC compliance report PDF/Excel generation | Module 17 — Report Generator |
| Displaying audit data in a React UI | Module 26 — Director, Pro VC & IQAC Command Centre |
| CloudWatch dashboards and system health monitoring | Module 29 — Monitoring & Observability |
| User-facing dashboards for faculty, HoD, Director | Modules 24, 25, 26 |

---

## 3. Dependencies

### Depends On

| Module | What It Provides |
|--------|-----------------|
| **Module 1** — CDK Foundation | Shared CDK constructs, environment config, tagging standards, VPC settings |
| **Module 3** — Auth & User Management | Cognito User Pool ARN (to configure MFA groups), JWT claim structure (to know which fields contain `userId`, `role`, `campus`) |
| **Module 4** — API Gateway & Middleware | API Gateway ARN and Stage ARN (to attach WAF Web ACL and usage plans) |
| **Module 5** — Database Layer | DynamoDB table ARNs and Stream ARNs for all faculty data tables — Stream Processor subscribes to these |
| **Module 6** — File Storage | S3 bucket pattern reference for audit archive bucket configuration |

### Depended By

| Module | What They Get From This Module |
|--------|-------------------------------|
| **All 30 Modules** | IAM CDK constructs — every module Lambda imports the appropriate least-privilege policy from this stack |
| **Module 16** — Notification Engine | SNS Security Alerts topic ARN — security anomaly alerts published here |
| **Module 17** — Report Generator | Audit Query Lambda ARN + Audit Log Table ARN — Module 17 calls this to pull compliance evidence for NAAC reports |
| **Module 26** — Command Centre | Audit Query API endpoints — IQAC tab in Command Centre calls `/audit/logs` and `/audit/reports` |
| **Module 29** — Monitoring & Observability | CloudTrail log group ARN — Module 29 monitors CloudTrail for account-level anomalies |

---

## 4. Architecture & Design

### Component Diagram

```
┌──────────────────────────────────────────────────────────────────┐
│                    INCOMING USER REQUEST                         │
└─────────────────────────────┬────────────────────────────────────┘
                              │
                    ┌─────────▼──────────┐
                    │    AWS WAF v2       │  ← Module 28 owns this
                    │  Web ACL Rules:     │
                    │  · SQLi block       │
                    │  · XSS block        │
                    │  · Bad inputs block │
                    │  · Rate-based rule  │
                    └─────────┬──────────┘
                              │ (clean request passes)
                    ┌─────────▼──────────┐
                    │   API Gateway       │  ← Module 4 owns this
                    │  (Usage Plans       │
                    │   from Module 28)   │
                    └─────────┬──────────┘
                              │
                    ┌─────────▼──────────┐
                    │  Lambda Authorizer  │  ← Module 4 owns this
                    │  (JWT validation,   │    uses Cognito MFA
                    │   role extraction)  │    config from Module 28
                    └─────────┬──────────┘
                              │
                    ┌─────────▼──────────┐
                    │  Business Lambda    │  ← Any of Modules 7–27
                    │  (runs with IAM     │    uses IAM constructs
                    │   from Module 28)   │    from Module 28
                    └─────────┬──────────┘
                              │
                    ┌─────────▼──────────┐
                    │     DynamoDB        │  ← Module 5 owns tables
                    │  (faculty data)     │
                    └─────────┬──────────┘
                              │
          ┌───────────────────▼──────────────────────┐
          │           DynamoDB Streams                │  ← Module 5 enables
          │    (Module 19 EventBridge reads stream)   │
          └───────────────────┬──────────────────────┘
                              │
                    ┌─────────▼──────────┐
                    │  EventBridge Bus    │  ← Module 19 owns
                    │  (routes to SQS)   │
                    └─────────┬──────────┘
                              │
                    ┌─────────▼──────────┐
                    │  SQS Audit Queue   │  ← Module 28 owns
                    │  (+ DLQ)           │
                    └─────────┬──────────┘
                              │
                    ┌─────────▼──────────┐
                    │  Stream Processor   │  ← Module 28 owns
                    │     Lambda          │
                    │  (builds audit      │
                    │   records)          │
                    └──────┬─────────┬───┘
                           │         │
              ┌────────────▼─┐   ┌───▼──────────────────┐
              │  Audit Log   │   │  CloudWatch Logs      │
              │  DynamoDB    │   │  (anomaly metric       │
              │  Table       │   │   filters applied)     │
              │ (append-only)│   └───────────┬───────────┘
              └──────┬───────┘               │
                     │               ┌───────▼──────────┐
              ┌──────▼───────┐       │  CloudWatch Alarm │
              │  S3 Audit    │       │  → SNS Security   │
              │  Archive     │       │    Alerts Topic   │
              │  (7 years)   │       └──────────────────┘
              └──────────────┘

              ┌────────────────────────────────┐
              │       AWS CloudTrail            │  ← Module 28 owns
              │  (account-level API logging)    │
              │  → S3 archive + CloudWatch logs │
              └────────────────────────────────┘
```

---

### Data Flow

#### Security Enforcement Flow

```
Step 1: User sends request from PRAJNA React app
Step 2: WAF evaluates request
        → Matches SQLi / XSS / bad input rule? → Block (403)
        → IP exceeded 1000 req/5min? → Block (429)
        → Clean? → Pass through
Step 3: API Gateway checks usage plan
        → User role exceeds rate limit? → Throttle (429)
        → Within limit? → Forward to Lambda Authorizer
Step 4: Lambda Authorizer validates JWT
        → Invalid/expired? → Reject (401)
        → Valid? → Extract userId, role, campus from claims
Step 5: Business Lambda runs with least-privilege IAM role
        → IAM role defined by Module 28 constructs
        → Lambda can only access resources it needs
Step 6: Response returned to user
```

#### Audit Trail Flow

```
Step 1: Business Lambda writes to DynamoDB
        → Embeds _prajna_ctx attribute:
          { userId, role, campus, sessionId, sourceIp }
Step 2: DynamoDB Stream captures the change event
        → Event type: INSERT / MODIFY / REMOVE
        → Contains old image + new image of the item
        → Module 19 (EventBridge) reads from the stream and publishes
          a structured event to the PrajnaEventBus
Step 3: EventBridge routes the event to SQS Audit Queue
        → Rule filter: source = "prajna.dynamodb" or similar
        → Target: prajna-audit-queue (Module 28)
Step 4: SQS delivers batch of messages to Stream Processor Lambda
        → Lambda triggered by SQS Event Source Mapping
        → Reads change event from message body
        → Extracts _prajna_ctx from the item payload
        → Redacts sensitive fields (phone, nationalId, aadhaar)
        → Constructs audit record with UUID, timestamps, old/new values
Step 5: Audit record written to Audit Log Table (imported from Module 5)
        → Append-only: Lambda IAM has PutItem only — no DeleteItem or UpdateItem
Step 6: Nightly: DynamoDB export-to-S3 runs
        → Exported to prajna-audit-archive-{accountId}
        → S3 lifecycle: Glacier after 12 months
        → Retained for 7 years
Step 7: Admin queries audit logs via /audit/logs
        → Audit Query Lambda reads from Audit Log Table
        → Filters by userId, resourceType, campus, date range
        → Returns paginated results
```

#### Dual-Pipeline Architecture (Update 2026-07)

The audit module operates two complementary, non-redundant pipelines:

1. **Pipeline A (Data-Change Forensics / `audit-consumer`)**
   - **Trigger:** DynamoDB Streams directly from faculty data tables.
   - **Role:** Answers *"What changed?"* by capturing the exact row-level before/after diff (old image vs new image).
   - **Storage:** Writes a `NormalizedAuditRecord` to the Prajna_Audit table and an immutable raw JSON stream to a 7-year WORM S3 bucket.

2. **Pipeline B (Business-Event Audit / `archive-handler`)**
   - **Trigger:** Structured `prajna.*` events placed on the M19 EventBridge Bus.
   - **Role:** Answers *"Who did what?"* by capturing semantic business operations with full actor identity (who made the request, their role, and campus).
   - **Storage:** Writes a `PrajnaAuditRecord` to the Prajna_Audit table and an immutable event JSON to a separate 7-year WORM S3 bucket.

*Note: The `/compliance/audit` API currently queries the business-event (Pipeline B) records, as they contain the necessary actor and campus mappings for RBAC filtering.*

#### Security Anomaly Detection Flow

```
Step 1: CloudWatch collects all Lambda and API Gateway logs
Step 2: Metric filters evaluate log patterns every minute
        → Pattern: "403" + "campus mismatch" → metric increment
        → Pattern: "SignIn Failed" > 10 in 1 min → metric increment
        → Pattern: "AccessDenied" from CloudTrail → metric increment
Step 3: CloudWatch Alarm breaches threshold
Step 4: SNS Security Alerts topic → Email to Admin
Step 5: Admin investigates via CloudWatch Logs Insights + X-Ray
```

---

## 5. Sequence Diagrams

### 5.1 Authentication & MFA Sequence

```mermaid
sequenceDiagram
    participant User
    participant APIGateway as API Gateway (Module 4)
    participant WAF as AWS WAF (Module 28)
    participant Cognito as AWS Cognito (Module 3)
    participant Service as Business Lambda

    User->>WAF: Login Request
    WAF->>WAF: Inspect request (SQLi, XSS, rate limit)
    WAF-->>APIGateway: Clean request passes

    APIGateway->>Cognito: Authenticate User (username + password)
    Cognito->>Cognito: Verify Credentials

    alt MFA Required (Director / Admin / IQAC / Pro VC)
        Cognito-->>User: Send OTP to registered device
        User->>Cognito: Submit OTP
        Cognito->>Cognito: Verify OTP
    end

    Cognito-->>APIGateway: JWT Token (with role + campus claims)
    APIGateway-->>User: JWT Token

    User->>WAF: API Request with JWT
    WAF->>WAF: Inspect (SQLi, XSS, rate check)
    WAF-->>APIGateway: Clean request passes
    APIGateway->>Cognito: Validate JWT
    Cognito-->>APIGateway: Token Valid (userId, role, campus)
    APIGateway->>Service: Forward with user context
    Service-->>APIGateway: Response
    APIGateway-->>User: Response
```

### 5.2 Audit Trail Sequence

```mermaid
sequenceDiagram
    autonumber
    participant User
    participant APIGateway as API Gateway
    participant Lambda as Business Lambda
    participant DDB as DynamoDB Faculty Tables (M5)
    participant EB as EventBridge Bus (M19)
    participant SQS as SQS Audit Queue (M28)
    participant AuditLambda as Audit Event Processor (M28)
    participant AuditTable as Audit Log Table (M5 — imported)
    participant S3 as S3 Audit Archive (M28)

    User->>APIGateway: Submit Data Change (e.g., add publication)
    APIGateway->>Lambda: Forward (with userId, role, campus context)
    Lambda->>DDB: PutItem
    DDB-->>Lambda: Confirm write
    Lambda->>EB: Publish Business Event (e.g., PublicationApproved)
    Lambda-->>APIGateway: Success
    APIGateway-->>User: Confirm completion

    EB->>SQS: Route to prajna-audit-queue
    SQS->>AuditLambda: Trigger Lambda (batch of SQS messages)
    loop For each SQS Message
        AuditLambda->>AuditLambda: 1. Extract EventBridge business event
        AuditLambda->>AuditLambda: 2. Extract eventId, eventType, source, timestamp, payload
        AuditLambda->>AuditLambda: 3. Build audit record
        AuditLambda->>AuditTable: PutItem (append-only)
        AuditTable-->>AuditLambda: Confirm
    end
    AuditLambda-->>SQS: Delete processed batch messages

    Note over AuditTable, S3: Nightly at 2 AM IST
    AuditTable->>S3: DynamoDB native Export-to-S3
    S3->>S3: Lifecycle: Glacier after 12 months
```

### 5.3 Security Anomaly Detection Sequence

```mermaid
sequenceDiagram
    participant Attacker
    participant WAF as AWS WAF
    participant APIGateway as API Gateway
    participant CW as CloudWatch
    participant Alarm as CloudWatch Alarm
    participant SNS as SNS Security Alerts
    participant Admin

    Attacker->>WAF: Request with ' OR 1=1 in params
    WAF->>WAF: SQLi rule matches
    WAF-->>Attacker: 403 Blocked

    Attacker->>WAF: 1001 requests in 5 minutes
    WAF->>WAF: Rate-based rule triggered
    WAF-->>Attacker: 429 Blocked

    Note over CW, Alarm: Parallel monitoring path
    APIGateway->>CW: Log 403 / failed auth events
    CW->>CW: Metric filter: AuthFailures > 10 in 1 min
    CW->>Alarm: Alarm state → ALARM
    Alarm->>SNS: Publish alert
    SNS-->>Admin: Email notification with details
    Admin->>CW: Investigate via Logs Insights
```

---

## 6. Data Model

### Table 1: `prajna-audit-log`

This is the core audit table. It is **append-only** — the Stream Processor Lambda has `PutItem` only. No Lambda has `UpdateItem` or `DeleteItem` on this table.

#### DynamoDB Schema

| Attribute | Type | Role |
|-----------|------|------|
| `auditId` | String | **Partition Key** — UUID v4, unique per record |
| `timestamp` | String | **Sort Key** — ISO 8601 UTC, e.g., `2026-06-12T07:30:00.000Z` |
| `eventId` | String | Unique ID of the originating EventBridge event |
| `eventType` | String | The type of business event (e.g., `PublicationApproved`) |
| `source` | String | The module that generated the event (e.g., `M08-Research`) |
| `correlationId` | String | Trace ID for end-to-end traceability across modules |
| `payload` | Map | The complete raw business event payload |

#### Constraints
- `auditId` must be unique — generated as UUID v4 by Audit Event Processor Lambda
- `timestamp` is required on every record
- `eventType`, `source`, and `eventId` are mandatory
- Future phases may introduce schema validation and field redaction on the `payload`

#### Global Secondary Indexes (GSIs)

| GSI Name | PK | SK | Use Case |
|----------|----|----|----------|
| `bySource-index` | `source` | `timestamp` | All actions originating from a specific module |
| `byEventType-index` | `eventType` | `timestamp` | All occurrences of a specific business event |
| `byCorrelationId-index` | `correlationId` | `timestamp` | Trace a full request across modules |

---

### Table 2: `prajna-security-config`

Stores WAF rule versions, throttle limits per role, and MFA enforcement flags. Allows dynamic config changes without CDK redeployment.

#### DynamoDB Schema

| Attribute | Type | Role |
|-----------|------|------|
| `configKey` | String | **Partition Key** — e.g., `THROTTLE_FACULTY`, `MFA_REQUIRED_ROLES`, `WAF_RATE_LIMIT` |
| `configValue` | Map | The config values (e.g., `{ rateLimit: 100, burstLimit: 200 }`) |
| `description` | String | Human-readable description of what this config controls |
| `updatedAt` | String | ISO 8601 timestamp of last update |
| `updatedBy` | String | Admin userId who last changed it |
| `version` | Number | Increments on every update for audit purposes |

#### Default Config Values

| configKey | configValue |
|-----------|-------------|
| `THROTTLE_FACULTY` | `{ rateLimit: 100, burstLimit: 200 }` |
| `THROTTLE_HOD` | `{ rateLimit: 200, burstLimit: 400 }` |
| `THROTTLE_DIRECTOR` | `{ rateLimit: 300, burstLimit: 500 }` |
| `THROTTLE_ADMIN` | `{ rateLimit: 500, burstLimit: 1000 }` |
| `MFA_REQUIRED_ROLES` | `{ roles: ["Director", "ProVC", "IQAC", "Admin"] }` |
| `WAF_RATE_LIMIT_PER_IP` | `{ requestsPerFiveMin: 1000 }` |

---

### TypeScript Interfaces

```typescript
interface AuditRecord {
  auditId: string;            // UUID v4 — partition key
  timestamp: string;          // ISO 8601 UTC — sort key
  userId: string;             // Who performed the action
  userRole: 'Faculty' | 'HoD' | 'Director' | 'Admin' | 'IQAC' | 'ProVC';
  campus: 'BLR' | 'VZG' | 'HYD';
  action: 'CREATE' | 'UPDATE' | 'DELETE';
  resourceType: string;       // 'Publication' | 'FDP' | 'Award' | 'Profile' etc.
  resourceId: string;         // ID of the changed resource
  moduleName: string;         // Which module owned the resource
  entityId: string;           // Alias for resourceId (supports access pattern)
  oldValue: Record<string, unknown> | null;
  newValue: Record<string, unknown> | null;
  sourceIp: string;           // IP from API Gateway context
  userAgent: string;          // Browser/device info
  sessionId: string;          // Cognito session ID
  correlationId: string;      // End-to-end trace ID
  eventId: string;            // DynamoDB Stream event ID
}

interface SecurityConfig {
  configKey: string;
  configValue: Record<string, unknown>;
  description: string;
  updatedAt: string;
  updatedBy: string;
  version: number;
}

// Context embedded in every DynamoDB item by business Lambdas
// Agreed standard with Module 4 owner
interface PrajnaContext {
  userId: string;
  userRole: string;
  campus: string;
  sessionId: string;
  sourceIp: string;
  correlationId: string;
}
```

---

## 7. API Design

### Endpoints

| Method | Endpoint | Description | Auth | Who Can Call |
|--------|----------|-------------|------|-------------|
| `GET` | `/audit/logs` | Query audit logs with filters | JWT | Admin (all), IQAC (own campus) |
| `GET` | `/audit/logs/{auditId}` | Get a specific audit record | JWT | Admin, IQAC |
| `GET` | `/audit/reports` | Generate compliance report for a date range | JWT | Admin, IQAC, Director (own school) |
| `POST` | `/audit/export` | Trigger S3 export for a date range | JWT | Admin only |
| `GET` | `/security/config` | Get current security config values | JWT | Admin only |
| `PUT` | `/security/config/{key}` | Update a security config value | JWT | Admin only |

---

### Endpoint Specifications

#### GET /audit/logs

**Query Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `startDate` | String (ISO 8601) | ✅ Yes | Start of date range |
| `endDate` | String (ISO 8601) | ✅ Yes | End of date range (max 1 year range) |
| `userId` | String | ❌ No | Filter by specific faculty member |
| `campus` | String | ❌ No | Filter by campus (`BLR` / `VZG` / `HYD`) |
| `resourceType` | String | ❌ No | Filter by resource type |
| `action` | String | ❌ No | Filter by action (`CREATE` / `UPDATE` / `DELETE`) |
| `nextToken` | String | ❌ No | Pagination token from previous response |
| `limit` | Number | ❌ No | Max records per page (default: 50, max: 100) |

**Sample Response:**
```json
{
  "records": [
    {
      "auditId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "timestamp": "2026-06-12T07:30:00.000Z",
      "userId": "FAC-2024-BLR-042",
      "userRole": "Faculty",
      "campus": "BLR",
      "action": "CREATE",
      "resourceType": "Publication",
      "resourceId": "PUB-9182",
      "moduleName": "research",
      "oldValue": null,
      "newValue": {
        "title": "Deep Learning in Education",
        "doi": "10.1234/example",
        "status": "pending"
      },
      "sourceIp": "103.x.x.x",
      "correlationId": "trace-abc-123"
    }
  ],
  "count": 1,
  "nextToken": "eyJ..."
}
```

---

#### GET /audit/reports

**Query Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `startDate` | String | ✅ Yes | Report start date |
| `endDate` | String | ✅ Yes | Report end date |
| `campus` | String | ❌ No | Filter by campus |
| `department` | String | ❌ No | Filter by department |
| `reportType` | String | ❌ No | `NAAC` / `SUMMARY` / `FULL` (default: SUMMARY) |

**Sample Response:**
```json
{
  "reportId": "REP-2026-06-001",
  "generatedAt": "2026-06-12T12:00:00Z",
  "generatedBy": "ADMIN-001",
  "period": {
    "startDate": "2026-01-01",
    "endDate": "2026-06-12"
  },
  "summary": {
    "totalAuditRecords": 12500,
    "byAction": {
      "CREATE": 5200,
      "UPDATE": 6800,
      "DELETE": 500
    },
    "byResourceType": {
      "Publication": 3200,
      "FDP": 1800,
      "Profile": 4100,
      "Award": 900
    },
    "byCampus": {
      "BLR": 4500,
      "VZG": 4000,
      "HYD": 4000
    }
  },
  "reportStatus": "COMPLETED"
}
```

---

### Access Permissions Matrix

| Endpoint | Faculty | HoD | Director | IQAC | Pro VC | Admin |
|----------|---------|-----|----------|------|--------|-------|
| `GET /audit/logs` | ❌ | ❌ | ❌ | ✅ Own campus | ✅ Own campus | ✅ All |
| `GET /audit/logs/{auditId}` | ❌ | ❌ | ❌ | ✅ | ✅ | ✅ |
| `GET /audit/reports` | ❌ | ❌ | ✅ Own school | ✅ Own campus | ✅ Own campus | ✅ All |
| `POST /audit/export` | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| `GET /security/config` | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| `PUT /security/config/{key}` | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |

---

### Error Handling

| Code | Error | When It Happens | What to Return |
|------|-------|----------------|---------------|
| `400` | Bad Request | Missing `startDate` / `endDate`, date range > 1 year, invalid `resourceType` | `{ error: "Bad Request", message: "startDate and endDate are required", correlationId: "..." }` |
| `401` | Unauthorized | JWT missing, expired, or malformed | `{ error: "Unauthorized", message: "Valid JWT token required" }` |
| `403` | Forbidden | Faculty/HoD trying to access audit endpoints | `{ error: "Forbidden", message: "Insufficient permissions for this resource" }` |
| `404` | Not Found | Specific `auditId` does not exist | `{ error: "Not Found", message: "Audit record not found" }` |
| `429` | Too Many Requests | API Gateway throttle limit exceeded | `{ error: "Too Many Requests", message: "Rate limit exceeded. Retry after 60 seconds" }` |
| `500` | Internal Error | Lambda error, DynamoDB unavailable | `{ error: "Internal Error", correlationId: "...", message: "Please contact support" }` |

> **Rule:** Never expose internal stack traces or DynamoDB error messages to the caller. Log details to CloudWatch, return only `correlationId` to the user.

---

## 8. Technology Choices

| Area | Choice | Why | Alternatives Considered |
|------|--------|-----|------------------------|
| API Protection | **AWS WAF v2** | Blocks SQLi, XSS, bot traffic, and rate abuse before reaching Lambda. Native API Gateway integration, zero latency overhead at Lambda level. Managed rule groups maintained by AWS. | Third-party WAF (e.g., Cloudflare) — rejected, violates serverless-only constraint |
| Rate Limiting | **API Gateway Usage Plans** | Per-role throttling after WAF passes the request. Works with Cognito user groups. | Application-level throttling in Lambda — rejected, adds code to every Lambda |
| MFA Enforcement | **AWS Cognito MFA** | Native to Cognito, enforced at authentication time, zero extra code in API layer. | Custom OTP service — rejected, unnecessary complexity |
| Audit Capture | **DynamoDB Streams** | Passive capture — business modules write nothing extra. Zero coupling. Automatic for every DynamoDB write. | Synchronous audit API call — rejected, couples audit to business flow; an audit failure could break faculty operations |
| Event Buffering | **Amazon SQS** | Reliable delivery, built-in retry, DLQ for failed events. Decouples stream processor from audit write. | Direct Lambda trigger from Stream — acceptable, but SQS adds resilience |
| Audit Storage | **DynamoDB (append-only)** | Fast writes, GSI-based queries for compliance lookups. IAM policy enforces no deletes. | Aurora Serverless — considered for complex joins but DynamoDB + GSIs is sufficient; Aurora adds cost |
| Long-term Archive | **S3 + Glacier lifecycle** | Cost-effective for 7-year retention. DynamoDB native export-to-S3. | DynamoDB only — too expensive for 7-year cold storage at scale |
| IAM Policy Pattern | **CDK PolicyDocument constructs** | Reusable across all 30 modules. Other module owners import the construct — consistency guaranteed. | Inline Lambda IAM policies — rejected, leads to 30 different interpretations |
| Account Security Logging | **AWS CloudTrail** | Records every AWS API call in the account. Detects IAM misuse, unauthorized resource access. | Manual logging only — insufficient for security investigations |
| Anomaly Detection | **CloudWatch Metric Filters + Alarms** | Zero-code filtering on existing logs. Alarms fire automatically when patterns breach thresholds. | Third-party SIEM — rejected, violates constraint |

---

## 9. Security Considerations

### 9.1 WAF Rules — What Gets Blocked

| Rule | Blocks | Example |
|------|--------|---------|
| `AWSManagedRulesSQLiRuleSet` | SQL injection | `' OR 1=1`, `DROP TABLE` in any request param |
| `AWSManagedRulesCommonRuleSet` | XSS, common web attacks | `<script>alert(1)</script>` in request body |
| `AWSManagedRulesKnownBadInputsRuleSet` | Known malicious patterns, log4j exploits | `${jndi:ldap://...}` |
| Rate-based rule | IP flood (> 1000 req / 5 min) | Brute force, DDoS attempts |

**WAF Deployment Strategy:**
1. Deploy in `COUNT` mode first (logs but doesn't block) for 1 week
2. Review CloudWatch WAF logs for false positives
3. Switch to `BLOCK` mode once confirmed no legitimate traffic is affected

---

### 9.2 Authentication & Authorization

- All `/audit/*` and `/security/*` endpoints require a valid Cognito JWT
- Lambda Authorizer (Module 4) validates the JWT and extracts `role` and `campus` claims
- Campus-level isolation enforced: IQAC at BLR cannot query audit records for VZG (filtered by `campus` claim)
- Stream Processor Lambda has no public endpoint — triggered only by DynamoDB Streams, not accessible externally

---

### 9.3 IAM Least Privilege — Lambda Roles

| Lambda | Allowed Actions | Denied |
|--------|----------------|--------|
| Stream Processor | `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:GetQueueAttributes` on audit SQS queue; `dynamodb:PutItem` on audit table | `DeleteItem`, `UpdateItem`, `Scan` on audit table; no direct DynamoDB Stream permissions (EventBridge handles the stream) |
| Audit Query Lambda | `dynamodb:Query`, `dynamodb:GetItem` on audit table | `PutItem`, `DeleteItem`, `UpdateItem` |
| Security Config Lambda | `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:UpdateItem` on security-config table | Access to audit table |
| WAF Config Lambda | `wafv2:UpdateWebACL`, `wafv2:GetWebACL` | `wafv2:DeleteWebACL` |

---

### 9.4 Data Privacy

- `oldValue` and `newValue` may contain personal faculty data
- Fields `phone`, `nationalId`, `aadhaar` must be replaced with `"[REDACTED]"` before writing to audit table
- Passwords, JWT tokens, MFA codes must never appear in any audit record
- Audit logs are accessible only to Admin, IQAC, Director roles — never to Faculty or HoD

---

### 9.5 Audit Immutability

- Audit Log table IAM: only Stream Processor Lambda has `PutItem`; no Lambda anywhere in the system has `DeleteItem` or `UpdateItem` on this table
- DynamoDB Point-in-Time Recovery (PITR) enabled — 35-day recovery window
- S3 archive bucket has Object Lock enabled — records in Glacier cannot be deleted within retention period

---

### 9.6 Security Access Matrix

| Activity | Faculty | HoD | Director | IQAC | Pro VC | Admin |
|----------|---------|-----|----------|------|--------|-------|
| Login | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| MFA Required | ❌ Optional | ❌ Optional | ✅ | ✅ | ✅ | ✅ |
| View Audit Logs | ❌ | ❌ | ❌ | ✅ Own campus | ✅ Own campus | ✅ All |
| View Compliance Reports | ❌ | ❌ | ✅ Own school | ✅ Own campus | ✅ Own campus | ✅ All |
| Export Audit Logs to S3 | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| Modify Security Config | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |

---

### 9.7 Anomaly Detection Rules

| Anomaly | Detection Method | Alert |
|---------|-----------------|-------|
| > 10 failed Cognito logins in 1 minute | CloudWatch metric filter on Cognito logs | SNS → Admin email |
| Faculty accessing another campus's data (403 with campus mismatch) | CloudWatch metric filter on API logs | SNS → Admin email |
| Admin account login outside 6 AM–10 PM IST | CloudWatch metric filter on Cognito login timestamps | SNS → Architect email |
| IAM AccessDenied event in CloudTrail | CloudWatch metric filter on CloudTrail logs | SNS → Architect email |
| Audit table write failure (Stream Processor error) | CloudWatch Lambda error rate alarm | SNS → Admin + Module 28 owner |

---

## 10. Testing Strategy

| Type | What to Test | Tool |
|------|-------------|------|
| Unit | Stream Processor Lambda: given a DynamoDB Stream event, produces correct audit record | Jest |
| Unit | Sensitive field masking: `phone`, `nationalId` replaced with `[REDACTED]` | Jest |
| Unit | Audit Query Lambda: date range > 1 year is rejected with 400 | Jest |
| Unit | Audit Query Lambda: Faculty JWT receives 403 | Jest |
| Unit | Security Config Lambda: invalid configKey returns 404 | Jest |
| Integration | DynamoDB Stream → Lambda trigger fires in dev environment | CDK deploy + manual trigger |
| Integration | Audit Query Lambda returns correct records filtered by `userId` + date range | Jest + DynamoDB local |
| Integration | SQS DLQ receives message when Audit Lambda fails | Jest + mock failure injection |
| E2E | Faculty submits publication → audit record appears in Audit Log table within 5 seconds | Postman + manual check |
| E2E | Admin calls `GET /audit/logs?userId=FAC-001&startDate=...` → correct records returned | Postman |
| Security | WAF blocks request with `' OR 1=1 --` in query param | Postman with crafted payload |
| Security | WAF blocks request with `<script>alert(1)</script>` in body | Postman with crafted payload |
| Security | Faculty JWT calling `GET /audit/logs` → expect 403 | Jest / Postman |
| Security | IQAC from BLR querying VZG campus data → expect 403 | Postman |
| Resilience | Simulate DynamoDB Streams lag: verify IteratorAge CloudWatch alarm fires | Manual test in dev |
| Resilience | Stream Processor Lambda fails → verify message goes to DLQ → retry succeeds | Manual test in dev |

---

## 11. CDK / Infrastructure

### AWS Resources

| Resource | Name | Owner / Notes |
|----------|------|---------------|
| WAF Web ACL | `prajna-waf-web-acl` | **Module 28 creates** — Protects API Gateway |
| WAF Association | — | **Module 28 creates** — Attaches Web ACL to API Gateway Stage ARN (imported from M4) |
| DynamoDB Table | `prajna-audit-log` | **Module 5 (Harini) creates and exports ARN** — Module 28 imports `prajna-audit-table-arn` via `Fn.importValue` |
| DynamoDB Table | `prajna-security-config` | **Module 28 creates** — Security configuration storage |
| SQS Queue | `prajna-audit-queue` | **Module 28 creates** — Buffers audit events from EventBridge (M19) |
| SQS Dead Letter Queue | `prajna-audit-dlq` | **Module 28 creates** — Receives failed events after 3 retries |
| Lambda | `prajna-28-stream-processor` | **Module 28 creates** — Consumes SQS queue, writes to audit table |
| Lambda | `prajna-28-audit-query` | **Module 28 creates** — Serves `GET /audit/logs` and `/audit/reports` |
| Lambda | `prajna-28-security-config` | **Module 28 creates** — Serves `GET/PUT /security/config` |
| S3 Bucket | `prajna-audit-archive-{accountId}` | **Module 28 creates** — 7-year audit log archive with Glacier lifecycle |
| CloudTrail | `prajna-cloudtrail` | **Module 28 creates** — Account-level AWS API activity logging |
| SNS Topic | `prajna-security-alerts` | **Module 28 creates** — Security anomaly email notifications |
| CloudWatch Alarms | Multiple | **Module 28 creates** — One alarm per anomaly pattern defined in Section 9.7 |
| IAM Roles + Policies | Multiple | **Module 28 creates** — Least-privilege role per Lambda type; exported as CDK constructs |

---

### CDK Stack Design

```typescript
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import { DynamoEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { Fn, Duration, RemovalPolicy } from 'aws-cdk-lib';

export class PrajnaSecurityAuditStack extends cdk.Stack {

  // ─────────────────────────────────────────
  // 1. WAF Web ACL
  // ─────────────────────────────────────────
  const webAcl = new wafv2.CfnWebACL(this, 'PrajnaWafWebAcl', {
    name: 'prajna-waf-web-acl',
    scope: 'REGIONAL',
    defaultAction: { allow: {} },
    visibilityConfig: {
      cloudWatchMetricsEnabled: true,
      metricName: 'prajna-waf-metrics',
      sampledRequestsEnabled: true,
    },
    rules: [
      {
        name: 'AWSManagedRulesSQLiRuleSet',
        priority: 1,
        overrideAction: { none: {} },
        statement: {
          managedRuleGroupStatement: {
            vendorName: 'AWS',
            name: 'AWSManagedRulesSQLiRuleSet',
          },
        },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: 'SQLiRuleMetric',
          sampledRequestsEnabled: true,
        },
      },
      {
        name: 'AWSManagedRulesCommonRuleSet',
        priority: 2,
        overrideAction: { none: {} },
        statement: {
          managedRuleGroupStatement: {
            vendorName: 'AWS',
            name: 'AWSManagedRulesCommonRuleSet',
          },
        },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: 'CommonRuleSetMetric',
          sampledRequestsEnabled: true,
        },
      },
      {
        // Rate-based: block IP sending > 1000 req in 5 minutes
        name: 'RateBasedRule',
        priority: 3,
        action: { block: {} },
        statement: {
          rateBasedStatement: {
            limit: 1000,
            aggregateKeyType: 'IP',
          },
        },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: 'RateBasedRuleMetric',
          sampledRequestsEnabled: true,
        },
      },
    ],
  });

  // Attach WAF to API Gateway (ARN imported from Module 4)
  new wafv2.CfnWebACLAssociation(this, 'WafApiGatewayAssociation', {
    resourceArn: Fn.importValue('prajna-apigw-stage-arn'),
    webAclArn: webAcl.attrArn,
  });

  // ─────────────────────────────────────────
  // 2. Audit Log DynamoDB Table Reference (Imported from Module 5)
  // ─────────────────────────────────────────
  const auditTable = dynamodb.Table.fromTableArn(
    this, 
    'PrajnaAuditLogImported', 
    Fn.importValue('prajna-audit-table-arn')
  );


  // ─────────────────────────────────────────
  // 3. Security Config DynamoDB Table
  // ─────────────────────────────────────────
  const securityConfigTable = new dynamodb.Table(this, 'PrajnaSecurityConfig', {
    tableName: 'prajna-security-config',
    partitionKey: { name: 'configKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
  });

  // ─────────────────────────────────────────
  // 4. SQS Audit Queue + Dead Letter Queue
  // ─────────────────────────────────────────
  const auditDlq = new sqs.Queue(this, 'PrajnaAuditDlq', {
    queueName: 'prajna-audit-dlq',
    retentionPeriod: Duration.days(14),
  });

  const auditQueue = new sqs.Queue(this, 'PrajnaAuditQueue', {
    queueName: 'prajna-audit-queue',
    visibilityTimeout: Duration.seconds(60),
    deadLetterQueue: {
      queue: auditDlq,
      maxReceiveCount: 3,
    },
  });

  // ─────────────────────────────────────────
  // 5. S3 Audit Archive Bucket (7-year retention)
  // ─────────────────────────────────────────
  const auditArchiveBucket = new s3.Bucket(this, 'PrajnaAuditArchive', {
    bucketName: `prajna-audit-archive-${this.account}`,
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    versioned: true,
    encryption: s3.BucketEncryption.S3_MANAGED,
    lifecycleRules: [
      {
        transitions: [
          {
            storageClass: s3.StorageClass.INFREQUENT_ACCESS,
            transitionAfter: Duration.days(90),
          },
          {
            storageClass: s3.StorageClass.GLACIER,
            transitionAfter: Duration.days(365),
          },
        ],
        expiration: Duration.days(2557), // 7 years
      },
    ],
  });

  // ─────────────────────────────────────────
  // 6. AWS CloudTrail
  // ─────────────────────────────────────────
  new cloudtrail.Trail(this, 'PrajnaCloudTrail', {
    trailName: 'prajna-cloudtrail',
    bucket: auditArchiveBucket,
    s3KeyPrefix: 'cloudtrail',
    sendToCloudWatchLogs: true,
    cloudWatchLogsRetention: logs.RetentionDays.ONE_YEAR,
    includeGlobalServiceEvents: true,
    isMultiRegionTrail: false,
  });

  // ─────────────────────────────────────────
  // 7. SNS Security Alerts Topic
  // ─────────────────────────────────────────
  const securityAlertsTopic = new sns.Topic(this, 'PrajnaSecurityAlerts', {
    topicName: 'prajna-security-alerts',
    displayName: 'PRAJNA Security Alerts',
  });
  securityAlertsTopic.addSubscription(
    new subscriptions.EmailSubscription('admin@gitam.edu')
  );
  securityAlertsTopic.addSubscription(
    new subscriptions.EmailSubscription('architect@gitam.edu')
  );

  // ─────────────────────────────────────────
  // 8. Stream Processor Lambda (Consumes from SQS Queue)
  // ─────────────────────────────────────────
  const streamProcessorRole = new iam.Role(this, 'StreamProcessorRole', {
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    inlinePolicies: {
      AuditWritePolicy: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            actions: ['dynamodb:PutItem'],          // PutItem only — no UpdateItem, no DeleteItem
            resources: [auditTable.tableArn],
          }),
          new iam.PolicyStatement({
            actions: [
              'sqs:ReceiveMessage',
              'sqs:DeleteMessage',
              'sqs:GetQueueAttributes'
            ],
            resources: [auditQueue.queueArn],
          }),
        ],
      }),
    },
  });

  const streamProcessorFn = new lambda.Function(this, 'StreamProcessorFn', {
    functionName: 'prajna-28-stream-processor',
    runtime: lambda.Runtime.NODEJS_20_X,
    handler: 'index.handler',
    code: lambda.Code.fromAsset('lambda/stream-processor'),
    timeout: Duration.minutes(5),
    memorySize: 512,
    tracing: lambda.Tracing.ACTIVE,  // X-Ray always on
    role: streamProcessorRole,
    logGroup: new logs.LogGroup(this, 'StreamProcessorLogs', {
      logGroupName: '/prajna/28-security-audit/stream-processor',
      retention: logs.RetentionDays.ONE_YEAR,
    }),
    environment: {
      AUDIT_TABLE_NAME: auditTable.tableName,
      AUDIT_QUEUE_URL: auditQueue.queueUrl,
    },
  });

  // Event Source Mapping - Trigger Lambda from SQS Audit Queue
  const { SqsEventSource } = require('aws-cdk-lib/aws-lambda-event-sources');
  streamProcessorFn.addEventSource(new SqsEventSource(auditQueue, {
    batchSize: 10,
  }));


  // ─────────────────────────────────────────
  // 9. Audit Query Lambda
  // ─────────────────────────────────────────
  const auditQueryFn = new lambda.Function(this, 'AuditQueryFn', {
    functionName: 'prajna-28-audit-query',
    runtime: lambda.Runtime.NODEJS_20_X,
    handler: 'index.handler',
    code: lambda.Code.fromAsset('lambda/audit-query'),
    timeout: Duration.seconds(30),
    tracing: lambda.Tracing.ACTIVE,
    logGroup: new logs.LogGroup(this, 'AuditQueryLogs', {
      logGroupName: '/prajna/28-security-audit/audit-query',
      retention: logs.RetentionDays.ONE_YEAR,
    }),
    environment: {
      AUDIT_TABLE_NAME: auditTable.tableName,
    },
  });
  // Read-only access to audit table
  auditTable.grantReadData(auditQueryFn);

  // ─────────────────────────────────────────
  // 10. CloudWatch Anomaly Alarms
  // ─────────────────────────────────────────

  // Auth failure alarm (> 10 failures in 1 minute)
  const authFailureMetric = new cloudwatch.Metric({
    namespace: 'PRAJNA/Security',
    metricName: 'CognitoAuthFailures',
    period: Duration.minutes(1),
    statistic: 'Sum',
  });
  new cloudwatch.Alarm(this, 'AuthFailureAlarm', {
    alarmName: 'prajna-auth-failures-high',
    metric: authFailureMetric,
    threshold: 10,
    evaluationPeriods: 1,
    alarmDescription: 'More than 10 Cognito auth failures in 1 minute',
    alarmActions: [securityAlertsTopic],  // SNS topic — not the direct alarm action type; wrap with SnsAction
  });

  // ─────────────────────────────────────────
  // 11. CDK Stack Outputs (exported for other stacks)
  // ─────────────────────────────────────────
  new cdk.CfnOutput(this, 'AuditQueryFnArn', {
    exportName: 'prajna-audit-query-fn-arn',
    value: auditQueryFn.functionArn,
    description: 'Consumed by Module 26 (Command Centre) to query audit logs',
  });

  new cdk.CfnOutput(this, 'SecurityAlertsTopicArn', {
    exportName: 'prajna-security-alerts-topic-arn',
    value: securityAlertsTopic.topicArn,
    description: 'Consumed by Module 29 (Monitoring) for security alarm routing',
  });

  new cdk.CfnOutput(this, 'WafWebAclArn', {
    exportName: 'prajna-waf-web-acl-arn',
    value: webAcl.attrArn,
    description: 'WAF Web ACL ARN — referenced by Module 4',
  });
}
```

---

### Stack Outputs Summary

| Output Name | Value | Consumed By |
|-------------|-------|-------------|
| `prajna-audit-query-fn-arn` | Audit Query Lambda ARN | Module 26 (Command Centre) |
| `prajna-security-alerts-topic-arn` | SNS Topic ARN | Module 29 (Monitoring) |
| `prajna-waf-web-acl-arn` | WAF Web ACL ARN | Module 4 (API Gateway) |


---

## 12. Risks & Mitigation

| Risk | Impact | Mitigation |
|------|--------|-----------|
| DynamoDB Streams Lambda falls behind during bulk import (Module 30 loading 5000 records) | Audit records delayed (not lost — stream has 24hr retention) | Configure `ParallelizationFactor: 5` on stream event source; set CloudWatch alarm on `IteratorAge > 60s` |
| WAF rule blocks legitimate faculty request (false positive) | Faculty cannot use PRAJNA | Deploy WAF in `COUNT` mode first for 1 week; review logs before switching to `BLOCK` mode |
| Module 5 adds a new DynamoDB table without notifying Module 28 | That table's changes are never audited | Document as integration contract in both LLDs; Module 5 owner must raise PR notification to Module 28 when adding tables |
| `_prajna_ctx` attribute not embedded by a business Lambda | Audit record has no actor identity (`userId` = unknown) | Validate context presence in Stream Processor Lambda; log warning + set `userId = 'UNKNOWN'`; alarm on UNKNOWN count > 0 |
| Audit log table grows very large (millions of records) | Query performance degrades; GSI costs increase | Export records older than 2 years to S3 monthly; remove from DynamoDB after export |
| SNS alert email goes unread by Admin | Security anomaly not investigated | Set up a dedicated security alerts inbox monitored by architect and Admin; escalate to WhatsApp (via Module 16) if unread > 30 min |
| Unauthorized access to audit logs | Privacy and compliance violation | Audit table IAM strictly read-only for Query Lambda; Admin-only endpoints at API Gateway level; IQAC filtered by campus claim |
| Stream Processor Lambda fails permanently | Events go to DLQ; audit gap | CloudWatch alarm on DLQ depth > 0 → SNS alert; SRE manually replays DLQ messages after fix |
| SQS queue backlog builds up | Audit processing delayed | CloudWatch alarm on `ApproximateNumberOfMessagesVisible > 1000`; Lambda auto-scales to handle backlog |

---

## 13. Milestones & Timeline

| Week | Deliverable |
|------|-------------|
| Week 1–2 | LLD complete and approved by mentor. Audit record schema finalized. IAM policy constructs designed. WAF rule list agreed with architect. |
| Week 3–4 | CDK stack scaffolded. Audit Log table, Security Config table, SQS queue, S3 archive bucket created in dev. SNS topic live. |
| Week 5–6 | Stream Processor Lambda implemented and unit tested. Subscribed to Module 5 test streams. Audit records appearing in table for test events. WAF deployed in COUNT mode. |
| Week 7–8 | Audit Query Lambda implemented. `/audit/logs` and `/audit/reports` endpoints live and tested. WAF switched to BLOCK mode after log review. CloudTrail enabled. |
| Week 9–10 | Security anomaly CloudWatch metric filters and alarms live. Full integration with Module 4 (WAF attached to API Gateway). Integration with Module 17 (audit query working). |
| Week 11–12 | E2E test: faculty submits publication → audit record appears within 5s → Admin queries it → compliance report generated. Final CDK exports verified. Documentation complete. |

---

## 14. Open Questions

1. **MFA scope:** Should MFA be enforced only for Admin and Director roles, or also for HoD? The HLD says "Admin roles" but HoD approves sensitive data — confirm with architect before Week 3.

2. **Context propagation standard:** To enrich audit records with `userId`, `role`, `campus` from the JWT, every business Lambda must embed a `_prajna_ctx` attribute in DynamoDB items before writing. What is the agreed attribute name and structure? Confirm with Module 4 owner (Neha) before Week 3 — this is a blocking dependency.

3. **Audit old/new value scope:** DynamoDB Streams can include full old and new images of an item. Faculty profile items can be large (many fields). Should we store full images or only changed fields? Full images are more useful for compliance but increase storage costs. Confirm with architect.

4. **WAF rate limits per role:** Proposed values: Faculty = 100 req/min, HoD = 200 req/min, Director = 300 req/min, Admin = 500 req/min. Confirm with architect before CDK deployment in Week 3.

5. **Module 5 stream ARN export standard:** Stream Processor Lambda needs DynamoDB Stream ARNs for all faculty data tables. What is the agreed CDK output name format for Module 5 to export these? Proposed: `prajna-{tablename}-table-stream-arn`. Confirm with Module 5 owner (Harini).

6. **Retention period:** HLD says 7 years for original files. Does the same 7-year requirement apply to audit log records in DynamoDB (before export to S3)? Or can DynamoDB records be removed after 2 years once archived in S3? Confirm with architect for cost optimization.

---

## 15. Self-Assessment — Amazon Leadership Principles

| # | Leadership Principle | Demonstrated / Need to Work On | Example from This LLD |
|---|---------------------|--------------------------------|----------------------|
| 1 | **Customer Obsession** | Demonstrated | My customers are IQAC officers who need to find all changes to a faculty's records in seconds during an inspection. I designed the `byUserId-index` and `byCampus-index` GSIs specifically so that query takes milliseconds, not minutes. |
| 2 | **Ownership** | Demonstrated | Took end-to-end ownership of both security enforcement and audit trail — not just the data layer but also WAF, CloudTrail, IAM constructs that protect every other module. |
| 3 | **Invent and Simplify** | Demonstrated | Instead of building an audit API that other modules must call (complex, coupling), I used DynamoDB Streams so audit capture is automatic and passive — zero extra code needed from 30 other module owners. |
| 4 | **Are Right, A Lot** | Need to Work On | Made initial decision to not include WAF — realized after review it is explicitly required by the HLD. Need to validate decisions against source documents more carefully. |
| 5 | **Learn and Be Curious** | Demonstrated | Learned DynamoDB Streams internals, WAF rule types, CloudTrail configuration, and S3 Glacier lifecycle policies — none of which I knew before this module. |
| 6 | **Hire and Develop the Best** | Need to Work On | Need to coordinate better with Module 4 (Neha) and Module 5 (Harini) on integration contracts — context propagation and stream ARN exports are blocking dependencies that need early alignment. |
| 7 | **Insist on the Highest Standards** | Demonstrated | Refused to allow any Lambda to have `DeleteItem` permission on the audit table — even for cleanup purposes. The append-only constraint is non-negotiable for compliance. |
| 8 | **Think Big** | Demonstrated | The IAM CDK constructs I define become infrastructure-wide standards used by all 30 modules. This module's security patterns will apply to the entire PRAJNA platform. |
| 9 | **Bias for Action** | Demonstrated | Proposed specific WAF rule values, throttle limits, and anomaly detection thresholds in the LLD rather than leaving them as open questions — gives the team something concrete to react to. |
| 10 | **Frugality** | Demonstrated | Used DynamoDB PAY_PER_REQUEST billing so the audit table costs nothing during development; used Glacier lifecycle to minimize 7-year storage costs. |
| 11 | **Earn Trust** | Need to Work On | Need to communicate integration contracts (context propagation, stream ARN export) to Module 4 and Module 5 owners early rather than waiting for integration week. |
| 12 | **Dive Deep** | Demonstrated | Investigated DynamoDB Streams IteratorAge behavior — found that under bulk import load, the stream can fall behind by minutes. Added parallelization factor and CloudWatch alarm to address this. |
| 13 | **Have Backbone; Disagree and Commit** | Demonstrated | Initially suggested audit logging via synchronous API call (simpler to implement). After reviewing the reliability risk (audit failure could break faculty operations), switched to async DynamoDB Streams pattern and committed fully. |
| 14 | **Deliver Results** | Demonstrated | LLD covers all 15 sections with specific, buildable designs — data model, CDK code, API contracts, test cases, risk mitigations. Ready for mentor review and approval. |

### Top 3 I Demonstrated
1. **Invent and Simplify** — DynamoDB Streams passive capture eliminates coupling across 30 modules
2. **Insist on the Highest Standards** — Append-only IAM constraint on audit table is non-negotiable
3. **Think Big** — IAM constructs become platform-wide security standards

### Top 3 I Need to Work On
1. **Are Right, A Lot** — Validate major design decisions against HLD before finalizing
2. **Earn Trust** — Communicate integration contracts to dependent module owners earlier
3. **Hire and Develop the Best** — Collaborate more proactively with Module 4 and Module 5 owners

---

## 16. References

- [HLD] PRAJNA High-Level Design Document v1.0 — April 2026
- [Domain Overview] PRAJNA Cross-Cutting Domain Overview v1.0 — June 2026
- [LLD Template] PRAJNA Low-Level Design Document Template v1.0
- [AWS Docs] DynamoDB Streams: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Streams.html
- [AWS Docs] AWS WAF v2: https://docs.aws.amazon.com/waf/latest/developerguide/waf-chapter.html
- [AWS Docs] Amazon Cognito MFA: https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-mfa.html
- [AWS Docs] AWS CloudTrail: https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-user-guide.html
- [AWS Docs] DynamoDB Export to S3: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/DataExport.html
- [AWS CDK] WAF v2 Construct: https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_wafv2-readme.html
- [AWS CDK] TypeScript API Reference: https://docs.aws.amazon.com/cdk/api/v2/docs/aws-construct-library.html
- PRAJNA Project Requirements Document

---

*PRAJNA — प्रज्ञा | Module 28 — Security & Audit Trail*
*Super-30 — Building industry-ready engineers through real-world experience*
