import { handler as archiveHandler } from './src/handlers/archive-handler';
import { handler as consumerHandler } from './src/handlers/audit-consumer';
import { S3Client, CreateBucketCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient, ScanCommand } from '@aws-sdk/client-dynamodb';

// Set up env vars for the handlers and their embedded AWS clients
process.env.ARCHIVE_BUCKET = 'archive-bucket-2';
process.env.FORENSIC_BUCKET_NAME = 'forensic-bucket-2';
process.env.PRAJNA_AUDIT_TABLE_NAME = 'Prajna_Audit';
process.env.DYNAMODB_LOCAL_ENDPOINT = 'http://localhost:8000';
process.env.AWS_REGION = 'us-east-1';
process.env.AWS_ACCESS_KEY_ID = 'test';
process.env.AWS_SECRET_ACCESS_KEY = 'test';

// LocalStack endpoints for underlying S3Client in S3ArchiveRepository
process.env.AWS_ENDPOINT_URL = 'http://localhost:4566'; 

const s3 = new S3Client({ endpoint: 'http://localhost:4566', region: 'us-east-1' });
const ddb = new DynamoDBClient({ endpoint: 'http://localhost:8000', region: 'us-east-1' });

async function run() {
  console.log('\n--- Setting up ---');
  try { await s3.send(new CreateBucketCommand({ Bucket: 'archive-bucket-2' })); } catch (e) {}
  try { await s3.send(new CreateBucketCommand({ Bucket: 'forensic-bucket-2' })); } catch (e) {}
  console.log('Buckets prepared.');

  console.log('\n--- 1. Testing DynamoDB Streams -> audit-consumer.ts ---');
  const ddbEvent = {
    Records: [{
      eventID: 'stream-evt-999',
      eventName: 'INSERT',
      eventVersion: '1.1',
      eventSource: 'aws:dynamodb',
      awsRegion: 'us-east-1',
      dynamodb: {
        ApproximateCreationDateTime: Date.now() / 1000,
        Keys: { PK: { S: 'CAMPUS#C1' }, SK: { S: 'TS#123' } },
        NewImage: { PK: { S: 'CAMPUS#C1' } },
        SequenceNumber: '111',
        SizeBytes: 26,
        StreamViewType: 'NEW_AND_OLD_IMAGES'
      },
      eventSourceARN: 'arn:aws:dynamodb:us-east-1:000000000000:table/core-table/stream/2026-08-01'
    }]
  };
  
  const res1 = await consumerHandler(ddbEvent as any, {} as any, {} as any);
  console.log('Consumer Response:', res1);

  console.log('\n--- 9. Testing Full Round Trip -> archive-handler.ts ---');
  const ebPayload = {
    version: "0",
    id: "eb-evt-real-campus-001",
    "detail-type": "ApprovalFinalized",
    source: "prajna.approval",
    account: "000000000000",
    time: new Date().toISOString(),
    region: "us-east-1",
    resources: [],
    detail: {
      approvalId: "appr-999",
      facultyId: "FAC-102",
      actor: {
        userId: "HOD-001",
        role: "HOD",
        campus: "VIZAG"
      }
    }
  };

  const sqsEvent = {
    Records: [{
      messageId: 'sqs-msg-777',
      receiptHandle: 'rh-777',
      body: JSON.stringify(ebPayload),
      attributes: {} as any,
      messageAttributes: {},
      md5OfBody: '123',
      eventSource: 'aws:sqs',
      eventSourceARN: 'arn:aws:sqs:us-east-1:000000000000:archive-queue',
      awsRegion: 'us-east-1'
    }]
  };

  const res2 = await archiveHandler(sqsEvent as any);
  console.log('Archive Response:', res2);

  console.log('\n--- Verifying DynamoDB Ingestion ---');
  try {
    const scan = await ddb.send(new ScanCommand({ TableName: 'Prajna_Audit' }));
    console.log('Items in Prajna_Audit:');
    scan.Items?.forEach(i => console.log('  ', i.PK.S, i.SK.S));
  } catch (e) {
    console.error('DDB Error:', (e as any).message);
  }
}

run().catch(console.error);
