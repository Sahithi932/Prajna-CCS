import { handler, resetAuditService } from '../src/handlers/archive-handler';

const mockSendS3 = jest.fn();
const mockSendDDB = jest.fn().mockResolvedValue({});

// Helper: returns a 404-like error so HeadObject "misses" and PutObject proceeds.
const notFoundError = Object.assign(new Error('Not Found'), {
  name: 'NotFound',
  $metadata: { httpStatusCode: 404 },
});

jest.mock('aws-xray-sdk-core', () => ({
  captureAWSv3Client: (client: any) => client,  // passthrough — no segment context in Jest
  getSegment: jest.fn().mockReturnValue({
    addAnnotation: jest.fn(),
  }),
}));

jest.mock('@aws-sdk/client-s3', () => {
  return {
    S3Client: jest.fn().mockImplementation(() => ({
      send: (...args: any[]) => mockSendS3(...args),
    })),
    PutObjectCommand: jest.fn((input) => input),
    HeadObjectCommand: jest.fn((input) => input),
    ObjectLockMode: {
      COMPLIANCE: 'COMPLIANCE',
      GOVERNANCE: 'GOVERNANCE',
    },
  };
});

jest.mock('@aws-sdk/lib-dynamodb', () => {
  return {
    DynamoDBDocumentClient: {
      from: jest.fn().mockReturnValue({
        send: (...args: any[]) => mockSendDDB(...args),
      }),
    },
    PutCommand: jest.fn((input) => input),
  };
});
jest.mock('@aws-sdk/client-dynamodb', () => {
  return {
    DynamoDBClient: jest.fn().mockImplementation(() => ({})),
  };
});

describe('archive-handler', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetAuditService();
    mockSendDDB.mockClear();
    process.env.ARCHIVE_BUCKET = 'test-bucket';
    process.env.PRAJNA_AUDIT_TABLE_NAME = 'test-table';
  });

  afterEach(() => {
    delete process.env.ARCHIVE_BUCKET;
    delete process.env.PRAJNA_AUDIT_TABLE_NAME;
  });

  it('archives SQS/EventBridge message to S3 and indexes to DynamoDB', async () => {
    // HEAD → 404 (new object) → PUT succeeds
    mockSendS3
      .mockRejectedValueOnce(notFoundError) // HeadObject: 404 → new object
      .mockResolvedValueOnce({});           // PutObject: success

    const event = {
      Records: [
        {
          messageId: 'msg-1',
          body: JSON.stringify({
            id: '123e4567-e89b-12d3-a456-426614174000',
            source: 'prajna.approval',
            'detail-type': 'ApprovalFinalized',
            time: '2026-07-12T10:00:00Z',
            detail: { foo: 'bar', actor: { userId: 'u1', campus: 'BENGALURU' } },
          }),
        },
      ],
    } as any;

    const result = await handler(event);

    // 2 S3 calls per record: HeadObject + PutObject
    expect(mockSendS3).toHaveBeenCalledTimes(2);
    expect(mockSendDDB).toHaveBeenCalledTimes(1);
    const putCall = mockSendS3.mock.calls[1][0];
    expect(putCall.Bucket).toBe('test-bucket');
    expect(result.batchItemFailures).toEqual([]);
  });

  it('returns partial failure only for the failing record if S3 PUT fails', async () => {
    mockSendS3
      .mockRejectedValueOnce(notFoundError) // msg-1 HEAD: 404
      .mockResolvedValueOnce({})            // msg-1 PUT: success
      .mockRejectedValueOnce(notFoundError) // msg-2 HEAD: 404
      .mockRejectedValueOnce(new Error('S3 write error')) // msg-2 PUT: failure
      .mockRejectedValueOnce(notFoundError) // msg-3 HEAD: 404
      .mockResolvedValueOnce({});           // msg-3 PUT: success

    const makeRecord = (id: string, msgId: string) => ({
      messageId: msgId,
      body: JSON.stringify({
        id,
        source: 'prajna.approval',
        'detail-type': 'ApprovalFinalized',
        time: '2026-07-12T10:00:00Z',
        detail: {},
      }),
    });

    const event = {
      Records: [
        makeRecord('evt-1', 'msg-1'),
        makeRecord('evt-2', 'msg-2'),
        makeRecord('evt-3', 'msg-3'),
      ],
    } as any;

    const result = await handler(event);

    // 6 S3 calls: 2 per record (HEAD + PUT each)
    expect(mockSendS3).toHaveBeenCalledTimes(6);
    // DDB called only for msg-1 and msg-3 (msg-2 failed at PUT)
    expect(mockSendDDB).toHaveBeenCalledTimes(2);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'msg-2' }]);
  });

  it('throws an error if ARCHIVE_BUCKET is not set', async () => {
    delete process.env.ARCHIVE_BUCKET;
    try {
      await handler({ Records: [] } as any);
      fail('Should have thrown');
    } catch (e: any) {
      expect(e.message).toBe('ARCHIVE_BUCKET env var is not set');
    }
  });

  it('throws an error if PRAJNA_AUDIT_TABLE_NAME is not set', async () => {
    delete process.env.PRAJNA_AUDIT_TABLE_NAME;
    const event = { Records: [{ body: JSON.stringify({ detail: {} }), messageId: 'm1' }] } as any;
    
    const result = await handler(event);
    // It will catch the error in the try/catch and add it to failures
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'm1' }]);
  });

  it('covers the catch block metrics initialization for an unknown campus', async () => {
    // Force a failure immediately on a campus we have NOT successfully ingested
    mockSendS3.mockRejectedValueOnce(new Error('Immediate fail'));
    
    const event = {
      Records: [{
        messageId: 'fail-1',
        body: JSON.stringify({
          detail: { actor: { campus: 'NEW_CAMPUS' } }
        }),
      }],
    } as any;
    
    const result = await handler(event);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'fail-1' }]);
  });
});
