import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as logs from 'aws-cdk-lib/aws-logs';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';

import {
  PrajnaEnvironmentConfig,
  ModuleIdentifier,
  PrajnaTags,
  SharedParameter,
  SharedBucket,
  NamingHelper,
  EnvironmentLoader,
} from '@prajna-platform/platform-foundation';

export class SecurityAuditTrailStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ─── 1. Environment & Tagging ─────────────────────────────────────────────
    // EnvironmentLoader reads CDK context (-c stage=dev) → env var (PRAJNA_STAGE)
    // → defaults to Stage.DEVELOPMENT. Replaces the deleted local helper.
    const app = this.node.root as cdk.App;
    const config: PrajnaEnvironmentConfig = EnvironmentLoader.load(app);

    // Platform-standard tagging — 3-arg form: (scope, stage, module).
    PrajnaTags.applyToStack(this, config.stage, ModuleIdentifier.SECURITY);

    // ─── 2. SSM — EventBridge bus NAME (provided by M19; required dependency) ─
    const eventBusName = ssm.StringParameter.valueForStringParameter(
      this,
      `/prajna/${config.stage}/foundation/event-bus-name`,
    );

    const eventBus = events.EventBus.fromEventBusName(this, 'PrajnaEventBus', eventBusName);

    // ═══════════════════════════════════════════════════════════════════════════
    // SECTION C — Prajna_Audit table reference (owned by M5 / Harini)
    // M28 does NOT create this table. Harini provisioned it and published
    // its name + ARN to SSM. We read those values here.
    //
    // SSM paths:
    //   /prajna/{stage}/database/audit-table-name  → table name string
    //   /prajna/{stage}/database/audit-table-arn   → table ARN string
    // ═══════════════════════════════════════════════════════════════════════════

    const auditTableName = ssm.StringParameter.valueForStringParameter(
      this,
      `/prajna/${config.stage}/database/audit-table-name`,
    );

    const auditTableArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/prajna/${config.stage}/database/audit-table-arn`,
    );

    // ═══════════════════════════════════════════════════════════════════════════
    // SECTION B — Pipeline B: Business-Event Audit (EventBridge → SQS → S3 WORM + Prajna_Audit)
    // ═══════════════════════════════════════════════════════════════════════════

    // B1. Archive DLQ
    const archiveDlq = new sqs.Queue(this, 'ArchiveDlq', {
      queueName: `prajna-${config.stage}-security-archive-dlq`,
      retentionPeriod: cdk.Duration.days(14),
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      receiveMessageWaitTime: cdk.Duration.seconds(20),
    });

    // P5.1: SNS topic — all three alarms route to this topic.
    const alertTopic = new sns.Topic(this, 'SecurityAuditAlerts', {
      topicName: `prajna-${config.stage}-security-alerts`,
    });

    const archiveDlqAlarm = new cloudwatch.Alarm(this, 'ArchiveDLQAlarm', {
      metric: archiveDlq.metricApproximateNumberOfMessagesVisible(),
      threshold: 1,
      evaluationPeriods: 1,
      alarmName: `${config.stage}-SecurityAuditTrail-ArchiveDLQ`,
    });
    archiveDlqAlarm.addAlarmAction(new cwActions.SnsAction(alertTopic));

    // B2. Archive SQS queue
    const archiveQueue = new sqs.Queue(this, 'ArchiveQueue', {
      queueName: `prajna-${config.stage}-security-archive-queue`,
      visibilityTimeout: cdk.Duration.seconds(180),
      receiveMessageWaitTime: cdk.Duration.seconds(20),
      deadLetterQueue: {
        maxReceiveCount: 5,
        queue: archiveDlq,
      },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // B2b. EventBridge Rule
    const auditCaptureRule = new events.Rule(this, 'AuditCaptureRule', {
      eventBus,
      description: 'M28 audit capture — catches all current and future prajna.* modules',
      eventPattern: { source: ['__placeholder__'] },
    });

    const cfnRule = auditCaptureRule.node.defaultChild as cdk.CfnResource;
    cfnRule.addPropertyOverride('EventPattern.source', [{ prefix: 'prajna.' }]);

    auditCaptureRule.addTarget(new targets.SqsQueue(archiveQueue, {
      deadLetterQueue: archiveDlq,
    }));

    // B3. S3 archive bucket — versioned, Object Lock COMPLIANCE, 7-year expiry
    const archiveBucket = new SharedBucket(this, 'ArchiveBucket', {
      config,
      module: ModuleIdentifier.SECURITY,
      identifier: 'archive-bucket',
      versioned: true,
      enforceSSL: true,
      lifecycleRules: [
        {
          id: 'seven-year-retention',
          expirationDays: 365 * 7,
        },
      ],
    });

    // B4. Archive Lambda
    // NOTE: Platform's SharedLambda uses Code.fromAsset() (pre-compiled JS only).
    // M28 uses NodejsFunction directly for CDK-managed esbuild TypeScript bundling.
    // NamingHelper.lambda() ensures names follow the platform convention:
    //   prajna-{stage}-security-fn-{identifier}
    const archiveFnName = NamingHelper.lambda(config, ModuleIdentifier.SECURITY, 'archive-lambda');
    const archiveLambdaFn = new NodejsFunction(this, 'ArchiveLambdaFn', {
      functionName: archiveFnName,
      entry: path.join(__dirname, '../src/handlers/archive-handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: lambda.Architecture.ARM_64,
      tracing: lambda.Tracing.ACTIVE,
      timeout: cdk.Duration.seconds(60),
      logGroup: new logs.LogGroup(this, 'ArchiveLambdaLogGroup', {
        logGroupName: NamingHelper.logGroup(config, ModuleIdentifier.SECURITY, 'fn-archive-lambda'),
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      environment: {
        AWS_NODEJS_CONNECTION_REUSE_ENABLED: '1',
        ARCHIVE_BUCKET: archiveBucket.bucketName,
        ARCHIVE_QUEUE_URL: archiveQueue.queueUrl,
        PRAJNA_AUDIT_TABLE_NAME: auditTableName,
      },
      bundling: {
        minify: true,
        sourceMap: false,
        externalModules: ['@aws-sdk/*'],
      },
    });

    // B5. SQS event source
    archiveLambdaFn.addEventSource(
      new lambdaEventSources.SqsEventSource(archiveQueue, {
        batchSize: 10,
        reportBatchItemFailures: true,
      })
    );

    // B6. IAM — bucket & queue permissions
    archiveBucket.grantPut(archiveLambdaFn);
    archiveQueue.grantConsumeMessages(archiveLambdaFn.role!);
    archiveDlq.grantSendMessages(archiveLambdaFn.role!);

    archiveLambdaFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:AbortMultipartUpload'],
        resources: [archiveBucket.bucket.arnForObjects('*')],
      })
    );

    archiveLambdaFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:PutItem'],
        resources: [auditTableArn],
      })
    );

    // B7. SQS resource policy — allow EventBridge to send messages.
    const archiveSqsPolicy = new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('events.amazonaws.com')],
      actions: ['sqs:SendMessage'],
      resources: [archiveQueue.queueArn],
    });
    archiveSqsPolicy.addCondition('ArnEquals', { 'aws:SourceArn': auditCaptureRule.ruleArn });
    archiveQueue.addToResourcePolicy(archiveSqsPolicy);

    // B8. SSM — publish queue URL & ARN for M19.
    // SharedParameter auto-generates path: /prajna/{stage}/security/{identifier}
    new SharedParameter(this, 'ArchiveQueueUrlParam', {
      config,
      module: ModuleIdentifier.SECURITY,
      identifier: 'archive-queue-url',
      value: archiveQueue.queueUrl,
      description: 'SQS Archive Queue URL for Module 28',
    });

    new SharedParameter(this, 'ArchiveQueueArnParam', {
      config,
      module: ModuleIdentifier.SECURITY,
      identifier: 'archive-queue-arn',
      value: archiveQueue.queueArn,
      description: 'SQS Archive Queue ARN for EventBridge rule target',
    });

    // ═══════════════════════════════════════════════════════════════════════════
    // SECTION A — Pipeline A: Data-Change Forensics (DynamoDB Streams → forensic S3)
    // ═══════════════════════════════════════════════════════════════════════════

    // SSM — DynamoDB stream ARNs
    const coreStreamArn = ssm.StringParameter.valueForStringParameter(
      this, `/prajna/${config.stage}/database/core-table-stream-arn`
    );
    const approvalsStreamArn = ssm.StringParameter.valueForStringParameter(
      this, `/prajna/${config.stage}/database/approvals-table-stream-arn`
    );
    const scoresStreamArn = ssm.StringParameter.valueForStringParameter(
      this, `/prajna/${config.stage}/database/scores-table-stream-arn`
    );
    const notificationsStreamArn = ssm.StringParameter.valueForStringParameter(
      this, `/prajna/${config.stage}/database/notifications-table-stream-arn`
    );

    // A1. Forensic Bucket
    const forensicBucket = new SharedBucket(this, 'ForensicBucket', {
      config,
      module: ModuleIdentifier.SECURITY,
      identifier: 'forensic-bucket',
      versioned: true,
      enforceSSL: true,
      lifecycleRules: [
        {
          id: 'one-year-retention',
          expirationDays: 365,
        },
      ],
    });

    // A2. Stream DLQ
    const streamDlq = new sqs.Queue(this, 'StreamDlq', {
      queueName: `prajna-${config.stage}-security-stream-dlq`,
      retentionPeriod: cdk.Duration.days(14),
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const streamDlqAlarm = new cloudwatch.Alarm(this, 'StreamDLQAlarm', {
      metric: streamDlq.metricApproximateNumberOfMessagesVisible(),
      threshold: 1,
      evaluationPeriods: 1,
      alarmName: `${config.stage}-SecurityAuditTrail-StreamDLQ`,
    });
    streamDlqAlarm.addAlarmAction(new cwActions.SnsAction(alertTopic));

    // CAMPUS#UNKNOWN alarm
    const unknownCampusFilter = new logs.MetricFilter(this, 'UnknownCampusMetricFilter', {
      logGroup: archiveLambdaFn.logGroup,
      metricNamespace: 'Prajna/SecurityAudit',
      metricName: 'UnknownCampusIngested',
      filterPattern: logs.FilterPattern.stringValue('$.campus', '=', 'UNKNOWN'),
      metricValue: '$.AuditIngested',
      defaultValue: 0,
    });

    const unknownCampusAlarm = new cloudwatch.Alarm(this, 'UnknownCampusAlarm', {
      metric: unknownCampusFilter.metric({ statistic: 'Sum', period: cdk.Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmName: `${config.stage}-SecurityAuditTrail-UnknownCampus`,
      alarmDescription:
        'One or more audit events ingested with CAMPUS#UNKNOWN — ' +
        'upstream module is missing detail.actor.campus.',
    });
    unknownCampusAlarm.addAlarmAction(new cwActions.SnsAction(alertTopic));

    // A3. Audit consumer Lambda
    const auditConsumerFnName = NamingHelper.lambda(config, ModuleIdentifier.SECURITY, 'audit-consumer');
    const auditConsumerFn = new NodejsFunction(this, 'AuditConsumerFn', {
      functionName: auditConsumerFnName,
      entry: path.join(__dirname, '../src/handlers/audit-consumer.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: lambda.Architecture.ARM_64,
      tracing: lambda.Tracing.ACTIVE,
      timeout: cdk.Duration.seconds(30),
      logGroup: new logs.LogGroup(this, 'AuditConsumerLogGroup', {
        logGroupName: NamingHelper.logGroup(config, ModuleIdentifier.SECURITY, 'fn-audit-consumer'),
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      environment: {
        AWS_NODEJS_CONNECTION_REUSE_ENABLED: '1',
        FORENSIC_BUCKET_NAME: forensicBucket.bucketName,
      },
      bundling: {
        minify: true,
        sourceMap: false,
        externalModules: ['@aws-sdk/*'],
      },
    });

    // A4. IAM
    forensicBucket.grantPut(auditConsumerFn);

    auditConsumerFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'dynamodb:DescribeStream',
          'dynamodb:GetRecords',
          'dynamodb:GetShardIterator',
          'dynamodb:ListStreams',
        ],
        resources: [coreStreamArn, approvalsStreamArn, scoresStreamArn, notificationsStreamArn],
      })
    );

    streamDlq.grantSendMessages(auditConsumerFn);

    // A5. Event Source Mappings — one per DynamoDB stream
    const streams = [
      { id: 'CoreStreamMapping', arn: coreStreamArn },
      { id: 'ApprovalsStreamMapping', arn: approvalsStreamArn },
      { id: 'ScoresStreamMapping', arn: scoresStreamArn },
      { id: 'NotificationsStreamMapping', arn: notificationsStreamArn },
    ];

    for (const stream of streams) {
      new lambda.EventSourceMapping(this, stream.id, {
        target: auditConsumerFn,
        eventSourceArn: stream.arn,
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 100,
        maxBatchingWindow: cdk.Duration.seconds(5),
        bisectBatchOnError: true,
        retryAttempts: 3,
        maxRecordAge: cdk.Duration.hours(24),
        reportBatchItemFailures: true,
        onFailure: new lambdaEventSources.SqsDlq(streamDlq),
      });
    }

    // A6. SSM — publish Lambda name for downstream consumers
    new SharedParameter(this, 'AuditConsumerNameParam', {
      config,
      module: ModuleIdentifier.SECURITY,
      identifier: 'audit-consumer-name',
      value: auditConsumerFn.functionName,
      description: 'Name of the audit consumer Lambda function',
    });

    // ═══════════════════════════════════════════════════════════════════════════
    // SECTION D — Compliance Query API Lambda
    // ═══════════════════════════════════════════════════════════════════════════

    const complianceFnName = NamingHelper.lambda(config, ModuleIdentifier.SECURITY, 'compliance-query');
    const complianceQueryFn = new NodejsFunction(this, 'ComplianceQueryFn', {
      functionName: complianceFnName,
      entry: path.join(__dirname, '../src/handlers/compliance-query.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: lambda.Architecture.ARM_64,
      tracing: lambda.Tracing.ACTIVE,
      timeout: cdk.Duration.seconds(29),  // API Gateway hard limit is 29s
      logGroup: new logs.LogGroup(this, 'ComplianceQueryLogGroup', {
        logGroupName: NamingHelper.logGroup(config, ModuleIdentifier.SECURITY, 'fn-compliance-query'),
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      environment: {
        AWS_NODEJS_CONNECTION_REUSE_ENABLED: '1',
        AUDIT_TABLE_NAME: auditTableName,
      },
      bundling: {
        minify: true,
        sourceMap: false,
        externalModules: ['@aws-sdk/*'],
      },
    });

    // D2. IAM — base-table Query only.
    complianceQueryFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [auditTableArn],
      })
    );

    // D3. SSM — publish Lambda ARN for M4's resolve-routes.ts.
    // Path auto-generated: /prajna/{stage}/security/compliance-query-fn-arn ✅
    new SharedParameter(this, 'ComplianceQueryLambdaArnParam', {
      config,
      module: ModuleIdentifier.SECURITY,
      identifier: 'compliance-query-fn-arn',
      value: complianceQueryFn.functionArn,
      description: 'Compliance Query Lambda ARN (M28) — consumed by M4 resolve-routes.ts for API Gateway binding',
    });
  }
}
