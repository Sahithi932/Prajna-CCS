# M28 — Compliance Query API — Implementation Doc

**Status:** Ready to scope; **do not start coding until the Blockers section is cleared**
**Supersedes:** `M28_Compliance_Query_API_Architecture.md` (this doc absorbs it and adds exact SSM paths + a real blockers list)

---

## 0. Blockers — resolve these first, this is what you need to go find

| # | Blocker | Why it blocks implementation | Where to look / who to ask |
|---|---|---|---|
| **B1** | **`ModuleIdentifier.SECURITY_AUDIT` (or equivalent) — does it exist in the real enum?** | Every `SharedLambda`/`PrajnaTags` call needs a real, registered `ModuleIdentifier` value. The only confirmed value from the M13 audit is `ModuleIdentifier.APPROVAL = 'approval'`. If M28's isn't registered, **the code won't compile**, full stop. | `lib/foundation/constants/naming.ts` in the platform-foundation repo — check the enum directly. If it's missing, request it from Balaji the same way M13 requested `ApprovalParameters` (audit §4.3 precedent) |
| **B2** | **Real `getEnvironmentConfig` import path/signature** | The audit shows M13 importing from `'../../lib/foundation/config'` as a barrel export, function signature unclear from what's confirmed (possibly no `this`/Stack arg, unlike what M28's current code assumes). Wrong import path/signature = compile failure. | `lib/foundation/config/index.ts` — confirm exact export shape |
| **B3** | **`SsmPaths.Api.apiId(stage)` / `SsmPaths.Api.rootResourceId(stage)` — exact SSM paths** | The M13 audit confirms **M4 uses a shared REST API with per-module resource trees**, discovered via `SsmPaths.Api.apiId(...)` — but the audit doesn't show the literal SSM path string (unlike Auth/Storage, which it spells out in full). Without the exact path, this Lambda can't be attached to the gateway. | Ask M4 (Neha) directly, or find `lib/foundation/constants/ssm-parameters.ts`'s `ApiParameters` class if it exists |
| **B4** | **`Prajna_Audit` table ARN — not yet published to SSM** | Only `/prajna/{stage}/security/prajna-audit-table-name` is currently published by `security-audit-trail-stack.ts`. This API needs the ARN too, for scoped IAM (`dynamodb:Query` on the table + specific GSIs, never `*`). | Needs a one-line addition to `security-audit-trail-stack.ts` itself — this is on M28's own side to fix, not an external ask |
| **B5** | **Does the compliance API route through M3's custom Lambda authorizer, or a native `CognitoUserPoolsAuthorizer`?** | Changes where identity is read from: `event.requestContext.authorizer.{userId,role,campusId,...}` (flat, M3 custom) vs. `event.requestContext.authorizer.claims['custom:role']` (raw Cognito, seen in M30's doc). This implementation doc assumes the M3 flat pattern, confirmed live via the audit (§2.3) — but that audit was written for M13, not confirmed for M28's specific routes. | Confirm with M3/M4 that `/audit/*` routes get the same custom authorizer M13's `/approval/*` routes use |
| **B6** | **`SharedParameter` and `SharedBucket` real signatures — unconfirmed** | The M13 audit didn't cover these two constructs at all. This API doesn't need `SharedBucket`, but does need `SharedParameter` if it publishes anything to SSM. | Check `lib/foundation/constructs/shared-parameter.ts` directly, or ask Balaji — same category of risk as the `PrajnaTags`/`SharedLambda` mismatch already found |
| **B7** | **Does a department/school-level GSI get built, or is HoD/Director scoping done in-memory?** | Not an external blocker — this is a decision only you can make. Affects the RBAC service's design directly (§4 below has two branches depending on the answer) | Your call — flagged again here so it's not silently defaulted |
| **B8** | **`rawDetail` exposure policy** | Same as B7 — internal decision, not external blocker. Affects the response shape (§6) | Your call |

**Recommendation: resolve B1–B3 and B5 before writing a single line of handler code** — those four are hard external dependencies that determine whether this compiles and deploys at all. B4 you can fix yourself right now. B6 is worth a quick check in parallel. B7/B8 are your calls whenever you're ready to make them — they don't block starting the file structure, just the final RBAC/response-shape logic.

---

## 1. Architecture

```
Client (IQAC/Admin/Pro-VC/Director/HoD/Faculty dashboard)
   │  Authorization: Bearer <Cognito ID Token>
   ▼
M4 Shared REST API Gateway
   │  Route: GET /audit/records  (child resource under M4's shared root)
   │  Authorizer: M3's custom Lambda authorizer (flat claims) — see B5
   ▼
ComplianceQuery Lambda (M28-owned, SharedLambda)
   │  1. Read identity from event.requestContext.authorizer (never body/query params — B-041)
   │  2. Derive allowed query scope from role (RBAC — §4)
   │  3. Query Prajna_Audit via GSI1 or GSI2 or base table — NEVER Scan
   │  4. On 403: structured WARN log → CloudWatch → M29
   ▼
Prajna_Audit (DynamoDB) — read-only from this Lambda's perspective
   PK=CAMPUS#<campus>, SK=TS#<time>#<eventId>
   GSI1: GSI1PK=ACTOR#<actorUserId> / GSI1SK
   GSI2: GSI2PK=FACULTY#<facultyId> / GSI2SK
```

This Lambda only ever reads. It has no write path, no relationship to the ingest side (`archive-handler.ts`/`audit-consumer.ts`) beyond reading the table they write to.

---

## 2. Exact SSM parameters this Lambda depends on

| Path | Purpose | Status |
|---|---|---|
| `/prajna/{stage}/security/prajna-audit-table-name` | Table name for the DynamoDB client | ✅ Already published |
| `/prajna/{stage}/security/prajna-audit-table-arn` | IAM scoping (table + `/index/*`) | ❌ Not published yet — B4, fix in `security-audit-trail-stack.ts` |
| `/prajna/{stage}/auth/user-pool-id` | Only needed if this stack independently validates tokens rather than relying entirely on M4's attached authorizer | Confirmed path exists (Cognito integration guide), relevance to this Lambda unconfirmed |
| `SsmPaths.Api.apiId(stage)` — exact literal path unknown | M4 route attachment | ❌ B3 — path itself unconfirmed |
| `SsmPaths.Api.rootResourceId(stage)` — exact literal path unknown | M4 route attachment | ❌ B3 |

### SSM parameter this Lambda publishes
| Path | Value | Consumed by |
|---|---|---|
| `/prajna/{stage}/security/compliance-api-lambda-name` | Function name | M29 (dashboards/alarms) |

---

## 3. Dependencies — confirmed vs. unconfirmed

| Dependency | Confirmed? | Source |
|---|---|---|
| Flat authorizer claims shape (`userId`, `role`, `campusId`, `campus`, `departmentId`, `department`, `facultyId`) | ✅ Yes | M13↔Foundation compatibility audit §2.3, live-codebase-verified |
| Role tie-breaker ranking (`ADMIN(4) > PVC/PROVC/IQAC(3) > DIRECTOR(2) > HOD(1) > FACULTY(0)`) | ✅ Yes | Same audit |
| `PrajnaTags` 8 mandatory tags | ✅ Yes | Same audit §2.2 |
| `SharedLambda` real prop shape | ✅ Yes | Same audit §2.1 |
| M4 shared REST API, per-module resource trees | ✅ Yes (strategy confirmed) | Same audit §4.4 — but see B3 for the exact SSM path gap |
| `Prajna_Audit` table exists, GSI1/GSI2 as designed | ✅ Yes | M28's own build, already deployed |
| `ModuleIdentifier.SECURITY_AUDIT` registered | ❌ Unconfirmed | B1 |
| Route-level authorizer assignment for `/audit/*` | ❌ Unconfirmed | B5 |

---

## 4. RBAC design (unchanged from the architecture doc, restated for completeness)

| Role | Scope | Query strategy |
|---|---|---|
| Faculty | Own records only | `GSI2` (`facultyId`), forced to caller's own `facultyId` — query params ignored if they try to override it |
| HoD | Own department | **Depends on B7.** If no dept-level GSI: broader `Query` + in-memory filter on `departmentId` from `rawDetail`. If a `GSI3` gets built: direct query |
| Director | Own school | Same as HoD, one level up |
| IQAC | Cross-department, own campus(es) | Base-table `Query` on `PK=CAMPUS#<campusId>` |
| Pro-VC | Own campus, all departments | Same as IQAC |
| Admin | All campuses | `Query` iterated per known campus value (3 total) — never `Scan` |

**Hard rule, no exceptions:** every code path resolves to a `Query`, never a `Scan`. If a role/filter combination can't be expressed as a `Query`, reject the request or drop the filter — don't fall back to `Scan`.

---

## 5. File structure

```
lib/security-audit-trail-stack.ts       ← extend: add ComplianceQuery Lambda + M4 route (once B3 resolved)
src/handlers/compliance-query.ts        ← new
src/services/ComplianceQueryService.ts  ← new — pure-TS, RBAC + scope logic
src/adapters/DynamoDBQueryRepository.ts ← new — Query-only, no Scan capability at all
src/adapters/ports.ts                   ← extend: IAuditQueryRepository
src/utils/rbac-scope.ts                 ← new — derives allowed scope from JWT claims
test/compliance-query.test.ts           ← new
```

---

## 6. API contract

`GET /audit/records?actorUserId=&facultyId=&eventType=&from=&to=&limit=&cursor=`

Response (200):
```json
{
  "records": [ { "eventId": "...", "eventType": "ApprovalFinalized", "eventSource": "prajna.approval",
                 "actor": { "userId": "...", "role": "HOD", "campus": "VIZAG" },
                 "facultyId": "...", "receivedAt": "...", "detailHash": "..." } ],
  "cursor": "...", "count": 42
}
```
`rawDetail` excluded by default — pending B8.

Errors: `401` (no/invalid JWT), `403` (role not permitted / scope mismatch — logged as structured WARN per C10), `400` (malformed filter), `500`.

---

## 7. What NOT to do while blockers are open
- Don't guess `ModuleIdentifier`'s literal string value (B1) — a wrong guess compiles fine and fails at a confusing point later, or doesn't compile at all depending on how the enum is typed.
- Don't hardcode the M4 API ID/root resource ID as a stopgap for B3 — that's exactly the anti-pattern (hardcoded names instead of SSM) this whole project has been correcting elsewhere.
- Don't build B7's in-memory-filter path as a permanent design without at least flagging it back to whoever owns HoD/Director-heavy usage patterns — it's a legitimate v1, not something to forget about.
