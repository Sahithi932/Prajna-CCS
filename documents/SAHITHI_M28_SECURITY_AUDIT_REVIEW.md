# M28 — code review, HLD conformance, and the fix list

**To:** Sahithi Ghali — Security & Audit Trail (M28)
**From:** Bhanu Teja — Business Logic Lead
**Date:** 2026-08-06
**Repo reviewed:** `https://github.com/Sahithi932/Prajna-CCS.git` @ `10f4125`
**Reference:** [PRAJNA HLD v1.1](../PRAJNA_HLD.md) §4.7, §5.3, §6, §7, §8, §9

---

## Read this first

The architecture and the security reasoning in this repo are good — better than I expected, and better
than several modules that are further along. You did **not** under-do this. The design analysis is
*ahead* of the build, which is the opposite of the usual problem.

Everything below is either (a) something that stops the module from running at all, (b) something that
returns a wrong answer silently, or (c) an HLD clause not yet met. Nothing here is style preference.

**Ordered by blast radius, not by how hard it is to fix.** Work top to bottom.

---

## What's already right (so you don't accidentally "fix" it)

Leaving this here explicitly, because a few of these look unusual and someone will eventually tell you
to change them. Don't.

| Thing | Where | Why it's right |
| --- | --- | --- |
| `IAuditQueryRepository` has **no** Scan method | `src/adapters/ports.ts` | Structurally absent, not discouraged. Correct for an audit store. Keep it that way. |
| Always Query base-table `PK = CAMPUS#<campus>`, never GSI1/GSI2 as primary lookup | `src/adapters/DynamoDBQueryRepository.ts:58-68` | Campus is the RBAC boundary. Querying the actor index first would let a filter leak across campuses. This is the single best decision in the repo. |
| Identity read only from `requestContext.authorizer` | `src/handlers/compliance-query.ts:112` | Query-string identity ignored, with tests E11/E12 proving it. Matches HLD §5.1. |
| Hexagonal layering — ports → adapters → services → handlers | `src/` | Handler never touches DynamoDB. Real separation, not cosmetic. |
| IAM: base-table `Query` only, GSI grants deliberately withheld | `lib/security-audit-trail-stack.ts:363-371` | HLD §7 "least privilege". The comment explaining *why* the GSI grants are absent is exactly the right kind of comment. |
| S3 idempotency guard (HEAD before PUT, re-throw on non-404) | `src/adapters/S3ArchiveRepository.ts:23-50` | With Object Lock COMPLIANCE every duplicate write is locked and billed for 7 years. You thought this through. |
| Field-projection invariants in tests (F02–F09) | `test/compliance-query.test.ts` | Asserting `rawDetail` / `detailHash` / `PK` / `SK` / GSI keys never leak is the right thing to pin. |

---

# P0 — The module cannot run as deployed

## 0.1 The three Lambdas will fail at cold start

**File:** `foundation/constructs/shared-lambda.ts:35`

```ts
code: lambda.Code.fromAsset(entryDir),   // entryDir = src/handlers/
handler: `${handlerFilename}.${props.handler || 'handler'}`,
```

The asset contains **only** `src/handlers/`. Three consequences:

1. `require('../services/AuditService')` — `services/`, `adapters/`, and `utils/` are outside the asset. `Cannot find module`.
2. `node_modules` is never bundled, so `aws-xray-sdk-core` is absent. It is **not** in the Node 20 Lambda runtime.
3. The asset ships `.ts` files. `tsconfig.json` has no `outDir`, so even after `tsc` the sibling directories are still outside the asset.

**Root cause** is in your own comment on that line: *"to avoid esbuild/docker command execution on
Windows paths containing ampersand."* Your `package.json` name is `"security&audit_trail"` and your
working directory has an `&` in it. esbuild broke, and the workaround disabled bundling entirely.

**Fix:**

1. Rename the package — `&` is not a legal npm name character:
   ```json
   "name": "prajna-security-audit-trail",
   ```
2. Move the repo to a path with no `&` in it.
3. Revert `SharedLambda` to `NodejsFunction` (esbuild bundling), **or** keep `lambda.Function` with `Code.fromAsset('dist')` after a real `npm run build` that emits a self-contained bundle including dependencies.

**Why you haven't seen this:** all 30 tests in `test/security-audit-trail-stack.test.ts` pass, because
CDK `Template` assertions inspect the CloudFormation template and **never look inside asset contents**.
The suite cannot catch this class of bug. Neither can `cdk synth`.

> **Definition of done for P0:** one `cdk deploy --context stage=dev`, then publish a real event to the
> bus and confirm the object lands in S3 **and** the item lands in `Prajna_Audit`. Until that has
> happened once, treat everything below P1 as unverified.

---

# P1 — Returns wrong answers instead of errors

These worry me more than P0. A crash gets noticed. These don't.

## 1.1 Pagination silently drops audit records

**File:** `src/services/ComplianceQueryService.ts:72-115`

You fetch `MAX_INTERNAL_FETCH = 50` per campus, merge-sort, slice to the client's limit — but build the
next cursor from each campus's `LastEvaluatedKey` **after all 50**.

With `limit=10` and 200 records in Bengaluru:

- Page 1 → fetches records 1–50, returns the top 10 after sort.
- Next cursor → points past record 50.
- Page 2 → resumes at record 51.
- **Records 11–50 never appear on any page.**

For a compliance API this is a correctness failure, not a UX one. An auditor paginating through a
date range gets a subset and no indication anything is missing.

**Fix:** derive the next cursor from the last *returned* record per campus, not the last *fetched*.
Track, for each campus, the key of the newest record that fell outside the returned slice, and use that
as the continuation. Then a page boundary lands exactly where the previous page stopped.

Your G03/G04 tests can't catch this — the repository is mocked, so the cursor is whatever the mock
returns. Add a test with a fake repo that holds a real ordered dataset and assert that
`page1.records ++ page2.records` has **no gaps** against the source list.

## 1.2 Campus values are never normalized → HTTP 200 with zero records

**File:** `src/utils/rbac-scope.ts:34-59`

`deriveAllowedCampuses` uppercases the **role** but passes `campusId` through raw.

A token carrying `bengaluru` builds `PK = CAMPUS#bengaluru`, matches nothing, and returns
**200 with `records: [], count: 0`**. An auditor reads that as *"no activity in this period."* The truth
is *"wrong case."* Silent wrong answer on a compliance API.

**Fix, two parts:**

```ts
const normalized = claims.campusId.split(',').map(c => c.trim().toUpperCase()).filter(Boolean);
const invalid = normalized.filter(c => !ALL_CAMPUSES.includes(c as any));
if (invalid.length) {
  throw new ForbiddenError(`Unknown campus in token: ${invalid.join(', ')}`);
}
return normalized;
```

Uppercase it, **and** reject a campus outside the allow-list with a 403 rather than returning an empty
page. An unknown campus is a broken token, not an empty result.

Same function: PROVC returns `[claims.campusId]` with **no CSV split** (line 51). A PROVC token that
happens to carry a CSV produces one bogus partition key — same silent-empty failure. Apply the same
normalization to both branches.

---

# P2 — HLD §7 obligations not met

HLD §7 assigns exactly these to M28. Two are one-liners.

## 2.1 "Immutable audit trail for all data changes" — the DynamoDB side is mutable

**File:** `src/services/AuditService-PrajnaAudit.ts:58-64`

Your code calls this an "immutability guard," but it only asserts that `PK`/`SK` have the right
prefixes. The write itself is a plain `PutCommand` (`src/adapters/DynamoDBAuditRepository.ts:52-57`).

An SQS redelivery — which is guaranteed, not hypothetical — **overwrites** the existing item and
regenerates `receivedAt`. A record that HLD §7 requires to be immutable is being mutated on retry.

The S3 side is genuinely immutable (Object Lock COMPLIANCE ✅). The table side is not.

**Fix:**

```ts
await this.docClient.send(new PutCommand({
  TableName: this.tableName,
  Item: record,
  ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
}));
```

Then catch `ConditionalCheckFailedException` in `PrajnaAuditService.writeEvent` and treat it as success
(duplicate delivery already recorded) — **not** as a failure, or you'll DLQ every redelivery.

## 2.2 "Encryption in transit (TLS 1.3)" — nothing denies plain HTTP

**File:** `foundation/constructs/shared-bucket.ts:19-28`

Neither the archive nor the forensic bucket sets `enforceSSL`. There is no bucket policy denying
non-TLS requests to seven years of audit data.

**Fix — one line:**

```ts
this.bucket = new s3.Bucket(this, 'Bucket', {
  // ...
  enforceSSL: true,
});
```

## 2.3 What §7 does *not* require — don't let anyone tell you otherwise

- **"Encryption at rest (AWS managed keys)"** — your `S3_MANAGED` (SSE-S3) **satisfies this as written**. A customer-managed KMS key is an upgrade, not a requirement. I suggested one earlier; correcting that here — you are compliant.
- **CloudTrail** is not in §7 and observability is M29's per §4.10. See "Beyond scope" below.

---

# P3 — HLD scope clause not delivered

HLD §9 gives M28 exactly three clauses:
*"DynamoDB streams for audit log, data change tracking, compliance reporting."*

| Clause | Status |
| --- | --- |
| DynamoDB streams for audit log | **Partial** — 4 stream mappings exist, but they write raw records to the *forensic S3 bucket*, not to an audit log. Your own stack comment marks Section A *"Fate: undecided."* |
| **Data change tracking** | **Not delivered** — see below |
| Compliance reporting | **Done, and well** — query service, handler, pagination, contract published for M4 |

## 3.1 Data change tracking — the code exists and is wired to nothing

DynamoDB stream records carry `OldImage` / `NewImage`. `audit-consumer.ts` archives them as raw JSON
blobs — no normalization, no before/after diff, no queryability.

But you **already wrote** the normalization chain:

```
src/utils/stream-parser.ts        →  ParsedStreamRecord
src/utils/audit-log-extractor.ts  →  ExtractedAuditInfo
src/utils/audit-record-builder.ts →  NormalizedAuditRecord
src/services/AuditService.ts      →  writeOperationalAudit()
src/adapters/DynamoDBRepository.ts →  putBatch()
```

**None of it is reachable from any handler.** The only caller is `test/AuditService.test.ts`. It is dead
code that happens to be the exact HLD clause you're missing.

**Practical consequence:** *"who changed field X on record Y, and what was it before?"* is unanswerable
today. Your compliance API reads only the EventBridge-sourced `Prajna_Audit` table; nothing can query
the stream/forensic data at all.

**Fix:** wire `audit-consumer.ts` to run stream records through the parser → builder chain and persist
`NormalizedAuditRecord`s alongside the raw S3 archive. This is the highest-value work in this document
after P0, and it's 80% written.

## 3.2 You have two pipelines and neither one is declared canonical

The HLD scopes **one** pipeline (streams). You built **two**:

- **Pipeline A:** DynamoDB Streams → `audit-consumer` → forensic S3
- **Pipeline B:** EventBridge (`prajna.*` wildcard) → SQS → `archive-handler` → archive S3 + `Prajna_Audit`

Both are live in the stack. Both are annotated *"Fate: undecided"* in your own comments
(`lib/security-audit-trail-stack.ts:80-81`, `213-215`).

Good news: the resolution is **keep both, with declared purposes.** They aren't redundant — they answer
different questions:

- **Pipeline A = data-change forensics** (HLD clause 2) — row-level before/after, sourced from the tables themselves. Authoritative for *"what changed."*
- **Pipeline B = business-event audit** (HLD clause 3) — semantic events with actor context. Authoritative for *"who did what."*

Write that distinction into the LLD, delete the word "undecided" from both stack comments, and both HLD
clauses are covered **by design** rather than by accident. Right now a reviewer reading your stack
concludes you built two things and couldn't decide — which undersells what you actually have.

---

# P4 — Integration risks (will surface in integration week, not before)

## 4.1 Authorizer claim shape — likely to 401 every request in production

**File:** `src/handlers/compliance-query.ts:112-116`

You read flat `authorizer.userId` / `.role` / `.campusId`. We had to build `src/shared/auth.ts` on the
BL side precisely because M3 returns claims in **three** shapes depending on authorizer type:

- flat authorizer context keys (REQUEST authorizer, production)
- nested `authorizer.claims` (JWT authorizer)
- `custom:*` prefixed (local dev)

If you get a JWT/Cognito authorizer, `authorizer.userId` is `undefined` and **every request 401s**.

**Also a naming mismatch:** HLD §5.1 step 3 says *"Cognito returns JWT with **role + campus** claims."*
Your code reads **`campusId`**. Your `AuthorizerClaims` interface declares *both* `campus` and
`campusId` but only ever uses the latter.

**Action:** confirm the exact context shape and key names with Balaji (M3) and Neha (M4) **before**
integration week, not during. You're welcome to copy our tolerant reader from `src/shared/auth.ts`
rather than rediscovering the three shapes the hard way.

## 4.2 Role string values are unverified

`ALLOWED_ROLES = ['IQAC', 'ADMIN', 'PROVC']` (`src/utils/rbac-scope.ts:2`).

HLD §4.3/§6 name the role *"Pro Vice-Chancellor"*. Whether M3's Cognito group is `PROVC`, `PRO_VC`,
`ProViceChancellor`, or something else is not established anywhere in your repo. A mismatch 403s
legitimate users, and your case-insensitive comparison won't save you from an underscore.

Get the exact group strings from Balaji and pin them in a test.

**Your 3-role restriction itself is correct** — HLD §6 gives HoD department-scope and Director
school-scope over *their own* data, not over the audit trail. IQAC / PROVC / ADMIN is the right set.
Just state that mapping explicitly in the LLD, since §6 lists six roles and a reviewer will ask.

## 4.3 Foundation is vendored, not consumed

You have a hand-rolled `foundation/` directory. The platform moved to the published
`@prajna-platform/platform-foundation@1.0.0` npm package on 2026-07-17, and vendored copies are not
supposed to be re-created. The drift is already visible:

| | Yours | Platform |
| --- | --- | --- |
| Lambda architecture | `ARM_64` | `x86_64` |
| Default region | hardcoded `ap-south-1` | from `getEnvironmentConfig()` |
| Default account | hardcoded `123456789012` | resolved per stage |

For the *cross-cutting* module specifically, being the one team off-contract is the worst place to
diverge. If the package is missing something you need, ask Balaji to add it centrally rather than
maintaining a local fork.

## 4.4 HLD dependency row is stale

HLD §9 lists M28's dependencies as *Modules 4, 5*. You also depend on **M19** for the event bus.
That's correct engineering; the HLD row is out of date. Worth getting §9 amended — especially since
your stack carries `TODO: Confirm with M19 whether v1.0 bus contract is frozen`
(`lib/security-audit-trail-stack.ts:114-116`). Close that TODO with Vaishnavi.

---

# P5 — Observability is wired but inert

HLD §4.10 expects alarms and tracing to work. Yours are present and non-functional.

## 5.1 Three alarms, zero alarm actions

**File:** `lib/security-audit-trail-stack.ts` — `ArchiveDLQAlarm`, `StreamDLQAlarm`, `UnknownCampusAlarm`

None of them call `addAlarmAction`. There is no SNS topic in the stack at all. Right now all three
change colour on a console nobody is watching.

```ts
const alertTopic = new sns.Topic(this, 'SecurityAuditAlerts', {
  topicName: ResourceNames.sns(config.stage, 'security-audit', 'alerts'),
});
archiveDlqAlarm.addAlarmAction(new cwActions.SnsAction(alertTopic));
```

Fifteen minutes, biggest return in this section.

## 5.2 X-Ray traces show nothing below the invocation

You set `tracing: lambda.Tracing.ACTIVE` and call `getSegment().addAnnotation(...)`, but there is **no
`captureAWSv3Client` anywhere in `src/`**. Your S3 and DynamoDB clients are constructed raw, so traces
contain the Lambda invocation and no downstream subsegments. When the pipeline is slow, the trace can't
tell you whether it's S3, DynamoDB, or your own code.

One line per adapter:

```ts
this.s3Client = AWSXRay.captureAWSv3Client(new S3Client(config));
```

Apply in `S3ArchiveRepository`, `DynamoDBAuditRepository`, and `DynamoDBQueryRepository`.

## 5.3 A tracing failure can DLQ a real audit record

**Files:** `src/handlers/audit-consumer.ts:66`, `src/handlers/archive-handler.ts:78`

`AWSXRay.getSegment()` sits **inside** the per-record `try`. If segment context is ever missing, the
throw lands in your `catch`, pushes the record to `batchItemFailures`, and SQS retries it until it hits
the DLQ — because of instrumentation, not because of the data.

Give it its own try/catch, or set `AWS_XRAY_CONTEXT_MISSING=LOG_ERROR` explicitly in the Lambda
environment. **Instrumentation must never fail an audit record.**

---

# P6 — Correctness and hygiene

## 6.1 `detailHash` isn't tamper-evidence yet

**File:** `src/services/AuditService-PrajnaAudit.ts:25`

```ts
createHash('sha256').update(JSON.stringify(detail))
```

Three problems: `JSON.stringify` key order isn't canonical, so the same logical event hashes differently
depending on which module emitted it; the hash covers only `detail`, not the envelope; and **nothing in
the codebase ever verifies it.**

Either make it canonical JSON over the full envelope with an actual verification path, or drop the
tamper-evidence framing from the docs. A hash nobody checks is a field, not a control.

## 6.2 Limit handling is inconsistent between layers

- `parseFilters` accepts `limit=10abc` → `parseInt` yields `10`, silently accepted (`compliance-query.ts:72`).
- The repository caps at `MAX_PAGE_SIZE = 50` (`DynamoDBQueryRepository.ts:116`).
- The service slices with `clientLimit = filters.limit ?? 50` — so an ADMIN requesting `limit=500` gets up to **150** records (3 campuses × 50), not 50.

Pick one cap, enforce it at the handler, and 400 on anything above it so the client knows it was
clamped.

## 6.3 Repo hygiene

| Issue | Fix |
| --- | --- |
| `coverage/` is committed — **32 files tracked in git** | Add `coverage/` to `.gitignore`, `git rm -r --cached coverage` |
| `npm run test:integration` points at `jest.integration.config.js`, **which does not exist** — your `.gitignore`'s `*.js` rule swallowed it (only `jest.config.js` is negated) | Add `!jest.integration.config.js`, commit the file. `test/integration/dynamodb.integration.test.ts` is unrunnable on a fresh clone today. |
| `jest.config.js` sets an 80% `coverageThreshold` but `npm test` never passes `--coverage` | Add `"test:coverage": "jest --coverage"` and run it in CI, or the threshold is decorative |
| `README.md` is the stock CDK *"This is a blank project"* template | For the module everyone integrates against, this is the doc that matters most — more than any inline comment. Ship a real one. |
| Comments cite `M28_Compliance_API_FINAL_SUMMARY.md`, `M28_Master_Tracking_Doc.md`, `Prajna_Audit_Table_Schema_FINAL.md` across five source files — **none exist in `documents/`** | Fix the references or remove them. Dead breadcrumbs for whoever reads this next. |
| `documents/dynamodb_design (3).md` — browser-download duplicate name | Rename |
| Two commits, both *"initial commit"* | Not urgent, but meaningful history helps at handover |
| No CI workflow, no buildspec | HLD §8 requires CodePipeline via M2 — see 6.4 |

## 6.4 HLD §8 deployment gaps

HLD §8: *"Environments: dev → staging → prod"*, *"CI/CD via AWS CodePipeline + CodeBuild"*.

- `bin/security-audit-trail.ts` instantiates the stack with **no `env`** — account/region-agnostic synth, can't target a specific account.
- `getEnvironmentConfig` defaults to `dev` with placeholder account `123456789012`.
- No staging path.
- No buildspec for Chethan's M2 pipeline to consume.

## 6.5 Dead code to delete or wire

`DynamoDBRepository.ts`, `stream-parser.ts`, `audit-log-extractor.ts`, `AuditService.writeOperationalAudit()`
— reachable only from tests. Per **P3.1**, the right move is to *wire* these, not delete them. But don't
leave them in limbo.

Also: `DynamoDBQueryRepository.ts:5-15` is a 10-line comment explaining why `PrajnaAuditRecord` is
redefined rather than imported (lowercase `pk`/`sk` vs uppercase `PK`/`SK`). Delete the superseded type
and the comment becomes unnecessary. Your comment quality is generally high — this is one case where
code should replace prose.

---

# Ownership questions to escalate (not yours to fix alone)

Raise these with Navaneeth and Harini rather than absorbing them silently.

## The HLD contradicts itself about your scope

- **§9** puts modules **28, 29, and 30** under the heading *"Cross-Cutting — Sahithi Ghali (2 modules)"* — a header saying two over three rows.
- **§10** then assigns **M29 → Karthik** and leaves **M30 → blank**.

You read this correctly — your own `cross-cutting-domain-overview.md` records *"Module 29 — Assigned to:
Karthik"* and scopes your build to M28. The inconsistency is the HLD's, not yours. But it will bite
someone at handover, so get §9 corrected.

## M30 (Data Migration Tools) is an orphan

Unassigned in §10, sitting under your heading in §9, unclaimed by you. Someone needs to own it — and
note HLD §4.9's *"Original files are preserved in S3 for 7 years"* overlaps your archive retention
exactly, so whoever takes it will collide with your bucket. Flag it now.

---

# Beyond HLD scope — propose, don't unilaterally build

HLD §3: *"Any other exception requires written approval from the architect."* These are all sound on
merit but are **not** in M28's written scope, so you are not behind for lacking them. Take them to
Navaneeth as proposals.

| Proposal | Argument | Priority |
| --- | --- | --- |
| **CloudTrail** (org trail + S3 data events on the audit buckets) | You audit application events and data mutations, but nothing captures the control plane — who changed an IAM policy, disabled an alarm, or **read the forensic archive**. Reads of an audit trail are themselves audit events. A security module without this is missing half its mandate. | Strongest case |
| **Athena + Glue over the S3 archive** | You built the `year=/month=/day=/source=/detailType=` partition scheme and nothing that can read it. A Glue table with partition projection — no crawler, no ongoing cost — makes 7 years of archive queryable in SQL. Otherwise every investigation is a manual S3 download. | High payoff, low effort |
| **KMS customer-managed key** | Buys key-usage logging in CloudTrail and a single revocation lever over 7 years. **Not required** — §7 says "AWS managed keys" and SSE-S3 satisfies it. | Optional upgrade |
| **Stack split by lifecycle** | Data stack (buckets, queues, KMS — `RETAIN`, rarely deployed) vs compute stack (Lambdas, rules, alarms — redeployed constantly). Means iterating on handlers never risks the WORM resources. Split by *lifecycle*, not by service. | Worth doing eventually |

**Skip:** GuardDuty, Security Hub, Detective, Inspector, Macie. All account/org-level — deploying them
per-module gets you overlapping trails and a surprise bill. Macie in particular treats the symptom: if
raw PII in `rawDetail` is a concern, solve it with redaction at ingest, not a scanner afterwards.

---

# Suggested order of work

1. **P0** — rename package, fix bundling, get one successful `cdk deploy` to dev and one event end-to-end. *Nothing below is verified until this is done.*
2. **P2.1 + P2.2** — `ConditionExpression` and `enforceSSL`. Two one-liners, both close HLD §7 gaps.
3. **P1.2** — campus normalization. Small fix, prevents a silently wrong compliance answer.
4. **P1.1** — pagination cursor. Larger fix; add the gap-detection test alongside it.
5. **P4.1 + P4.2** — confirm claim shape and role strings with Balaji/Neha. Do this *in parallel*, it's a conversation not a code change.
6. **P3.1 + P3.2** — wire the normalization chain, declare the two pipelines. Closes the last HLD clause.
7. **P5** — alarm actions, X-Ray client capture, move `getSegment` out of the failure path.
8. **P6** — hygiene, README, CI.

Escalate the ownership questions whenever — they're not blocking you.

---

# HLD conformance summary

| HLD reference | Requirement | Status |
| --- | --- | --- |
| §9 M28 | DynamoDB streams for audit log | ⚠️ Partial — streams wired, sink is forensic S3, marked "undecided" |
| §9 M28 | Data change tracking | ❌ Not delivered — code written, unwired (**P3.1**) |
| §9 M28 | Compliance reporting | ✅ Delivered |
| §3 | TypeScript only | ✅ |
| §3 | AWS serverless only | ✅ |
| §3 | Each module owns its CDK stack | ✅ |
| §6 | Campus isolation via partition keys | ✅ `CAMPUS#<campus>` |
| §6 | Role-based visibility | ✅ IQAC/PROVC/ADMIN correct for audit data — document the mapping |
| §7 | Encryption at rest (AWS managed keys) | ✅ SSE-S3 satisfies as written |
| §7 | Encryption in transit (TLS 1.3) | ❌ No `enforceSSL` (**P2.2**) |
| §7 | Lambda IAM least privilege | ✅ Notably well done |
| §7 | Immutable audit trail | ⚠️ S3 immutable; DynamoDB overwritable (**P2.1**) |
| §4.10 | CloudWatch alarms | ⚠️ Exist, no actions attached (**P5.1**) |
| §4.10 | X-Ray tracing | ⚠️ Enabled, downstream not instrumented (**P5.2**) |
| §5.1 | Reads role + campus from JWT | ⚠️ Claim shape and key names unverified (**P4.1**) |
| §8 | dev → staging → prod | ❌ No staging, no `env` binding |
| §8 | CI/CD via CodePipeline | ❌ No buildspec |
| §9 | Dependencies: Modules 4, 5 | ⚠️ Also depends on M19 — HLD row stale |

---

## One closing note

There is roughly **300 KB of design docs against 30 KB of source** in this repo. The docs are how you've
been checking your work, and they did not catch P0 — a module that cannot cold-start. A single deploy to
dev would have, in five minutes.

That's the rebalance worth making: less writing about the design, more running the thing. The design is
already good enough to build on.

Happy to pair on the auth-claims shape or the pagination cursor — ping me.

— Bhanu
