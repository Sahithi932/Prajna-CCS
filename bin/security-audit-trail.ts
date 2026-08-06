#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SecurityAuditTrailStack } from '../lib/security-audit-trail-stack';

const app = new cdk.App();
new SecurityAuditTrailStack(app, 'SecurityAuditTrailStack');
