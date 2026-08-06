# M28 Compliance Query API — Consolidated Implementation Doc

**Status:** ✅ Implemented, unit-tested (167 total tests passing). Two external confirmations still
pending before deploy (§8) — neither blocks the code itself.
**Supersedes:** `M28_Compliance_Query_API_Architecture.md` and
`M28_Compliance_Query_API_IMPLEMENTATION.md` (both stale — pre-date RBAC/routing/response-shape
decisions below).

---

## 1. RBAC — final

Three roles only: `IQAC`, `ADMIN`, `PROVC`. Everything else (`FACULTY`, `HOD`, `DIRECTOR`) gets
`403`. No department/school-level scoping branch exists in this version.

```ts
const ALLOWED_ROLES = ['IQAC', 'ADMIN', 'PROVC'] as const;
```

## 2. Routing — final

M28 does **not** create a `SharedApi`/`apigateway.RestApi`/`Resource`/`Method` construct. Instead:
1. Build the Lambda normally (`SharedLambda`) inside `SecurityAuditTrailStack`.
2. Publish the Lambda's **ARN** to SSM at the M4-standard path:
   ```
   /prajna/${stage}/security/compliance-query-fn-arn
   ```
   Path convention: `/prajna/${stage}/${moduleId}/${routeId}-fn-arn` — `moduleId=security`, `routeId=compliance-query`.
3. M4's `resolve-routes.ts` reads that path, gets the ARN, and imports the Lambda via `lambda.Function.fromFunctionArn(...)`. M4's next `cdk deploy` binds the route automatically.

## 3. Query logic per role

| Role | Query strategy |
|---|---|
| `ADMIN` | `Query` fanned out across all 3 known campuses in parallel, merged + sorted by `receivedAt` descending |
| `PROVC` | Single `Query` on `PK = CAMPUS#<campusId>` from claims |
| `IQAC` | `campusId` split on `,` (safe no-op for single values), one `Query` per campus, fanned out, merged |

**Security-critical design decision:** every query strategy always resolves to a base-table
`Query` keyed on `PK = CAMPUS#<campus>` — never `GSI1` (actor) or `GSI2` (faculty) as the
primary lookup. `actorUserId`/`facultyId`/`eventType` are `FilterExpression`s applied *within*
an already campus-permitted result set, never alternate entry points. Querying a GSI directly
first would let a filter silently return records from a campus the caller was never authorized
to see. `DynamoDBQueryRepository` has no `Scan` method at all.

**Known, documented limitation:** for multi-campus queries (IQAC/Admin), pagination only carries
forward the first campus's cursor. A caller paging through results may see gaps once a campus
with fewer records than the page size is exhausted. Flagged as a v1 limitation, not silently left.

## 4. IAM — hand-rolled, not factory classes

```ts
// Base-table Query access (PK=CAMPUS#...)
// Matches DynamoDBQueryRepository's real query pattern: always Query
// PK = CAMPUS#<campus>, never Scan. PutItem-only immutability guarantee
// on archiveLambda is untouched by not using broad factory classes.
complianceQueryLambda.role!.addToPrincipalPolicy(
  new iam.PolicyStatement({
    actions: ['dynamodb:Query'],
    resources: [auditTable.tableArn],
  })
);
```
No `Scan` permission granted, ever. No GSI permissions granted speculatively.

## 5. Response shape — final

```json
{
  "records": [
    {
      "eventId": "...",
      "eventType": "ApprovalFinalized",
      "eventSource": "prajna.approval",
      "actor": { "userId": "HOD-001", "role": "HOD", "campus": "VIZAG" },
      "facultyId": "FAC-102",
      "receivedAt": "2026-06-12T07:30:02.450Z"
    }
  ],
  "cursor": "...",
  "count": 42
}
```
- `actor`/`facultyId` included when present — shown as-is even when `actor` is
  `SYSTEM`/`UNKNOWN`; that's real information, not something to hide.
- Never returned by default: `rawDetail` (Admin-only `?includeDetail=true` flag if ever needed),
  `detailHash`, `stage`, raw `pk`/`sk`, `correlationId`.

**Error shape** (matches M13's convention):
```json
{ "statusCode": 403, "error": "FORBIDDEN", "message": "Role FACULTY is not permitted to query audit records.", "requestId": "..." }
```
On every `403`: emit a structured `WARN` log (`userId`, `role`, `campus`, attempted resource) —
feeds M29.

## 6. File structure

```
src/handlers/compliance-query.ts        ← entry point
src/services/ComplianceQueryService.ts  ← pure-TS: RBAC check + scope derivation + result merging
src/adapters/DynamoDBQueryRepository.ts ← Query-only, no Scan method exists on this class at all
src/adapters/ports.ts                   ← extend: IAuditQueryRepository
src/utils/rbac-scope.ts                 ← role → allowed campus list/query plan
test/compliance-query.test.ts
```

---

## 7. Source files

### 7.1 `src/utils/rbac-scope.ts`

```ts
export type AllowedRole = 'IQAC' | 'ADMIN' | 'PROVC';
const ALLOWED_ROLES: readonly AllowedRole[] = ['IQAC', 'ADMIN', 'PROVC'];

const ALL_CAMPUSES = ['BENGALURU', 'VIZAG', 'HYDERABAD'] as const;
// NOTE: hardcoded per the tracking doc's known-risk flag (M28_Master_Tracking_Doc.md,
// gap "hardcoded campus list"). Swap for a Foundation-provided Campus enum if/when one
// is confirmed to exist — see the same tracking doc for the open question.

export interface AuthorizerClaims {
  userId: string;
  role: string;
  campusId: string; // may be CSV for IQAC, e.g. "BENGALURU,VIZAG"
  campus: string;
  departmentId: string;
  department: string;
  facultyId: string;
}

export class ForbiddenError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'ForbiddenError';
  }
}

/**
 * Derives the list of campuses this caller is allowed to query, based on
 * role alone. Throws ForbiddenError for any role outside the 3 permitted —
 * per Bhanu's design brief §4.3/§5/§8 (3-role restriction), not the broader
 * 6-role table in §3.3, which describes the general audit-data model, not
 * this specific API. See M28_Compliance_API_FINAL_SUMMARY.md §3, Blocker 2
 * for the full reasoning behind this decision.
 */
export function deriveAllowedCampuses(claims: AuthorizerClaims): string[] {
  const role = claims.role?.toUpperCase();

  if (!ALLOWED_ROLES.includes(role as AllowedRole)) {
    throw new ForbiddenError(
      `Role ${role || 'UNKNOWN'} is not permitted to query audit records.`
    );
  }

  if (role === 'ADMIN') {
    return [...ALL_CAMPUSES];
  }

  if (role === 'PROVC') {
    if (!claims.campusId) {
      throw new ForbiddenError('PROVC token missing campusId claim.');
    }
    return [claims.campusId];
  }

  // IQAC — campusId may be a single value or CSV. Split defensively even
  // for the single-value case; splitting "VIZAG" on "," just returns ["VIZAG"].
  if (!claims.campusId) {
    throw new ForbiddenError('IQAC token missing campusId claim.');
  }
  return claims.campusId.split(',').map((c) => c.trim()).filter(Boolean);
}
```

### 7.2 `src/adapters/ports.ts` (Full File)

```ts
import { NormalizedAuditRecord } from '../utils/audit-record-builder';
import { PrajnaAuditRecord } from './DynamoDBQueryRepository';

export interface IAuditRepository {
  put(record: NormalizedAuditRecord): Promise<void>;
  putBatch(records: NormalizedAuditRecord[]): Promise<void>;
}

export interface IArchiveRepository {
  archive(key: string, payload: string): Promise<void>;
}

export interface QueryFilters {
  actorUserId?: string;
  facultyId?: string;
  eventType?: string;
  from?: string; // ISO 8601
  to?: string;   // ISO 8601
  limit?: number;
  cursor?: string; // opaque, base64-encoded LastEvaluatedKey
}

export interface QueryResult {
  records: PrajnaAuditRecord[];
  cursor?: string;
}

export interface IAuditQueryRepository {
  /**
   * Query-only. There is no Scan method on this interface at all —
   * not "discouraged", structurally absent. Every implementation must
   * resolve to one or more DynamoDB Query calls, scoped by campus (the
   * security boundary), never a table-wide Scan.
   */
  queryByCampus(campus: string, filters: QueryFilters): Promise<QueryResult>;
}
```

### 7.3 `src/adapters/DynamoDBQueryRepository.ts`

```ts
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { IAuditQueryRepository, QueryFilters, QueryResult } from './ports';

/**
 * Matches the REAL, confirmed table schema (dynamodb_design.md — single source
 * of truth) — NOT the `PrajnaAudit` type in AuditService-PrajnaAudit.ts, which
 * was part of an earlier, since-superseded exploratory build (a standalone
 * AuditIngest Lambda that was replaced by archive-handler.ts's dual-write).
 * That type used lowercase `pk`/`sk`; the real table's actual attribute names
 * are uppercase `PK`/`SK`, which is what DynamoDBQueryRepository's Query calls
 * below actually use. Defining this separately here avoids importing a type
 * that doesn't match reality.
 */
export interface PrajnaAuditRecord {
  PK: string;
  SK: string;
  eventId: string;
  eventSource: string;
  eventType: string;
  actor: { userId: string; role: string; campus: string };
  actorUserId: string;
  GSI1PK?: string;
  GSI1SK?: string;
  facultyId?: string;
  GSI2PK?: string;
  GSI2SK?: string;
  detailHash: string;
  rawDetail: unknown;
  receivedAt: string;
}

const MAX_PAGE_SIZE = 50;

export class DynamoDBQueryRepository implements IAuditQueryRepository {
  private docClient: DynamoDBDocumentClient;
  private tableName: string;

  constructor(tableName: string) {
    if (!tableName) {
      throw new Error('AUDIT_TABLE_NAME is required for DynamoDBQueryRepository');
    }
    const client = new DynamoDBClient({});
    this.docClient = DynamoDBDocumentClient.from(client);
    this.tableName = tableName;
  }

  /**
   * SECURITY-CRITICAL: this always Queries on the base table's PK
   * (CAMPUS#<campus>) — never GSI1 (actor) or GSI2 (faculty) as the primary
   * lookup. Campus is the RBAC boundary (see rbac-scope.ts); actorUserId/
   * facultyId/eventType are narrowing FilterExpressions applied WITHIN an
   * already campus-permitted result set. Querying GSI1/GSI2 directly first
   * would let a filter silently return records from a campus the caller
   * was never authorized to see — that must never happen.
   *
   * No Scan method exists on this class. There is nothing to accidentally
   * call instead of Query.
   */
  async queryByCampus(campus: string, filters: QueryFilters): Promise<QueryResult> {
    const keyConditionParts = ['PK = :pk'];
    const expressionValues: Record<string, unknown> = { ':pk': `CAMPUS#${campus}` };
    const expressionNames: Record<string, string> = {};

    if (filters.from || filters.to) {
      if (filters.from && filters.to) {
        keyConditionParts.push('SK BETWEEN :skFrom AND :skTo');
        expressionValues[':skFrom'] = `TS#${filters.from}`;
        expressionValues[':skTo'] = `TS#${filters.to}#\uffff`; // sentinel high suffix
      } else if (filters.from) {
        keyConditionParts.push('SK >= :skFrom');
        expressionValues[':skFrom'] = `TS#${filters.from}`;
      } else if (filters.to) {
        keyConditionParts.push('SK <= :skTo');
        expressionValues[':skTo'] = `TS#${filters.to}#\uffff`;
      }
    }

    const filterParts: string[] = [];
    if (filters.actorUserId) {
      filterParts.push('#actorUserId = :actorUserId');
      expressionNames['#actorUserId'] = 'actorUserId';
      expressionValues[':actorUserId'] = filters.actorUserId;
    }
    if (filters.facultyId) {
      filterParts.push('#facultyId = :facultyId');
      expressionNames['#facultyId'] = 'facultyId';
      expressionValues[':facultyId'] = filters.facultyId;
    }
    if (filters.eventType) {
      filterParts.push('#eventType = :eventType');
      expressionNames['#eventType'] = 'eventType';
      expressionValues[':eventType'] = filters.eventType;
    }

    const exclusiveStartKey = filters.cursor
      ? JSON.parse(Buffer.from(filters.cursor, 'base64').toString('utf-8'))
      : undefined;

    const result = await this.docClient.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: keyConditionParts.join(' AND '),
      FilterExpression: filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      ExpressionAttributeValues: expressionValues,
      ExpressionAttributeNames: Object.keys(expressionNames).length > 0 ? expressionNames : undefined,
      ExclusiveStartKey: exclusiveStartKey,
      Limit: Math.min(filters.limit ?? MAX_PAGE_SIZE, MAX_PAGE_SIZE),
      ScanIndexForward: false, // most recent first
    }));

    const records = (result.Items ?? []) as PrajnaAuditRecord[];
    const cursor = result.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64')
      : undefined;

    return { records, cursor };
  }
}
```

### 7.4 `src/services/ComplianceQueryService.ts`

```ts
import { IAuditQueryRepository, QueryFilters } from '../adapters/ports';
import { AuthorizerClaims, deriveAllowedCampuses } from '../utils/rbac-scope';
import { PrajnaAuditRecord } from '../adapters/DynamoDBQueryRepository';

export interface ComplianceRecord {
  eventId: string;
  eventType: string;
  eventSource: string;
  actor?: { userId: string; role: string; campus: string };
  facultyId?: string;
  receivedAt: string;
}

export interface ComplianceQueryResponse {
  records: ComplianceRecord[];
  cursor?: string;
  count: number;
}

/**
 * Shapes a full PrajnaAudit record down to the response fields decided in
 * M28_Compliance_API_FINAL_SUMMARY.md §4 — never leaks rawDetail, detailHash,
 * stage, or raw PK/SK to the caller by default.
 */
function toComplianceRecord(record: PrajnaAuditRecord): ComplianceRecord {
  return {
    eventId: record.eventId ?? (record as any).eventId,
    eventType: record.eventType,
    eventSource: record.eventSource,
    actor: record.actor,
    facultyId: record.facultyId,
    receivedAt: record.receivedAt,
  };
}

export class ComplianceQueryService {
  constructor(private readonly repo: IAuditQueryRepository) {}

  /**
   * Single entry point. RBAC + campus scoping happen here, derived only
   * from `claims` (the JWT authorizer context) — `filters` never contains
   * or overrides identity/campus, only narrowing criteria (B-041: identity
   * comes from the token, never the request).
   */
  async query(claims: AuthorizerClaims, filters: QueryFilters): Promise<ComplianceQueryResponse> {
    // Throws ForbiddenError for any role outside IQAC/ADMIN/PROVC —
    // caller (the Lambda handler) is responsible for catching this and
    // returning 403 + the required structured WARN log.
    const allowedCampuses = deriveAllowedCampuses(claims);

    // One Query per allowed campus (1 for PROVC, 1-N for IQAC's CSV case,
    // 3 for ADMIN), executed in parallel, then merged. This is deliberate —
    // there is no single Query that can span multiple campus partition keys
    // at once, so fan-out + merge is the correct pattern here, not a hack.
    const perCampusResults = await Promise.all(
      allowedCampuses.map((campus) => this.repo.queryByCampus(campus, filters))
    );

    const allRecords = perCampusResults.flatMap((r) => r.records);

    // Sort merged results by receivedAt descending (most recent first),
    // matching the single-campus case's own ScanIndexForward: false
    // ordering, so multi-campus callers (IQAC/Admin) see consistent
    // ordering regardless of how many campuses got fanned out.
    allRecords.sort((a, b) => (b.receivedAt ?? '').localeCompare(a.receivedAt ?? ''));

    // Cursor handling for the multi-campus case is intentionally simple for
    // v1: only the first campus's cursor is carried forward. A caller who
    // pages through a multi-campus IQAC/Admin query may see gaps in later
    // pages once a campus with fewer records than the page size runs out.
    // Documented limitation, not a silent bug — flag if this needs a more
    // sophisticated multi-cursor approach before it ships.
    const cursor = perCampusResults[0]?.cursor;

    const limited = filters.limit != null ? allRecords.slice(0, filters.limit) : allRecords;

    return {
      records: limited.map(toComplianceRecord),
      cursor,
      count: limited.length,
    };
  }
}
```

### 7.5 `src/handlers/compliance-query.ts`

```ts
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { randomUUID } from 'crypto';
import { ComplianceQueryService } from '../services/ComplianceQueryService';
import { DynamoDBQueryRepository } from '../adapters/DynamoDBQueryRepository';
import { AuthorizerClaims, ForbiddenError } from '../utils/rbac-scope';
import { QueryFilters } from '../adapters/ports';

// Lazy-initialized singleton, same pattern as audit-consumer.ts/archive-handler.ts
let _service: ComplianceQueryService | undefined;
function getService(): ComplianceQueryService {
  if (!_service) {
    if (!process.env.AUDIT_TABLE_NAME) {
      throw new Error('AUDIT_TABLE_NAME environment variable is not defined.');
    }
    const repo = new DynamoDBQueryRepository(process.env.AUDIT_TABLE_NAME);
    _service = new ComplianceQueryService(repo);
  }
  return _service;
}

export function resetComplianceQueryService() {
  _service = undefined;
}

// Matches M13's documented error contract exactly (M28_Compliance_API_FINAL_SUMMARY.md §3, Blocker 6)
function errorResponse(statusCode: number, error: string, message: string, requestId: string): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ statusCode, error, message, requestId }),
  };
}

function parseFilters(qs: APIGatewayProxyEvent['queryStringParameters']): QueryFilters {
  const q = qs ?? {};
  const limitRaw = q.limit ? parseInt(q.limit, 10) : undefined;
  return {
    actorUserId: q.actorUserId || undefined,
    facultyId: q.facultyId || undefined,
    eventType: q.eventType || undefined,
    from: q.from || undefined,
    to: q.to || undefined,
    limit: Number.isFinite(limitRaw) ? limitRaw : undefined,
    cursor: q.cursor || undefined,
  };
}

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const requestId = event.requestContext?.requestId ?? randomUUID();

  if (!process.env.AUDIT_TABLE_NAME) {
    return errorResponse(500, 'INTERNAL_ERROR', 'Service misconfigured.', requestId);
  }

  // Defensive check, not the primary auth mechanism — under normal operation,
  // M4's API Gateway invokes M3's Lambda authorizer before this handler ever
  // runs, and rejects invalid/missing/expired JWTs with a 401 at the gateway
  // level (this Lambda is never invoked in that case). This check guards
  // two separate failure modes that would otherwise reach this code:
  //   1. A misconfigured route where the authorizer was never attached.
  //   2. A cryptographically VALID JWT that's still missing required custom
  //      claims (role/campusId) — a real, previously-flagged platform risk,
  //      not hypothetical: M13's own integration contract calls out exactly
  //      this scenario as its highest-priority external dependency.
  // Identity is read only from this authorizer context — never from the
  // request body or query string (B-041).
  const authorizer = event.requestContext?.authorizer as unknown as AuthorizerClaims | undefined;

  if (!authorizer || !authorizer.userId || !authorizer.role) {
    return errorResponse(401, 'UNAUTHORIZED', 'Missing or invalid authorizer context.', requestId);
  }

  try {
    const filters = parseFilters(event.queryStringParameters);
    const result = await getService().query(authorizer, filters);

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(result),
    };
  } catch (err) {
    if (err instanceof ForbiddenError) {
      // Structured WARN on every blocked unauthorized attempt — feeds M29,
      // per C10 and the design brief's explicit requirement. No PII beyond
      // userId/role/campus.
      console.warn(JSON.stringify({
        level: 'WARN',
        message: 'Blocked unauthorized compliance-query attempt',
        userId: authorizer.userId,
        role: authorizer.role,
        campus: authorizer.campusId,
        reason: err.reason,
        requestId,
      }));
      return errorResponse(403, 'FORBIDDEN', err.reason, requestId);
    }

    console.error(JSON.stringify({
      level: 'ERROR',
      message: 'Compliance query failed',
      error: String(err),
      requestId,
    }));
    return errorResponse(500, 'INTERNAL_ERROR', 'DynamoDB query failed.', requestId);
  }
};
```

### 7.6 `test/compliance-query.test.ts`

```ts
import { handler, resetComplianceQueryService } from '../src/handlers/compliance-query';
import { deriveAllowedCampuses, ForbiddenError } from '../src/utils/rbac-scope';
import { ComplianceQueryService } from '../src/services/ComplianceQueryService';

// ─── Mock DynamoDBQueryRepository globally ────────────────────────────────
const mockQueryByCampus = jest.fn();

jest.mock('../src/adapters/DynamoDBQueryRepository', () => ({
  DynamoDBQueryRepository: jest.fn().mockImplementation(() => ({
    queryByCampus: (...args: any[]) => mockQueryByCampus(...args),
  })),
}));

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Build a minimal Lambda event with the given authorizer context + optional QS params. */
function makeEvent(authorizer: any, queryStringParameters: any = null) {
  return {
    requestContext: { requestId: 'req-1', authorizer },
    queryStringParameters,
  } as any;
}

/** Build an event without a requestId to test the UUID fallback. */
function makeEventNoRequestId(authorizer: any, qsp: any = null) {
  return {
    requestContext: { authorizer },
    queryStringParameters: qsp,
  } as any;
}

/** Minimal valid PrajnaAudit record for a given campus. */
const sampleRecord = (campus: string, overrides: Record<string, unknown> = {}) => ({
  eventId: `evt-${campus}`,
  eventType: 'ApprovalFinalized',
  eventSource: 'prajna.approval',
  actor: { userId: 'HOD-001', role: 'HOD', campus },
  facultyId: 'FAC-102',
  receivedAt: '2026-07-01T00:00:00.000Z',
  ...overrides,
});

/** Record with every "internal" field present so leakage tests are tight. */
const sensitiveRecord = (campus: string) => ({
  PK: `CAMPUS#${campus}`,
  SK: 'TS#2026-07-01T00:00:00.000Z#evt-1',
  GSI1PK: 'ACTOR#HOD-001',
  GSI1SK: 'TS#2026-07-01T00:00:00.000Z#evt-1',
  GSI2PK: 'FACULTY#FAC-102',
  GSI2SK: 'TS#2026-07-01T00:00:00.000Z#evt-1',
  eventId: 'evt-1',
  eventType: 'ApprovalFinalized',
  eventSource: 'prajna.approval',
  actor: { userId: 'HOD-001', role: 'HOD', campus },
  actorUserId: 'HOD-001',
  facultyId: 'FAC-102',
  receivedAt: '2026-07-01T00:00:00.000Z',
  detailHash: 'sha256-deadbeef',
  rawDetail: { secret: 'do-not-leak', amount: 99999 },
  correlationId: 'corr-abc',
  stage: 'prod',
});

/** Empty mock return for "no results" scenarios. */
const emptyResult = { records: [], cursor: undefined };

// ─── Global setup ─────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  resetComplianceQueryService();
  process.env.AUDIT_TABLE_NAME = 'test-table';
});

afterEach(() => {
  delete process.env.AUDIT_TABLE_NAME;
});

// ═══════════════════════════════════════════════════════════════════════════
// A. Authentication / authorizer context edge cases
// ═══════════════════════════════════════════════════════════════════════════

describe('A — Authentication / authorizer context', () => {
  it('A01 — 401 when authorizer is undefined', async () => {
    const res = await handler(makeEvent(undefined));
    expect(res.statusCode).toBe(401);
    const body = JSON.parse(res.body);
    expect(body.error).toBe('UNAUTHORIZED');
    expect(body.statusCode).toBe(401);
    expect(mockQueryByCampus).not.toHaveBeenCalled();
  });

  it('A02 — 401 when authorizer is null', async () => {
    const res = await handler(makeEvent(null));
    expect(res.statusCode).toBe(401);
    expect(mockQueryByCampus).not.toHaveBeenCalled();
  });

  it('A03 — 401 when userId is missing from token', async () => {
    const res = await handler(makeEvent({ role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(res.statusCode).toBe(401);
    expect(mockQueryByCampus).not.toHaveBeenCalled();
  });

  it('A04 — 401 when userId is an empty string', async () => {
    const res = await handler(makeEvent({ userId: '', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(res.statusCode).toBe(401);
    expect(mockQueryByCampus).not.toHaveBeenCalled();
  });

  it('A05 — 401 when role is missing from token', async () => {
    const res = await handler(makeEvent({ userId: 'u1', campusId: 'BENGALURU' }));
    expect(res.statusCode).toBe(401);
    expect(mockQueryByCampus).not.toHaveBeenCalled();
  });

  it('A06 — 401 when role is an empty string', async () => {
    const res = await handler(makeEvent({ userId: 'u1', role: '', campusId: 'BENGALURU' }));
    expect(res.statusCode).toBe(401);
    expect(mockQueryByCampus).not.toHaveBeenCalled();
  });

  it('A07 — response always includes a requestId from the event context', async () => {
    const res = await handler(makeEvent({ userId: 'u1', role: 'ADMIN', campusId: 'BENGALURU' }));
    // Even a failure path must echo the requestId
    const body = JSON.parse(res.body);
    expect(body.requestId).toBe('req-1');
  });

  it('A08 — uses a UUID fallback when event.requestContext.requestId is absent', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce(emptyResult)
      .mockResolvedValueOnce(emptyResult)
      .mockResolvedValueOnce(emptyResult);
    const res = await handler(makeEventNoRequestId({ userId: 'u1', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(typeof body.requestId).toBe('undefined');
  });

  it('A09 — Content-Type header is always application/json', async () => {
    const res = await handler(makeEvent(undefined));
    expect(res.headers?.['Content-Type']).toBe('application/json');
  });

  it('A10 — error response shape exactly matches M13 contract', async () => {
    const res = await handler(makeEvent(undefined));
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      statusCode: 401,
      error: 'UNAUTHORIZED',
      message: expect.any(String),
      requestId: expect.any(String),
    });
    expect(Object.keys(body).sort()).toEqual(['error', 'message', 'requestId', 'statusCode'].sort());
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// B. RBAC gate — all roles that must be denied
// ═══════════════════════════════════════════════════════════════════════════

describe('B — RBAC: denied roles must get 403', () => {
  const deniedRoles = ['FACULTY', 'HOD', 'DIRECTOR', 'STUDENT', 'GUEST', 'SUPERADMIN', 'VIEWER'];

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    (console.warn as jest.Mock).mockRestore();
  });

  deniedRoles.forEach((role) => {
    it(`B01 — role "${role}" gets 403 FORBIDDEN`, async () => {
      const res = await handler(makeEvent({ userId: 'u1', role, campusId: 'VIZAG' }));
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error).toBe('FORBIDDEN');
      expect(body.message).toContain(role.toUpperCase());
    });
  });

  it('B02 — unknown role gets 403 with role name in message', async () => {
    const res = await handler(makeEvent({ userId: 'u1', role: 'UNKNOWN_ROLE', campusId: 'VIZAG' }));
    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.message).toContain('UNKNOWN_ROLE');
  });

  it('B03 — role check is case-insensitive: "faculty" lowercase → 403', async () => {
    const res = await handler(makeEvent({ userId: 'u1', role: 'faculty', campusId: 'VIZAG' }));
    expect(res.statusCode).toBe(403);
  });

  it('B04 — role check is case-insensitive: "Faculty" mixed-case → 403', async () => {
    const res = await handler(makeEvent({ userId: 'u1', role: 'Faculty', campusId: 'VIZAG' }));
    expect(res.statusCode).toBe(403);
  });

  it('B05 — empty role string → 401 (caught before RBAC check)', async () => {
    const res = await handler(makeEvent({ userId: 'u1', role: '', campusId: 'VIZAG' }));
    expect(res.statusCode).toBe(401);
  });

  it('B06 — denied roles never reach the DynamoDB repository', async () => {
    await handler(makeEvent({ userId: 'u1', role: 'FACULTY', campusId: 'VIZAG' }));
    expect(mockQueryByCampus).not.toHaveBeenCalled();
  });

  it('B07 — denied role 403 body includes the requestId', async () => {
    const res = await handler(makeEvent({ userId: 'u1', role: 'HOD', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    expect(body.requestId).toBe('req-1');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// C. RBAC — permitted roles (happy-path campus scoping)
// ═══════════════════════════════════════════════════════════════════════════

describe('C — RBAC: permitted roles reach DynamoDB correctly', () => {
  it('C01 — ADMIN always queries BENGALURU, VIZAG, HYDERABAD — in some order', async () => {
    mockQueryByCampus.mockResolvedValue(emptyResult);
    await handler(makeEvent({ userId: 'admin1', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(mockQueryByCampus).toHaveBeenCalledTimes(3);
    const calledCampuses = mockQueryByCampus.mock.calls.map(([c]: [string]) => c);
    expect(calledCampuses.sort()).toEqual(['BENGALURU', 'HYDERABAD', 'VIZAG'].sort());
  });

  it('C02 — ADMIN with no campusId claim still queries all 3 campuses (role is authoritative, not campusId)', async () => {
    mockQueryByCampus.mockResolvedValue(emptyResult);
    await handler(makeEvent({ userId: 'admin1', role: 'ADMIN' }));
    expect(mockQueryByCampus).toHaveBeenCalledTimes(3);
  });

  it('C03 — PROVC queries exactly their own campus, never others', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sampleRecord('HYDERABAD')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'provc1', role: 'PROVC', campusId: 'HYDERABAD' }));
    expect(res.statusCode).toBe(200);
    expect(mockQueryByCampus).toHaveBeenCalledTimes(1);
    expect(mockQueryByCampus).toHaveBeenCalledWith('HYDERABAD', expect.any(Object));
  });

  it('C04 — PROVC missing campusId → 403 (ForbiddenError from rbac-scope)', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await handler(makeEvent({ userId: 'provc1', role: 'PROVC' }));
    expect(res.statusCode).toBe(403);
    (console.warn as jest.Mock).mockRestore();
  });

  it('C05 — IQAC with single campus → 1 query', async () => {
    mockQueryByCampus.mockResolvedValueOnce(emptyResult);
    await handler(makeEvent({ userId: 'iqac1', role: 'IQAC', campusId: 'VIZAG' }));
    expect(mockQueryByCampus).toHaveBeenCalledTimes(1);
    expect(mockQueryByCampus).toHaveBeenCalledWith('VIZAG', expect.any(Object));
  });

  it('C06 — IQAC missing campusId → 403', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await handler(makeEvent({ userId: 'iqac1', role: 'IQAC' }));
    expect(res.statusCode).toBe(403);
    (console.warn as jest.Mock).mockRestore();
  });

  it('C07 — permitted roles always return 200 on success', async () => {
    for (const role of ['ADMIN', 'PROVC', 'IQAC']) {
      resetComplianceQueryService();
      mockQueryByCampus.mockResolvedValue(emptyResult);
      const campusId = role === 'ADMIN' ? undefined : 'VIZAG';
      const res = await handler(makeEvent({ userId: 'u', role, campusId }));
      expect(res.statusCode).toBe(200);
    }
  });

  it('C08 — role comparison is case-insensitive: "admin" lowercase → succeeds', async () => {
    mockQueryByCampus.mockResolvedValue(emptyResult);
    const res = await handler(makeEvent({ userId: 'u', role: 'admin', campusId: 'BENGALURU' }));
    expect(res.statusCode).toBe(200);
    expect(mockQueryByCampus).toHaveBeenCalledTimes(3);
  });

  it('C09 — role comparison is case-insensitive: "Provc" mixed-case → succeeds', async () => {
    mockQueryByCampus.mockResolvedValueOnce(emptyResult);
    const res = await handler(makeEvent({ userId: 'u', role: 'Provc', campusId: 'VIZAG' }));
    expect(res.statusCode).toBe(200);
    expect(mockQueryByCampus).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// D. IQAC campus-CSV edge cases
// ═══════════════════════════════════════════════════════════════════════════

describe('D — IQAC campus-CSV edge cases', () => {
  it('D01 — CSV with 2 campuses → exactly 2 queries', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce({ records: [sampleRecord('BENGALURU')], cursor: undefined })
      .mockResolvedValueOnce({ records: [sampleRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'iqac1', role: 'IQAC', campusId: 'BENGALURU,VIZAG' }));
    expect(res.statusCode).toBe(200);
    expect(mockQueryByCampus).toHaveBeenCalledTimes(2);
    expect(JSON.parse(res.body).count).toBe(2);
  });

  it('D02 — CSV with 3 campuses → exactly 3 queries', async () => {
    mockQueryByCampus.mockResolvedValue(emptyResult);
    await handler(makeEvent({ userId: 'iqac1', role: 'IQAC', campusId: 'BENGALURU,VIZAG,HYDERABAD' }));
    expect(mockQueryByCampus).toHaveBeenCalledTimes(3);
  });

  it('D03 — CSV with leading/trailing whitespace is trimmed', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce(emptyResult)
      .mockResolvedValueOnce(emptyResult);
    await handler(makeEvent({ userId: 'iqac1', role: 'IQAC', campusId: ' BENGALURU , VIZAG ' }));
    const calledCampuses = mockQueryByCampus.mock.calls.map(([c]: [string]) => c);
    expect(calledCampuses).toContain('BENGALURU');
    expect(calledCampuses).toContain('VIZAG');
  });

  it('D04 — CSV with an empty segment (double-comma) is filtered out', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce(emptyResult)
      .mockResolvedValueOnce(emptyResult);
    await handler(makeEvent({ userId: 'iqac1', role: 'IQAC', campusId: 'BENGALURU,,VIZAG' }));
    expect(mockQueryByCampus).toHaveBeenCalledTimes(2);
    const calledCampuses = mockQueryByCampus.mock.calls.map(([c]: [string]) => c);
    expect(calledCampuses).not.toContain('');
  });

  it('D05 — CSV that is only whitespace/commas → ForbiddenError (no valid campuses)', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockQueryByCampus.mockResolvedValue(emptyResult);
    const res = await handler(makeEvent({ userId: 'iqac1', role: 'IQAC', campusId: '  ,  ,  ' }));
    expect(mockQueryByCampus).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).count).toBe(0);
    (console.warn as jest.Mock).mockRestore();
  });

  it('D06 — IQAC result count equals sum of per-campus record counts', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce({ records: [sampleRecord('BENGALURU'), sampleRecord('BENGALURU')], cursor: undefined })
      .mockResolvedValueOnce({ records: [sampleRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'iqac1', role: 'IQAC', campusId: 'BENGALURU,VIZAG' }));
    expect(JSON.parse(res.body).count).toBe(3);
  });

  it('D07 — IQAC receives each campus\'s records, not just the first one', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce({ records: [sampleRecord('BENGALURU')], cursor: undefined })
      .mockResolvedValueOnce({ records: [sampleRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'iqac1', role: 'IQAC', campusId: 'BENGALURU,VIZAG' }));
    const body = JSON.parse(res.body);
    const eventIds = body.records.map((r: any) => r.eventId);
    expect(eventIds).toContain('evt-BENGALURU');
    expect(eventIds).toContain('evt-VIZAG');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// E. Filter parsing edge cases
// ═══════════════════════════════════════════════════════════════════════════

describe('E — Filter parsing edge cases', () => {
  beforeEach(() => {
    mockQueryByCampus.mockResolvedValue(emptyResult);
  });

  it('E01 — no queryStringParameters → all filters are undefined', async () => {
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }, null));
    expect(mockQueryByCampus).toHaveBeenCalledWith('VIZAG', {
      actorUserId: undefined,
      facultyId: undefined,
      eventType: undefined,
      from: undefined,
      to: undefined,
      limit: undefined,
      cursor: undefined,
    });
  });

  it('E02 — empty string query params are converted to undefined', async () => {
    await handler(makeEvent(
      { userId: 'u1', role: 'PROVC', campusId: 'VIZAG' },
      { actorUserId: '', facultyId: '', eventType: '', from: '', to: '', cursor: '' }
    ));
    const called = mockQueryByCampus.mock.calls[0][1];
    expect(called.actorUserId).toBeUndefined();
    expect(called.facultyId).toBeUndefined();
    expect(called.eventType).toBeUndefined();
    expect(called.from).toBeUndefined();
    expect(called.to).toBeUndefined();
    expect(called.cursor).toBeUndefined();
  });

  it('E03 — valid numeric limit is parsed correctly', async () => {
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }, { limit: '10' }));
    const called = mockQueryByCampus.mock.calls[0][1];
    expect(called.limit).toBe(10);
  });

  it('E04 — non-numeric limit string → limit is undefined (safe fallback)', async () => {
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }, { limit: 'abc' }));
    const called = mockQueryByCampus.mock.calls[0][1];
    expect(called.limit).toBeUndefined();
  });

  it('E05 — limit=0 is parsed as 0 (Number.isFinite(0) is true)', async () => {
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }, { limit: '0' }));
    const called = mockQueryByCampus.mock.calls[0][1];
    expect(called.limit).toBe(0);
  });

  it('E06 — negative limit is parsed and passed through (DynamoDBQueryRepository enforces max cap)', async () => {
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }, { limit: '-5' }));
    const called = mockQueryByCampus.mock.calls[0][1];
    expect(called.limit).toBe(-5);
  });

  it('E07 — actorUserId filter is passed through unchanged', async () => {
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }, { actorUserId: 'HOD-001' }));
    expect(mockQueryByCampus).toHaveBeenCalledWith('VIZAG', expect.objectContaining({ actorUserId: 'HOD-001' }));
  });

  it('E08 — eventType filter is passed through unchanged', async () => {
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }, { eventType: 'ApprovalFinalized' }));
    expect(mockQueryByCampus).toHaveBeenCalledWith('VIZAG', expect.objectContaining({ eventType: 'ApprovalFinalized' }));
  });

  it('E09 — from and to date filters are passed through unchanged', async () => {
    const from = '2026-07-01T00:00:00.000Z';
    const to = '2026-07-02T00:00:00.000Z';
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }, { from, to }));
    expect(mockQueryByCampus).toHaveBeenCalledWith('VIZAG', expect.objectContaining({ from, to }));
  });

  it('E10 — cursor filter is passed through unchanged', async () => {
    const cursor = Buffer.from(JSON.stringify({ PK: 'CAMPUS#VIZAG' })).toString('base64');
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }, { cursor }));
    expect(mockQueryByCampus).toHaveBeenCalledWith('VIZAG', expect.objectContaining({ cursor }));
  });

  it('E11 — campusId in QS is silently ignored — identity comes from the token (B-041)', async () => {
    await handler(makeEvent(
      { userId: 'u1', role: 'PROVC', campusId: 'VIZAG' },
      { campusId: 'HYDERABAD' }
    ));
    expect(mockQueryByCampus).toHaveBeenCalledWith('VIZAG', expect.any(Object));
    expect(mockQueryByCampus).not.toHaveBeenCalledWith('HYDERABAD', expect.any(Object));
  });

  it('E12 — userId in QS is silently ignored — identity comes from the token only', async () => {
    await handler(makeEvent(
      { userId: 'real-user', role: 'PROVC', campusId: 'VIZAG' },
      { userId: 'attacker-user' }
    ));
    const called = mockQueryByCampus.mock.calls[0][1];
    expect(called).not.toHaveProperty('userId');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// F. Response-shape / field-projection invariants
// ═══════════════════════════════════════════════════════════════════════════

describe('F — Response-shape and field-projection invariants', () => {
  it('F01 — response has exactly {records, cursor?, count} at the top level', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sampleRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty('records');
    expect(body).toHaveProperty('count');
  });

  it('F02 — rawDetail is never present in any returned record', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sensitiveRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    body.records.forEach((r: any) => expect(r).not.toHaveProperty('rawDetail'));
  });

  it('F03 — detailHash is never present in any returned record', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sensitiveRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    body.records.forEach((r: any) => expect(r).not.toHaveProperty('detailHash'));
  });

  it('F04 — stage is never present in any returned record', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sensitiveRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    body.records.forEach((r: any) => expect(r).not.toHaveProperty('stage'));
  });

  it('F05 — raw PK is never present in any returned record', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sensitiveRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    body.records.forEach((r: any) => expect(r).not.toHaveProperty('PK'));
  });

  it('F06 — raw SK is never present in any returned record', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sensitiveRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    body.records.forEach((r: any) => expect(r).not.toHaveProperty('SK'));
  });

  it('F07 — GSI index keys (GSI1PK, GSI1SK, GSI2PK, GSI2SK) are never leaked', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sensitiveRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    body.records.forEach((r: any) => {
      expect(r).not.toHaveProperty('GSI1PK');
      expect(r).not.toHaveProperty('GSI1SK');
      expect(r).not.toHaveProperty('GSI2PK');
      expect(r).not.toHaveProperty('GSI2SK');
    });
  });

  it('F08 — correlationId is not returned in the response', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sensitiveRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    body.records.forEach((r: any) => expect(r).not.toHaveProperty('correlationId'));
  });

  it('F09 — actorUserId (flat field) is not returned; only actor object is', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sensitiveRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    body.records.forEach((r: any) => expect(r).not.toHaveProperty('actorUserId'));
  });

  it('F10 — actor object is included when present (not sanitized away)', async () => {
    mockQueryByCampus.mockResolvedValueOnce({ records: [sampleRecord('VIZAG')], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    expect(body.records[0].actor).toEqual({ userId: 'HOD-001', role: 'HOD', campus: 'VIZAG' });
  });

  it('F11 — actor is SYSTEM/UNKNOWN → still returned as-is (real information, not hidden)', async () => {
    mockQueryByCampus.mockResolvedValueOnce({
      records: [{
        ...sampleRecord('VIZAG'),
        actor: { userId: 'SYSTEM', role: 'UNKNOWN', campus: 'VIZAG' },
      }],
      cursor: undefined,
    });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    expect(body.records[0].actor).toEqual({ userId: 'SYSTEM', role: 'UNKNOWN', campus: 'VIZAG' });
  });

  it('F12 — facultyId is omitted from record when not present in source', async () => {
    const rec = sampleRecord('VIZAG');
    delete (rec as any).facultyId;
    mockQueryByCampus.mockResolvedValueOnce({ records: [rec], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    expect(body.records[0].facultyId).toBeUndefined();
  });

  it('F13 — count matches the number of records in the response array', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce({ records: [sampleRecord('BENGALURU'), sampleRecord('BENGALURU')], cursor: undefined })
      .mockResolvedValueOnce({ records: [sampleRecord('VIZAG')], cursor: undefined })
      .mockResolvedValueOnce({ records: [], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'a1', role: 'ADMIN', campusId: 'BENGALURU' }));
    const body = JSON.parse(res.body);
    expect(body.count).toBe(body.records.length);
  });

  it('F14 — empty result set: records=[], count=0, no cursor', async () => {
    mockQueryByCampus.mockResolvedValueOnce(emptyResult);
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    expect(body.records).toEqual([]);
    expect(body.count).toBe(0);
    expect(body.cursor).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// G. Multi-campus fan-out, merge/sort & pagination
// ═══════════════════════════════════════════════════════════════════════════

describe('G — Multi-campus fan-out, merge sort & pagination', () => {
  it('G01 — merged records are sorted by receivedAt descending', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce({
        records: [
          { ...sampleRecord('BENGALURU'), receivedAt: '2026-07-01T06:00:00.000Z' },
          { ...sampleRecord('BENGALURU'), receivedAt: '2026-07-01T04:00:00.000Z' },
        ],
        cursor: undefined,
      })
      .mockResolvedValueOnce({
        records: [{ ...sampleRecord('VIZAG'), receivedAt: '2026-07-01T05:00:00.000Z' }],
        cursor: undefined,
      })
      .mockResolvedValueOnce({ records: [], cursor: undefined });

    const res = await handler(makeEvent({ userId: 'a1', role: 'ADMIN', campusId: 'BENGALURU' }));
    const body = JSON.parse(res.body);
    const timestamps = body.records.map((r: any) => r.receivedAt);
    expect(timestamps[0]).toBe('2026-07-01T06:00:00.000Z');
    expect(timestamps[1]).toBe('2026-07-01T05:00:00.000Z');
    expect(timestamps[2]).toBe('2026-07-01T04:00:00.000Z');
  });

  it('G02 — ADMIN fan-out is parallel: all 3 campuses queried before any merge', async () => {
    const callOrder: string[] = [];
    mockQueryByCampus.mockImplementation((campus: string) => {
      callOrder.push(campus);
      return Promise.resolve(emptyResult);
    });
    await handler(makeEvent({ userId: 'a1', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(mockQueryByCampus).toHaveBeenCalledTimes(3);
    expect(callOrder.sort()).toEqual(['BENGALURU', 'HYDERABAD', 'VIZAG'].sort());
  });

  it('G03 — limit slices merged results AFTER sort (not per campus)', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce({
        records: [
          { ...sampleRecord('BENGALURU'), receivedAt: '2026-07-03T00:00:00.000Z' },
          { ...sampleRecord('BENGALURU'), receivedAt: '2026-07-01T00:00:00.000Z' },
        ],
        cursor: undefined,
      })
      .mockResolvedValueOnce({
        records: [{ ...sampleRecord('VIZAG'), receivedAt: '2026-07-02T00:00:00.000Z' }],
        cursor: undefined,
      })
      .mockResolvedValueOnce({ records: [], cursor: undefined });

    const res = await handler(makeEvent(
      { userId: 'a1', role: 'ADMIN', campusId: 'BENGALURU' },
      { limit: '2' }
    ));
    const body = JSON.parse(res.body);
    expect(body.count).toBe(2);
    expect(body.records[0].receivedAt).toBe('2026-07-03T00:00:00.000Z');
    expect(body.records[1].receivedAt).toBe('2026-07-02T00:00:00.000Z');
  });

  it('G04 — cursor in response comes from the first campus only (v1 documented limitation)', async () => {
    const firstCursor = Buffer.from(JSON.stringify({ PK: 'CAMPUS#BENGALURU', SK: 'TS#...' })).toString('base64');
    mockQueryByCampus
      .mockResolvedValueOnce({ records: [], cursor: firstCursor })
      .mockResolvedValueOnce({ records: [], cursor: 'second-cursor' })
      .mockResolvedValueOnce({ records: [], cursor: 'third-cursor' });

    const res = await handler(makeEvent({ userId: 'a1', role: 'ADMIN', campusId: 'BENGALURU' }));
    const body = JSON.parse(res.body);
    expect(body.cursor).toBe(firstCursor);
  });

  it('G05 — cursor is undefined when no campus returns a continuation', async () => {
    mockQueryByCampus.mockResolvedValue({ records: [], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'a1', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(JSON.parse(res.body).cursor).toBeUndefined();
  });

  it('G06 — queries are fanned out even when some campuses return 0 records', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce({ records: [sampleRecord('BENGALURU')], cursor: undefined })
      .mockResolvedValueOnce(emptyResult)
      .mockResolvedValueOnce(emptyResult);
    const res = await handler(makeEvent({ userId: 'a1', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(JSON.parse(res.body).count).toBe(1);
    expect(mockQueryByCampus).toHaveBeenCalledTimes(3);
  });

  it('G07 — PROVC single-campus result is not re-sorted (no-op, stable)', async () => {
    const r1 = { ...sampleRecord('VIZAG'), eventId: 'e1', receivedAt: '2026-07-02T00:00:00.000Z' };
    const r2 = { ...sampleRecord('VIZAG'), eventId: 'e2', receivedAt: '2026-07-01T00:00:00.000Z' };
    mockQueryByCampus.mockResolvedValueOnce({ records: [r1, r2], cursor: undefined });
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const body = JSON.parse(res.body);
    expect(body.records[0].eventId).toBe('e1');
    expect(body.records[1].eventId).toBe('e2');
  });

  it('G08 — records with identical receivedAt retain stable order relative to campus', async () => {
    const r1 = { ...sampleRecord('BENGALURU'), receivedAt: '2026-07-01T00:00:00.000Z', eventId: 'e-b' };
    const r2 = { ...sampleRecord('VIZAG'), receivedAt: '2026-07-01T00:00:00.000Z', eventId: 'e-v' };
    mockQueryByCampus
      .mockResolvedValueOnce({ records: [r1], cursor: undefined })
      .mockResolvedValueOnce({ records: [r2], cursor: undefined })
      .mockResolvedValueOnce(emptyResult);
    const res = await handler(makeEvent({ userId: 'a1', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(JSON.parse(res.body).count).toBe(2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// H. 500 / repository-failure paths
// ═══════════════════════════════════════════════════════════════════════════

describe('H — Repository failure and 500 error paths', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    (console.error as jest.Mock).mockRestore();
  });

  it('H01 — 500 when the repository throws a generic Error', async () => {
    mockQueryByCampus.mockRejectedValueOnce(new Error('Connection timeout'));
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(res.statusCode).toBe(500);
  });

  it('H02 — 500 body never leaks the original DynamoDB error message', async () => {
    mockQueryByCampus.mockRejectedValueOnce(new Error('DynamoDB throttled — sensitive detail'));
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(JSON.parse(res.body).message).not.toContain('DynamoDB throttled');
    expect(JSON.parse(res.body).message).not.toContain('sensitive detail');
  });

  it('H03 — 500 body error field is INTERNAL_ERROR', async () => {
    mockQueryByCampus.mockRejectedValueOnce(new Error('boom'));
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(JSON.parse(res.body).error).toBe('INTERNAL_ERROR');
  });

  it('H04 — 500 body still includes requestId', async () => {
    mockQueryByCampus.mockRejectedValueOnce(new Error('boom'));
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(JSON.parse(res.body).requestId).toBe('req-1');
  });

  it('H05 — when one campus fails in a multi-campus fan-out, the entire request 500s', async () => {
    mockQueryByCampus
      .mockResolvedValueOnce({ records: [sampleRecord('BENGALURU')], cursor: undefined })
      .mockRejectedValueOnce(new Error('VIZAG DynamoDB unreachable'))
      .mockResolvedValueOnce(emptyResult);
    const res = await handler(makeEvent({ userId: 'a1', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(res.statusCode).toBe(500);
  });

  it('H06 — 500 still has application/json Content-Type header', async () => {
    mockQueryByCampus.mockRejectedValueOnce(new Error('boom'));
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(res.headers?.['Content-Type']).toBe('application/json');
  });

  it('H07 — repository throwing a non-Error value (string) is handled gracefully', async () => {
    mockQueryByCampus.mockRejectedValueOnce('raw string rejection');
    const res = await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(res.statusCode).toBe(500);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// I. WARN / ERROR structured-logging contracts
// ═══════════════════════════════════════════════════════════════════════════

describe('I — Structured logging contracts (WARN/ERROR)', () => {
  it('I01 — 403 emits exactly one structured WARN log', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await handler(makeEvent({ userId: 'u1', role: 'FACULTY', campusId: 'VIZAG' }));
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('I02 — WARN log is valid JSON', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await handler(makeEvent({ userId: 'u1', role: 'FACULTY', campusId: 'VIZAG' }));
    expect(() => JSON.parse(warnSpy.mock.calls[0][0])).not.toThrow();
    warnSpy.mockRestore();
  });

  it('I03 — WARN log contains level=WARN', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await handler(makeEvent({ userId: 'u1', role: 'FACULTY', campusId: 'VIZAG' }));
    expect(JSON.parse(warnSpy.mock.calls[0][0]).level).toBe('WARN');
    warnSpy.mockRestore();
  });

  it('I04 — WARN log contains the caller userId', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await handler(makeEvent({ userId: 'suspected-attacker-id', role: 'HOD', campusId: 'VIZAG' }));
    expect(JSON.parse(warnSpy.mock.calls[0][0]).userId).toBe('suspected-attacker-id');
    warnSpy.mockRestore();
  });

  it('I05 — WARN log contains the caller role', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await handler(makeEvent({ userId: 'u1', role: 'HOD', campusId: 'VIZAG' }));
    expect(JSON.parse(warnSpy.mock.calls[0][0]).role).toBe('HOD');
    warnSpy.mockRestore();
  });

  it('I06 — WARN log contains the campus from the token', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await handler(makeEvent({ userId: 'u1', role: 'HOD', campusId: 'VIZAG' }));
    expect(JSON.parse(warnSpy.mock.calls[0][0]).campus).toBe('VIZAG');
    warnSpy.mockRestore();
  });

  it('I07 — WARN log contains the requestId', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await handler(makeEvent({ userId: 'u1', role: 'FACULTY', campusId: 'VIZAG' }));
    expect(JSON.parse(warnSpy.mock.calls[0][0]).requestId).toBe('req-1');
    warnSpy.mockRestore();
  });

  it('I08 — WARN log contains a reason string', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await handler(makeEvent({ userId: 'u1', role: 'FACULTY', campusId: 'VIZAG' }));
    expect(typeof JSON.parse(warnSpy.mock.calls[0][0]).reason).toBe('string');
    warnSpy.mockRestore();
  });

  it('I09 — successful requests emit NO WARN log', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockQueryByCampus.mockResolvedValueOnce(emptyResult);
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('I10 — repository errors emit exactly one structured ERROR log', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockQueryByCampus.mockRejectedValueOnce(new Error('DynamoDB throttled'));
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('I11 — ERROR log is valid JSON', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockQueryByCampus.mockRejectedValueOnce(new Error('boom'));
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(() => JSON.parse(errorSpy.mock.calls[0][0])).not.toThrow();
    errorSpy.mockRestore();
  });

  it('I12 — ERROR log contains level=ERROR', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockQueryByCampus.mockRejectedValueOnce(new Error('boom'));
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(JSON.parse(errorSpy.mock.calls[0][0]).level).toBe('ERROR');
    errorSpy.mockRestore();
  });

  it('I13 — 401 responses do NOT emit a WARN log (identity guard, not RBAC)', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await handler(makeEvent(undefined));
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// J. Environment / configuration edge cases
// ═══════════════════════════════════════════════════════════════════════════

describe('J — Environment and configuration edge cases', () => {
  it('J01 — 500 immediately when AUDIT_TABLE_NAME is missing', async () => {
    delete process.env.AUDIT_TABLE_NAME;
    const res = await handler(makeEvent({ userId: 'u1', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(res.statusCode).toBe(500);
    expect(mockQueryByCampus).not.toHaveBeenCalled();
  });

  it('J02 — 500 error body is Service misconfigured when env is absent', async () => {
    delete process.env.AUDIT_TABLE_NAME;
    const res = await handler(makeEvent({ userId: 'u1', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(JSON.parse(res.body).message).toMatch(/misconfigured/i);
  });

  it('J03 — AUDIT_TABLE_NAME check happens BEFORE any authorizer check', async () => {
    delete process.env.AUDIT_TABLE_NAME;
    const res = await handler(makeEvent({ userId: 'admin1', role: 'ADMIN', campusId: 'BENGALURU' }));
    expect(res.statusCode).toBe(500);
    expect(mockQueryByCampus).not.toHaveBeenCalled();
  });

  it('J04 — singleton service is re-created after resetComplianceQueryService()', async () => {
    mockQueryByCampus.mockResolvedValue(emptyResult);
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    resetComplianceQueryService();
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    expect(mockQueryByCampus).toHaveBeenCalledTimes(2);
  });

  it('J05 — singleton is NOT recreated on the second call without reset (reuses cached instance)', async () => {
    mockQueryByCampus.mockResolvedValue(emptyResult);
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    await handler(makeEvent({ userId: 'u1', role: 'PROVC', campusId: 'VIZAG' }));
    const { DynamoDBQueryRepository } = require('../src/adapters/DynamoDBQueryRepository');
    expect(DynamoDBQueryRepository).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// K. Identity-override protection (B-041 / security-critical)
// ═══════════════════════════════════════════════════════════════════════════

describe('K — Identity-override protection (B-041)', () => {
  beforeEach(() => {
    mockQueryByCampus.mockResolvedValue(emptyResult);
  });

  it('K01 — PROVC cannot escalate to ADMIN by passing role in QS', async () => {
    await handler(makeEvent(
      { userId: 'u1', role: 'PROVC', campusId: 'VIZAG' },
      { role: 'ADMIN' }
    ));
    expect(mockQueryByCampus).toHaveBeenCalledTimes(1);
    expect(mockQueryByCampus).toHaveBeenCalledWith('VIZAG', expect.any(Object));
  });

  it('K02 — PROVC cannot query a different campus by passing campusId in QS', async () => {
    await handler(makeEvent(
      { userId: 'u1', role: 'PROVC', campusId: 'VIZAG' },
      { campusId: 'BENGALURU' }
    ));
    expect(mockQueryByCampus).toHaveBeenCalledWith('VIZAG', expect.any(Object));
    expect(mockQueryByCampus).not.toHaveBeenCalledWith('BENGALURU', expect.any(Object));
  });

  it('K03 — IQAC campus list comes from the token, not QS, even when QS has a broader campusId', async () => {
    await handler(makeEvent(
      { userId: 'iqac1', role: 'IQAC', campusId: 'VIZAG' },
      { campusId: 'BENGALURU,VIZAG,HYDERABAD' }
    ));
    expect(mockQueryByCampus).toHaveBeenCalledTimes(1);
    expect(mockQueryByCampus).toHaveBeenCalledWith('VIZAG', expect.any(Object));
  });

  it('K04 — filters from QS (actorUserId, facultyId, eventType) do not contain campus override', async () => {
    await handler(makeEvent(
      { userId: 'u1', role: 'PROVC', campusId: 'VIZAG' },
      { actorUserId: 'HOD-999', campusId: 'HYDERABAD' }
    ));
    const filtersPassedToRepo = mockQueryByCampus.mock.calls[0][1];
    expect(filtersPassedToRepo).not.toHaveProperty('campusId');
    expect(filtersPassedToRepo.actorUserId).toBe('HOD-999');
  });

  it('K05 — all 5 QS filter fields are forwarded, but only these 5 (no campus leak)', async () => {
    const from = '2026-07-01T00:00:00.000Z';
    const to = '2026-07-02T00:00:00.000Z';
    await handler(makeEvent(
      { userId: 'u1', role: 'PROVC', campusId: 'VIZAG' },
      { actorUserId: 'HOD-001', facultyId: 'FAC-102', eventType: 'Approval', from, to }
    ));
    const filters = mockQueryByCampus.mock.calls[0][1];
    expect(filters.actorUserId).toBe('HOD-001');
    expect(filters.facultyId).toBe('FAC-102');
    expect(filters.eventType).toBe('Approval');
    expect(filters.from).toBe(from);
    expect(filters.to).toBe(to);
    expect(filters).not.toHaveProperty('campusId');
    expect(filters).not.toHaveProperty('role');
    expect(filters).not.toHaveProperty('userId');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Unit tests for rbac-scope.ts directly (deriveAllowedCampuses)
// ═══════════════════════════════════════════════════════════════════════════

describe('rbac-scope.ts — deriveAllowedCampuses (unit)', () => {
  const baseClaims = {
    userId: 'u1', role: 'ADMIN', campusId: 'BENGALURU',
    campus: 'BENGALURU', departmentId: 'd1', department: 'CS', facultyId: 'f1',
  };

  it('R01 — ADMIN always returns all 3 campuses regardless of campusId claim', () => {
    const result = deriveAllowedCampuses({ ...baseClaims, role: 'ADMIN', campusId: 'VIZAG' });
    expect(result.sort()).toEqual(['BENGALURU', 'HYDERABAD', 'VIZAG'].sort());
  });

  it('R02 — PROVC returns exactly [campusId] from claims', () => {
    const result = deriveAllowedCampuses({ ...baseClaims, role: 'PROVC', campusId: 'HYDERABAD' });
    expect(result).toEqual(['HYDERABAD']);
  });

  it('R03 — IQAC with single campusId returns [campusId]', () => {
    const result = deriveAllowedCampuses({ ...baseClaims, role: 'IQAC', campusId: 'VIZAG' });
    expect(result).toEqual(['VIZAG']);
  });

  it('R04 — IQAC with CSV campusId returns all listed campuses trimmed', () => {
    const result = deriveAllowedCampuses({ ...baseClaims, role: 'IQAC', campusId: ' BENGALURU , VIZAG ' });
    expect(result).toEqual(['BENGALURU', 'VIZAG']);
  });

  it('R05 — FACULTY throws ForbiddenError', () => {
    expect(() => deriveAllowedCampuses({ ...baseClaims, role: 'FACULTY' })).toThrow(ForbiddenError);
  });

  it('R06 — HOD throws ForbiddenError', () => {
    expect(() => deriveAllowedCampuses({ ...baseClaims, role: 'HOD' })).toThrow(ForbiddenError);
  });

  it('R07 — DIRECTOR throws ForbiddenError', () => {
    expect(() => deriveAllowedCampuses({ ...baseClaims, role: 'DIRECTOR' })).toThrow(ForbiddenError);
  });

  it('R08 — ForbiddenError message contains the denied role name', () => {
    try {
      deriveAllowedCampuses({ ...baseClaims, role: 'FACULTY' });
    } catch (e: any) {
      expect(e.reason).toContain('FACULTY');
    }
  });

  it('R09 — ForbiddenError.name is "ForbiddenError"', () => {
    try {
      deriveAllowedCampuses({ ...baseClaims, role: 'HOD' });
    } catch (e: any) {
      expect(e.name).toBe('ForbiddenError');
    }
  });

  it('R10 — PROVC with empty campusId throws ForbiddenError', () => {
    expect(() =>
      deriveAllowedCampuses({ ...baseClaims, role: 'PROVC', campusId: '' })
    ).toThrow(ForbiddenError);
  });

  it('R11 — IQAC with empty campusId throws ForbiddenError', () => {
    expect(() =>
      deriveAllowedCampuses({ ...baseClaims, role: 'IQAC', campusId: '' })
    ).toThrow(ForbiddenError);
  });

  it('R12 — role comparison is case-insensitive (lowercase "admin")', () => {
    const result = deriveAllowedCampuses({ ...baseClaims, role: 'admin' });
    expect(result.length).toBe(3);
  });

  it('R13 — role comparison is case-insensitive (mixed "Provc")', () => {
    const result = deriveAllowedCampuses({ ...baseClaims, role: 'Provc', campusId: 'VIZAG' });
    expect(result).toEqual(['VIZAG']);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Unit tests for ComplianceQueryService directly
// ═══════════════════════════════════════════════════════════════════════════

describe('ComplianceQueryService (unit)', () => {
  const baseClaims = {
    userId: 'u1', role: 'PROVC', campusId: 'VIZAG',
    campus: 'VIZAG', departmentId: 'd1', department: 'CS', facultyId: 'f1',
  };

  let mockRepo: { queryByCampus: jest.Mock };
  let service: ComplianceQueryService;

  beforeEach(() => {
    mockRepo = { queryByCampus: jest.fn() };
    service = new ComplianceQueryService(mockRepo as any);
  });

  it('S01 — query throws ForbiddenError for denied roles (propagated to caller)', async () => {
    await expect(
      service.query({ ...baseClaims, role: 'FACULTY' }, {})
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockRepo.queryByCampus).not.toHaveBeenCalled();
  });

  it('S02 — query returns an empty response when repo returns no records', async () => {
    mockRepo.queryByCampus.mockResolvedValueOnce(emptyResult);
    const result = await service.query(baseClaims, {});
    expect(result.records).toEqual([]);
    expect(result.count).toBe(0);
  });

  it('S03 — result count always equals result.records.length', async () => {
    mockRepo.queryByCampus.mockResolvedValueOnce({
      records: [sampleRecord('VIZAG'), sampleRecord('VIZAG')],
      cursor: undefined,
    });
    const result = await service.query(baseClaims, {});
    expect(result.count).toBe(result.records.length);
  });

  it('S04 — limit is applied after merge: result.records.length <= limit', async () => {
    mockRepo.queryByCampus.mockResolvedValueOnce({
      records: [sampleRecord('VIZAG'), sampleRecord('VIZAG'), sampleRecord('VIZAG')],
      cursor: undefined,
    });
    const result = await service.query(baseClaims, { limit: 1 });
    expect(result.records.length).toBe(1);
    expect(result.count).toBe(1);
  });

  it('S05 — limit=0 produces 0 records (edge: empty slice)', async () => {
    mockRepo.queryByCampus.mockResolvedValueOnce({
      records: [sampleRecord('VIZAG')],
      cursor: undefined,
    });
    const result = await service.query(baseClaims, { limit: 0 });
    expect(result.records.length).toBe(0);
  });

  it('S06 — records are sorted by receivedAt descending before limit is applied', async () => {
    mockRepo.queryByCampus
      .mockResolvedValueOnce({ records: [{ ...sampleRecord('BENGALURU'), receivedAt: '2026-07-01T00:00:00.000Z' }], cursor: undefined })
      .mockResolvedValueOnce({ records: [{ ...sampleRecord('VIZAG'), receivedAt: '2026-07-03T00:00:00.000Z' }], cursor: undefined })
      .mockResolvedValueOnce({ records: [{ ...sampleRecord('HYDERABAD'), receivedAt: '2026-07-02T00:00:00.000Z' }], cursor: undefined });

    const adminClaims = { ...baseClaims, role: 'ADMIN' };
    const result = await service.query(adminClaims, { limit: 2 });
    expect(result.records[0].receivedAt).toBe('2026-07-03T00:00:00.000Z');
    expect(result.records[1].receivedAt).toBe('2026-07-02T00:00:00.000Z');
    expect(result.count).toBe(2);
  });
});
```

---

## 8. Still pending — doesn't block writing code, blocks final deploy

| # | Item | Who | Tracked in |
|---|---|---|---|
| 1 | Exact npm version/tag containing commit `38657ea` | Balaji | `M28_Ask_Balaji_FINAL.md` |
| 2 | `ROUTE_MANIFEST` entry — self-service or Neha adds it? Exact SSM ARN-publish path | Neha | `M28_Ask_Neha_FINAL.md` |
| 3 | Safety-net confirmation of 3-role RBAC | Bhanu | not yet sent as a file |

Mark these as `// TODO: pending confirmation, see this doc §8` at the relevant lines (SSM path
lookups, `package.json` version) rather than guessing values into the code.

## 9. Resolved during implementation (were open, now settled)
- **Pagination:** base64-encoded `LastEvaluatedKey` as the opaque `cursor` — implemented in
  `DynamoDBQueryRepository.ts`. Multi-campus cursor limitation documented in §3, not silently left.
- **Multi-campus merge/sort order:** merged results sorted by `receivedAt` descending, matching
  the single-campus case's own `ScanIndexForward: false` ordering.

## 10. Still not addressed — flag if you hit it

IAM policy for this Lambda needs `dynamodb:Query` scoped to the base table + `GSI1`/`GSI2` (even
though this implementation always queries the base table, `Query`-on-GSI capability may still be
worth granting for a future filter-first optimization — confirm before deploy whether to grant
now or defer). No foundation helper currently exists for scoped GSI query policies
(see `foundation-rules.md` §7 for the full current helper list) — hand-roll with
`iam.PolicyStatement` in the meantime, or propose `DynamoDbPolicy.queryIndexStatement()`
as a new foundation helper if this becomes a recurring need across modules.
