import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import * as AWSXRay from 'aws-xray-sdk-core';
import { IAuditQueryRepository, QueryFilters, QueryResult } from './ports';

/**
 * Matches the confirmed table schema (documents/dynamodb_design.md — cross-checked
 * against Harini's (M5) provisioned Prajna_Audit-${stage} table: PK=CAMPUS#<campus>,
 * SK=TS#<EventTime>#<EventId>, GSI1=ACTOR#, GSI2=FACULTY# sparse).
 *
 * NOT the `PrajnaAudit` type in AuditService-PrajnaAudit.ts, which was part of an
 * earlier, since-superseded exploratory build (a standalone AuditIngest
 * Lambda that was replaced by archive-handler.ts's dual-write). That type
 * used lowercase `pk`/`sk`; the real table's actual attribute names are
 * uppercase `PK`/`SK`, which is what DynamoDBQueryRepository's Query calls
 * below actually use. Defining this separately here avoids importing a type
 * that doesn't match reality.
 */
export interface PrajnaAuditRecord {
  PK: string;
  SK: string;
  eventId: string;
  eventSource: string;
  eventType: string;
  actor: { userId: string; role: string; campus: string };
  actorUserId: string;
  GSI1PK?: string;
  GSI1SK?: string;
  facultyId?: string;
  GSI2PK?: string;
  GSI2SK?: string;
  detailHash: string;
  rawDetail: unknown;
  receivedAt: string;
}

const MAX_PAGE_SIZE = 50;

export class DynamoDBQueryRepository implements IAuditQueryRepository {
  private docClient: DynamoDBDocumentClient;
  private tableName: string;

  constructor(tableName: string) {
    if (!tableName) {
      throw new Error('AUDIT_TABLE_NAME is required for DynamoDBQueryRepository');
    }
    const client = new DynamoDBClient(
      process.env.DYNAMODB_LOCAL_ENDPOINT
        ? {
            endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
            region: 'local',
            credentials: { accessKeyId: 'fake', secretAccessKey: 'fake' },
          }
        : {}
    );
    this.docClient = DynamoDBDocumentClient.from(AWSXRay.captureAWSv3Client(client) as DynamoDBClient);
    this.tableName = tableName;
  }

  /**
   * SECURITY-CRITICAL: this always Queries on the base table's PK
   * (CAMPUS#<campus>) — never GSI1 (actor) or GSI2 (faculty) as the primary
   * lookup. Campus is the RBAC boundary (see rbac-scope.ts); actorUserId/
   * facultyId/eventType are narrowing FilterExpressions applied WITHIN an
   * already campus-permitted result set. Querying GSI1/GSI2 directly first
   * would let a filter silently return records from a campus the caller
   * was never authorized to see — that must never happen.
   *
   * No Scan method exists on this class. There is nothing to accidentally
   * call instead of Query.
   */
  async queryByCampus(campus: string, filters: QueryFilters): Promise<QueryResult> {
    const keyConditionParts = ['PK = :pk'];
    const expressionValues: Record<string, unknown> = { ':pk': `CAMPUS#${campus}` };
    const expressionNames: Record<string, string> = {};

    if (filters.from || filters.to) {
      if (filters.from && filters.to) {
        keyConditionParts.push('SK BETWEEN :skFrom AND :skTo');
        expressionValues[':skFrom'] = `TS#${filters.from}`;
        expressionValues[':skTo'] = `TS#${filters.to}#\uffff`; // sentinel high suffix
      } else if (filters.from) {
        keyConditionParts.push('SK >= :skFrom');
        expressionValues[':skFrom'] = `TS#${filters.from}`;
      } else if (filters.to) {
        keyConditionParts.push('SK <= :skTo');
        expressionValues[':skTo'] = `TS#${filters.to}#\uffff`;
      }
    }

    const filterParts: string[] = [];
    if (filters.actorUserId) {
      filterParts.push('#actorUserId = :actorUserId');
      expressionNames['#actorUserId'] = 'actorUserId';
      expressionValues[':actorUserId'] = filters.actorUserId;
    }
    if (filters.facultyId) {
      filterParts.push('#facultyId = :facultyId');
      expressionNames['#facultyId'] = 'facultyId';
      expressionValues[':facultyId'] = filters.facultyId;
    }
    if (filters.eventType) {
      filterParts.push('#eventType = :eventType');
      expressionNames['#eventType'] = 'eventType';
      expressionValues[':eventType'] = filters.eventType;
    }

    const exclusiveStartKey = filters.cursor
      ? JSON.parse(Buffer.from(filters.cursor, 'base64').toString('utf-8'))
      : undefined;

    const result = await this.docClient.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: keyConditionParts.join(' AND '),
      FilterExpression: filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      ExpressionAttributeValues: expressionValues,
      ExpressionAttributeNames: Object.keys(expressionNames).length > 0 ? expressionNames : undefined,
      ExclusiveStartKey: exclusiveStartKey,
      Limit: Math.min(filters.limit ?? MAX_PAGE_SIZE, MAX_PAGE_SIZE),
      ScanIndexForward: false, // most recent first
    }));

    const records = (result.Items ?? []) as PrajnaAuditRecord[];
    const cursor = result.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64')
      : undefined;

    return { records, cursor };
  }


}
