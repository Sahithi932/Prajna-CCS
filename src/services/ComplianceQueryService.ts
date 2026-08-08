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
 * documents/M28_Compliance_Query_API_Consolidated.md §4 — never leaks rawDetail, detailHash,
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
    // Always fetch MAX_INTERNAL_FETCH from each campus, merge-sort all results,
    // then slice to the client's requested limit. This prevents records from
    // being silently dropped when a campus has more records than the client limit.
    const MAX_INTERNAL_FETCH = 50;

    // Cap clientLimit at MAX_INTERNAL_FETCH so ADMIN cannot receive 3×50=150
    // records by requesting limit=500. Single cap, enforced here (Bhanu §6.2).
    const clientLimit = Math.min(filters.limit ?? MAX_INTERNAL_FETCH, MAX_INTERNAL_FETCH);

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
          records: res.records,   // up to MAX_INTERNAL_FETCH, sorted newest-first
          nextCursor: res.cursor, // DynamoDB LastEvaluatedKey after the full buffer
        }));
      })
    );

    // Merge all buffered records and sort by receivedAt descending (most recent
    // first), matching the single-campus ScanIndexForward: false ordering so
    // multi-campus callers see consistent chronological ordering.
    // Tag each record with its source campus so we can build per-campus cursors.
    const tagged = perCampusResults.flatMap((r) =>
      r.records.map((rec) => ({ rec, campus: r.campus }))
    );
    tagged.sort((a, b) => (b.rec.receivedAt ?? '').localeCompare(a.rec.receivedAt ?? ''));

    // Slice to the client-requested limit AFTER the global sort.
    const limitedTagged = tagged.slice(0, clientLimit);

    // ── Fix 1.1 — Cursor derived from last RETURNED record per campus ─────────
    // Bug (Bhanu review §1.1): old code used perCampusResults[campus].nextCursor
    // which is the DynamoDB LastEvaluatedKey AFTER fetching 50 records. With
    // limit=10, records 11-50 were silently dropped — the next page resumed at
    // record 51 instead of record 11.
    //
    // Fix: for each campus, find the last record that was included in the
    // returned slice. Use its PK+SK as the DynamoDB ExclusiveStartKey so the
    // next page resumes exactly where this page stopped.
    //
    // If a campus had records in the buffer but NONE made it into the returned
    // slice (e.g. all 50 Bengaluru records were older than the 10 Vizag records),
    // we preserve the DynamoDB nextCursor from the buffer fetch so we don't lose
    // pages beyond our 50-record window.
    const campusLastReturned: Record<string, PrajnaAuditRecord | undefined> = {};
    for (const { rec, campus } of limitedTagged) {
      campusLastReturned[campus] = rec; // last assignment = last returned record for that campus
    }

    const nextCompositeCursor: Record<string, string> = {};
    let hasMore = false;

    for (const res of perCampusResults) {
      const lastReturned = campusLastReturned[res.campus];

      if (lastReturned) {
        // Build a minimal DynamoDB ExclusiveStartKey from the last returned record.
        // We always query the base table (PK + SK is sufficient — no GSI keys needed).
        const exclusiveStartKey = { PK: lastReturned.PK, SK: lastReturned.SK };
        nextCompositeCursor[res.campus] = Buffer.from(
          JSON.stringify(exclusiveStartKey)
        ).toString('base64');
        hasMore = true;
      } else if (res.nextCursor) {
        // Campus had records but none made it into the returned slice AND
        // DynamoDB has more pages beyond our 50-record buffer. Preserve that
        // cursor so we don't permanently skip those deeper pages.
        nextCompositeCursor[res.campus] = res.nextCursor;
        hasMore = true;
      }
      // If no lastReturned and no nextCursor: campus is exhausted, no cursor needed.
    }

    const cursor = hasMore
      ? Buffer.from(JSON.stringify(nextCompositeCursor)).toString('base64')
      : undefined;

    return {
      records: limitedTagged.map(({ rec }) => toComplianceRecord(rec)),
      cursor,
      count: limitedTagged.length,
    };
  }
}
