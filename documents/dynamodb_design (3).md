# DynamoDB Schema: Security & Audit Trail (Module 28)

To serve as the single, queryable source of truth for compliance reporting, we use a
**dedicated single table**.

## Table Name: `Prajna_Audit`
**(Fresh creation — no prior table to migrate, rename, or cut over from.)**

### Attributes (15 total):
- `PK` (Partition Key): `CAMPUS#<Campus>` (e.g., `CAMPUS#BENGALURU`) — `UNKNOWN` fallback if the source event has no campus
- `SK` (Sort Key): `TS#<EventTime>#<EventId>` — `EventTime` is EventBridge's own immutable `event.time`, never processing time, so a retried event recomputes the same `SK` and overwrites instead of duplicating
- `GSI1PK`: `ACTOR#<ActorUserId>` (e.g., `ACTOR#HOD-001`)
- `GSI1SK`: `TS#<EventTime>#<EventId>`
- `GSI2PK`: `FACULTY#<FacultyId>` (e.g., `FACULTY#FAC-102`) — sparse, only set when `facultyId` is present on the source event
- `GSI2SK`: `TS#<EventTime>#<EventId>`
- `eventId`: string — `event.id`, EventBridge's own envelope field
- `eventSource`: string — `event.source` (e.g. `prajna.approval`)
- `eventType`: string — `event['detail-type']` (e.g. `ApprovalFinalized`)
- `actor`: Map `{userId, role, campus}` — from `detail.actor`; `SYSTEM`/`UNKNOWN` fallback when absent, never blocks the write
- `actorUserId`: string — flat duplicate of `actor.userId`, exists solely because DynamoDB GSIs can't key into a nested Map
- `facultyId`: string (sparse) — from `detail.facultyId`
- `detailHash`: string — `sha256(JSON.stringify(detail))`, computed at write time, tamper evidence
- `rawDetail`: Map — `detail`, stored opaquely; never destructured beyond the named fields above, so a new module or a new field on an existing one can never break the writer
- `receivedAt`: string (ISO 8601) — ingest processing time, distinct from the event-time used in `SK`. **Required** — this is what the compliance query API's multi-campus result merge sorts on (`ComplianceQueryService.ts`), and what the API response returns to callers. Dropping it silently breaks both.

**Deliberately not stored:** `stage` and `correlationId` — both trimmed. `stage` was redundant
with per-stage table separation and unused by any query or response path; `correlationId` had
no confirmed format, no filter path, and no response path — inert weight on every write.
`payload.keys`/`newImage`/`oldImage` were never included — those are DynamoDB-Streams row-diff
concepts that don't map onto an EventBridge event.

## Access Patterns (Performance at Scale)

| Action | Pattern | Performance |
| :--- | :--- | :--- |
| **Ingest write** | `PutItem` (PK: Campus, SK: EventTime#EventId) | Idempotent — retry overwrites, never duplicates |
| **"What did actor X do"** | `Query GSI1` (PK: ACTOR#\<UserId\>) | Constant time |
| **"Faculty Y's compliance record"** | `Query GSI2` (PK: FACULTY#\<FacultyId\>) | Constant time, sparse index |
| **Campus-scoped compliance report** | `Query` base table (PK: CAMPUS#\<Campus\>) | Constant time — this is the RBAC security boundary; `actorUserId`/`facultyId`/`eventType` are `FilterExpression`s applied within an already campus-permitted result, never an alternate entry point |

No department-level GSI at this stage — HoD/Director scoping filters off the campus-scoped base
query at current volume; add one later only if that proves to be a real hot path.

## Scalability & Integrity Configuration:
- **Mode:** On-Demand (`PAY_PER_REQUEST`).
- **Partitioning:** Partitioned by Campus, matching the BL-layer tenant-isolation convention.
- **Point-in-Time Recovery:** enabled.
- **Immutability:** no `UpdateItem`/`DeleteItem` path anywhere in the service/adapter layer; IAM
  scoped to `dynamodb:PutItem` only.
- **Encryption:** AWS-managed KMS (default).

## Cross-check note
Verified against `M28_Compliance_Query_API_Consolidated.md`'s response shape (§5) — every field that
document returns to API callers (`eventId`, `eventType`, `eventSource`, `actor`, `facultyId`,
`receivedAt`) is present in this schema. No field is promised by the API contract that isn't
actually stored here.