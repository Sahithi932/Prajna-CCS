#!/bin/bash

# WARNING: Confirm these GSI names with Harini before running this script!
# Replace these variables if she used different names for the GSIs in production.
GSI1_NAME="PENDING_HARINI_CONFIRMATION_1"
GSI2_NAME="PENDING_HARINI_CONFIRMATION_2"

aws dynamodb create-table \
  --endpoint-url http://localhost:8000 \
  --table-name Prajna_Audit \
  --attribute-definitions \
    AttributeName=PK,AttributeType=S \
    AttributeName=SK,AttributeType=S \
    AttributeName=GSI1PK,AttributeType=S \
    AttributeName=GSI1SK,AttributeType=S \
    AttributeName=GSI2PK,AttributeType=S \
    AttributeName=GSI2SK,AttributeType=S \
  --key-schema AttributeName=PK,KeyType=HASH AttributeName=SK,KeyType=RANGE \
  --global-secondary-indexes \
    "[{\"IndexName\":\"$GSI1_NAME\",\"KeySchema\":[{\"AttributeName\":\"GSI1PK\",\"KeyType\":\"HASH\"},{\"AttributeName\":\"GSI1SK\",\"KeyType\":\"RANGE\"}],\"Projection\":{\"ProjectionType\":\"ALL\"}},
      {\"IndexName\":\"$GSI2_NAME\",\"KeySchema\":[{\"AttributeName\":\"GSI2PK\",\"KeyType\":\"HASH\"},{\"AttributeName\":\"GSI2SK\",\"KeyType\":\"RANGE\"}],\"Projection\":{\"ProjectionType\":\"ALL\"}}]" \
  --billing-mode PAY_PER_REQUEST

echo "Table Prajna_Audit created successfully in DynamoDB Local."
