# PRAJNA Platform — Foundation Integration Rules

This document details the mandatory architectural rules and naming conventions established by the **CDK Foundation & Shared Constructs** layer. All module stacks (including Security & Audit Trail, Monitoring, and Data Migration) must implement these rules exactly to ensure consistency across GITAM's environment deployments.

---

## 1. Environment & Stack Configuration

Every CDK Stack must retrieve environment settings dynamically. Hardcoding target AWS account IDs, regions, or stage names is strictly prohibited.

### 1.1 The `getEnvironmentConfig` Helper
Retrieve stage config context from the stack construct:
```typescript
import { getEnvironmentConfig } from '../foundation/helpers/environment-config';

// Inside Stack constructor:
const config = getEnvironmentConfig(this);
const stage = config.stage;     // 'dev' | 'staging' | 'prod'
const region = config.region;   // 'ap-south-1' etc.
const account = config.account; // AWS Account ID
```

### 1.2 Resource Tagging
Apply standard resource metadata tags to every deployed resource using the foundation tags helper:
```typescript
import { PrajnaTags } from '../foundation/constructs/prajna-tags';

// Inside Stack constructor:
PrajnaTags.applyToStack(this, {
  module: 'security-audit', // Your module identifier
  owner: 'sahithi',         // Module owner's name
});
```

---

## 2. Resource Naming Rules

All resource identifiers must use the stage-aware `ResourceNames` naming helper to maintain a standard naming convention (`prajna-{stage}-{module}-{resource}`) across GITAM accounts.

### 2.1 Generating Resource Names
```typescript
import { ResourceNames } from '../foundation/helpers/resource-names';

// Inside Stack / Construct initialization:
const lambdaName = ResourceNames.lambda(config.stage, 'security-audit', 'audit-processor');
// Output: prajna-dev-security-audit-audit-processor

const bucketName = ResourceNames.s3(config.stage, 'security-audit', 'compliance-archive');
// Output: prajna-dev-security-audit-compliance-archive
```

---

## 3. Cross-Stack Parameters (SSM)

Resource sharing between stacks must be done asynchronously using SSM Parameters. The use of CloudFormation outputs (`CfnOutput`) and direct stack imports (`Fn.importValue`) is deprecated because it creates tight deployment bindings.

### 3.1 SSM Path Naming Convention
Paths must strictly match:
`/prajna/{stage}/{module}/{parameter-name}`

### 3.2 Exporting Shared Parameters
Use the foundation `SharedParameter` construct to publish configurations to SSM:
```typescript
import { SharedParameter } from '../foundation/constructs/shared-parameter';
import { SsmPaths } from '../foundation/helpers/ssm-paths';

new SharedParameter(this, 'AuditQueueUrlParam', {
  name: `/prajna/${config.stage}/security/audit-queue-url`,
  value: auditQueue.queueUrl,
  description: 'SQS Audit Queue URL consumed by event producer modules',
});
```

### 3.3 Importing Shared Parameters
Read properties using the standard AWS SDK reference helper:
```typescript
import * as ssm from 'aws-cdk-lib/aws-ssm';

const auditTableArn = ssm.StringParameter.valueForStringParameter(
  this,
  `/prajna/${config.stage}/database/audit-table-arn`
);
```

---

## 4. Standard Custom Constructs

### 4.1 `SharedLambda` for Compute
All AWS Lambda functions must use `SharedLambda` rather than raw `lambda.Function` or `NodejsFunction` to ensure centralized logging, tracing, and metric configurations are automatically applied:
```typescript
import { SharedLambda } from '../foundation/constructs/shared-lambda';

const processorLambda = new SharedLambda(this, 'AuditProcessor', {
  functionName: ResourceNames.lambda(config.stage, 'security-audit', 'audit-processor'),
  entry: path.join(__dirname, '../../src/handlers/audit-event-processor.ts'),
  timeout: cdk.Duration.seconds(30),
  environment: {
    AUDIT_TABLE_NAME: auditTableName,
  },
});
```

### 4.2 `SharedBucket` for S3 Storage
All S3 bucket definitions must use `SharedBucket` to ensure encryption, public access blocks, and version control standards are enforced:
```typescript
import { SharedBucket } from '../foundation/constructs/shared-bucket';

const archiveBucket = new SharedBucket(this, 'AuditArchiveBucket', {
  bucketName: ResourceNames.s3(config.stage, 'security-audit', 'compliance-archive'),
  lifecycleRules: [
    {
      expiration: cdk.Duration.days(2555), // 7 years compliance lock
    }
  ],
});
```

---

## 5. TypeScript & Import Standards

*   **Imports:** Use explicit, top-level ES module imports. Avoid inline `require()` statements.
*   **AWS SDK Version:** Always use **AWS SDK v3** (`@aws-sdk/client-...`) in your Lambda handlers. Do not import raw `'aws-sdk'` (SDK v2).

---

## 6. CDK Testing Rules

Tests verifying infrastructure templates must use the new CDK Assertions module. Do not use generic Jest arrays or regex checks on resources.

*   **Checking Arrays:** Use `Match.arrayWith(...)` to verify element sets.
*   **SSM Parameter Asserts:** Ensure tests assert against the creation of `AWS::SSM::Parameter` resources with the correct dynamic naming structure rather than checking `Outputs`.

---

## 7. Foundation Helpers — Exact Signatures & Formats

This section lists the concrete TypeScript signatures, parameter shapes, and canonical string formats provided by the Foundation helpers and constructs. Use these exact shapes when calling the helpers so stacks and constructs remain compatible across modules.

### 7.1 `ResourceNames` helper
- Signature: `ResourceNames.<kind>(stage: string, module: string, resource: string): string`
- Available methods: `lambda`, `s3`, `sqs`, `dynamodb` (all identical signatures)
- Returned format: `prajna-{stage}-{module}-{resource}`

Examples:
```
ResourceNames.lambda('dev', 'security-audit', 'audit-processor')
// => 'prajna-dev-security-audit-audit-processor'

ResourceNames.s3('staging', 'security-audit', 'compliance-archive')
// => 'prajna-staging-security-audit-compliance-archive'
```

### 7.2 `EnvironmentConfig` & `getEnvironmentConfig`
- Interface: `EnvironmentConfig { stage: string; region: string; account: string; }`
- Function: `getEnvironmentConfig(scope: Construct): EnvironmentConfig`
- Defaults when context keys are not provided: `stage='dev'`, `region='ap-south-1'`, `account='123456789012'`

Usage:
```
const config = getEnvironmentConfig(this);
// config.stage, config.region, config.account
```

### 7.3 `SharedParameter` construct
- Props interface: `SharedParameterProps { name: string; value: string; description?: string }`
- Constructor: `new SharedParameter(scope: Construct, id: string, props: SharedParameterProps)`
- Effect: creates an `aws-ssm` `StringParameter` with `parameterName = props.name` and `stringValue = props.value`

Example SSM path format (required by convention):
```
/prajna/{stage}/{module}/{parameter-name}
```

### 7.4 `SharedLambda` construct
- Props interface (selected fields):
  - `functionName: string`
  - `entry: string` (path to the handler source file)
  - `timeout?: cdk.Duration`
  - `environment?: { [key: string]: string }`
  - `handler?: string` (defaults to `'handler'`)
- Constructor: `new SharedLambda(scope: Construct, id: string, props: SharedLambdaProps)`
- Exposed members: `public readonly function: lambda.Function` and accessor `get role(): iam.IRole | undefined`

Handler resolution behavior:
- `entry` is treated as a path; the construct computes handler as `${basename(entry)}.${props.handler || 'handler'}`

### 7.5 `SharedBucket` construct
- Props interface (selected fields):
  - `bucketName: string`
  - `lifecycleRules?: s3.LifecycleRule[]`
  - `versioned?: boolean` (defaults to `true`)
  - `objectLockEnabled?: boolean` (defaults to `false`)
  - `objectLockDefaultRetention?: s3.ObjectLockRetention`
- Constructor: `new SharedBucket(scope: Construct, id: string, props: SharedBucketProps)`
- Exposed members: `public readonly bucket: s3.Bucket`

### 7.6 `PrajnaTags` helper
- Props: `PrajnaTagsProps { module: string; owner: string }`
- Usage: `PrajnaTags.applyToStack(scope: Construct, props: PrajnaTagsProps): void`
- Tags applied: `Module`, `Owner`, and `ManagedBy=CDK` (always)

---

If you rely on any other foundation helper or constant (for example `SsmPaths` or additional helpers), ensure you use the exact exported function signatures and SSM path templates found in the foundation helpers directory. When in doubt, prefer the typed helper function (e.g. `SharedParameter`) over manual resource instantiation or manually composing SSM paths.
