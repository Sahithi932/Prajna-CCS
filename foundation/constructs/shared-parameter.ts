import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export interface SharedParameterProps {
  readonly name: string;
  readonly value: string;
  readonly description?: string;
}

export class SharedParameter extends Construct {
  constructor(scope: Construct, id: string, props: SharedParameterProps) {
    super(scope, id);

    new ssm.StringParameter(this, 'Parameter', {
      parameterName: props.name,
      stringValue: props.value,
      description: props.description,
    });
  }
}
