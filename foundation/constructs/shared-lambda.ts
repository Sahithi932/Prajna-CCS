import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as iam from 'aws-cdk-lib/aws-iam';

export interface SharedLambdaProps {
  readonly functionName: string;
  readonly entry: string;
  readonly timeout?: cdk.Duration;
  readonly environment?: { [key: string]: string };
  readonly handler?: string;
}

export class SharedLambda extends Construct {
  public readonly function: lambda.Function;

  constructor(scope: Construct, id: string, props: SharedLambdaProps) {
    super(scope, id);

    // Standard log group configuration
    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: `/prajna/security-audit/${props.functionName}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const entryDir = path.dirname(props.entry);
    const handlerFilename = path.basename(props.entry, '.ts');

    this.function = new lambda.Function(this, 'Function', {
      functionName: props.functionName,
      // Use standard lambda Code.fromAsset to avoid esbuild/docker command execution on Windows paths containing ampersand.
      code: lambda.Code.fromAsset(entryDir),
      handler: `${handlerFilename}.${props.handler || 'handler'}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: lambda.Architecture.ARM_64,
      tracing: lambda.Tracing.ACTIVE,
      timeout: props.timeout || cdk.Duration.seconds(30),
      environment: {
        AWS_NODEJS_CONNECTION_REUSE_ENABLED: '1',
        ...props.environment,
      },
      logGroup,
    });
  }

  public get role(): iam.IRole | undefined {
    return this.function.role;
  }
}
