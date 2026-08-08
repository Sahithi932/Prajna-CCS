import { IPrajnaAuditRepository, PrajnaAuditRecord } from '../adapters/DynamoDBAuditRepository';
import { extractActorFromEvent } from '../utils/actor-extractor';
import { createHash } from 'crypto';

export interface PrajnaEventPayload {
  id: string;
  source: string;
  'detail-type': string;
  time: string;
  detail: Record<string, any>;
}

/**
 * Produces a canonical JSON string from an object by sorting keys recursively.
 * This makes the hash deterministic regardless of key insertion order or which
 * module emitted the event — the same logical event always hashes identically.
 *
 * Why needed (Bhanu review §6.1): JSON.stringify key order is engine-defined.
 * Two objects with identical values but different key orderings produce different
 * hashes, making the "tamper-evidence" claim false.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return JSON.stringify(value);
  }
  const sorted = Object.keys(value as Record<string, unknown>)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = (value as Record<string, unknown>)[key];
      return acc;
    }, {});
  // Recurse into each value to handle nested objects.
  return '{' +
    Object.entries(sorted)
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(',') +
    '}';
}

/**
 * Compute a tamper-evidence hash over the FULL event envelope (not just detail),
 * using canonical JSON so key order doesn't affect the hash.
 *
 * Covers: id, source, detail-type, time, and the full detail payload.
 * Excludes: receivedAt (server-assigned, legitimately differs per delivery).
 */
function computeEnvelopeHash(event: PrajnaEventPayload): string {
  const envelope = {
    id: event.id,
    source: event.source,
    detailType: event['detail-type'],
    time: event.time,
    detail: event.detail,
  };
  return createHash('sha256').update(canonicalJson(envelope)).digest('hex');
}

/**
 * Verify that a stored record's detailHash matches the hash computed from the
 * event envelope. Returns true if tamper-free, false if hash mismatch detected.
 *
 * Usage: call during compliance audits or replay verification — not on every
 * read (hash verification is O(n) over detail size).
 */
export function verifyEnvelopeHash(record: PrajnaAuditRecord, event: PrajnaEventPayload): boolean {
  const expected = computeEnvelopeHash(event);
  return record.detailHash === expected;
}

export class PrajnaAuditService {
  constructor(private readonly auditRepo: IPrajnaAuditRepository) {}

  public async writeEvent(event: PrajnaEventPayload): Promise<PrajnaAuditRecord> {
    const detail = event.detail || {};
    const actor = extractActorFromEvent(detail);

    const actorUserId = actor.userId;
    const role = actor.role;
    const campus = actor.campus;
    const facultyId = detail.facultyId;

    // Canonical hash over the full envelope (id + source + detail-type + time + detail).
    // Key order is sorted recursively so the same event always produces the same hash
    // regardless of which module emitted it or JavaScript engine key ordering.
    const detailHash = computeEnvelopeHash(event);
    const receivedAt = new Date().toISOString();

    // SK = TS#<iso8601>#<eventId> where iso8601 is event.time
    // event.time is ISO 8601 string provided by EventBridge.
    const eventTime = event.time || receivedAt;
    const sk = `TS#${eventTime}#${event.id}`;

    const record: PrajnaAuditRecord = {
      PK: `CAMPUS#${campus}`,
      SK: sk,
      GSI1PK: `ACTOR#${actorUserId}`,
      GSI1SK: sk,
      eventId: event.id,
      eventSource: event.source,
      eventType: event['detail-type'],
      actor: {
        userId: actorUserId,
        role: role,
        campus: campus,
      },
      actorUserId: actorUserId,
      detailHash,
      rawDetail: detail,
      receivedAt,
    };

    if (facultyId) {
      record.GSI2PK = `FACULTY#${facultyId}`;
      record.GSI2SK = sk;
      record.facultyId = facultyId;
    }

    // Immutability guard - assert prefixes
    if (!record.PK.startsWith('CAMPUS#') || !record.SK.startsWith('TS#')) {
      throw new Error('Immutability guard failed: Invalid PK or SK prefix');
    }

    await this.auditRepo.put(record);
    return record;
  }
}
