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

    // ── Fix 1: Composite Cursor — decode the incoming cursor map ─────────────
    // A raw DynamoDB ExclusiveStartKey contains the PK (CAMPUS#BENGALURU etc.).
    // Passing a Bengaluru key to a Vizag query → ValidationException on page 2.
    // Solution: encode/decode a JSON map of { campus → rawDynamoCursor }.
    let compositeCursor: Record<string, string> = {};
    if (filters.cursor) {
      try {
        const decoded = Buffer.from(filters.cursor, 'base64').toString('utf-8');
        compositeCursor = JSON.parse(decoded);
      } catch {
        // Malformed cursor — treat as page 1 (safe fallback, not a crash).
        console.warn(JSON.stringify({ level: 'WARN', message: 'Invalid composite cursor, treating as page 1.' }));
      }
    }

    // ── Fix 2: Buffer Fetch — decouple DynamoDB limit from client limit ───────
    // If we pass the client's limit=10 to each campus, DynamoDB stops reading at
    // 10 per partition. After sort, we return 10 results — but records 11-15 from
    // Campus A (which are newer than anything in Campus B) are permanently lost.
    // Solution: always fetch MAX_INTERNAL_FETCH from each campus, merge-sort all,
    // then slice to the client's requested limit.
    const MAX_INTERNAL_FETCH = 50;

    // One Query per allowed campus (1 for PROVC, 1-N for IQAC CSV, 3 for ADMIN),
    // executed in parallel. Fan-out + merge is the only correct pattern here —
    // a single DynamoDB Query cannot span multiple PK values.
    const perCampusResults = await Promise.all(
      allowedCampuses.map((campus) => {
        const campusFilters: QueryFilters = {
          ...filters,
          limit: MAX_INTERNAL_FETCH,
          // Route only the matching campus cursor, not another campus's key.
          cursor: compositeCursor[campus] ?? undefined,
        };
        return this.repo.queryByCampus(campus, campusFilters).then((res) => ({
          campus,
          records: res.records,
          nextCursor: res.cursor,
        }));
      })
    );

    // Merge all buffered records and sort by receivedAt descending (most recent
    // first), matching the single-campus ScanIndexForward: false ordering so
    // multi-campus callers see consistent chronological ordering.
    const allRecords = perCampusResults.flatMap((r) => r.records);
    allRecords.sort((a, b) => (b.receivedAt ?? '').localeCompare(a.receivedAt ?? ''));

    // Apply the actual client-requested limit AFTER the global sort.
    const clientLimit = filters.limit ?? MAX_INTERNAL_FETCH;
    const limited = allRecords.slice(0, clientLimit);

    // ── Build composite cursor for the next page ──────────────────────────────
    // Only include campuses that returned a continuation token.
    const nextCompositeCursor: Record<string, string> = {};
    let hasMore = false;
    for (const res of perCampusResults) {
      if (res.nextCursor) {
        nextCompositeCursor[res.campus] = res.nextCursor;
        hasMore = true;
      }
    }
    const cursor = hasMore
      ? Buffer.from(JSON.stringify(nextCompositeCursor)).toString('base64')
      : undefined;

    return {
      records: limited.map(toComplianceRecord),
      cursor,
      count: limited.length,
    };
  }
}
