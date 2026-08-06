import { Construct } from 'constructs';

export interface EnvironmentConfig {
  readonly stage: string;
  readonly region: string;
  readonly account: string;
}

export function getEnvironmentConfig(scope: Construct): EnvironmentConfig {
  // Retrieve properties from context, or default to standard values.
  const stage = scope.node.tryGetContext('stage') || 'dev';
  const region = scope.node.tryGetContext('region') || 'ap-south-1';
  const account = scope.node.tryGetContext('account') || '123456789012';

  return { stage, region, account };
}
