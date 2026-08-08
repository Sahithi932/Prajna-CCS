import { DynamoDBClient, ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import * as AWSXRay from 'aws-xray-sdk-core';

export interface PrajnaAuditRecord {
  PK: string;
  SK: string;
  GSI1PK: string;
  GSI1SK: string;
  GSI2PK?: string;
  GSI2SK?: string;

  eventId: string;
  eventSource: string;
  eventType: string;
  actor: {
    userId: string;
    role: string;
    campus: string;
  };
  actorUserId: string;
  facultyId?: string;
  detailHash: string;
  rawDetail: Record<string, any>;
  receivedAt: string;
}

export interface IPrajnaAuditRepository {
  put(record: PrajnaAuditRecord): Promise<void>;
}

export class DynamoDBAuditRepository implements IPrajnaAuditRepository {
  private docClient: DynamoDBDocumentClient;
  private tableName: string;

  constructor(tableName: string) {
    if (!tableName) {
      throw new Error('PRAJNA_AUDIT_TABLE_NAME is required for DynamoDBAuditRepository');
    }
    const ddbClient = new DynamoDBClient(
      process.env.DYNAMODB_LOCAL_ENDPOINT
        ? {
            endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
            region: 'local',
            credentials: { accessKeyId: 'fake', secretAccessKey: 'fake' },
          }
        : {}
    );
    // P5.2: Capture DynamoDB calls as X-Ray subsegments.
    this.docClient = DynamoDBDocumentClient.from(AWSXRay.captureAWSv3Client(ddbClient) as DynamoDBClient);
    this.tableName = tableName;
  }

  async put(record: PrajnaAuditRecord): Promise<void> {
    try {
      await this.docClient.send(new PutCommand({
        TableName: this.tableName,
        Item: record,
        // HLD §7 immutability: once written, an audit record must never be overwritten.
        // SQS guarantees at-least-once delivery — redeliveries of the same (PK, SK) pair
        // hit this condition and are treated as success (idempotent duplicate).
        ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
      }));
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) {
        // Record already exists — this is a duplicate SQS delivery.
        // Treat as success: the first write is the canonical immutable record.
        // Do NOT rethrow — rethrowing would push every redelivery to the DLQ.
        console.log(JSON.stringify({
          level: 'INFO',
          message: 'Duplicate audit record detected — skipping write (idempotent)',
          PK: record.PK,
          SK: record.SK,
          eventId: record.eventId,
        }));
        return;
      }
      throw err;
    }
  }
}
