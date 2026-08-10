#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SecurityAuditTrailStack } from '../lib/security-audit-trail-stack';
import { EnvironmentLoader } from '@prajna-platform/platform-foundation';

/**
 * CDK App entrypoint — multi-environment deployment.
 *
 * Stage is selected via CDK context:
 *   cdk deploy --context stage=dev
 *   cdk deploy --context stage=staging
 *   cdk deploy --context stage=prod
 *
 * Account and region are resolved in priority order:
 *   1. CDK context: --context account=123456789012 --context region=ap-south-1
 *   2. CDK environment variables: CDK_DEFAULT_ACCOUNT / CDK_DEFAULT_REGION
 *      (set automatically by `cdk bootstrap` and `aws sts get-caller-identity`)
 *   3. Explicit fallback values below (dev only).
 *
 * HLD §8 requires dev → staging → prod pipeline via M2/CodePipeline.
 * The env binding here enables account-specific synth, required for:
 *   - SSM parameter lookups at synth time (cross-account not supported without it)
 *   - VPC lookups (if added later)
 *   - Correct ARN generation for IAM policies
 */

const app = new cdk.App();

// EnvironmentLoader reads CDK context (-c stage=dev) → env var (PRAJNA_STAGE) → dev default.
const config = EnvironmentLoader.load(app);

const region = app.node.tryGetContext('region') || process.env.CDK_DEFAULT_REGION || 'ap-south-1';
const account =
  config.deploymentTarget.account ||
  app.node.tryGetContext('account') ||
  process.env.CDK_DEFAULT_ACCOUNT;

if (!account) {
  throw new Error(
    'AWS account must be specified. Either:\n' +
    '  1. Run: cdk deploy --context account=<account-id>\n' +
    '  2. Set CDK_DEFAULT_ACCOUNT environment variable\n' +
    '  3. Configure an AWS profile: aws configure'
  );
}

// Stack name uses 'security' to match ModuleIdentifier.SECURITY
new SecurityAuditTrailStack(app, `SecurityAuditTrailStack-${config.stage}`, {
  env: { account, region },
  stackName: `prajna-${config.stage}-security-trail`,
  description: `PRAJNA Security & Audit Trail — ${config.stage} environment`,
  tags: { Environment: config.stage, Module: 'M28', Team: 'Security-Audit' },
});
