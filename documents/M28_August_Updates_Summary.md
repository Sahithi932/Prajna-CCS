# M28 Architecture Updates & Integration Testing Summary

**Date:** 2026-08-01
**Status:** Completed
**Version/Stage:** M28 Security & Audit Trail (v4.6)

This document summarizes the architectural alignments and testing infrastructure additions implemented to ensure the M28 Security module correctly interfaces with the M5-owned database layer and supports robust local testing.

---

## 1. Architectural Alignments (M28 ↔ M5)

### Database Ownership Transfer
* **The Gap:** Previously, the M28 CDK stack (`security-audit-trail-stack.ts`) was attempting to provision the `Prajna_Audit` DynamoDB table and its Global Secondary Indexes (GSIs). However, ownership of this table actually belongs to M5 (Harini).
* **The Fix:** We completely removed the `dynamodb.Table` resource from the M28 stack. M28 is now strictly a **consumer** of the table.
* **SSM Integration:** The stack now dynamically looks up the table name and ARN at deploy time via SSM parameters provisioned by M5:
  * `/prajna/${stage}/database/audit-table-name`
  * `/prajna/${stage}/database/audit-table-arn`

### IAM Least-Privilege Verification
We conducted a full codebase audit to ensure strict adherence to the append-only, immutable audit trail requirement:
* **No Mutations:** Confirmed zero instances of `dynamodb:UpdateItem` or `dynamodb:DeleteItem` permissions in the stack.
* **Targeted Access:**
  * `archiveLambda` is strictly granted `dynamodb:PutItem`.
  * `complianceQueryLambda` is strictly granted `dynamodb:Query` on the base table.
* **GSI Grants:** Confirmed that GSI query paths are deliberately excluded from M28's current scope to prevent cross-campus data leakage.

### Foundation Package Check
* Audited the local workspace and confirmed that the M28 repo does not currently install the `@prajna-platform/platform-foundation` npm package, but instead relies on a locally copied `foundation/` folder — consistent with every other module checked (including `prajna-faculty-data`), so no action needed here; installing the npm package unilaterally would make M28 the outlier.
* `ModuleIdentifier`: resolved as a **file-sync ask**, not an npm install — request the current `naming.ts` from whoever maintains the canonical local copy.
* Standard error formats (`buildError`/`HttpErrorReason`): **no change needed** — confirmed unused in real practice; the existing `FORBIDDEN`/`UNAUTHORIZED` pattern already matches.

---

## 2. Local Integration Testing Infrastructure

To prove that the DynamoDB schema actually works in practice (which mocked unit tests cannot guarantee), we built a complete local integration testing pipeline.

### Docker Compose (`local-testing-infra/`)
* All infrastructure setup files, mock payloads, test scripts, and the `docker-compose.yml` file generated during this validation phase have been grouped into the `local-testing-infra/` directory to keep the project root clean. 
* Configured with `-inMemory` to ensure the database starts completely fresh on every container restart, preventing state bleed between test days.

### Test Isolation & Adapter Modifications
* **Non-Invasive Dependency Injection:** Modified `DynamoDBAuditRepository` and `DynamoDBQueryRepository` to read `process.env.DYNAMODB_LOCAL_ENDPOINT` inside their constructors. This allows the integration tests to route traffic to `localhost:8000` without leaking test logic into production methods like `put()` or `queryByCampus()`.
* **State Isolation:** `dynamodb.integration.test.ts` generates a unique `eventId` via `randomUUID()` (Node.js `crypto` module) for every single test case, completely eliminating order-dependent test flakes even within a single millisecond burst.

### The Integration Test Suite
Created an isolated test script (`npm run test:integration`) using a dedicated `jest.integration.config.js` to prevent slowing down standard unit tests. The integration suite connects to the local Docker database and proves:
1. **Idempotency:** Calling `repository.put()` twice with the exact same `eventId` and `event.time` results in exactly 1 stored item (no duplicates, no thrown errors).
2. **GSI Population:** Confirms via raw `GetItem` that GSI1 (`byActor`) keys are correctly written when an item is inserted.
3. **Sparse Indexes:** Confirms that inserting an event without a `facultyId` completely omits the GSI2 keys, validating the sparse-index optimization.

---

### Verified End-to-End — Live Test Output

The full pipeline was exercised with real Docker output:
```
# docker compose ps
NAME                                   IMAGE                          STATUS
securityaudit_trail-dynamodb-local-1   amazon/dynamodb-local:latest   Up 45 minutes   0.0.0.0:8000->8000/tcp

# aws dynamodb list-tables --endpoint-url http://localhost:8000
{ "TableNames": ["Prajna_Audit"] }

# npm run test:integration
PASS test/integration/dynamodb.integration.test.ts
  √ verifies idempotency (185 ms)
  √ verifies GSI queries: GSI1 is correctly populated on the stored item (27 ms)
  √ verifies sparse indexes: omitting facultyId does not populate GSI2 (36 ms)
Tests: 3 passed, 3 total
```

---

## 3. Pending Blockers & Next Steps

### Harini's GSI Index Names — Nuanced Status

* **Status for current test suite:** ✅ NOT BLOCKING — all 3 integration tests pass today.
* **Status for future GSI-query test:** ⏳ BLOCKED — Harini's real `IndexName` strings still required.

**Why the current suite is unblocked:** The 3 existing tests only call `put()` and then verify stored attributes via raw `GetItem`. None of them call `Query` with an `IndexName`. DynamoDB Local accepts any valid string as an index name, so the `PENDING_HARINI_CONFIRMATION_*` placeholders in `setup-local-db.sh` are harmless for current coverage.

**The only thing Harini's answer is still needed for:**
If and when `queryByActor()` or `queryByFaculty()` GSI-direct query paths are built (they deliberately do not exist today per M28's design), a **4th integration test** will need to issue a real `Query` with `IndexName: '<actual-name>'`. That test cannot pass correctly without the exact production index name strings. At that point, update the two variables at the top of `scripts/setup-local-db.sh` and re-run `docker compose down && docker compose up -d` to recreate the table.

**setup-local-db.sh current state:** confirmed at `PENDING_HARINI_CONFIRMATION_1/_2` with no uncommitted changes (`git diff` clean).

---

## 4. Pipeline B (EventBridge → SQS → S3) Verification

A robust LocalStack environment (Community v3.8.0) was used to rigorously validate the AWS primitives making up the compliance archive pipeline. The full sequence was tested directly against real AWS SDK clients to ensure high fidelity to production behavior.

### Validation Results
1. **Object Lock Configuration:** LocalStack completely supports Object Lock on local buckets. S3 Object Lock configuration (`COMPLIANCE`, 7-year retention) successfully applies without requiring Pro licenses. Confirmed exact parameters via `get-object-lock-configuration`.
2. **EventBridge Prefix Routing:** The wild-card capture rule `{"source": [{"prefix": "prajna."}]}` successfully intercepted an event from a previously unseen source (`prajna.newmodule`) and reliably pushed it to the SQS queue.
3. **SQS DLQ Redrive:** A mock handler failure loop was simulated. The message triggered precisely 5 receive loops (`maxReceiveCount: 5`). On the 6th receive attempt against the main queue, the message was empty and confirmed successfully routed to the `archive-dlq`. 
4. **S3 Idempotency Skip:** We validated the exact deduplication flow for S3 archives (`HeadObject` -> `PutObject`). A missing object successfully returned a `404` (allowing the Lambda to write), while a subsequent run successfully returned a `200 OK` (triggering the silent deduplication return).
5. **Full Lambda Round Trips (Pipelines A & B):** We executed both `archive-handler.ts` and `audit-consumer.ts` with direct mock events pointing to LocalStack resources.
   * `audit-consumer.ts` successfully extracted DynamoDB Stream records and partitioned them into `forensic-bucket-2`.
   * `archive-handler.ts` successfully extracted SQS-wrapped EventBridge payloads, archived them to `archive-bucket-2` (triggering the S3 idempotency skip on duplicate runs), and correctly indexed them into the `Prajna_Audit` DynamoDB table.
6. **Data Extraction & Schema Mapping (Live Verification):** A full round-trip execution using a rich mock event (`detail.actor.campus = VIZAG`) confirmed exact schema adherence upon DynamoDB ingestion:
   * **PK extraction** successfully routed the item to `CAMPUS#VIZAG` (overriding the `UNKNOWN` fallback).
   * **Sparse indexing** triggered perfectly on the optional field (`GSI2PK = FACULTY#FAC-102`).
   * **Rich data types** were preserved natively; the `actor` detail field was successfully saved as a native DynamoDB Map (`"M": { ... }`) instead of being flattened into a string.

### ⚠️ Unverified Local Security Gap: SQS Resource Policy
LocalStack Community does *not* strictly enforce cross-service IAM constraints by default. Therefore, the critical `ArnEquals: { 'aws:SourceArn': eventBusArn }` condition on the SQS Resource Policy could not be locally verified. 
While EventBridge routing works locally, this specific security hardening (preventing unauthorized publishers from sending directly to the queue) must be verified in a real AWS dev/staging account by attempting to send a message from a non-EventBridge principal.

---

## 5. Unit Test Coverage & Quality Gates

To ensure the long-term maintainability and reliability of the M28 module, strict unit test coverage thresholds were established and verified across all codebase boundaries.

### Strict 80% Coverage Enforcement
* **The Gap:** The CI/CD pipeline lacked automated quality gates for code coverage.
* **The Fix:** Configured a strict `80%` global coverage threshold within `jest.config.js`. Any future pull requests or local `npm run test` invocations that drop branch, statement, line, or function coverage below 80% will automatically fail the build with a non-zero exit code.
* **Windows Build Fix:** Modified `package.json` test scripts (`npm run test`) to directly invoke the `jest.js` node module executable, completely bypassing a native Windows `.cmd` batch file bug triggered by the `&` character in project directory names.

### AWS X-Ray Context Mocking & Branch Coverage
During the coverage backfill phase, we discovered that `AWSXRay.getSegment()` silently swallowed downstream branch logic by throwing unhandled "context missing" errors during local Jest execution.
* **The Fix:** Extensively mocked `aws-xray-sdk-core` across the test suites to successfully inject dummy segment objects. 
* **The Result:** We successfully recovered 100% of the `segment.addAnnotation()` branch coverage in `archive-handler.ts` and `audit-consumer.ts`.
* **Edge Case Verification:** Fully covered complex validation fallbacks, including DynamoDB stream date parsing (`ApproximateCreationDateTime`) fallbacks, missing environment variables (`ARCHIVE_BUCKET`, `FORENSIC_BUCKET_NAME`), and missing EventBridge/SQS payload attributes.
* **Final Status:** The test suite correctly executes and passes the 80% branch coverage threshold check (`npm run test -- --coverage` successfully completes with exit code 0).
