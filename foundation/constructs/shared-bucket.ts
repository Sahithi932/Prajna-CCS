import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cdk from 'aws-cdk-lib';

export interface SharedBucketProps {
  readonly bucketName: string;
  readonly lifecycleRules?: s3.LifecycleRule[];
  readonly versioned?: boolean;
  readonly objectLockEnabled?: boolean;
  readonly objectLockDefaultRetention?: s3.ObjectLockRetention;
}

export class SharedBucket extends Construct {
  public readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: SharedBucketProps) {
    super(scope, id);

    this.bucket = new s3.Bucket(this, 'Bucket', {
      bucketName: props.bucketName,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: props.versioned ?? true,
      lifecycleRules: props.lifecycleRules,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      objectLockEnabled: props.objectLockEnabled ?? false,
      objectLockDefaultRetention: props.objectLockDefaultRetention,
      enforceSSL: true,
    });
  }
}
