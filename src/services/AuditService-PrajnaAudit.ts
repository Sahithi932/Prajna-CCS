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

export class PrajnaAuditService {
  constructor(private readonly auditRepo: IPrajnaAuditRepository) {}

  public async writeEvent(event: PrajnaEventPayload): Promise<PrajnaAuditRecord> {
    const detail = event.detail || {};
    const actor = extractActorFromEvent(detail);

    const actorUserId = actor.userId;
    const role = actor.role;
    const campus = actor.campus;
    const facultyId = detail.facultyId;

    const detailHash = createHash('sha256').update(JSON.stringify(detail)).digest('hex');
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
