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
// dynamodb import removed — M28 no longer creates the table; consumed via SSM from M5 (Harini)
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as logs from 'aws-cdk-lib/aws-logs';

import { getEnvironmentConfig } from '../foundation/helpers/environment-config';
import { PrajnaTags } from '../foundation/constructs/prajna-tags';
import { ResourceNames } from '../foundation/helpers/resource-names';
import { SharedParameter } from '../foundation/constructs/shared-parameter';
import { SharedLambda } from '../foundation/constructs/shared-lambda';
import { SharedBucket } from '../foundation/constructs/shared-bucket';

export class SecurityAuditTrailStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ─── 1. Environment & Tagging! ─────────────────────────────────────────────
    const config = getEnvironmentConfig(this);

    PrajnaTags.applyToStack(this, {
      module: 'security-audit',
      owner: 'sahithi',
    });

    // ─── 2. SSM — EventBridge bus NAME (provided by M19; required dependency) ─
    // NOTE: valueForStringParameter returns a CDK token at synth time — it does
    // NOT throw if the SSM parameter is missing. A missing parameter surfaces at
    // cdk deploy (CloudFormation fails the stack update), not here. The try/catch
    // previously here gave false confidence and has been removed per the blocker
    // analysis. Verify the parameter exists via `aws ssm get-parameter` before
    // deploying if you need a pre-deploy guard.
    const eventBusName = ssm.StringParameter.valueForStringParameter(
      this,
      `/prajna/${config.stage}/foundation/event-bus-name`,
    );

    // Import the bus by NAME (not ARN) — confirmed by M19 contract
    const eventBus = events.EventBus.fromEventBusName(this, 'PrajnaEventBus', eventBusName);

    // ═══════════════════════════════════════════════════════════════════════════
    // SECTION C — Prajna_Audit table reference (owned by M5 / Harini)
    // M28 does NOT create this table. Harini provisioned it with the correct
    // schema (PK=CAMPUS#, SK=TS#, GSI1=ACTOR#, GSI2=FACULTY#, PITR, KMS) and
    // published its name + ARN to SSM. We read those values here so every
    // Lambda that reads/writes the table uses the real, shared instance.
    //
    // SSM paths (stage-scoped, following foundation-rules.md §3.1 convention):
    //   /prajna/{stage}/database/audit-table-name  → table name string
    //   /prajna/{stage}/database/audit-table-arn   → table ARN string
    //
    // NOTE: valueForStringParameter returns a CDK token — the real value is
    // resolved by CloudFormation at deploy time, not at synth time. Both stacks
    // must be deployed to the same account/region (standard cross-stack pattern).
    // ═══════════════════════════════════════════════════════════════════════════

    const auditTableName = ssm.StringParameter.valueForStringParameter(
      this,
      `/prajna/${config.stage}/database/audit-table-name`,
    );

    const auditTableArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/prajna/${config.stage}/database/audit-table-arn`,
    );

    // Ingest is handled by the Archive Lambda (Section B) under Option A.

    // ═══════════════════════════════════════════════════════════════════════════
    // SECTION B — Pipeline B: Business-Event Audit (EventBridge → SQS → S3 WORM + Prajna_Audit)
    // Purpose: Captures semantic business events with actor context.
    //          Authoritative for "who did what" — e.g. who approved, who submitted.
    // HLD §9 clause: "DynamoDB streams for audit log" (business-event side).
    // ═══════════════════════════════════════════════════════════════════════════

    // B1. Archive DLQ
    const archiveDlq = new sqs.Queue(this, 'ArchiveDlq', {
      queueName: ResourceNames.sqs(config.stage, 'security-audit', 'archive-dlq'),
      retentionPeriod: cdk.Duration.days(14),
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      receiveMessageWaitTime: cdk.Duration.seconds(20),
    });

    // P5.1: SNS topic — all three alarms route to this topic.
    const alertTopic = new sns.Topic(this, 'SecurityAuditAlerts', {
      topicName: ResourceNames.sns(config.stage, 'security-audit', 'alerts'),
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
      queueName: ResourceNames.sqs(config.stage, 'security-audit', 'archive-queue'),
      visibilityTimeout: cdk.Duration.seconds(180),
      receiveMessageWaitTime: cdk.Duration.seconds(20),
      deadLetterQueue: {
        maxReceiveCount: 5,
        queue: archiveDlq,
      },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // B2b. EventBridge Rule — M28 owns this rule per Foundation Q2 convention.
    //      Catches all prajna.* sources (wildcard) so new modules are captured
    //      automatically without a code change here (per Architecture Decision D4).
    //      TODO: Confirm with M19 whether v1.0 bus contract is frozen before
    //            relying on this in production.
    //      TODO: Confirm whether M28 itself needs a prajna.audit source entry.
    const auditCaptureRule = new events.Rule(this, 'AuditCaptureRule', {
      eventBus,
      description: 'M28 audit capture — catches all current and future prajna.* modules',
      // EventBridge natively supports prefix matching: {"source": [{"prefix": "prajna."}]}
      // CDK's EventPattern types source as string[] so we inject the raw pattern via
      // the underlying CfnRule to avoid a TS2322 compile error.
      eventPattern: { source: ['__placeholder__'] }, // overridden below
    });

    // Override with the real prefix-match pattern at the CloudFormation level
    const cfnRule = auditCaptureRule.node.defaultChild as cdk.CfnResource;
    cfnRule.addPropertyOverride('EventPattern.source', [{ prefix: 'prajna.' }]);

    auditCaptureRule.addTarget(new targets.SqsQueue(archiveQueue, {
      deadLetterQueue: archiveDlq,  // rule-level DLQ for failed EB → SQS delivery
    }));

    // B3. S3 archive bucket — versioned, Object Lock COMPLIANCE, 7-year expiry
    const archiveBucket = new SharedBucket(this, 'ArchiveBucket', {
      bucketName: ResourceNames.s3(config.stage, 'security-audit', 'archive-bucket'),
      lifecycleRules: [
        {
          expiration: cdk.Duration.days(365 * 7),
        },
      ],
      versioned: true,
      objectLockEnabled: true,
      objectLockDefaultRetention: s3.ObjectLockRetention.compliance(cdk.Duration.days(365 * 7)),
    });

    const archiveLambda = new SharedLambda(this, 'ArchiveLambda', {
      functionName: ResourceNames.lambda(config.stage, 'security-audit', 'archive-lambda'),
      entry: path.join(__dirname, '../src/handlers/archive-handler.ts'),
      timeout: cdk.Duration.seconds(60),
      environment: {
        ARCHIVE_BUCKET: archiveBucket.bucket.bucketName,
        ARCHIVE_QUEUE_URL: archiveQueue.queueUrl,
        PRAJNA_AUDIT_TABLE_NAME: auditTableName,  // resolved from M5 SSM at deploy time
      },
    });

    // B5. SQS event source with partial-batch failure reporting
    archiveLambda.function.addEventSource(
      new lambdaEventSources.SqsEventSource(archiveQueue, {
        batchSize: 10,
        reportBatchItemFailures: true,
      })
    );

    // B6. IAM — bucket & queue permissions
    archiveBucket.bucket.grantPut(archiveLambda.role!);
    archiveQueue.grantConsumeMessages(archiveLambda.role!);
    archiveDlq.grantSendMessages(archiveLambda.role!);

    archiveLambda.role!.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['s3:AbortMultipartUpload'],
        resources: [archiveBucket.bucket.arnForObjects('*')],
      })
    );

    // Grant PutItem on Prajna_Audit (owned by M5). The ARN is an SSM-resolved
    // CDK token — CloudFormation expands it to the real ARN at deploy time.
    archiveLambda.role!.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:PutItem'],
        resources: [auditTableArn],
      })
    );

    // B7. SQS resource policy — allow EventBridge (scoped to this rule) to send
    //     messages. Condition is on the Rule ARN, not the Bus ARN, so only M28's
    //     AuditCaptureRule can deliver — not any other rule on the same bus.
    const archiveSqsPolicy = new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('events.amazonaws.com')],
      actions: ['sqs:SendMessage'],
      resources: [archiveQueue.queueArn],
    });
    archiveSqsPolicy.addCondition('ArnEquals', { 'aws:SourceArn': auditCaptureRule.ruleArn });
    archiveQueue.addToResourcePolicy(archiveSqsPolicy);

    // B8. SSM — publish queue URL & ARN for M19 EventBridge rule
    new SharedParameter(this, 'ArchiveQueueUrlParam', {
      name: `/prajna/${config.stage}/security/archive-queue-url`,
      value: archiveQueue.queueUrl,
      description: 'SQS Archive Queue URL for Module 28',
    });

    new SharedParameter(this, 'ArchiveQueueArnParam', {
      name: `/prajna/${config.stage}/security/archive-queue-arn`,
      value: archiveQueue.queueArn,
      description: 'SQS Archive Queue ARN for EventBridge rule target',
    });

    // ═══════════════════════════════════════════════════════════════════════════
    // SECTION A — Pipeline A: Data-Change Forensics (DynamoDB Streams → forensic S3 + audit table)
    // Purpose: Captures row-level before/after diffs for every table mutation.
    //          Authoritative for "what changed" — e.g. which field was modified and by whom.
    // HLD §9 clause: "Data change tracking" (stream-based forensics side).
    // Both pipelines are live and intentional — they answer different questions.
    // ═══════════════════════════════════════════════════════════════════════════

    // SSM — DynamoDB stream ARNs (resolved by CDK at deploy time)
    const coreStreamArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/prajna/${config.stage}/database/core-table-stream-arn`
    );
    const approvalsStreamArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/prajna/${config.stage}/database/approvals-table-stream-arn`
    );
    const scoresStreamArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/prajna/${config.stage}/database/scores-table-stream-arn`
    );
    const notificationsStreamArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/prajna/${config.stage}/database/notifications-table-stream-arn`
    );

    // A1. Forensic Bucket
    const forensicBucket = new SharedBucket(this, 'ForensicBucket', {
      bucketName: ResourceNames.s3(config.stage, 'security-audit', 'forensic-bucket'),
      lifecycleRules: [
        { expiration: cdk.Duration.days(365) },
      ],
      versioned: true,
    });

    // A2. Stream DLQ
    const streamDlq = new sqs.Queue(this, 'StreamDlq', {
      queueName: ResourceNames.sqs(config.stage, 'security-audit', 'stream-dlq'),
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

    // Item #5 — CAMPUS#UNKNOWN alarm.
    // Fires when archive-handler writes an event with campus = 'UNKNOWN',
    // meaning actor-extractor fell back because detail.actor.campus was missing.
    // The MetricFilter reads the structured EMF log that archive-handler already
    // emits on every batch (campus + AuditIngested fields). No handler changes needed.
    const unknownCampusFilter = new logs.MetricFilter(this, 'UnknownCampusMetricFilter', {
      logGroup: archiveLambda.function.logGroup,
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
    const auditConsumer = new SharedLambda(this, 'AuditConsumer', {
      functionName: ResourceNames.lambda(config.stage, 'security-audit', 'audit-consumer'),
      entry: path.join(__dirname, '../src/handlers/audit-consumer.ts'),
      timeout: cdk.Duration.seconds(30),
      environment: {
        FORENSIC_BUCKET_NAME: forensicBucket.bucket.bucketName,
      },
    });

    // A4. IAM — write to Forensic S3 bucket
    forensicBucket.bucket.grantPut(auditConsumer.function);

    // A4. IAM — read all four DynamoDB streams
    auditConsumer.function.addToRolePolicy(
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

    streamDlq.grantSendMessages(auditConsumer.function);

    // A5. Event Source Mappings — one per DynamoDB stream
    const streams = [
      { id: 'CoreStreamMapping', arn: coreStreamArn },
      { id: 'ApprovalsStreamMapping', arn: approvalsStreamArn },
      { id: 'ScoresStreamMapping', arn: scoresStreamArn },
      { id: 'NotificationsStreamMapping', arn: notificationsStreamArn },
    ];

    for (const stream of streams) {
      new lambda.EventSourceMapping(this, stream.id, {
        target: auditConsumer.function,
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
      name: `/prajna/${config.stage}/security/audit-consumer-name`,
      value: auditConsumer.function.functionName,
      description: 'Name of the audit consumer Lambda function',
    });

    // ═══════════════════════════════════════════════════════════════════════════
    // SECTION D — Compliance Query API Lambda
    // Reads from Prajna_Audit via DynamoDBQueryRepository.queryByCampus().
    // Never touches Pipeline B (forensic) data. Handler: compliance-query.ts.
    // Env var: AUDIT_TABLE_NAME (matches handler's lazy-init getService()).
    // IAM: dynamodb:Query on the base table only.
    //   — GSI grants (byActor-index, byFaculty-index) intentionally omitted:
    //     DynamoDBQueryRepository always queries PK = CAMPUS#<campus> on the
    //     base table. Add GSI grants in the same commit that adds real GSI
    //     querying to the repository, not speculatively.
    // ═══════════════════════════════════════════════════════════════════════════

    const complianceQueryLambda = new SharedLambda(this, 'ComplianceQueryLambda', {
      functionName: ResourceNames.lambda(config.stage, 'security-audit', 'compliance-query'),
      entry: path.join(__dirname, '../src/handlers/compliance-query.ts'),
      timeout: cdk.Duration.seconds(29), // API Gateway hard limit is 29s
      environment: {
        AUDIT_TABLE_NAME: auditTableName,  // resolved from M5 SSM at deploy time
      },
    });

    // D2. IAM — base-table Query only. Matches DynamoDBQueryRepository's real
    //     query pattern: always Query PK = CAMPUS#<campus>, never Scan.
    //     ARN is resolved from M5 SSM (CDK token → real ARN at deploy time).
    complianceQueryLambda.role!.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [auditTableArn],
      })
    );

    // D3. SSM — publish Lambda ARN so M4's resolve-routes.ts can find and bind the route.
    //     M4's script reads: /prajna/${stage}/${moduleId}/${routeId}-fn-arn
    //     For M28: moduleId=security, routeId=compliance-query → path below.
    //     M4 imports via lambda.Function.fromFunctionArn() against this value.
    new SharedParameter(this, 'ComplianceQueryLambdaArnParam', {
      name: `/prajna/${config.stage}/security/compliance-query-fn-arn`,
      value: complianceQueryLambda.function.functionArn,
      description: 'Compliance Query Lambda ARN (M28) — consumed by M4 resolve-routes.ts for API Gateway binding',
    });
  }
}
