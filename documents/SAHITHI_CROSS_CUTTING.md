# BL Layer Integration Brief — Sahithi Ghali (Cross-Cutting Modules)

**From:** Komma Bhanu Teja (BL Layer Lead, Modules 13–18)
**Date:** 2026-06-28
**For your modules:** M28 (Security & Audit Trail), M29 (Monitoring & Observability), M30 (Data Migration Tools)

---

## Why this doc exists

You own 3 cross-cutting modules that touch every other module's data, runtime, and lifecycle. This document gives you everything you need from the BL layer (M13–M18) — what we already provide, what we need from you, and how to wire it together. It's organized per-module so you can act on each independently.

---

## Quick context — what the BL layer is

| Module | Owner | What it does | Lambdas | Tables | Bus events emitted |
|---|---|---|---|---|---|
| **M13** Approval Workflow | Bhanu (me) | Multi-step approvals (HoD → Director), escalation, audit log | 8 | `Prajna_Approvals` | `ApprovalStarted`, `ApprovalActionSubmitted`, `ApprovalEscalated`, `ApprovalReminderSent`, `ApprovalFinalized`, `ApprovalResubmitted` |
| **M14** Score Engine | Santosh | Computes PRAJNA score from approved evidence | 2 | `Prajna_Scores` | `ScoreRecalculated` |
| **M15** Leaderboard | Bhavesh | Department / school / campus rankings | 3 | `Prajna_Scores` (read) | `LeaderboardUpdated` |
| **M16** Notification Engine | Harshitha Yadav | Routes events to email/SMS/WhatsApp/in-app | 5 | `Prajna_Notifications` | `NotificationDelivered` |
| **M17** Report Generator | Narendra | NAAC/NBA/NIRF reports → PDF + Excel → S3 | 5 | `Prajna_Approvals` (read) + S3 | (none — read-only) |
| **M18** APAR | Vindya | Annual appraisal lifecycle | 9 | `Prajna_Approvals` | `AppraisalCycleCompleted` |

All 6 modules:
- Talk to each other ONLY via EventBridge (`prajna-event-bus`) or REST — never by importing
- Use `src/shared/auth.ts` for Cognito JWT claim extraction
- Are deployed as independent CDK stacks (`lib/modules/*-stack.ts`)
- Currently deploy-tested on AWS — full M13 → M14 → M15 → M16 chain verified live

---

# Module 28 — Security & Audit Trail

## What BL already does that helps you

### 1. M13 has a built-in immutable audit log
Every approval request stores a per-action audit trail directly in the DynamoDB item:

```ts
auditLog: [
  { actorId, role, action, previousStatus, newStatus, timestamp, comments }
]
```

Every state change is appended. This is the **source-of-truth audit log** for approvals — you can stream it via DynamoDB Streams or query it directly.

### 2. All BL EventBridge events are inherently audit signals
Every meaningful state change emits a typed event on `prajna-event-bus`. They're already structured, timestamped, and include the actor:

| Event source | Detail-type | What it audits |
|---|---|---|
| `prajna.approval` | `ApprovalStarted` | Faculty submitted evidence for approval |
| `prajna.approval` | `ApprovalActionSubmitted` | HoD/Director approved/rejected/returned |
| `prajna.approval` | `ApprovalEscalated` | Deadline missed → escalated to next level |
| `prajna.approval` | `ApprovalFinalized` | Final outcome (APPROVED / REJECTED) |
| `prajna.approval` | `ApprovalResubmitted` | Faculty resubmitted after RETURNED |
| `prajna.score` | `ScoreRecalculated` | Score changed (with delta) |
| `prajna.leaderboard` | `LeaderboardUpdated` | Ranking changed |
| `prajna.apar` | `AppraisalCycleCompleted` | APAR finalized for a faculty/year |

**Recommendation:** create a single audit-archival Lambda subscribed to all `prajna.*` events. Drop them into a partitioned S3 audit bucket (immutable, lifecycle-policied) for compliance retention.

### 3. Least-privilege IAM is already applied
We fixed this earlier — M13 and M18 read-only Lambdas use `grantReadData` (not `grantReadWriteData`). Lambda role policies on M13/M14/M15/M16/M17/M18 are scoped to:
- Only the table(s) each function needs
- Only `PutEvents` on the bus for functions that emit
- M16: SES `SendEmail` is restricted via `ses:FromAddress` condition; SNS `Publish` is restricted via `sns:Protocol = sms`

You can audit these in CloudFormation outputs or via `aws iam list-attached-role-policies`.

### 4. Auth claim shape is unified
All BL modules read auth via `src/shared/auth.ts`. The 3 fallback shapes it supports:
1. Flat authorizer keys (production — Module 3 Lambda Authorizer output)
2. JWT `claims.*` (raw Cognito tokens)
3. `custom:*` prefixed claims (local dev)

The single output is `{ userId, role, campus, departmentId }`. If you need to inspect or attest to auth flow, this is the only function to audit per request.

## What we need from you

### 1. A central audit-event consumer
We emit events but we don't archive them anywhere durable beyond CloudWatch logs (which expire). Please own a Lambda that:
- Subscribes to `prajna-event-bus` with a catch-all source pattern (`prajna.*`)
- Writes each event to S3 partitioned by `year/month/day/source/detailType`
- Has a DLQ
- Bucket has Object Lock + 7-year lifecycle (NAAC compliance need)

The HLD §7 already calls for an immutable audit trail via DynamoDB streams. EventBridge gives you a cleaner cross-module signal than streams alone, because all 6 BL modules and probably all 23 other modules emit events.

### 2. DynamoDB stream consumers for the 3 BL tables
| Table | Why stream it |
|---|---|
| `Prajna_Approvals` | Backup audit (catches direct mutations even if events fail) |
| `Prajna_Scores` | Score history → enables M14 `yearOnYearTrend` and M15 `percentileTrend` |
| `Prajna_Notifications` | Notification delivery audit |

The **scores stream** is particularly useful — it's the only path to historical score snapshots, which currently block M14/M15 trend fields.

### 3. Compliance reporting helper
NAAC reports need a "who did what when" answer for every approval. A simple cross-table query helper that joins:
- M13 audit log entries
- M14 score changes
- S3-archived events
…by `facultyId` and date range would unblock M17's NAAC Criterion-VII section.

---

# Module 29 — Monitoring & Observability

## What BL already does that helps you

### 1. CloudWatch alarms are wired on critical paths

| Module | Alarm | Threshold | Reason |
|---|---|---|---|
| **M13** | Escalation Lambda errors | 3+ errors in 15 min | Missed deadlines if cron breaks |
| **M14** | RecalculateScore DLQ | 1+ messages | Lost score updates |
| **M15** | LeaderboardUpdated DLQ | 1+ messages | Lost ranking updates |
| **M16** | Router Lambda errors | 1+ in 5 min | Notification delivery broken |
| **M16** | Notification DLQ | 1+ messages | Failed deliveries |
| **M17** | GenerateReport duration | ≥ 280s | Approaching 5-min Lambda timeout |

All alarms have `treatMissingData: NOT_BREACHING` — they won't false-positive in dev. None of them currently route anywhere; **we need you to wire them to a central SNS topic** (next section).

### 2. Structured logging
Most BL Lambdas log JSON with module + handler tags:
```json
{"level":"INFO","module":"leaderboard","handler":"updateLeaderboard","message":"..."}
```
Easy to parse via CloudWatch Insights — you can build module-attribution dashboards directly.

### 3. DLQs on every event-driven Lambda
- M14 `prajna-score-recalculate-dlq`
- M15 `prajna-leaderboard-score-recalculated-dlq`
- M16 `prajna-notification-dlq`
- M17 `prajna-report-on-approval-dlq`
- M18 has DLQs on its event-driven consumer

You can monitor `ApproximateNumberOfMessagesVisible` on each and treat any non-zero as a P1 signal.

## What we need from you

### 1. Central alarm SNS topic
We declare alarms but don't have a destination. Please publish a topic like `prajna-platform-alarms` we can use. Then we just need to add `alarm.addAlarmAction(new SnsAction(topic))` to each — one PR per BL module, fast.

### 2. CloudWatch dashboards per module
The HLD §4.10 calls for "CloudWatch dashboards for system health." Per-module dashboards we'd find useful:

| Widget | Metric | Period |
|---|---|---|
| Approvals/hour | `M13/CustomMetrics.ApprovalsStarted` | 1 hr |
| Score recalcs/hour | M14 `RecalculateScoreFn` invocations | 1 hr |
| Tier distribution | DynamoDB query on `Prajna_Scores` GSI2 | 1 hr |
| Notification delivery rate | M16 success vs DLQ | 5 min |
| Report generation latency | M17 `GenerateReport` p95 duration | 5 min |
| Leaderboard staleness | Time since last `LeaderboardUpdated` | 5 min |

We're happy to expose custom metrics from Lambdas via `EMF` if you publish a schema.

### 3. X-Ray tracing
None of our 28 Lambdas have X-Ray enabled. If you give us a CDK aspect or context flag to turn it on globally, we'll adopt it across the 6 BL stacks. Important once cross-module event chains get long (today: M13 → M14 → M15 → M16 = 4 modules deep on one user action).

### 4. A "BL layer health" composite alarm
A single OK/ALARM signal combining:
- All 6 module Lambda error rates < 1%
- All 5 DLQs empty
- Latest score recalc < 1hr ago (proves the chain is alive)

This is the metric we'd want on the BL section of the platform dashboard.

---

# Module 30 — Data Migration Tools

## What BL already does that helps you

### 1. We don't import — we *consume*
BL is downstream of M7–M12 (Faculty Data). Once your migration backfills those modules' data, BL automatically picks up:
- Approved publications → M14 scores recompute on `ApprovalFinalized`
- Faculty profiles → M16 uses for notification routing
- Faculty roster → M15 ranks them

**Implication:** you don't need to talk to BL tables to migrate user-facing data. M7–M12 are your target.

### 2. We can absorb a backfill cleanly
M14 is idempotent — replaying an `ApprovalFinalized` event with the same `requestId` won't double-count (verified live in our integration tests). So if migration emits historic events to seed scores, no special handling needed on our side.

### 3. The `archived` data convention
HLD §4.9 says historic data (pre-2020) is imported as `Archived`. BL respects this:
- M13 ignores `Archived` items for new approvals
- M14 includes them in totals but flags them in breakdowns (TODO once we see real data)
- M15 includes them in leaderboards

If your migration scripts set a top-level `status: ARCHIVED` field, we'll handle it.

## What we need from you

### 1. Historical score archive seeder (HIGH-LEVERAGE)
**This single tool unblocks two BL features currently returning 0:**
- M14 `yearOnYearTrend` — needs prior-year `Prajna_Scores` items
- M15 `percentileTrend` — same

We need a migration script that, given historical evidence data per faculty, can write items like:

```
PK: FACULTY#FAC001
SK: SCORE#HISTORY#2024-25
totalScore: 78
tier: GOLD
breakdown: { research: 32, teaching: 20, ... }
academicYear: 2024-25
```

If you provide the writer, we wire M14/M15 to read it. This is the **highest-value cross-cutting deliverable** for BL.

### 2. Approval backfill mode
For migrated historic approvals, we'd like a script that:
- Writes `Prajna_Approvals` items directly with `overallStatus: APPROVED` and `status: ARCHIVED`
- Skips the workflow (no HoD/Director needed — historic decisions are already made)
- Optionally emits `ApprovalFinalized` events to populate downstream scores

The bulk-write logic needs to be in your tools (it's a one-shot, not a normal workflow). Happy to expose the table schema doc (already in [`docs/integration/M13_APPROVALS_TABLE_SPEC.md`](../integration/M13_APPROVALS_TABLE_SPEC.md)).

### 3. Excel template validators for BL-relevant fields
Migration spreadsheets that touch faculty evidence need validators for:
- `campus`: must be `BENGALURU` | `VIZAG` | `HYDERABAD` (UPPERCASE)
- `moduleId`: must be `research` | `teaching` | `awards` | `fdp` | `admin` | `apar` (lowercase, exact)
- `entityType`: free text but should match known shapes (`journal_publication`, `conference_paper`, etc.)

If `moduleId` is wrong, M14 silently scores 0 — caught it in testing. Your validator can prevent this class of bug entirely.

---

## Tables of contracts (so you don't need to read our code)

### EventBridge — full contract for events you'd consume

```ts
// prajna.approval / ApprovalFinalized (FROZEN v1.0)
{
  requestId: string;
  facultyId: string;
  moduleId: 'research' | 'teaching' | 'awards' | 'fdp' | 'admin' | 'apar';
  entityId: string;
  campus: 'BENGALURU' | 'VIZAG' | 'HYDERABAD';     // required
  department?: string;                              // optional
  entityType: string;
  status: 'APPROVED' | 'REJECTED';
}

// prajna.score / ScoreRecalculated
{
  facultyId: string;
  campus: string;
  department: string;
  totalScore: number;
  tier: 'BRONZE' | 'SILVER' | 'GOLD' | 'PLATINUM' | 'PRAJNA_FELLOW';
  previousScore: number;
  breakdown: { research, teaching, fdp, achievements, administrative };
}

// prajna.leaderboard / LeaderboardUpdated
{
  facultyId: string;
  campus: string;
  department: string;
  newRank: number;
  scope: 'DEPARTMENT' | 'SCHOOL' | 'CAMPUS' | 'CROSS_CAMPUS';
}
```

### DynamoDB — tables BL owns (read-only access is fine for you)

| Table | PK | SK | Purpose |
|---|---|---|---|
| `Prajna_Approvals` | `CAMPUS#<campus>` | `REQ#<requestId>` | All approval workflow data + embedded audit log |
| `Prajna_Scores` | `FACULTY#<facultyId>` | `SCORE` | Current PRAJNA score per faculty |
| `Prajna_Notifications` | `USER#<userId>` | `NOTIF#<ts>#<id>` | In-app notification inbox |

GSIs are non-hyphenated (`GSI1PK`, `GSI2PK`, etc.).

### S3 buckets BL uses

| Bucket | Purpose | Lifecycle |
|---|---|---|
| Module 17 reports bucket | Generated NAAC/NBA/NIRF PDFs and Excels | 90-day lifecycle |

---

## Things that would help us collaborate

1. **An events S3 archival pattern doc** — if you decide on the partition scheme, we'll adopt the same in any future BL events
2. **A shared CloudWatch namespace** — we'll publish BL metrics under `Prajna/BL/<module>` if you publish a convention
3. **A "things to audit" checklist** for NAAC — so we can flag from our side anything missing
4. **A test fixture loader** — if M30 builds a synthetic data generator, we'll happily integrate it into our integration tests

---

## Quick Slack message

> "Sahithi — wrote up a brief on what BL gives you for your 3 cross-cutting modules (M28/M29/M30): full event contracts, table schemas, what alarms/IAM/DLQs are already in place, and what we need from you (audit-event archive, central alarm topic, historical score seeder). Single file in the repo: `docs/action-requests/SAHITHI_CROSS_CUTTING.md`. Skim §M28 and §M30 first — the historical score seeder unblocks M14/M15 trend fields, that's the highest-leverage thing."

---

## AI Agent Prompt (if you want to scaffold from this)

If you want to use an AI assistant to scaffold your 3 module LLDs from this brief, paste the prompt below alongside this file:

```
You are helping a developer (Sahithi) write the LLD documents for 3 cross-cutting
modules of the PRAJNA system: M28 Security & Audit Trail, M29 Monitoring &
Observability, M30 Data Migration Tools.

Read the attached file SAHITHI_CROSS_CUTTING.md carefully. It describes the
Business Logic layer (M13-M18) — what it emits, what tables it owns, what
already-built mechanisms exist (audit logs, alarms, DLQs, structured logging),
and what cross-cutting work is needed.

For each of the 3 modules, produce a separate LLD-style .md file:
  - M28_SECURITY_AUDIT_LLD.md
  - M29_MONITORING_LLD.md
  - M30_DATA_MIGRATION_LLD.md

Each should cover:
  1. Module purpose and scope (in 2 sentences)
  2. AWS resources to provision (Lambdas, S3 buckets, SNS topics, IAM roles,
     CloudWatch dashboards) — be specific with names
  3. Concrete API contracts and event subscriptions (use the contracts in the
     brief — e.g. catch-all `prajna.*` rule for M28)
  4. Integration points with the BL layer (cite specific tables, events, alarms)
  5. Testing strategy (especially: how to verify audit completeness, alarm
     wiring, migration idempotency)
  6. A 5-line ask-back for what BL needs to do on its side (helps coordinate
     with Bhanu)

Constraints:
  - All AWS, TypeScript, CDK — match the rest of PRAJNA's stack
  - Use the PRAJNA LLD template structure (see docs/lld_design_guide.md)
  - Non-hyphenated GSI naming (GSI1PK, not GSI1-PK)
  - All Lambdas use NodejsFunction with esbuild bundling (no Docker)
  - Authoritative auth helper is src/shared/auth.ts — never re-implement

Output: 3 separate .md files in markdown, each ~300-500 lines, ready to commit
to docs/lld/. Use the same tone/format as the existing PRAJNA_BL_LLD.md if
you have access to it.
```

---

*References:*
- *[PRAJNA HLD §4](../PRAJNA_HLD.md) — Component Architecture*
- *[PRAJNA HLD §9](../PRAJNA_HLD.md) — Module Breakdown (you own 28/29/30)*
- *[BL Status & Blockers](../BL_STATUS_AND_BLOCKERS.md) — current state of M13–M18*
- *[BL LLD](../PRAJNA_BL_LLD.md) — detailed designs of M13–M18*
- *[Cross-team action items](../CROSS_TEAM_ACTION_ITEMS.md) — the whole coordination board*
