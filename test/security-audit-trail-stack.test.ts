import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { SecurityAuditTrailStack } from '../lib/security-audit-trail-stack';

function createTemplate(): Template {
  const app = new cdk.App({
    context: {
      stage: 'dev',
      region: 'ap-south-1',
      account: '123456789012',
      // Skip esbuild during Jest — NodejsFunction tries to run esbuild at synth
      // time which is unnecessary in unit tests (we only assert on CloudFormation
      // template structure, not on the Lambda bundle). Real bundling happens in
      // the CodeBuild buildspec. This is CDK's official mechanism for skipping
      // asset bundling in tests.
      'aws:cdk:bundling-stacks': [],
    },
  });
  const stack = new SecurityAuditTrailStack(app, 'TestStack');
  return Template.fromStack(stack);
}


describe('SecurityAuditTrailStack — Merged', () => {
  let template: Template;

  beforeAll(() => {
    template = createTemplate();
  });

  // ─── SQS Queues ────────────────────────────────────────────────────────────

  test('creates exactly 3 SQS queues (stream-dlq, archive-queue, archive-dlq)', () => {
    template.resourceCountIs('AWS::SQS::Queue', 3);
  });

  test('stream DLQ has 14-day retention', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'prajna-dev-security-audit-stream-dlq',
      MessageRetentionPeriod: 1209600,
    });
  });

  test('archive DLQ has 14-day retention', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'prajna-dev-security-audit-archive-dlq',
      MessageRetentionPeriod: 1209600,
    });
  });

  test('archive queue has 180s visibility timeout', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'prajna-dev-security-audit-archive-queue',
      VisibilityTimeout: 180,
    });
  });

  test('archive queue has redrive policy with maxReceiveCount 5', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 5 }),
    });
  });

  test('archive queue has long polling (20s)', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'prajna-dev-security-audit-archive-queue',
      ReceiveMessageWaitTimeSeconds: 20,
    });
  });

  // ─── CloudWatch Alarms ─────────────────────────────────────────────────────

  test('creates exactly 3 CloudWatch alarms (stream DLQ + archive DLQ + unknown-campus)', () => {
    template.resourceCountIs('AWS::CloudWatch::Alarm', 3);
  });

  test('CAMPUS#UNKNOWN alarm is configured', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'dev-SecurityAuditTrail-UnknownCampus',
      Threshold: 1,
      EvaluationPeriods: 1,
    });
  });

  test('stream DLQ alarm is configured correctly', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'dev-SecurityAuditTrail-StreamDLQ',
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    });
  });

  test('archive DLQ alarm is configured correctly', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'dev-SecurityAuditTrail-ArchiveDLQ',
      Threshold: 1,
      EvaluationPeriods: 1,
    });
  });

  // ─── DynamoDB Table ────────────────────────────────────────────────────────

  test('creates 0 DynamoDB tables (Prajna_Audit is owned and provisioned by M5 / Harini via SSM)', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 0);
  });

  // ─── Lambda Functions ──────────────────────────────────────────────────────

  test('creates exactly 3 Lambda functions (audit-consumer + archive-lambda + compliance-query)', () => {
    template.resourceCountIs('AWS::Lambda::Function', 3);
  });

  test('compliance-query Lambda is configured correctly', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'prajna-dev-security-audit-compliance-query',
      Runtime: 'nodejs20.x',
      Architectures: ['arm64'],
      Timeout: 29,
      TracingConfig: { Mode: 'Active' },
    });
  });

  test('compliance-query Lambda has AUDIT_TABLE_NAME env var', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'prajna-dev-security-audit-compliance-query',
      Environment: Match.objectLike({
        Variables: Match.objectLike({
          AUDIT_TABLE_NAME: Match.anyValue(),
        }),
      }),
    });
  });

  test('audit consumer Lambda is configured correctly', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'prajna-dev-security-audit-audit-consumer',
      Runtime: 'nodejs20.x',
      Architectures: ['arm64'],
      Timeout: 30,
      TracingConfig: { Mode: 'Active' },
    });
  });

  test('audit consumer Lambda has FORENSIC_BUCKET_NAME env var', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'prajna-dev-security-audit-audit-consumer',
      Environment: Match.objectLike({
        Variables: Match.objectLike({
          FORENSIC_BUCKET_NAME: Match.anyValue(),
        }),
      }),
    });
  });

  test('archive Lambda has ARCHIVE_BUCKET, ARCHIVE_QUEUE_URL, and PRAJNA_AUDIT_TABLE_NAME env vars', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'prajna-dev-security-audit-archive-lambda',
      Environment: Match.objectLike({
        Variables: Match.objectLike({
          ARCHIVE_BUCKET: Match.anyValue(),
          ARCHIVE_QUEUE_URL: Match.anyValue(),
          PRAJNA_AUDIT_TABLE_NAME: Match.anyValue(),
        }),
      }),
    });
  });

  // ─── Event Source Mappings ─────────────────────────────────────────────────

  test('creates exactly 5 event source mappings (4 DynamoDB streams + 1 SQS)', () => {
    template.resourceCountIs('AWS::Lambda::EventSourceMapping', 5);
  });

  test('DynamoDB stream mappings have correct configuration', () => {
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      StartingPosition: 'TRIM_HORIZON',
      BatchSize: 100,
      MaximumBatchingWindowInSeconds: 5,
      BisectBatchOnFunctionError: true,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
    });
  });

  test('SQS event source mapping has reportBatchItemFailures and batchSize 10', () => {
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      BatchSize: 10,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
    });
  });

  // ─── S3 Buckets ─────────────────────────────────────────────────────────────

  test('creates exactly 2 S3 buckets (ArchiveBucket, ForensicBucket)', () => {
    template.resourceCountIs('AWS::S3::Bucket', 2);
  });

  test('S3 buckets have versioning enabled', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'prajna-dev-security-audit-archive-bucket',
      VersioningConfiguration: { Status: 'Enabled' },
    });
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'prajna-dev-security-audit-forensic-bucket',
      VersioningConfiguration: { Status: 'Enabled' },
    });
  });

  // ─── SSM Parameters ────────────────────────────────────────────────────────

  test('creates exactly 4 SSM parameters (removed prajna-audit-table-name — M5 owns that SSM path now)', () => {
    template.resourceCountIs('AWS::SSM::Parameter', 4);
  });

  test('compliance-query Lambda ARN SSM parameter exists at M4-compatible path', () => {
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: Match.stringLikeRegexp('/prajna/.+/security/compliance-query-fn-arn'),
    });
  });
});
