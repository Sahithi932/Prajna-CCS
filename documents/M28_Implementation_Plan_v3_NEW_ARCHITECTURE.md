# Implementation Plan — M28 Security & Audit Trail (v3.0 — New Architecture)

**Date:** 2026-07-21
**Status:** New architecture confirmed; implementation not yet started
**Supersedes:** `IMPLEMENTATION_SUMMARY.md` (v2.0, 2026-07-17) and `implementation-plan-module-28-security-audit.md`

---

## Part 1 — What was already built (v2.0, as-implemented)

Two independent, disconnected pipelines:

| | Pipeline 1 — Operational Audit | Pipeline 2 — Compliance Archive |
|---|---|---|
| **Source** | DynamoDB Streams (Core, Approvals, Scores — later Notifications added) | EventBridge (`source = prajna.*`) → SQS |
| **Destination** | DynamoDB `prajna-audit-log` | S3, Object Lock, 7-yr WORM |
| **Actor data** | `auditLog[]` array on the item — only reliable for Approvals-sourced records | `detail.actor` — reliable per B-042, but never written anywhere queryable |
| **Queryable?** | Yes — 5 GSIs (`bySource`, `byEventType`, `byCorrelationId`, `byFacultyId`, `byActorId`) | No — flat S3 objects |

**The structural problem this left, identified early in this project:** the only reliably-attributed
data (EventBridge) had no query path; the only queryable store was fed by a pipeline that
couldn't reliably attribute most of what it ingested. Confirmed later in the project: the
Streams-based extraction logic also had a live duplication bug (`buildAuditRecords` mapped over
every historical `auditLog[]` entry on every stream event, not just the newest one — meaning an
item's full action history got re-written under new IDs every time it grew).

**Also confirmed since v2.0:** `campus`/`actor` are only present on 1 of M13's 5 real event
types (`ApprovalStarted`) per M13's actual integration contract — contradicting a later design
brief's claim that `ApprovalFinalized` also carries them. This is still not fully resolved (see
Part 4).

---

## Part 2 — New architecture (what we're building now)

**One primary, authoritative pipeline. `prajna-audit-log`/Pipeline 1 is retired as the
compliance-query source. `Prajna_Audit` replaces it, fresh table, not a migration.**

```
EventBridge (prajna-event-bus, source: prefix "prajna.")
   → EventBridge Rule
   → SQS Audit Queue  (burst absorption — deliberate deviation from the design
                        brief's literal "direct Lambda target" wording; see
                        M28_Audit_Pipeline_Architecture_CORRECTED.md §6.4)
   → AuditIngest Lambda (SQS batch consumer, batchSize 10, reportBatchItemFailures)
   → Prajna_Audit (DynamoDB)
        PK = CAMPUS#<campus>, SK = TS#<event.time>#<eventId>
        GSI1: actorUserId + sk
        GSI2: facultyId + sk (sparse)
   → Compliance Query API (task, not yet built) reads from here — nowhere else
```

**Key design decisions locked in across this project, in order:**

1. **GSIs trimmed to what's actually needed** — no `bySource`/`byEventType`/`byCorrelationId`; only `byActorId`-equivalent and `byFacultyId`-equivalent, since those map to named compliance requirements. `source`/`eventType`/`correlationId` stored as plain attributes, not indexed.
2. **Deterministic idempotency** — `sk`'s timestamp component is `event.time` (EventBridge's own immutable field), never processing time. A retry of the same event recomputes the identical `sk` and overwrites rather than duplicates.
3. **`actor` stored as both a nested Map (full fidelity) and a flat `actorUserId` string (GSI-keyable)** — DynamoDB GSIs can't key into a Map.
4. **Tolerant-consumer contract, not a data-completeness guarantee** — M28's job is to log what an event provides, with `SYSTEM`/`UNKNOWN` fallbacks when `actor`/`campus` are absent. It does not block, reject, or drop a record because upstream data is sparse.
5. **Required monitoring safeguard** — a CloudWatch metric on `%` of writes landing under `CAMPUS#UNKNOWN`, so an upstream data gap (e.g. if M13's `ApprovalFinalized` really doesn't carry `campus`) is visible and actionable, not silently degrading into a hot partition.
6. **SQS in front, not a direct EventBridge→Lambda target** — chosen over the design brief's literal spec for burst absorption, given this platform's own repeated citation of bursty exam-season traffic as its rationale for `PAY_PER_REQUEST` billing elsewhere.
7. **`rawDetail` stored opaquely** — never destructure a producer module's business fields beyond what's explicitly promoted to top-level attributes; a new module or a new field must never break the writer.
8. **No `payload.keys`/`newImage`/`oldImage`** — those are Streams row-diff concepts that don't map onto an EventBridge event; dropped entirely from this schema.

---

## Part 3 — File-by-file: what's built, what's retired, what's undecided

| File | Fate |
|---|---|
| `prajna-audit-stack.ts` **(new)** | Owns `Prajna_Audit` table creation, `AuditIngest` Lambda, SQS queue + DLQ + alarm, EventBridge Rule → SQS target. **Built.** |
| `audit-ingest.ts` **(new)** | SQS batch handler: per-record try/catch, per-campus EMF metrics (incl. the `CAMPUS#UNKNOWN` safeguard), `event.time`-based idempotent SK, structured logging. **Built.** |
| `AuditService-PrajnaAudit.ts` **(new)** | Pure-TS service, immutability guard (`pk`/`sk` prefix validation), single `write()` method. **Built.** |
| `ports.ts` **(new)** | `IAuditRepository` interface. **Built.** |
| `DynamoDBAuditRepository.ts` **(new)** | `PutItem`-only adapter. **Built.** |
| `security-audit-trail-stack.ts` (existing, Streams-based) | **Undecided.** Currently still writes to the old `prajna-audit-log` via `audit-consumer.ts`. Needs a decision: retire entirely, or retarget to a raw forensic S3 bucket (Pipeline B, proposed but not confirmed as wanted). |
| `audit-consumer.ts` / `audit-log-extractor.ts` / `audit-record-builder.ts` / `stream-parser.ts` (existing) | **Undecided**, same as above. The duplication bug in `audit-record-builder.ts` was fixed during this project regardless of this pipeline's ultimate fate — worth keeping the fix even if the file's purpose changes. |
| `archive-handler.ts` / `security-audit-archive-stack.ts` (existing, SQS→S3) | **Undecided.** Two open questions: (a) does this become the *same* SQS queue as `AuditIngest`'s, or stay separate? (b) is this actually the mechanism that populates the 7-year S3 compliance archive under the new architecture, or does that need a different mechanism entirely? |

---

## Part 4 — Still open, blocking full sign-off (not blocking further build)

1. **M13 campus/actor data completeness** — genuinely unresolved. Two of M13's own documents (May 18 contract vs. July 15 design brief) disagree on whether `ApprovalFinalized` carries `campus`/`actor`. Resolved operationally via the tolerant-consumer contract + monitoring safeguard (Part 2, items 4–5), but the underlying data question should still be raised with M13 directly.
2. **S3 compliance archive population mechanism** — not specified by the design brief's own diagram. Needs a direct answer: second write from `AuditIngest`, a DynamoDB Streams export off `Prajna_Audit` itself, or a separate scheduled job.
3. **Fate of the existing SQS-based archive pipeline** (`archive-handler.ts`) — retire, merge with the new queue, or repurpose as the answer to #2.
4. **Pipeline B scope** (raw forensic S3 bucket fed by the 4 BL table streams) — proposed in an earlier design doc, never confirmed as authoritative. Confirm wanted or drop it.

---

## Part 5 — Implementation task list (phased, for the new architecture)

### Phase 1 — Infrastructure foundation
- [ ] Deploy `prajna-audit-stack.ts` to `dev`: table, GSIs, SQS queue + DLQ, alarm, Rule.
- [ ] Confirm `PrajnaTags` (8 mandatory tags) and stage-scoped SSM resolution (`/prajna/{stage}/foundation/event-bus-name`) both resolve correctly at synth time.
- [ ] Confirm X-Ray active tracing is actually enabled on `AuditIngest` (`tracing: lambda.Tracing.ACTIVE` reaching the underlying `SharedLambda` construct, not just requested).

### Phase 2 — Ingest logic validation
- [ ] Unit tests for `audit-ingest.ts`: happy path, missing `actor`, missing `campus`, malformed SQS body, partial-batch failure (some records succeed, one fails → only that one in `batchItemFailures`).
- [ ] Idempotency test: same `eventId`/`event.time` processed twice → one item in the table, not two.
- [ ] Confirm `resetAuditService()` pattern is exercised correctly in tests (matches `archive-handler.test.ts`'s existing pattern).

### Phase 3 — End-to-end validation against real events
- [ ] Pull at least one real, live event per M13 event type (`ApprovalStarted`, `ApprovalFinalized`, `ApprovalEscalated`, `ApprovalReminderSent`, `ApprovalActionSubmitted`) from CloudWatch/SQS in `dev`, and confirm what's actually on `detail` — this directly resolves Part 4, item 1, instead of continuing to argue from conflicting docs.
- [ ] Based on that result, confirm/correct the `CAMPUS#UNKNOWN` monitoring safeguard's expected baseline rate.

### Phase 4 — Decommission or retarget the old pipelines
- [ ] Get a decision on Part 4, items 2–4 (S3 archive mechanism, old archive pipeline's fate, Pipeline B scope) — each needs a direct answer, not an assumption.
- [ ] Once decided: either retire `security-audit-trail-stack.ts`/`audit-consumer.ts` cleanly, or retarget per the decision (raw S3 write, no `Prajna_Audit` involvement per the earlier architecture-change proposal).
- [ ] If `archive-handler.ts`'s SQS pipeline is being merged with `AuditIngest`'s queue: reconcile the two — don't run two separate SQS-fronted Lambdas doing overlapping work without a clear reason.

### Phase 5 — Compliance query API (separate, larger effort — not blocking this phase)
- [ ] Not started. Depends on `Prajna_Audit` being live and populated first. JWT-claims-based RBAC (never body/query-param identity), M4-gateway-routed, IQAC/Admin/Pro-VC role scoping — full requirements already captured elsewhere in this project's task list.

### Phase 6 — Testing and sign-off
- [ ] CDK assertion tests: table schema (PK/SK/GSIs), queue config, DLQ + alarm, IAM least-privilege (no `*` resources).
- [ ] Confirm ≥80% coverage on services/utils, mocked adapters, no live AWS calls in unit tests.
- [ ] Full acceptance criteria checklist (Part 6) all green before calling this done.

---

## Part 6 — Acceptance criteria for the new implementation

- [ ] `Prajna_Audit` table created fresh (not a migration), PK/SK/GSIs match the finalized schema exactly.
- [ ] EventBridge Rule uses a prefix pattern (`source: [{prefix: 'prajna.'}]`), never an enumerated list.
- [ ] Every event, regardless of source module, is captured — including ones with sparse/missing `actor`/`campus` (tolerant-consumer, not blocking).
- [ ] Idempotent writes confirmed via test (Phase 2).
- [ ] SQS DLQ + alarm operational; `reportBatchItemFailures` actually honored (confirmed via CDK assertion, not just returned by the handler).
- [ ] X-Ray tracing + per-campus EMF metrics, including the `CAMPUS#UNKNOWN` fallback-rate metric, live in `dev`.
- [ ] No `UpdateItem`/`DeleteItem` path anywhere in the service/adapter/IAM chain.
- [ ] Old pipelines' fate (Part 4, items 2–4) explicitly resolved, not left ambiguous.
- [ ] At least one real event per M13 event type inspected and confirmed against the schema's assumptions (Phase 3).
