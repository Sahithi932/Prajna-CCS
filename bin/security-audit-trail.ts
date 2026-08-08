#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SecurityAuditTrailStack } from '../lib/security-audit-trail-stack';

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

const stage = app.node.tryGetContext('stage') || 'dev';
const region = app.node.tryGetContext('region') || process.env.CDK_DEFAULT_REGION || 'ap-south-1';
const account = app.node.tryGetContext('account') || process.env.CDK_DEFAULT_ACCOUNT;

if (!account) {
  throw new Error(
    'AWS account must be specified. Either:\n' +
    '  1. Run: cdk deploy --context account=<account-id>\n' +
    '  2. Set CDK_DEFAULT_ACCOUNT environment variable\n' +
    '  3. Configure an AWS profile: aws configure'
  );
}

// Dev environment
if (stage === 'dev') {
  new SecurityAuditTrailStack(app, 'SecurityAuditTrailStack-Dev', {
    env: { account, region },
    stackName: 'prajna-dev-security-audit-trail',
    description: 'PRAJNA Security & Audit Trail — dev environment',
    tags: { Environment: 'dev', Module: 'M28', Team: 'Security-Audit' },
  });
}

// Staging environment
if (stage === 'staging') {
  new SecurityAuditTrailStack(app, 'SecurityAuditTrailStack-Staging', {
    env: { account, region },
    stackName: 'prajna-staging-security-audit-trail',
    description: 'PRAJNA Security & Audit Trail — staging environment',
    tags: { Environment: 'staging', Module: 'M28', Team: 'Security-Audit' },
  });
}

// Production environment
if (stage === 'prod') {
  new SecurityAuditTrailStack(app, 'SecurityAuditTrailStack-Prod', {
    env: { account, region },
    stackName: 'prajna-prod-security-audit-trail',
    description: 'PRAJNA Security & Audit Trail — production environment',
    tags: { Environment: 'prod', Module: 'M28', Team: 'Security-Audit' },
  });
}
