import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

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
    this.docClient = DynamoDBDocumentClient.from(ddbClient);
    this.tableName = tableName;
  }

  async put(record: PrajnaAuditRecord): Promise<void> {
    await this.docClient.send(new PutCommand({
      TableName: this.tableName,
      Item: record,
    }));
  }
}
