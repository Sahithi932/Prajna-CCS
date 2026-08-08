import { S3Client, PutObjectCommand, HeadObjectCommand, ObjectLockMode } from '@aws-sdk/client-s3';
import * as AWSXRay from 'aws-xray-sdk-core';
import { IArchiveRepository } from './ports';

const RETENTION_YEARS = 7;

export class S3ArchiveRepository implements IArchiveRepository {
  private s3Client: S3Client;
  private bucketName: string;

  constructor(bucketName: string) {
    if (!bucketName) {
      throw new Error('ARCHIVE_BUCKET is required for S3ArchiveRepository');
    }
    const config: any = {};
    if (process.env.AWS_ENDPOINT_URL) {
      config.endpoint = process.env.AWS_ENDPOINT_URL;
      config.forcePathStyle = true;
    }
    // P5.2: Wrap with captureAWSv3Client so S3 calls appear as downstream
    // subsegments in X-Ray traces (not just the top-level Lambda invocation).
    this.s3Client = AWSXRay.captureAWSv3Client(new S3Client(config)) as S3Client;
    this.bucketName = bucketName;
  }

  async archive(key: string, payload: string): Promise<void> {
    // Idempotency guard — SQS guarantees at-least-once delivery, so retries
    // are a certainty, not an edge case. Without this, each retry creates a new
    // Object Lock COMPLIANCE version locked and billed for 7 years.
    // Strategy: HEAD first; only write on a true 404.
    try {
      await this.s3Client.send(new HeadObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      }));
      // Object already exists — this is a duplicate delivery. Skip silently.
      console.log(JSON.stringify({
        level: 'INFO',
        message: 'S3 object already exists — skipping duplicate write',
        key,
      }));
      return;
    } catch (error: any) {
      // Continue only on a genuine 404. Re-throw everything else (network
      // errors, permission errors, etc.) so the Lambda returns a failure
      // and SQS can retry the correct subset via reportBatchItemFailures.
      const is404 =
        error.name === 'NotFound' ||
        error.$metadata?.httpStatusCode === 404;
      if (!is404) {
        throw error;
      }
    }

    // Object does not yet exist — safe to write.
    const retainUntil = new Date();
    retainUntil.setFullYear(retainUntil.getFullYear() + RETENTION_YEARS);

    await this.s3Client.send(new PutObjectCommand({
      Bucket: this.bucketName,
      Key: key,
      Body: payload,
      ContentType: 'application/json',
      ObjectLockMode: ObjectLockMode.COMPLIANCE,
      ObjectLockRetainUntilDate: retainUntil,
    }));
  }
}
