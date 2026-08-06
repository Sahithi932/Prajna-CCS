# EventBridge Integration Note — Audit Archive Queue

Module 19 / EventBridge Owner:

Please register the Module 28 Audit Archive queue as a target for the shared `prajna` event bus.

Required actions:

- Create an EventBridge Rule with the following match pattern:
  - `source = ["prajna.*"]` (or equivalent prefix match for `prajna.`)
- Add the SQS queue (ARN published at SSM) as the rule target.
  - SSM parameter names published by Module 28:
    - `/prajna/{stage}/security/archive-queue-url` (queue URL)
    - `/prajna/{stage}/security/archive-queue-arn` (queue ARN)
- Restrict EventBridge delivery using the SQS resource policy `aws:SourceArn` condition to the EventBridge rule ARN. Example condition in the SQS policy:

```json
{
  "Condition": {
    "ArnEquals": {
      "aws:SourceArn": "arn:aws:events:{region}:{account}:rule/{rule-name}"
    }
  }
}
```

Notes:
- Module 28 does not create the EventBridge rule; please coordinate to add the target and provide the rule ARN so Module 28 can further tighten the queue policy if desired.
- The queue URL and ARN are published to SSM at the paths above — replace `{stage}` with the deployment stage (e.g., `dev`).
- The archive queue will be long-polled and configured with a DLQ for failed deliveries.

Thank you — Module 28 (security-audit)