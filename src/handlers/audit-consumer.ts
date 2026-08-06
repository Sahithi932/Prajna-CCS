import { DynamoDBStreamHandler, DynamoDBStreamEvent } from 'aws-lambda';
import * as AWSXRay from 'aws-xray-sdk-core';
import { AuditService } from '../services/AuditService';
import { S3ArchiveRepository } from '../adapters/S3ArchiveRepository';

// Lazy-initialized singleton — deferred to first invocation so Jest mocks are
// in place before construction and so the env-var guard fires at runtime (not import time).
let _auditService: AuditService | undefined;
function getAuditService(): AuditService {
  if (!_auditService) {
    if (!process.env.FORENSIC_BUCKET_NAME) {
      throw new Error('FORENSIC_BUCKET_NAME environment variable is not defined.');
    }
    const archiveRepo = new S3ArchiveRepository(process.env.FORENSIC_BUCKET_NAME);
    _auditService = new AuditService(undefined, archiveRepo);
  }
  return _auditService;
}

export function resetAuditService() {
  _auditService = undefined;
}

function partitionPath(record: any): string {
  const approxCreation = record.dynamodb?.ApproximateCreationDateTime;
  let time: Date;
  if (approxCreation instanceof Date) {
    time = approxCreation;
  } else if (typeof approxCreation === 'number') {
    time = new Date(approxCreation < 1e11 ? approxCreation * 1000 : approxCreation);
  } else if (typeof approxCreation === 'string') {
    time = new Date(approxCreation);
  } else {
    time = new Date();
  }

  if (isNaN(time.getTime())) {
    time = new Date();
  }

  const year = time.getUTCFullYear();
  const month = String(time.getUTCMonth() + 1).padStart(2, '0');
  const day = String(time.getUTCDate()).padStart(2, '0');
  const eventSourceARN = record.eventSourceARN || 'unknown';
  const tablePart = eventSourceARN.split(':table/')[1];
  const tableName = tablePart ? tablePart.split('/')[0] : 'unknown';
  return `forensic/year=${year}/month=${month}/day=${day}/table=${tableName}`;
}

export const handler: DynamoDBStreamHandler = async (event: DynamoDBStreamEvent) => {
  if (!process.env.FORENSIC_BUCKET_NAME) {
    throw new Error('FORENSIC_BUCKET_NAME environment variable is not defined.');
  }

  const batchItemFailures: { itemIdentifier: string }[] = [];
  const records = Array.isArray(event?.Records) ? event.Records : [];

  for (const record of records) {
    const eventID = record.eventID;
    if (!eventID) {
      console.warn('Record is missing eventID, skipping.');
      continue;
    }

    try {
      const segment = AWSXRay.getSegment();
      if (segment) {
        segment.addAnnotation('source', record.eventSourceARN || 'unknown');
      }

      const keyPrefix = partitionPath(record);
      const key = `${keyPrefix}/${eventID}.json`;
      const payload = JSON.stringify(record, null, 2);

      await getAuditService().archiveEvent(key, payload);

      console.log(`Successfully archived DynamoDB stream record ${eventID} to forensic bucket`);
    } catch (error) {
      console.error(`Failed to process DynamoDB Stream record: ${eventID}`, error);
      batchItemFailures.push({ itemIdentifier: eventID });
    }
  }

  return { batchItemFailures };
};
