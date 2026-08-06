import { Tags } from 'aws-cdk-lib';
import { Construct } from 'constructs';

export interface PrajnaTagsProps {
  readonly module: string;
  readonly owner: string;
}

export class PrajnaTags {
  static applyToStack(scope: Construct, props: PrajnaTagsProps): void {
    Tags.of(scope).add('Module', props.module);
    Tags.of(scope).add('Owner', props.owner);
    Tags.of(scope).add('ManagedBy', 'CDK');
  }
}
