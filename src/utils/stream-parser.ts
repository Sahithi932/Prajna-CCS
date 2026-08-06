import { DynamoDBRecord } from 'aws-lambda';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { AttributeValue } from '@aws-sdk/client-dynamodb';

export interface ParsedStreamRecord {
  eventType: 'INSERT' | 'MODIFY' | 'REMOVE';
  keys: Record<string, any>;
  newImage: Record<string, any>;
  oldImage: Record<string, any>;
  eventSourceARN?: string;
  correlationId?: string;
  approximateCreationDateTime?: string;
}

export function parseStreamRecord(record: DynamoDBRecord): ParsedStreamRecord {
  const eventType = record.eventName as 'INSERT' | 'MODIFY' | 'REMOVE';
  
  const keys = record.dynamodb?.Keys 
    ? unmarshall(record.dynamodb.Keys as Record<string, AttributeValue>) 
    : {};
    
  const newImage = record.dynamodb?.NewImage 
    ? unmarshall(record.dynamodb.NewImage as Record<string, AttributeValue>) 
    : {};
    
  const oldImage = record.dynamodb?.OldImage 
    ? unmarshall(record.dynamodb.OldImage as Record<string, AttributeValue>) 
    : {};

  // Extract correlationId if present in newImage or oldImage
  const correlationId = newImage.correlationId || oldImage.correlationId || record.eventID;

  const approximateCreationDateTime = record.dynamodb?.ApproximateCreationDateTime
    ? new Date(record.dynamodb.ApproximateCreationDateTime * 1000).toISOString()
    : undefined;

  return {
    eventType,
    keys,
    newImage,
    oldImage,
    eventSourceARN: record.eventSourceARN,
    correlationId,
    approximateCreationDateTime,
  };
}
