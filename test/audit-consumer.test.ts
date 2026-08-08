import { handler, resetAuditService } from '../src/handlers/audit-consumer';
import { DynamoDBStreamEvent } from 'aws-lambda';

const mockSendS3 = jest.fn();

// Helper: 404-like error so HeadObject "misses" and PutObject proceeds.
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
  const actual = jest.requireActual('@aws-sdk/client-s3');
  return {
    ...actual,
    S3Client: jest.fn().mockImplementation(() => ({
      send: (...args: any[]) => mockSendS3(...args),
    })),
    PutObjectCommand: jest.fn((input) => ({ type: 'PUT', ...input })),
    HeadObjectCommand: jest.fn((input) => ({ type: 'HEAD', ...input })),
  };
});

describe('audit-consumer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetAuditService();
    mockSendS3.mockClear();
    process.env.FORENSIC_BUCKET_NAME = 'test-forensic-bucket';
  });

  afterEach(() => {
    delete process.env.FORENSIC_BUCKET_NAME;
  });

  it('archives DynamoDB stream records to S3 forensic bucket', async () => {
    // HEAD → 404 (new object) → PUT succeeds
    mockSendS3
      .mockRejectedValueOnce(notFoundError) // HeadObject: 404
      .mockResolvedValueOnce({});           // PutObject: success

    const event: DynamoDBStreamEvent = {
      Records: [
        {
          eventID: 'evt-1',
          eventName: 'INSERT',
          eventSourceARN: 'arn:aws:dynamodb:us-east-1:123456789012:table/prajna-core/stream/2026-07-20',
          dynamodb: {
            Keys: { PK: { S: 'CAMPUS#BENGALURU' }, SK: { S: 'USER#123' } },
            NewImage: { foo: { S: 'bar' } },
          },
        },
      ],
    };

    const result = await handler(event, {} as any, () => {}) as any;

    // 2 S3 calls per record: HeadObject + PutObject
    expect(mockSendS3).toHaveBeenCalledTimes(2);
    const putCall = mockSendS3.mock.calls[1][0]; // call[0] is HEAD, call[1] is PUT
    expect(putCall.Bucket).toBe('test-forensic-bucket');
    expect(putCall.Key).toContain('table=prajna-core');
    expect(putCall.Key).toContain('evt-1.json');
    expect(result.batchItemFailures).toEqual([]);
  });

  it('returns partial batch failures if S3 fails', async () => {
    // HEAD → 404 (new object) → PUT throws
    mockSendS3
      .mockRejectedValueOnce(notFoundError)           // HeadObject: 404
      .mockRejectedValueOnce(new Error('S3 write error')); // PutObject: failure

    const event: DynamoDBStreamEvent = {
      Records: [
        {
          eventID: 'evt-fail',
          eventName: 'INSERT',
          eventSourceARN: 'arn:aws:dynamodb:us-east-1:123456789012:table/prajna-core/stream/2026-07-20',
        },
      ],
    };

    const result = await handler(event, {} as any, () => {}) as any;

    // 2 S3 calls: HEAD + failed PUT
    expect(mockSendS3).toHaveBeenCalledTimes(2);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'evt-fail' }]);
  });

  it('partitions using the stream record ApproximateCreationDateTime, not ingestion time', async () => {
    const fixedEpochSeconds = Math.floor(new Date('2026-03-15T00:00:00Z').getTime() / 1000);

    // HEAD → 404 (new object) → PUT succeeds
    mockSendS3
      .mockRejectedValueOnce(notFoundError)
      .mockResolvedValueOnce({});

    const event: DynamoDBStreamEvent = {
      Records: [
        {
          eventID: 'evt-time-check',
          eventName: 'MODIFY',
          eventSourceARN: 'arn:aws:dynamodb:us-east-1:123456789012:table/prajna-core/stream/2026-07-20',
          dynamodb: {
            ApproximateCreationDateTime: fixedEpochSeconds,
            Keys: { PK: { S: 'CAMPUS#BENGALURU' } },
          },
        },
      ],
    };

    await handler(event, {} as any, () => {});

    const putCall = mockSendS3.mock.calls[1][0]; // call[0] is HEAD, call[1] is PUT
    expect(putCall.Key).toContain('year=2026/month=03/day=15');
  });

  it('handles missing eventID gracefully', async () => {
    const event = { Records: [{ eventName: 'INSERT' }] } as any;
    const result = await handler(event, {} as any, () => {}) as any;
    expect(result.batchItemFailures).toEqual([]);
    expect(mockSendS3).not.toHaveBeenCalled();
  });

  it('throws an error if FORENSIC_BUCKET_NAME is not set', async () => {
    delete process.env.FORENSIC_BUCKET_NAME;
    try {
      await handler({ Records: [] } as any, {} as any, () => {});
      fail('Should have thrown');
    } catch (e: any) {
      expect(e.message).toBe('FORENSIC_BUCKET_NAME environment variable is not defined.');
    }
  });

  it('handles different ApproximateCreationDateTime formats (Date, large number, string, invalid)', async () => {
    // We just need to trigger the date logic. The S3 key year will reflect it.
    mockSendS3.mockImplementation(async (command: any) => {
      if (command && command.type === 'HEAD') {
        throw notFoundError;
      }
      return {};
    });
    
    const makeEvent = (timeObj: any, id: string) => ({
      Records: [{ eventID: id, dynamodb: { ApproximateCreationDateTime: timeObj } }]
    }) as any;

    // Date object
    await handler(makeEvent(new Date('2025-01-01T00:00:00Z'), 'id-date'), {} as any, () => {});
    expect(mockSendS3.mock.calls[1][0].Key).toContain('year=2025');
    
    // Large number (ms)
    mockSendS3.mockClear();
    await handler(makeEvent(new Date('2024-02-01T00:00:00Z').getTime(), 'id-ms'), {} as any, () => {});
    expect(mockSendS3.mock.calls[1][0].Key).toContain('year=2024');
    
    // String
    mockSendS3.mockClear();
    await handler(makeEvent('2023-03-01T00:00:00Z', 'id-str'), {} as any, () => {});
    expect(mockSendS3.mock.calls[1][0].Key).toContain('year=2023');
    
    // Invalid Date triggers fallback to current date
    mockSendS3.mockClear();
    await handler(makeEvent('invalid-date', 'id-invalid'), {} as any, () => {});
    const year = new Date().getUTCFullYear();
    expect(mockSendS3.mock.calls[1][0].Key).toContain(`year=${year}`);
  });
});
