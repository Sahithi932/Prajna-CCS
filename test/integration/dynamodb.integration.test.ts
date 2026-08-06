import { DynamoDBAuditRepository, PrajnaAuditRecord } from '../../src/adapters/DynamoDBAuditRepository';
import { DynamoDBQueryRepository } from '../../src/adapters/DynamoDBQueryRepository';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';

describe('DynamoDB Integration Tests', () => {
  const tableName = 'Prajna_Audit';
  const endpoint = 'http://localhost:8000';
  
  // Set the environment variable so the adapter classes pick it up
  process.env.DYNAMODB_LOCAL_ENDPOINT = endpoint;
  
  let auditRepo: DynamoDBAuditRepository;
  let queryRepo: DynamoDBQueryRepository;
  let docClient: DynamoDBDocumentClient;

  beforeAll(() => {
    auditRepo = new DynamoDBAuditRepository(tableName);
    queryRepo = new DynamoDBQueryRepository(tableName);
    
    const client = new DynamoDBClient({
      endpoint,
      region: 'local',
      credentials: { accessKeyId: 'fake', secretAccessKey: 'fake' },
    });
    docClient = DynamoDBDocumentClient.from(client);
  });

  const createBaseRecord = (eventId: string, campus: string, facultyId?: string): PrajnaAuditRecord => {
    const timestamp = '2026-08-01T12:00:00.000Z';
    const actorUserId = `user-${eventId}`;
    
    return {
      PK: `CAMPUS#${campus}`,
      SK: `TS#${timestamp}#${eventId}`,
      GSI1PK: `ACTOR#${actorUserId}`,
      GSI1SK: `TS#${timestamp}#${eventId}`,
      ...(facultyId && { GSI2PK: `FACULTY#${facultyId}`, GSI2SK: `TS#${timestamp}#${eventId}` }),
      eventId,
      eventSource: 'prajna.approval',
      eventType: 'ApprovalFinalized',
      actor: {
        userId: actorUserId,
        role: 'PROVC',
        campus,
      },
      actorUserId,
      facultyId,
      detailHash: 'fake-hash',
      rawDetail: { test: true },
      receivedAt: timestamp,
    };
  };

  it('verifies idempotency: writing the identical record twice succeeds and creates exactly one item', async () => {
    const eventId = `idempotency-${randomUUID()}`;
    const record = createBaseRecord(eventId, 'MAIN_CAMPUS');

    // First write
    await auditRepo.put(record);

    // Second identical write (same eventId AND event.time inside SK)
    await auditRepo.put(record);

    // Verify it exists exactly once by attempting to fetch it directly
    const result = await docClient.send(new GetCommand({
      TableName: tableName,
      Key: {
        PK: record.PK,
        SK: record.SK
      }
    }));

    expect(result.Item).toBeDefined();
    expect(result.Item?.eventId).toBe(eventId);
    
    // Also verify via the query repository that only one record is returned for this campus/time
    const queryResult = await queryRepo.queryByCampus('MAIN_CAMPUS', { limit: 100 });
    const matchingItems = queryResult.records.filter(i => i.eventId === eventId);
    expect(matchingItems.length).toBe(1);
  });

  it('verifies GSI queries: GSI1 is correctly populated on the stored item', async () => {
    const eventId = `gsi1-${randomUUID()}`;
    const record = createBaseRecord(eventId, 'EAST_CAMPUS');

    await auditRepo.put(record);

    // Confirm GSI1PK/GSI1SK attributes via direct GetItem
    const result = await docClient.send(new GetCommand({
      TableName: tableName,
      Key: {
        PK: record.PK,
        SK: record.SK
      }
    }));

    expect(result.Item).toBeDefined();
    expect(result.Item?.GSI1PK).toBe(record.GSI1PK);
    expect(result.Item?.GSI1SK).toBe(record.GSI1SK);
  });

  it('verifies sparse indexes: omitting facultyId does not populate GSI2', async () => {
    const eventId = `sparse-${randomUUID()}`;
    const record = createBaseRecord(eventId, 'WEST_CAMPUS'); // Notice facultyId is omitted

    await auditRepo.put(record);

    const result = await docClient.send(new GetCommand({
      TableName: tableName,
      Key: {
        PK: record.PK,
        SK: record.SK
      }
    }));

    expect(result.Item).toBeDefined();
    expect(result.Item?.facultyId).toBeUndefined();
    expect(result.Item?.GSI2PK).toBeUndefined();
    expect(result.Item?.GSI2SK).toBeUndefined();
  });
});
