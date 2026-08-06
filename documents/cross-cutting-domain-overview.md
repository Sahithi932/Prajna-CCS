# Cross-Cutting Domain Overview
**Project:** PRAJNA — AI-Powered Faculty Companion
**Version:** 1.0
**Date:** June 2026
**Domain Lead:** Sahithi Ghali
**Modules:** 28 (Security & Audit Trail) · 29 (Monitoring & Observability)
**Status:** Pending Review

---

## Table of Contents

1. [Introduction](#1-introduction)
   - 1.1 [Purpose](#11-purpose)
   - 1.2 [Objectives](#12-objectives)
   - 1.3 [Scope](#13-scope)
2. [Cross-Cutting Domain Overview](#2-cross-cutting-domain-overview)
   - 2.1 [What is the Cross-Cutting Domain?](#21-what-is-the-cross-cutting-domain)
   - 2.2 [Why Cross-Cutting Exists](#22-why-cross-cutting-exists)
   - 2.3 [Key Capabilities](#23-key-capabilities)
3. [Module Structure](#3-module-structure)
   - 3.1 [Security & Audit Trail (Module 28)](#31-security--audit-trail-module-28)
   - 3.2 [Monitoring & Observability (Module 29)](#32-monitoring--observability-module-29)
4. [Domain Responsibilities](#4-domain-responsibilities)
   - 4.1 [Security Responsibilities](#41-security-responsibilities)
   - 4.2 [Audit Responsibilities](#42-audit-responsibilities)
   - 4.3 [Monitoring Responsibilities](#43-monitoring-responsibilities)
   - 4.4 [Observability Responsibilities](#44-observability-responsibilities)
5. [Interaction with Other Domains](#5-interaction-with-other-domains)
6. [Dependency Overview](#6-dependency-overview)
7. [High-Level Workflows](#7-high-level-workflows)
8. [Architecture Principles](#8-architecture-principles)

---

## 1. Introduction

### 1.1 Purpose

This document describes the Cross-Cutting Domain of PRAJNA — the modules that don't belong to a single feature area but instead serve the entire system. Specifically, it covers:

- **Module 28 — Security & Audit Trail**
- **Module 29 — Monitoring & Observability**

These two modules are the system's safety net. They ensure that every action taken in PRAJNA is secure, traceable, and visible to the team maintaining it.

---

### 1.2 Objectives

| # | Objective |
|---|-----------|
| 1 | Enforce security across all 30 modules without requiring each module to implement it independently |
| 2 | Maintain an immutable, tamper-proof audit log of every data change across the platform |
| 3 | Provide real-time visibility into system health — errors, latency, throughput, and anomalies |
| 4 | Ensure PRAJNA meets compliance requirements for NAAC, NBA, and GITAM's internal policies |
| 5 | Detect and alert on failures before faculty or HoDs notice them |
| 6 | Monitor AI response quality and prompt performance over time |

---

### 1.3 Scope

**In Scope:**
- Audit trail for all faculty data changes (publications, FDPs, appraisals, approvals, etc.)
- DynamoDB Streams-based change capture
- CloudWatch dashboards, alarms, and log aggregation
- AWS X-Ray distributed tracing across all Lambda functions
- AI response quality monitoring and prompt evaluation
- Compliance reporting from audit logs

**Out of Scope:**
- Authentication and login flows → handled by Module 3 (Auth & User Management)
- Data encryption at the storage level → handled by AWS-managed defaults in Module 5 (Database Layer)
- Application-level RBAC logic → handled by Module 4 (API Gateway & Middleware)
- User-facing dashboards → handled by Modules 24–26

---

## 2. Cross-Cutting Domain Overview

### 2.1 What is the Cross-Cutting Domain?

In a modular system like PRAJNA, most modules own a specific feature — Research tracks publications, the Score Engine calculates scores, the Notification Engine sends alerts. Each of these is self-contained.

Cross-cutting concerns are different. They are system-wide responsibilities that every module depends on — security, audit, monitoring, and observability. If these were built separately by each team, you'd end up with 30 different approaches, inconsistent coverage, and no unified view of what's happening across the system.

The Cross-Cutting Domain centralizes these responsibilities into two focused modules so that every other module benefits automatically.

---

### 2.2 Why Cross-Cutting Exists

**Problem without it:**
- Each module handles its own logging → no unified view, impossible to trace issues across modules
- Each module enforces its own audit logging → inconsistent, incomplete audit trails
- No single place to monitor system health → failures go undetected until faculty complain
- AI companion responses are unmonitored → prompt regressions go unnoticed

**What cross-cutting solves:**
- One audit trail for the whole system, captured automatically via DynamoDB Streams
- One monitoring layer for all Lambda functions, API calls, and database operations
- One place for the team to see if PRAJNA is healthy or broken
- One system to satisfy compliance requirements for NAAC inspections

---

### 2.3 Key Capabilities

| Capability | Description |
|------------|-------------|
| **Immutable Audit Logging** | Every data change (create, update, delete) is captured automatically and cannot be altered |
| **Role & Access Compliance** | Audit logs record who accessed what, when, and from which campus |
| **Distributed Tracing** | A single faculty action (e.g., adding a publication) can be traced across all Lambdas it touched |
| **Real-Time Alerting** | Errors, latency spikes, and unusual patterns trigger alarms before they become incidents |
| **AI Quality Monitoring** | Bedrock responses are evaluated against quality benchmarks; prompt regressions are flagged |
| **Compliance Reporting** | Audit logs feed directly into NAAC/NBA compliance evidence packages |
| **System Health Dashboards** | One CloudWatch dashboard showing the health of all 30 modules in real time |

---

## 3. Module Structure

### 3.1 Security & Audit Trail (Module 28)

**Assigned to:** Sahithi Ghali
**CDK Stack:** `prajna-security-audit-stack`
**Dependencies:** Module 4 (API Gateway), Module 5 (Database Layer)

---

#### Responsibilities

Module 28 owns two things:

1. **Security enforcement layer** — ensuring all API requests are authenticated, authorized, and rate-limited before they reach business logic
2. **Audit trail** — an immutable, append-only log of every data change across PRAJNA, captured via DynamoDB Streams

---

#### Key Features

**Security:**
- Encryption in transit — TLS 1.3 enforced at API Gateway level
- Encryption at rest — AWS-managed keys on all DynamoDB tables and S3 buckets
- API Gateway request throttling — prevents abuse and protects Lambda concurrency limits
- Cognito MFA enforcement — required for Admin and Director roles
- Lambda IAM roles — every Lambda runs with least-privilege permissions; no Lambda can access resources it doesn't need
- WAF (Web Application Firewall) — protects API Gateway from common web threats (SQLi, XSS, bot traffic)

**Audit Trail:**
- DynamoDB Streams captures every INSERT, MODIFY, and REMOVE event across all faculty data tables
- Stream processor Lambda writes events to a dedicated audit log table (append-only, no deletes)
- Each audit record contains: `timestamp`, `user_id`, `campus`, `role`, `action`, `resource_type`, `resource_id`, `old_value`, `new_value`, `ip_address`
- Audit logs are retained for 7 years (S3 lifecycle policy on archive exports)
- Compliance report generation: query audit logs by faculty, department, date range, or action type

---

#### High-Level Workflow

```
Faculty/HoD Action
       │
       ▼
API Gateway → Cognito Authorizer (validates JWT, checks role)
       │
       ▼
Lambda (Business Logic) → DynamoDB Write
       │
       ▼
DynamoDB Stream → Stream Processor Lambda
       │
       ├──▶ Audit Log Table (immutable record written)
       │
       └──▶ CloudWatch Logs (security events flagged if anomalous)
```

**Anomaly detection:**
- Unusual access patterns (e.g., faculty accessing another campus's data) → CloudWatch alarm → SNS alert to Admin
- Failed authentication attempts above threshold → alarm triggered
- Lambda accessing resources outside its IAM policy → CloudTrail captures and alerts

---

### 3.2 Monitoring & Observability (Module 29)

**Assigned to:** Karthik
**CDK Stack:** `prajna-monitoring-stack`
**Dependencies:** Module 1 (CDK Foundation), Module 2 (CI/CD Pipeline)

---

#### Responsibilities

Module 29 owns the system's eyes. It ensures the development team and architect always know:
- Is PRAJNA up and healthy?
- Which Lambda is failing and why?
- How long are API calls taking?
- Are Bedrock (AI) responses degrading in quality?
- What happened 3 hours ago that caused a spike in errors?

---

#### Key Features

**CloudWatch:**
- Log groups for every Lambda function, named consistently: `/prajna/{module-name}/{function-name}`
- Custom metrics for business events: `publications_submitted`, `approvals_pending`, `score_recalculations`, `todo_updates`
- Alarms on: Lambda error rate > 1%, API Gateway 5xx > 0.5%, DynamoDB throttles, Lambda duration > 80% of timeout
- Dashboards: one per domain (Core Platform, Faculty Data, Business Logic, AI Companion, Cross-Cutting) + one master system health dashboard

**X-Ray Distributed Tracing:**
- Every Lambda has X-Ray active
- Full trace of a faculty action: API Gateway → Lambda → DynamoDB → EventBridge → Downstream Lambda
- Service map shows all Lambda-to-Lambda and Lambda-to-DynamoDB connections in real time
- Identify bottlenecks by looking at segment durations in the trace timeline

**AI Response Quality Monitoring:**
- Every Bedrock response is evaluated against a quality rubric: relevance, tone, accuracy, helpfulness
- Quality scores stored in DynamoDB; CloudWatch metric published per response
- Alarm: average quality score drops below threshold over a rolling 1-hour window
- Prompt regression testing: after any prompt change, a test suite runs via CodeBuild and quality scores are compared to baseline

---

#### High-Level Workflow

```
Lambda Invocation (any module)
       │
       ├──▶ CloudWatch Logs (stdout/stderr captured automatically)
       │
       ├──▶ X-Ray Segment (start → end, all subsegments for DynamoDB/EventBridge calls)
       │
       └──▶ Custom Metric Published (if business event occurred)

CloudWatch Alarms
       │
       ├──▶ SNS → Email to architect / on-call developer
       │
       └──▶ CloudWatch Dashboard updated in real time

AI Response (Bedrock)
       │
       ├──▶ Quality Evaluator Lambda (scores response)
       │
       ├──▶ Score written to DynamoDB
       │
       └──▶ CloudWatch metric published → alarm if degraded
```

---

## 4. Domain Responsibilities

### 4.1 Security Responsibilities

| Responsibility | Owner | How |
|----------------|-------|-----|
| API request authentication | Module 3 + Module 4 | Cognito JWT validation at API Gateway |
| Request authorization (RBAC) | Module 4 | Lambda authorizer reads role from JWT |
| Encryption in transit | Module 28 | TLS 1.3 enforced at API Gateway |
| Encryption at rest | Module 5 + Module 28 | AWS-managed keys on DynamoDB, S3 |
| API rate limiting / throttling | Module 28 | API Gateway usage plans |
| WAF protection | Module 28 | AWS WAF rules on API Gateway |
| MFA enforcement | Module 28 | Cognito MFA for Admin/Director roles |
| IAM least privilege | Module 28 | CDK IAM constructs for each Lambda |

---

### 4.2 Audit Responsibilities

| Responsibility | How |
|----------------|-----|
| Capture all data changes | DynamoDB Streams on all faculty data tables |
| Write immutable audit records | Stream Processor Lambda → Audit Log DynamoDB table (no deletes allowed via IAM) |
| Record actor identity | JWT claims (user_id, role, campus) included in every audit record |
| Long-term retention | S3 export via DynamoDB export-to-S3, lifecycle to Glacier after 1 year, retained for 7 years |
| Compliance query support | Lambda + Aurora for complex audit queries (e.g., "all actions by faculty X between date A and B") |
| Flag anomalous changes | CloudWatch metric filter on audit log → alarm on unusual patterns |

---

### 4.3 Monitoring Responsibilities

| What is Monitored | Metric / Signal | Alert Threshold |
|-------------------|-----------------|-----------------|
| Lambda error rate | CloudWatch `Errors / Invocations` | > 1% over 5 minutes |
| Lambda duration | CloudWatch `Duration` | > 80% of configured timeout |
| API Gateway 5xx errors | CloudWatch `5XXError` | > 0.5% over 5 minutes |
| DynamoDB throttles | CloudWatch `ThrottledRequests` | Any occurrence |
| Cognito auth failures | CloudWatch Logs metric filter | > 10 failures in 1 minute |
| EventBridge failed events | CloudWatch `FailedInvocations` | Any occurrence |
| SQS dead-letter queue depth | CloudWatch `ApproximateNumberOfMessagesVisible` | > 0 |

---

### 4.4 Observability Responsibilities

| Capability | Tool | What It Gives You |
|------------|------|-------------------|
| Distributed tracing | AWS X-Ray | End-to-end trace of any request across all Lambdas |
| Service dependency map | X-Ray Service Map | Visual map of which Lambda calls which service |
| Log correlation | CloudWatch Logs Insights | Query logs across all modules with a single query |
| AI quality scoring | Custom Lambda + CloudWatch | Per-response quality score, trend over time |
| Prompt regression testing | CodeBuild + test suite | Validates AI quality after every prompt change |
| Business event tracking | Custom CloudWatch metrics | Track business KPIs (publications, approvals, score updates) |

---

## 5. Interaction with Other Domains

### 5.1 Authentication & User Management (Module 3)

**What Module 28 gets from Module 3:**
- JWT token structure — audit logs extract `user_id`, `role`, and `campus` from Cognito JWT claims
- MFA configuration — Module 28 defines MFA requirements; Module 3 implements them in Cognito

**What Module 29 monitors from Module 3:**
- Cognito authentication error rates
- Login latency metrics

---

### 5.2 API Gateway & Middleware (Module 4)

**What Module 28 provides to Module 4:**
- WAF rules applied at the API Gateway level
- Throttling configuration (usage plans, rate limits per role)
- IAM policies for Lambda authorizers

**What Module 29 monitors from Module 4:**
- API Gateway request count, error rates, and latency (p50, p90, p99)
- Failed authorization attempts

---

### 5.3 Database Layer (Module 5)

**What Module 28 gets from Module 5:**
- DynamoDB Streams — the core mechanism for capturing all data changes for audit logging
- Table ARNs and stream ARNs for Stream Processor Lambda to subscribe to

**What Module 29 monitors from Module 5:**
- DynamoDB read/write capacity consumption
- DynamoDB throttle events
- Aurora Serverless cold start frequency

---

### 5.4 Event Bus & Integration Layer (Module 19)

**What Module 29 monitors from Module 19:**
- EventBridge rule match counts — how many events are being processed
- Failed event invocations — events that didn't reach their target Lambda
- Dead-letter queue depth for undelivered events

**What Module 28 logs from Module 19:**
- Inter-module events (e.g., "publication approved") are audit-logged as system-level actions

---

### 5.5 Business Domains (Modules 7–18, 20–27)

Every business module (Faculty Data, Business Logic, AI Companion, Dashboards) interacts with the cross-cutting domain in the same way:

| Direction | What Happens |
|-----------|--------------|
| **Modules → Module 28** | All DynamoDB writes are automatically captured by Streams; no extra code needed in business modules |
| **Modules → Module 29** | All Lambda invocations automatically produce CloudWatch logs and X-Ray traces; no extra setup needed |
| **Module 29 → Modules** | Alarms notify the team when a specific module's Lambda is failing or slow |
| **Module 28 → Modules** | Anomalous access to a module's data triggers a security alert |

---

## 6. Dependency Overview

### 6.1 Upstream Dependencies

These are the modules that Module 28 and 29 depend on.

| Module | What Cross-Cutting Depends On |
|--------|-------------------------------|
| **Module 1** — CDK Foundation | Shared CDK constructs, environment variables, tagging standards |
| **Module 2** — CI/CD Pipeline | Monitoring stack deployed via CodePipeline; prompt regression tests run via CodeBuild |
| **Module 3** — Auth & User Management | JWT structure for audit log enrichment; Cognito user pool for auth failure monitoring |
| **Module 4** — API Gateway | API Gateway ARNs for WAF attachment; throttling applied here |
| **Module 5** — Database Layer | DynamoDB Stream ARNs for audit trail capture |

---

### 6.2 Downstream Consumers

These are the modules that depend on what Module 28 and 29 produce.

| Consumer | What They Get |
|----------|---------------|
| **All 30 Modules** | Automatic audit logging via DynamoDB Streams — no effort needed from individual module owners |
| **All 30 Modules** | Automatic monitoring via CloudWatch + X-Ray — no extra setup needed |
| **Module 17** — Report Generator | Audit log data feeds into NAAC compliance evidence reports |
| **Module 16** — Notification Engine | Security anomaly alarms trigger notifications to Admin via SNS |
| **Module 4** — API Gateway | WAF rules and throttling policies applied here by Module 28 |
| **Architect / Team** | CloudWatch dashboards and alarms give real-time system health visibility |

---

## 7. High-Level Workflows

### 7.1 Security & Audit Workflow

This workflow shows what happens from the moment a faculty member performs an action to when it is permanently recorded in the audit trail.

```
Step 1: Faculty performs an action (e.g., submits a publication)
          │
          ▼
Step 2: Request hits API Gateway
        → WAF inspects the request (blocks if malicious)
        → Cognito Authorizer validates JWT
        → Throttle check: is this user within their rate limit?
          │
          ▼
Step 3: Lambda (Research Module) processes the request
        → Validates input
        → Writes publication record to DynamoDB (status: pending)
          │
          ▼
Step 4: DynamoDB Stream fires (Module 28 is subscribed)
        → Stream Processor Lambda reads the change event
        → Constructs audit record:
            {
              timestamp: "2026-06-11T07:30:00Z",
              user_id: "FAC-2024-BLR-042",
              role: "Faculty",
              campus: "Bengaluru",
              action: "CREATE",
              resource_type: "Publication",
              resource_id: "PUB-9182",
              new_value: { title: "...", doi: "...", status: "pending" },
              ip_address: "103.x.x.x"
            }
        → Written to Audit Log Table (no delete permission)
          │
          ▼
Step 5: Audit record is permanent and immutable
        → Queryable for compliance reports
        → Exported to S3 nightly for long-term retention
```

---

### 7.2 Monitoring Workflow

This workflow shows how the team is alerted when something breaks in PRAJNA.

```
Step 1: Any Lambda invocation (any module, any trigger)
          │
          ├──▶ CloudWatch Logs: stdout/stderr auto-captured
          │      → Log group: /prajna/{module}/{function}
          │
          └──▶ X-Ray Trace: segment opened
                 → All DynamoDB calls, EventBridge publishes,
                   external API calls recorded as subsegments
                 → Trace closed on Lambda return

Step 2: CloudWatch evaluates alarms every minute
        → Error rate alarm: checks Errors/Invocations ratio
        → Duration alarm: checks max Duration vs timeout
        → 5xx alarm: checks API Gateway error count

Step 3: Alarm breaches threshold
          │
          ▼
Step 4: SNS notification sent
        → Email to architect + module owner
        → (Future) PagerDuty / Slack integration

Step 5: Team investigates using:
        → CloudWatch Logs Insights: search logs across all modules
        → X-Ray: find the trace for the failing request
           → See exactly which Lambda, which DynamoDB call,
             which EventBridge event caused the issue
        → CloudWatch Dashboard: see if it's widespread or isolated
```

---

## 8. Architecture Principles

### 8.1 Security First

Security is not an afterthought in PRAJNA. It is built into the foundation.

- Every API request is authenticated before reaching any Lambda
- Every Lambda runs with the minimum IAM permissions it needs — nothing more
- Sensitive data (faculty profile, AI conversations) is encrypted at rest and in transit by default
- Faculty can never access another faculty member's or another campus's data — enforced at the JWT claims level, not just the UI level

**How this is enforced:** Module 28 defines IAM policies as shared CDK constructs. Every module that creates a Lambda imports these constructs. No Lambda is deployed without them.

---

### 8.2 Event-Driven Communication

Module 28 does not intercept business logic. It observes changes passively via DynamoDB Streams. This means:

- Business modules don't need to call an audit API
- Business modules don't slow down waiting for audit logging
- Audit capture is automatic — if data changed, it's logged

**Why this matters:** If audit logging was synchronous (business module calls audit Lambda directly), an audit failure could break the business flow. With Streams, the business module writes to DynamoDB and continues. Audit logging happens asynchronously and independently.

---

### 8.3 Centralized Observability

All 30 modules log to CloudWatch using the same naming convention: `/prajna/{module}/{function}`. All 30 modules have X-Ray active. This means:

- One CloudWatch Logs Insights query can search across all modules simultaneously
- One X-Ray service map shows the entire system
- One CloudWatch dashboard gives the architect a complete health view

**No module owner needs to build their own monitoring.** Module 29 provides it for the whole system.

---

### 8.4 Least Privilege Access

Every Lambda in PRAJNA has a purpose-built IAM role. That role allows only what the Lambda needs:

- Research Module Lambda → can write to the `Publications` DynamoDB table, can call CrossRef API, nothing else
- Score Engine Lambda → can read from faculty data tables, can write to the `Scores` table, nothing else
- Audit Stream Processor Lambda → can read from DynamoDB Streams, can write to the `AuditLog` table, cannot delete

This is enforced through CDK IAM constructs defined in Module 28. Each module imports the appropriate policy construct rather than defining its own.

---

### 8.5 Compliance by Design

PRAJNA is designed to support NAAC and NBA accreditation inspections. The audit trail and monitoring systems are built with compliance evidence in mind from day one:

- **Audit trail** provides: who did what, when, and what changed — the core requirement for inspection evidence
- **7-year retention** satisfies UGC and NAAC record-keeping requirements
- **Compliance reports** (Module 17) pull directly from audit log data — no manual compilation
- **Inspection readiness score** (Module 26) is built on live data that the audit trail verifies is authentic

---

## Appendix: Quick Reference

### Module Summary

| Module | Name | Owner | CDK Stack |
|--------|------|-------|-----------|
| 28 | Security & Audit Trail | Sahithi Ghali | `prajna-security-audit-stack` |
| 29 | Monitoring & Observability | Karthik | `prajna-monitoring-stack` |

### Key AWS Services Used

| Service | Purpose |
|---------|---------|
| DynamoDB Streams | Change data capture for audit trail |
| AWS WAF | API protection (SQLi, XSS, bots) |
| AWS X-Ray | Distributed tracing across Lambdas |
| Amazon CloudWatch | Logs, metrics, alarms, dashboards |
| Amazon SNS | Alert notifications to team |
| AWS CloudTrail | Account-level API activity logging |
| Amazon S3 | Long-term audit log archive (7 years) |
| Amazon Cognito | Auth enforcement (MFA for admin roles) |

### Alarm Thresholds (Default)

| Alarm | Threshold | Action |
|-------|-----------|--------|
| Lambda error rate | > 1% over 5 min | SNS → Email |
| Lambda duration | > 80% of timeout | SNS → Email |
| API Gateway 5xx | > 0.5% over 5 min | SNS → Email |
| DynamoDB throttle | Any occurrence | SNS → Email |
| Auth failures | > 10 in 1 min | SNS → Email + security flag |
| AI quality score | < threshold over 1 hr | SNS → Email |
| DLQ depth | > 0 messages | SNS → Email |

---

*PRAJNA — प्रज्ञा | Cross-Cutting Domain — Security, Audit, Monitoring & Observability*
*Super-30 — Building industry-ready engineers through real-world experience*
