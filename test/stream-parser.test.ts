import { parseStreamRecord } from '../src/utils/stream-parser';
import { DynamoDBRecord } from 'aws-lambda';

function makeRecord(overrides: Partial<DynamoDBRecord> = {}): DynamoDBRecord {
  return {
    eventID: 'evt-001',
    eventName: 'INSERT',
    eventSourceARN: 'arn:aws:dynamodb:ap-south-1:123:table/faculty-profiles/stream/2026',
    dynamodb: {
      Keys: { PK: { S: 'CAMPUS#BENGALURU' }, SK: { S: 'TS#2026-07-01T10:00:00Z#evt-001' } },
      NewImage: { PK: { S: 'CAMPUS#BENGALURU' }, campus: { S: 'BENGALURU' }, correlationId: { S: 'corr-123' } },
      OldImage: {},
      ApproximateCreationDateTime: 1751356800,
    },
    awsRegion: 'ap-south-1',
    eventVersion: '1.1',
    eventSource: 'aws:dynamodb',
    ...overrides,
  };
}

describe('parseStreamRecord', () => {
  it('parses keys correctly from DynamoDB record', () => {
    const result = parseStreamRecord(makeRecord());
    expect(result.keys).toEqual({ PK: 'CAMPUS#BENGALURU', SK: 'TS#2026-07-01T10:00:00Z#evt-001' });
  });

  it('parses newImage correctly', () => {
    const result = parseStreamRecord(makeRecord());
    expect(result.newImage.campus).toBe('BENGALURU');
  });

  it('parses INSERT event type', () => {
    const result = parseStreamRecord(makeRecord({ eventName: 'INSERT' }));
    expect(result.eventType).toBe('INSERT');
  });

  it('parses MODIFY event type', () => {
    const result = parseStreamRecord(makeRecord({ eventName: 'MODIFY' }));
    expect(result.eventType).toBe('MODIFY');
  });

  it('parses REMOVE event type', () => {
    const result = parseStreamRecord(makeRecord({ eventName: 'REMOVE' }));
    expect(result.eventType).toBe('REMOVE');
  });

  it('parses oldImage when present', () => {
    const record = makeRecord();
    record.dynamodb!.OldImage = { PK: { S: 'CAMPUS#VIZAG' } };
    const result = parseStreamRecord(record);
    expect(result.oldImage).toEqual({ PK: 'CAMPUS#VIZAG' });
  });

  it('returns empty object for oldImage when absent', () => {
    const result = parseStreamRecord(makeRecord());
    expect(result.oldImage).toEqual({});
  });

  it('returns empty object for newImage when absent', () => {
    const record = makeRecord();
    record.dynamodb!.NewImage = undefined;
    const result = parseStreamRecord(record);
    expect(result.newImage).toEqual({});
  });

  it('returns empty object for keys when absent', () => {
    const record = makeRecord();
    record.dynamodb!.Keys = undefined;
    const result = parseStreamRecord(record);
    expect(result.keys).toEqual({});
  });

  it('extracts correlationId from newImage', () => {
    const result = parseStreamRecord(makeRecord());
    expect(result.correlationId).toBe('corr-123');
  });

  it('falls back to eventID when correlationId not in images', () => {
    const record = makeRecord();
    record.dynamodb!.NewImage = { PK: { S: 'CAMPUS#BENGALURU' } };
    const result = parseStreamRecord(record);
    expect(result.correlationId).toBe('evt-001');
  });

  it('extracts correlationId from oldImage when newImage lacks it', () => {
    const record = makeRecord();
    record.dynamodb!.NewImage = { PK: { S: 'CAMPUS#BENGALURU' } };
    record.dynamodb!.OldImage = { correlationId: { S: 'old-corr' } };
    const result = parseStreamRecord(record);
    expect(result.correlationId).toBe('old-corr');
  });

  it('converts ApproximateCreationDateTime to ISO string', () => {
    const result = parseStreamRecord(makeRecord());
    expect(result.approximateCreationDateTime).toBe(new Date(1751356800 * 1000).toISOString());
  });

  it('returns undefined approximateCreationDateTime when absent', () => {
    const record = makeRecord();
    record.dynamodb!.ApproximateCreationDateTime = undefined;
    const result = parseStreamRecord(record);
    expect(result.approximateCreationDateTime).toBeUndefined();
  });

  it('passes through eventSourceARN', () => {
    const result = parseStreamRecord(makeRecord());
    expect(result.eventSourceARN).toContain('faculty-profiles');
  });
});
