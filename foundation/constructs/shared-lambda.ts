import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as iam from 'aws-cdk-lib/aws-iam';
import { NodejsFunction, NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';

export interface SharedLambdaProps {
  readonly functionName: string;
  readonly entry: string;          // absolute path to the .ts handler file
  readonly timeout?: cdk.Duration;
  readonly environment?: { [key: string]: string };
  readonly handler?: string;       // exported handler name, default 'handler'
}

/**
 * SharedLambda — esbuild-bundled Lambda construct.
 *
 * Previous implementation used lambda.Code.fromAsset(entryDir) which shipped
 * only the handler directory as raw .ts files. Three problems (Bhanu §0.1):
 *   1. services/, adapters/, utils/ are outside the asset → Cannot find module
 *   2. node_modules never bundled → aws-xray-sdk-core missing at runtime
 *   3. .ts files shipped directly → runtime error on Node 20
 *
 * Fix: NodejsFunction uses esbuild to bundle all imports into a single .js
 * file, resolving all three problems without requiring a separate build step.
 *
 * Note: this requires the repo to be at a path with NO special characters
 * (especially '&') — esbuild will fail if the working directory contains '&'.
 * Move the repo to a clean path (task 0.1b) before deploying.
 */
export class SharedLambda extends Construct {
  public readonly function: NodejsFunction;

  constructor(scope: Construct, id: string, props: SharedLambdaProps) {
    super(scope, id);

    // Standard log group configuration
    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: `/prajna/security-audit/${props.functionName}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const nodejsProps: NodejsFunctionProps = {
      functionName: props.functionName,
      entry: props.entry,
      handler: props.handler || 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: lambda.Architecture.ARM_64,
      tracing: lambda.Tracing.ACTIVE,
      timeout: props.timeout || cdk.Duration.seconds(30),
      environment: {
        AWS_NODEJS_CONNECTION_REUSE_ENABLED: '1',
        ...props.environment,
      },
      logGroup,
      bundling: {
        // Minify for smaller cold-start payload; source maps off (X-Ray shows
        // logical trace paths, not line numbers).
        minify: true,
        sourceMap: false,
        // aws-xray-sdk-core must be bundled — it is NOT in the Lambda runtime.
        // All other @aws-sdk/* packages are available in Node 20 runtime and
        // are excluded to reduce bundle size.
        externalModules: ['@aws-sdk/*'],
      },
    };

    this.function = new NodejsFunction(scope, `${id}Fn`, nodejsProps);
  }

  public get role(): iam.IRole | undefined {
    return this.function.role;
  }
}
