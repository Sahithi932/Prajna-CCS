import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { IAuditRepository } from './ports';
import { NormalizedAuditRecord } from '../utils/audit-record-builder';

export class DynamoDBRepository implements IAuditRepository {
  private docClient: DynamoDBDocumentClient;
  private tableName: string;

  constructor(tableName: string) {
    if (!tableName) {
      throw new Error('AUDIT_TABLE_NAME is required for DynamoDBRepository');
    }
    const ddbClient = new DynamoDBClient({});
    this.docClient = DynamoDBDocumentClient.from(ddbClient);
    this.tableName = tableName;
  }

  async put(record: NormalizedAuditRecord): Promise<void> {
    await this.docClient.send(new PutCommand({
      TableName: this.tableName,
      Item: record,
    }));
  }

  async putBatch(records: NormalizedAuditRecord[]): Promise<void> {
    if (records.length === 0) return;

    const chunkSize = 25;
    for (let i = 0; i < records.length; i += chunkSize) {
      const chunk = records.slice(i, i + chunkSize);
      const writeRequests = chunk.map(record => ({
        PutRequest: {
          Item: record,
        },
      }));

      const result = await this.docClient.send(new BatchWriteCommand({
        RequestItems: {
          [this.tableName]: writeRequests,
        },
      }));

      if (result.UnprocessedItems && Object.keys(result.UnprocessedItems).length > 0) {
        throw new Error('Batch write operation had unprocessed items');
      }
    }
  }
}
