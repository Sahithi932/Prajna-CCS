import { buildAuditRecords, getSourceFromArn } from '../src/utils/audit-record-builder';
import { ParsedStreamRecord } from '../src/utils/stream-parser';
import { ExtractedAuditInfo } from '../src/utils/audit-log-extractor';

function makeParsed(overrides: Partial<ParsedStreamRecord> = {}): ParsedStreamRecord {
  return {
    eventType: 'INSERT',
    keys: { PK: 'CAMPUS#BENGALURU', SK: 'TS#2026-07-01T10:00:00Z#evt-001' },
    newImage: { campus: 'BENGALURU' },
    oldImage: {},
    eventSourceARN: 'arn:aws:dynamodb:ap-south-1:123:table/faculty-profiles/stream/2026',
    correlationId: 'corr-001',
    approximateCreationDateTime: '2026-07-01T10:00:00.000Z',
    ...overrides,
  };
}

function makeExtracted(overrides: Partial<ExtractedAuditInfo['promotedFields']> = {}): ExtractedAuditInfo {
  return {
    auditEntries: [],
    promotedFields: {
      campus: 'BENGALURU',
      actorId: 'user-001',
      role: 'HOD',
      facultyId: 'fac-001',
      timestamp: '2026-07-01T10:00:00Z',
      correlationId: 'corr-001',
      ...overrides,
    },
  };
}

describe('getSourceFromArn', () => {
  it('extracts table name from a full DynamoDB stream ARN', () => {
    const arn = 'arn:aws:dynamodb:ap-south-1:123456789:table/faculty-profiles/stream/2026-07-01';
    expect(getSourceFromArn(arn)).toBe('faculty-profiles');
  });

  it('returns UNKNOWN for undefined ARN', () => {
    expect(getSourceFromArn(undefined)).toBe('UNKNOWN');
  });

  it('returns UNKNOWN for malformed ARN without table segment', () => {
    expect(getSourceFromArn('arn:aws:dynamodb:ap-south-1:123')).toBe('UNKNOWN');
  });

  it('handles table names with hyphens and underscores', () => {
    const arn = 'arn:aws:dynamodb:ap-south-1:123:table/prajna_Audit-dev/stream/2026';
    expect(getSourceFromArn(arn)).toBe('prajna_Audit-dev');
  });
});

describe('buildAuditRecords', () => {
  it('returns exactly one record per stream event', () => {
    const records = buildAuditRecords(makeParsed(), makeExtracted(), 'evt-001');
    expect(records).toHaveLength(1);
  });

  it('sets auditId and eventId to the eventID parameter', () => {
    const records = buildAuditRecords(makeParsed(), makeExtracted(), 'evt-001');
    expect(records[0].auditId).toBe('evt-001');
    expect(records[0].eventId).toBe('evt-001');
  });

  it('sets eventType from parsed record', () => {
    const records = buildAuditRecords(makeParsed({ eventType: 'MODIFY' }), makeExtracted(), 'evt-002');
    expect(records[0].eventType).toBe('MODIFY');
  });

  it('sets REMOVE event type correctly', () => {
    const records = buildAuditRecords(makeParsed({ eventType: 'REMOVE' }), makeExtracted(), 'evt-003');
    expect(records[0].eventType).toBe('REMOVE');
  });

  it('extracts source table name from eventSourceARN', () => {
    const records = buildAuditRecords(makeParsed(), makeExtracted(), 'evt-001');
    expect(records[0].source).toBe('faculty-profiles');
  });

  it('sets source to UNKNOWN when eventSourceARN is absent', () => {
    const records = buildAuditRecords(makeParsed({ eventSourceARN: undefined }), makeExtracted(), 'evt-001');
    expect(records[0].source).toBe('UNKNOWN');
  });

  it('promotes campus from extractedAuditInfo', () => {
    const records = buildAuditRecords(makeParsed(), makeExtracted({ campus: 'VIZAG' }), 'evt-001');
    expect(records[0].campus).toBe('VIZAG');
  });

  it('promotes actorId from extractedAuditInfo', () => {
    const records = buildAuditRecords(makeParsed(), makeExtracted({ actorId: 'user-xyz' }), 'evt-001');
    expect(records[0].actorId).toBe('user-xyz');
  });

  it('promotes role from extractedAuditInfo', () => {
    const records = buildAuditRecords(makeParsed(), makeExtracted({ role: 'IQAC' }), 'evt-001');
    expect(records[0].role).toBe('IQAC');
  });

  it('promotes facultyId when present', () => {
    const records = buildAuditRecords(makeParsed(), makeExtracted({ facultyId: 'fac-999' }), 'evt-001');
    expect(records[0].facultyId).toBe('fac-999');
  });

  it('omits facultyId when not present', () => {
    const records = buildAuditRecords(makeParsed(), makeExtracted({ facultyId: undefined }), 'evt-001');
    expect(records[0].facultyId).toBeUndefined();
  });

  it('uses promotedFields.timestamp as the event timestamp', () => {
    const records = buildAuditRecords(makeParsed(), makeExtracted({ timestamp: '2026-07-15T12:00:00Z' }), 'evt-001');
    expect(records[0].timestamp).toBe('2026-07-15T12:00:00Z');
  });

  it('falls back to approximateCreationDateTime when no promotedFields timestamp', () => {
    const records = buildAuditRecords(
      makeParsed({ approximateCreationDateTime: '2026-07-01T10:00:00.000Z' }),
      makeExtracted({ timestamp: undefined }),
      'evt-001'
    );
    expect(records[0].timestamp).toBe('2026-07-01T10:00:00.000Z');
  });

  it('falls back to recordedAt (processing time) when no other timestamp', () => {
    const before = new Date().toISOString();
    const records = buildAuditRecords(
      makeParsed({ approximateCreationDateTime: undefined }),
      makeExtracted({ timestamp: undefined }),
      'evt-001'
    );
    const after = new Date().toISOString();
    expect(records[0].timestamp >= before).toBe(true);
    expect(records[0].timestamp <= after).toBe(true);
  });

  it('uses promotedFields.correlationId first', () => {
    const records = buildAuditRecords(
      makeParsed({ correlationId: 'stream-corr' }),
      makeExtracted({ correlationId: 'log-corr' }),
      'evt-001'
    );
    expect(records[0].correlationId).toBe('log-corr');
  });

  it('falls back to stream correlationId when promotedFields.correlationId absent', () => {
    const records = buildAuditRecords(
      makeParsed({ correlationId: 'stream-corr' }),
      makeExtracted({ correlationId: undefined }),
      'evt-001'
    );
    expect(records[0].correlationId).toBe('stream-corr');
  });

  it('falls back to eventID when no correlationId anywhere', () => {
    const records = buildAuditRecords(
      makeParsed({ correlationId: undefined }),
      makeExtracted({ correlationId: undefined }),
      'evt-fallback'
    );
    expect(records[0].correlationId).toBe('evt-fallback');
  });

  it('includes full payload with keys, newImage, oldImage', () => {
    const parsed = makeParsed({
      keys: { PK: 'CAMPUS#BENGALURU' },
      newImage: { name: 'Dr. X' },
      oldImage: { name: 'Dr. Y' },
    });
    const records = buildAuditRecords(parsed, makeExtracted(), 'evt-001');
    expect(records[0].payload.keys).toEqual({ PK: 'CAMPUS#BENGALURU' });
    expect(records[0].payload.newImage).toEqual({ name: 'Dr. X' });
    expect(records[0].payload.oldImage).toEqual({ name: 'Dr. Y' });
  });

  it('sets recordedAt as a valid ISO string', () => {
    const records = buildAuditRecords(makeParsed(), makeExtracted(), 'evt-001');
    expect(() => new Date(records[0].recordedAt)).not.toThrow();
    expect(records[0].recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
