# PRAJNA — Module 28 Audit Pipeline: Architecture — CORRECTED

**Module:** 28 (Security & Audit Trail)
**Status:** Corrected and updated — SQS-in-front decision made (§1, §6.4 resolution log). The
previous "direct EventBridge Rule → Lambda" version (per the July 15 brief's §11.5 literal
wording) has been superseded by this decision; §6.4 records why.

---

## 1. What we're doing

One primary, authoritative pipeline plus one optional secondary one — not two disconnected
stores:

- **EventBridge pipeline → SQS Audit Queue → `AuditIngest` Lambda → `Prajna_Audit` (DynamoDB),
  fresh table.** EventBridge Rule (`source: [{prefix: 'prajna.'}]`) targets an SQS queue, not
  the Lambda directly. `AuditIngest` consumes the queue in batches (`batchSize: 10`,
  `reportBatchItemFailures: true`), same proven pattern as the existing `archive-handler.ts`.
  **Decision (this conversation, superseding the brief's literal §11.5 wording):** chosen over
  a direct Rule→Lambda target specifically for burst absorption — this platform's own docs
  repeatedly cite bursty, unpredictable traffic (exam-season spikes) as the reason for
  `PAY_PER_REQUEST` billing elsewhere; a direct target has no buffering and relies entirely on
  EventBridge's retry-after-throttle behavior to smooth a burst, whereas SQS absorbs it
  immediately and lets the Lambda drain at a sustainable pace. This is the sole source the
  compliance-query API reads from.
- **DynamoDB Streams on the 4 BL tables — optional, secondary, for change-data-capture diffs
  only.** The brief (§4.1) describes this as something you *may* also attach, not a firm second
  pipeline with its own bucket. **Whether it exists as a separate forensic S3 destination (as
  earlier drafts of this doc proposed) is our own design layered on top of the brief, not
  something the brief itself specifies — treat as undecided, not settled, until confirmed.**

Concretely:
- `security-audit-trail-stack.ts`'s existing SQS-based archive pipeline (`archive-handler.ts`,
  `ArchiveQueue`, `ArchiveDLQ`) is **not** what writes to `Prajna_Audit`. That pipeline, if kept
  at all, needs its own decision about what purpose it still serves once `AuditIngest` exists —
  don't assume it's extended with a second write; that was the earlier, now-superseded plan.
- `Prajna_Audit` is created fresh, in its own stack section, by the new `AuditIngest` Lambda's
  IAM grant (`dynamodb:PutItem` only) — see `prajna-audit-stack.ts`.
- **Open, not resolved:** how the 7-year S3 compliance archive actually gets populated under
  this design. The brief's own diagram (§0) shows `Prajna_Audit --> S3` but doesn't specify the
  mechanism — a second write from `AuditIngest`, a DynamoDB Streams export off `Prajna_Audit`
  itself, or a separate scheduled job are all consistent with the diagram as drawn. Needs a
  direct answer, not an assumption, before this part is built.

---

## 2. Why (unchanged from the original reasoning)

### 2.1 The actor-attribution problem was structural, not a bug to patch
The old Streams-fed `prajna-audit-log` depended on reading an `auditLog[]` array out of each
table's item image. That array is only a contractual guarantee on approval-workflow items — for
every other table, actor attribution silently defaulted to `SYSTEM`.

### 2.2 EventBridge doesn't have that problem — with a caveat
Every BL-layer event on `prajna-event-bus` is *supposed* to carry `detail.actor =
{userId, role, campus}`, per B-042 and the July 15 brief. **This is not fully verified against
live M13 event data** — a separate, real M13 integration contract (dated earlier, May 18) shows
`ApprovalFinalized` with no `actor`/`campus` fields at all. `Prajna_Audit`'s schema (finalized
separately) treats this as a tolerant-consumer contract: log what's given, `SYSTEM`/`UNKNOWN`
fallback when absent, monitor the fallback rate — not a blocking dependency on the claim being
fully accurate.

### 2.3 The flagship compliance use case only works off EventBridge data
"Show every approval HoD X made in Vizag in June" needs `actor.userId` + `eventType` +
`campus` — natively available on an EventBridge event (when populated), not reconstructable
from Streams' item-image diffs.

---

## 3. Architecture — as actually built

```mermaid
graph TD
    classDef security fill:#ff9999,stroke:#ff3333,stroke-width:2px;
    classDef app fill:#e1f5fe,stroke:#0288d1,stroke-width:1px;
    classDef storage fill:#efebe9,stroke:#5d4037,stroke-width:1px;

    Producer([Producer Modules M13-18]) -->|Publish Business Event\ndetail.actor, per B-042| EB[EventBridge prajna-event-bus]:::app

    subgraph PipelineA["Pipeline A — Audit + Compliance (EventBridge → SQS → DynamoDB, sole authoritative source)"]
        direction TB
        Rule["EventBridge Rule\nsource: prefix 'prajna.'"]:::security
        Queue["SQS Audit Queue\n(burst absorption)"]:::security
        DLQ["SQS DLQ\n(redrive after N failed receives)"]:::security
        AuditIngest["AuditIngest Lambda\n(SQS batch consumer,\nbatchSize 10,\nreportBatchItemFailures,\nX-Ray + per-campus EMF)"]:::security
        AuditDDB[("Prajna_Audit\nfresh table, PK CAMPUS# / SK TS#\nPITR, no update/delete path")]:::storage

        EB --> Rule
        Rule --> Queue
        Queue --> AuditIngest
        Queue -.->|after maxReceiveCount| DLQ
        AuditIngest -->|"PutItem, idempotent\nvia event.time-based SK"| AuditDDB
    end

    subgraph Undecided["S3 Compliance Archive — mechanism not yet confirmed"]
        direction TB
        S3["S3 Compliance Archive\nObject Lock, 7-yr WORM"]:::storage
    end

    AuditDDB -.->|"? second write, streams export,\nor scheduled job — TBD"| S3
    AuditDDB -->|"compliance query\n(actorUserId / eventType / campus)"| API["IQAC / Admin\nCompliance API — task #11"]

    subgraph PipelineB["Pipeline B — Optional CDC diffs (Streams) — undecided scope"]
        direction TB
        Streams["Streams on the 4 BL tables\n(Core/Approvals/Scores/Notifications)"]:::app
        Note["Whether this writes to a separate\nforensic S3 bucket, or elsewhere,\nis our own proposal — not\nspecified by the brief"]:::security
        Streams -.-> Note
    end
```

**Key property of this design:** `Prajna_Audit` is fed by exactly one pipeline. Nothing else
writes to it. The compliance API only ever reads from `Prajna_Audit` — never S3 directly, never
the Streams path.

---

## 4. What changes, file by file (corrected)

| File | Change |
|---|---|
| `prajna-audit-stack.ts` (new) | Owns table creation, the `AuditIngest` Lambda, the EventBridge Rule (direct target, prefix pattern), DLQ + alarm. This is the stack that actually implements Pipeline A. |
| `audit-ingest.ts` (new) | Single-event handler (not a batch consumer — EventBridge invokes per-event on a direct Rule target). Builds the `Prajna_Audit` record from `event.detail.actor`, with `event.time`-based idempotent SK. |
| `security-audit-trail-stack.ts` (existing) | **Needs a decision, not an assumption.** Does the existing SQS-based `archive-handler.ts`/`ArchiveQueue` pipeline get retired now that `AuditIngest` exists, or does it still serve a purpose (e.g. if it turns out to be the mechanism populating the S3 compliance archive)? Don't modify this file further until that's answered. |
| `audit-consumer.ts` (existing, Streams-based) | Its fate depends on Pipeline B's scope being confirmed (§1) — not yet a settled retarget-to-forensic-S3 plan, just a proposal. |

---

## 5. What does *not* change
- Campus enum, S3 Object Lock/WORM settings, 7-year lifecycle policy — unchanged wherever they end up living.
- `PrajnaTags`, stage-scoped SSM conventions, hexagonal architecture (pure services, adapters own AWS SDK calls) — apply the same way to the new stack as everywhere else.

---

## 6. Open items — resolve before calling this "ready for implementation"
1. **S3 compliance archive population mechanism** — §1, §3. Direct question for Bhanu.
2. **Fate of the existing SQS-based archive pipeline** (`archive-handler.ts`/`ArchiveQueue`) — since `AuditIngest` now also sits behind SQS, worth checking whether these can actually be the *same* queue/pipeline rather than two parallel SQS-fronted Lambdas doing related work — genuine simplification opportunity, not yet evaluated.
3. **Pipeline B's actual scope** — is a separate forensic S3 bucket genuinely part of the plan, or was that an idea from a different, non-authoritative proposal that shouldn't be built without confirming it's wanted?

### 6.4 Resolution log
- **SQS-in-front vs. direct EventBridge target — resolved, SQS chosen.** The brief's §11.5
  specifies a direct Rule→Lambda target with no queue. Decided against it here: this platform's
  traffic is explicitly bursty (the stated reason for `PAY_PER_REQUEST` billing throughout this
  project), and a direct target has no buffering — it depends entirely on EventBridge's
  retry-after-throttle behavior to survive a spike, rather than absorbing it. SQS in front lets
  the queue take the burst instantly and the Lambda drain it at a sustainable pace, with
  batching (`batchSize: 10`) as a bonus. This is a deliberate deviation from the brief's literal
  wording — worth a one-line confirmation with Bhanu that this doesn't conflict with something
  not visible in the brief itself, but not blocking further work on this basis.

---

## 7. Reference
Full field-level schema for `Prajna_Audit` is in `Prajna_Audit_Table_Schema_FINAL.md`.
