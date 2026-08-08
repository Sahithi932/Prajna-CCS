import { S3ArchiveRepository } from '../src/adapters/S3ArchiveRepository';

const mockSend = jest.fn();

jest.mock('aws-xray-sdk-core', () => ({
  captureAWSv3Client: (client: any) => client,  // passthrough — no segment context in Jest
  getSegment: jest.fn().mockReturnValue({ addAnnotation: jest.fn(), addSubsegment: jest.fn() }),
}));

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: (...args: any[]) => mockSend(...args) })),
  HeadObjectCommand: jest.fn((input) => ({ _type: 'HeadObjectCommand', ...input })),
  PutObjectCommand: jest.fn((input) => ({ _type: 'PutObjectCommand', ...input })),
  ObjectLockMode: { COMPLIANCE: 'COMPLIANCE', GOVERNANCE: 'GOVERNANCE' },
}));

const notFoundError = Object.assign(new Error('Not Found'), {
  name: 'NotFound',
  $metadata: { httpStatusCode: 404 },
});

describe('S3ArchiveRepository', () => {
  let repo: S3ArchiveRepository;

  beforeEach(() => {
    mockSend.mockReset();
    repo = new S3ArchiveRepository('test-bucket');
  });

  describe('constructor', () => {
    it('throws if bucketName is empty', () => {
      expect(() => new S3ArchiveRepository('')).toThrow('ARCHIVE_BUCKET is required');
    });
  });

  describe('archive() — idempotency', () => {
    it('skips PutObject when HeadObject returns 200 (duplicate delivery)', async () => {
      // HEAD returns 200 → object already exists
      mockSend.mockResolvedValueOnce({});

      await repo.archive('some/key.json', '{"data":1}');

      // Only HeadObject should have been called; PutObject must NOT be called
      expect(mockSend).toHaveBeenCalledTimes(1);
      const [headCall] = mockSend.mock.calls;
      expect(headCall[0]._type).toBe('HeadObjectCommand');
      expect(headCall[0].Key).toBe('some/key.json');
    });

    it('proceeds with PutObject when HeadObject returns 404 (new object)', async () => {
      // HEAD → 404 (new), PUT → success
      mockSend
        .mockRejectedValueOnce(notFoundError)
        .mockResolvedValueOnce({});

      await repo.archive('some/key.json', '{"data":1}');

      expect(mockSend).toHaveBeenCalledTimes(2);
      const [, putCall] = mockSend.mock.calls;
      expect(putCall[0]._type).toBe('PutObjectCommand');
      expect(putCall[0].Bucket).toBe('test-bucket');
      expect(putCall[0].Key).toBe('some/key.json');
      expect(putCall[0].Body).toBe('{"data":1}');
      expect(putCall[0].ObjectLockMode).toBe('COMPLIANCE');
    });

    it('also treats $metadata.httpStatusCode 404 as a new object', async () => {
      const altNotFound = Object.assign(new Error('NoSuchKey'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      });
      mockSend
        .mockRejectedValueOnce(altNotFound)
        .mockResolvedValueOnce({});

      await repo.archive('some/key.json', '{"data":1}');

      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend.mock.calls[1][0]._type).toBe('PutObjectCommand');
    });

    it('re-throws non-404 errors from HeadObject (e.g., permission denied)', async () => {
      const accessDenied = Object.assign(new Error('Access Denied'), {
        name: 'AccessDenied',
        $metadata: { httpStatusCode: 403 },
      });
      mockSend.mockRejectedValueOnce(accessDenied);

      await expect(repo.archive('some/key.json', '{"data":1}')).rejects.toThrow('Access Denied');
      // PutObject must never be reached
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('PutObject sets a retention date approximately 7 years in the future', async () => {
      mockSend
        .mockRejectedValueOnce(notFoundError)
        .mockResolvedValueOnce({});

      const nowYear = new Date().getFullYear();
      await repo.archive('key.json', '{}');

      const putCall = mockSend.mock.calls[1][0];
      const retainUntil: Date = putCall.ObjectLockRetainUntilDate;

      // setFullYear(year + 7) gives exact year arithmetic, leap-year-safe
      expect(retainUntil.getFullYear()).toBe(nowYear + 7);
    });
  });
});
