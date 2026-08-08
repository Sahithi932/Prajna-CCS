export class ResourceNames {
  static lambda(stage: string, module: string, resource: string): string {
    return `prajna-${stage}-${module}-${resource}`;
  }

  static s3(stage: string, module: string, resource: string): string {
    return `prajna-${stage}-${module}-${resource}`;
  }

  static sqs(stage: string, module: string, resource: string): string {
    return `prajna-${stage}-${module}-${resource}`;
  }

  static dynamodb(stage: string, module: string, resource: string): string {
    return `prajna-${stage}-${module}-${resource}`;
  }

  static sns(stage: string, module: string, resource: string): string {
    return `prajna-${stage}-${module}-${resource}`;
  }
}
