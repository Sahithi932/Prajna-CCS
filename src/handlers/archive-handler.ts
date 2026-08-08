import { SQSRecord } from 'aws-lambda';
import * as AWSXRay from 'aws-xray-sdk-core';
import { AuditService } from '../services/AuditService';
import { S3ArchiveRepository } from '../adapters/S3ArchiveRepository';
import { PrajnaAuditService, PrajnaEventPayload } from '../services/AuditService-PrajnaAudit';
import { DynamoDBAuditRepository } from '../adapters/DynamoDBAuditRepository';
import { extractActorFromEvent } from '../utils/actor-extractor';

// Lazy-initialized singleton — deferred to first invocation so Jest mocks are
// in place before construction and the env-var guard fires at runtime (not import time).
let _auditService: AuditService | undefined;
let _prajnaAuditService: PrajnaAuditService | undefined;

function getAuditService(): AuditService {
  if (!_auditService) {
    if (!process.env.ARCHIVE_BUCKET) {
      throw new Error('ARCHIVE_BUCKET is required for S3ArchiveRepository');
    }
    const archiveRepo = new S3ArchiveRepository(process.env.ARCHIVE_BUCKET);
    _auditService = new AuditService(undefined, archiveRepo);
  }
  return _auditService;
}

function getPrajnaAuditService(): PrajnaAuditService {
  if (!_prajnaAuditService) {
    if (!process.env.PRAJNA_AUDIT_TABLE_NAME) {
      throw new Error('PRAJNA_AUDIT_TABLE_NAME environment variable is not defined.');
    }
    const auditRepo = new DynamoDBAuditRepository(process.env.PRAJNA_AUDIT_TABLE_NAME);
    _prajnaAuditService = new PrajnaAuditService(auditRepo);
  }
  return _prajnaAuditService;
}

export function resetAuditService() {
  _auditService = undefined;
  _prajnaAuditService = undefined;
}

interface SQSBatchResponse {
  batchItemFailures: { itemIdentifier: string }[];
}

function partitionPath(evt: any): string {
  const time = evt.time ? new Date(evt.time) : new Date();
  const year = time.getUTCFullYear();
  const month = String(time.getUTCMonth() + 1).padStart(2, '0');
  const day = String(time.getUTCDate()).padStart(2, '0');
  const source = (evt.source || 'unknown').replace(/[^a-zA-Z0-9_.-]/g, '_');
  const detailType = (evt['detail-type'] || evt['detailType'] || 'unknown').replace(/[^a-zA-Z0-9_.-]/g, '_');
  return `audit/year=${year}/month=${month}/day=${day}/source=${source}/detailType=${detailType}`;
}

export const handler = async (event: { Records: SQSRecord[] }): Promise<SQSBatchResponse> => {
  if (!process.env.ARCHIVE_BUCKET) throw new Error('ARCHIVE_BUCKET env var is not set');

  const records = event.Records || [];
  const failures: { itemIdentifier: string }[] = [];

  // Track metrics per campus to avoid misattribution in multi-campus batches
  // (same fix already applied to audit-consumer.ts — keep both handlers consistent)
  const campusMetrics: Record<string, { ingested: number; failed: number }> = {};

  for (const rec of records) {
    let currentCampus = 'UNKNOWN';
    let currentActorId = 'SYSTEM';

    // P5.3: X-Ray instrumentation is isolated from the audit record failure path.
    // A missing segment context must never cause a real audit record to be lost.
    try {
      const segment = AWSXRay.getSegment();
      if (segment) {
        segment.addAnnotation('campus', currentCampus);
        segment.addAnnotation('actor', currentActorId);
      }
    } catch {
      // Instrumentation failure — log and continue. Never fail an audit record.
    }

    try {
      const body = rec.body;
      const evt = JSON.parse(body);

      // Extract actor details for metrics (X-Ray annotated separately above with pre-parse defaults)
      const actor = extractActorFromEvent(evt.detail);
      currentCampus = actor.campus;
      currentActorId = actor.userId;

      const id = evt.id || (evt.detail && evt.detail.id) || rec.messageId;
      const keyPrefix = partitionPath(evt);
      const key = `${keyPrefix}/${id}.json`;
      const payload = JSON.stringify(evt, null, 2);

      // Hexagonal architecture: delegate to the service layer
      await getAuditService().archiveEvent(key, payload);

      // Pipeline B: Write to DynamoDB authoritative table immediately after successful S3 archive.
      // Authoritative for "who did what" — semantic business events with actor context.
      await getPrajnaAuditService().writeEvent(evt as PrajnaEventPayload);

      console.log(JSON.stringify({
        level: 'INFO',
        message: 'Archived event to S3 and indexed to DynamoDB',
        key,
        messageId: rec.messageId,
      }));

      if (!campusMetrics[currentCampus]) {
        campusMetrics[currentCampus] = { ingested: 0, failed: 0 };
      }
      campusMetrics[currentCampus].ingested++;
    } catch (err) {
      console.error(JSON.stringify({
        level: 'ERROR',
        message: 'Failed to archive message',
        messageId: rec.messageId,
        error: String(err),
      }));
      failures.push({ itemIdentifier: rec.messageId });

      if (!campusMetrics[currentCampus]) {
        campusMetrics[currentCampus] = { ingested: 0, failed: 0 };
      }
      campusMetrics[currentCampus].failed++;
    }
  }

  // CloudWatch EMF Metrics for Ingested / Failed, per campus
  for (const [campusKey, counts] of Object.entries(campusMetrics)) {
    console.log(JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: 'Prajna/SecurityAudit',
            Dimensions: [['campus', 'module']],
            Metrics: [
              { Name: 'AuditIngested', Unit: 'Count' },
              { Name: 'AuditFailed', Unit: 'Count' }
            ]
          }
        ]
      },
      campus: campusKey,
      module: 'audit',
      AuditIngested: counts.ingested,
      AuditFailed: counts.failed
    }));
  }

  return { batchItemFailures: failures };
};