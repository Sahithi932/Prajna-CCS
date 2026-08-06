import { ParsedStreamRecord } from './stream-parser';
import { ExtractedAuditInfo } from './audit-log-extractor';

export interface NormalizedAuditRecord {
  auditId: string;
  timestamp: string;
  eventId: string;
  eventType: 'INSERT' | 'MODIFY' | 'REMOVE';
  source: string;
  correlationId: string;
  campus: string;
  actorId: string;
  role: string;
  facultyId?: string;
  payload: {
    keys: Record<string, any>;
    newImage: Record<string, any>;
    oldImage: Record<string, any>;
  };
  recordedAt: string;
  [key: string]: any;
}

/**
 * Parses the actual table name directly out of the stream ARN
 * (arn:aws:dynamodb:region:account:table/TABLE_NAME/stream/...) instead of
 * guessing via keyword matching. This means a new source table Just Works
 * without needing a code change here — no hardcoded whitelist to maintain,
 * and no silent 'prajna-unknown' fallback for tables nobody remembered to add.
 */
export function getSourceFromArn(arn?: string): string {
  if (!arn) return 'UNKNOWN';
  const match = arn.match(/table\/([^/]+)\//);
  return match ? match[1] : 'UNKNOWN';
}

export function buildAuditRecords(
  parsed: ParsedStreamRecord,
  extracted: ExtractedAuditInfo,
  eventID: string
): NormalizedAuditRecord[] {
  const recordedAt = new Date().toISOString();
  const source = getSourceFromArn(parsed.eventSourceARN);
  const correlationId = parsed.correlationId || eventID;

  // One record per stream event — NOT one per auditLog[] entry.
  //
  // Why: DynamoDB delivers the item's FULL current state on every stream event,
  // so an item with 3 historical auditLog entries will show all 3 on every
  // subsequent MODIFY, not just the newest one. Mapping over the whole array
  // (the previous implementation) re-wrote every prior entry under a fresh
  // auditId each time, causing unbounded duplication as an item's history grew.
  //
  // Since each real action already triggers its own dedicated stream event
  // (that's what causes the array to grow by one), extractAuditLog's
  // promotedFields already correctly reflects just the latest entry — so a
  // single record per event, sourced from promotedFields, captures every real
  // action exactly once, with no duplication, and stays truly idempotent
  // (auditId = eventID, full stop — a Lambda retry of this same event
  // overwrites the same item instead of creating a new one).
  //
  // Known limitation: if something ever appends MORE THAN ONE auditLog entry
  // in a single write (e.g. a future bulk-backfill/migration tool under M30),
  // only the latest of those entries would be captured here. That's an
  // acceptable gap for now — worth revisiting if/when that bulk-write path
  // is actually built, not something to over-engineer against today.

  const { promotedFields } = extracted;

  // timestamp fallback chain: auditLog[latest].timestamp -> stream's own
  // ApproximateCreationDateTime -> processing time (last resort)
  const timestamp = promotedFields.timestamp || parsed.approximateCreationDateTime || recordedAt;

  // correlationId fallback: auditLog[latest].correlationId -> stream-level
  // correlationId (already defaulted to eventID in stream-parser.ts) -> eventID
  const resolvedCorrelationId = promotedFields.correlationId || correlationId;

  const record: NormalizedAuditRecord = {
    auditId: eventID,
    eventId: eventID,
    timestamp,
    eventType: parsed.eventType,
    source,
    correlationId: resolvedCorrelationId,
    campus: promotedFields.campus,
    actorId: promotedFields.actorId,
    role: promotedFields.role,
    facultyId: promotedFields.facultyId,
    payload: {
      keys: parsed.keys,
      newImage: parsed.newImage,
      oldImage: parsed.oldImage,
    },
    recordedAt,
  };

  return [record];
}