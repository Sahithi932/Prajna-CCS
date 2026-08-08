import { DynamoDBRepository } from '../src/adapters/DynamoDBRepository';
import { NormalizedAuditRecord } from '../src/utils/audit-record-builder';

// ── Mock the entire AWS SDK clients ─────────────────────────────────────────
// NOTE: jest.mock() is hoisted above variable declarations, so we can't
// reference a `const mockSend` inside the factory. Instead we create the
// mock function inside the factory and export it via a mutable let, then
// re-assign it after the module loads.
let mockSend: jest.Mock;

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({})),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const sendFn = jest.fn();
  return {
    DynamoDBDocumentClient: {
      from: jest.fn().mockReturnValue({ send: sendFn }),
      _sendFn: sendFn,  // expose for reassignment below
    },
    PutCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
    BatchWriteCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
  };
});

// Grab the mock send function after the module mock is set up
beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
  mockSend = (DynamoDBDocumentClient as any)._sendFn;
});

// ── Helpers ──────────────────────────────────────────────────────────────────
function makeRecord(overrides: Partial<NormalizedAuditRecord> = {}): NormalizedAuditRecord {
  return {
    auditId: 'audit-001',
    eventId: 'evt-001',
    timestamp: '2026-07-01T10:00:00Z',
    eventType: 'INSERT',
    source: 'faculty-profiles',
    correlationId: 'corr-001',
    campus: 'BENGALURU',
    actorId: 'user-001',
    role: 'HOD',
    payload: { keys: {}, newImage: {}, oldImage: {} },
    recordedAt: new Date().toISOString(),
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────
beforeEach(() => {
  mockSend.mockReset();
});

describe('DynamoDBRepository — constructor', () => {
  it('throws if tableName is empty string', () => {
    expect(() => new DynamoDBRepository('')).toThrow('AUDIT_TABLE_NAME is required');
  });

  it('creates instance successfully with a valid tableName', () => {
    expect(() => new DynamoDBRepository('test-table')).not.toThrow();
  });
});

describe('DynamoDBRepository — put()', () => {
  it('calls send() once with PutCommand', async () => {
    mockSend.mockResolvedValueOnce({});
    const repo = new DynamoDBRepository('test-table');
    const record = makeRecord();
    await repo.put(record);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('propagates DynamoDB errors from put()', async () => {
    mockSend.mockRejectedValueOnce(new Error('DynamoDB unavailable'));
    const repo = new DynamoDBRepository('test-table');
    await expect(repo.put(makeRecord())).rejects.toThrow('DynamoDB unavailable');
  });
});

describe('DynamoDBRepository — putBatch()', () => {
  it('returns immediately without calling send() for empty array', async () => {
    const repo = new DynamoDBRepository('test-table');
    await repo.putBatch([]);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('calls send() once for a batch of 2 records (≤25)', async () => {
    mockSend.mockResolvedValue({ UnprocessedItems: {} });
    const repo = new DynamoDBRepository('test-table');
    await repo.putBatch([makeRecord({ auditId: 'a1' }), makeRecord({ auditId: 'a2' })]);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('chunks into 2 BatchWriteCommand calls for 30 records (>25 chunk limit)', async () => {
    mockSend.mockResolvedValue({ UnprocessedItems: {} });
    const repo = new DynamoDBRepository('test-table');
    const records = Array.from({ length: 30 }, (_, i) => makeRecord({ auditId: `a${i}` }));
    await repo.putBatch(records);
    // 30 records → chunk(25) + chunk(5) = 2 calls
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it('chunks into 3 BatchWriteCommand calls for 75 records', async () => {
    mockSend.mockResolvedValue({ UnprocessedItems: {} });
    const repo = new DynamoDBRepository('test-table');
    const records = Array.from({ length: 75 }, (_, i) => makeRecord({ auditId: `a${i}` }));
    await repo.putBatch(records);
    expect(mockSend).toHaveBeenCalledTimes(3);
  });

  it('throws when UnprocessedItems is non-empty', async () => {
    mockSend.mockResolvedValue({
      UnprocessedItems: { 'test-table': [{ PutRequest: { Item: { auditId: 'a1' } } }] },
    });
    const repo = new DynamoDBRepository('test-table');
    await expect(repo.putBatch([makeRecord()])).rejects.toThrow('unprocessed items');
  });

  it('propagates DynamoDB errors from batch write', async () => {
    mockSend.mockRejectedValueOnce(new Error('Throughput exceeded'));
    const repo = new DynamoDBRepository('test-table');
    await expect(repo.putBatch([makeRecord()])).rejects.toThrow('Throughput exceeded');
  });
});
