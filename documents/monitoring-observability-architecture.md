# PRAJNA — Monitoring & Observability Architecture
**Module:** 29 (Monitoring & Observability)  
**Version:** 1.0  
**Status:** Architecture Blueprint  

---

## 1. System Integration Map
This diagram shows how Module 29 integrates with the rest of the PRAJNA platform to provide centralized observability, alerting, and AI quality evaluation.

```mermaid
graph TD
    classDef monitor fill:#e8f5e9,stroke:#4caf50,stroke-width:2px;
    classDef app fill:#e1f5fe,stroke:#0288d1,stroke-width:1px;
    classDef ext fill:#fff3e0,stroke:#ff9800,stroke-width:1px;
    classDef ai fill:#f3e5f5,stroke:#9c27b0,stroke-width:1px;

    User([GITAM Faculty/Admin]) -->|API Request| APIGW[API Gateway]:::app
    APIGW -->|Execute| Lambda[Business Lambdas M7-12]:::app
    
    %% Monitoring Data Collection
    APIGW -.->|Access Logs| CWLogs[CloudWatch Logs]:::monitor
    APIGW -.->|Metrics| CWMetrics[CloudWatch Metrics]:::monitor
    APIGW -.->|Traces| XRay[AWS X-Ray]:::monitor
    
    Lambda -.->|App Logs| CWLogs
    Lambda -.->|Custom Metrics| CWMetrics
    Lambda -.->|Traces| XRay
    
    %% Event & AI Flow
    Lambda -->|AI Prompt| Bedrock[Amazon Bedrock]:::ai
    Bedrock -.->|Eval Event| EB[EventBridge Bus]:::app
    EB -.->|Route to Eval| AILambda[AI Eval Lambda M29]:::monitor
    AILambda -->|Write Score| AIDDB[(AI Eval Table)]:::monitor
    AILambda -.->|Publish Custom Metric| CWMetrics
    
    %% Dashboards and Alarms
    CWMetrics -->|Visualize| CWDashboards[CloudWatch Dashboards]:::monitor
    CWMetrics -->|Evaluate Thresholds| CWAlarms[CloudWatch Alarms]:::monitor
    
    %% Alerting
    CWAlarms -->|Trigger| SNS[SNS Alerts Topic]:::monitor
    SNS -->|Email/SMS| OpsTeam([Operations / Admin Team])
```

---

## 2. Core Execution Flows

### 2.1 Standard Monitoring & Alerting Flow
This sequence illustrates how typical application requests are monitored, and how anomalies trigger automated alerts.

```mermaid
sequenceDiagram
    autonumber
    actor User as GITAM User
    participant APIGW as API Gateway
    participant Lambda as Business Lambda
    participant CW as CloudWatch (Logs/Metrics)
    participant XRay as AWS X-Ray
    participant Alarm as CW Alarms (M29)
    participant SNS as SNS Alerts (M29)

    User->>APIGW: HTTP Request
    APIGW->>Lambda: Forward (with Trace ID)
    
    par Telemetry Collection
        APIGW->>CW: Publish Access Logs & Metrics
        APIGW->>XRay: Start Trace Segment
        Lambda->>CW: Publish App Logs & Custom Metrics
        Lambda->>XRay: Add Trace Subsegments
    end
    
    Lambda-->>APIGW: HTTP Response
    APIGW-->>User: HTTP Response
    
    Note over CW, Alarm: Asynchronous Evaluation
    CW->>Alarm: Evaluate Metric Data against Thresholds
    
    alt Threshold Exceeded (e.g., Error Rate > 5%)
        Alarm->>SNS: Trigger Alarm Notification
        SNS-->>OpsTeam: Send Email/SMS Alert
    end
```

### 2.2 AI Evaluation Flow
This sequence details how AI responses from Amazon Bedrock are asynchronously evaluated for quality and hallucinations without adding latency to the user's request.

```mermaid
sequenceDiagram
    autonumber
    participant Faculty as Faculty Module
    participant Bedrock as Amazon Bedrock
    participant EB as EventBridge
    participant EvalLambda as AI Eval Lambda (M29)
    participant DDB as AI Eval Table (M29)
    participant CW as CloudWatch Metrics

    Faculty->>Bedrock: Submit Prompt
    Bedrock-->>Faculty: Generate Response
    
    Note over Faculty, EB: Module publishes evaluation event
    Faculty->>EB: Publish AI Interaction Event
    EB->>EvalLambda: Route Event to Evaluator
    
    EvalLambda->>EvalLambda: 1. Calculate Quality Score (0-5)
    EvalLambda->>EvalLambda: 2. Detect Hallucinations
    EvalLambda->>EvalLambda: 3. Measure Latency
    
    EvalLambda->>DDB: PutItem (Evaluation Record)
    EvalLambda->>CW: Publish Metric (AIQualityScore)
    
    alt Score < Threshold OR Hallucination = true
        CW->>Alarm: Trigger AI Quality Alarm
    end
```

---

## 3. Integration Boundaries & Contracts

### 3.1 Input Requirements (From other Modules)
For Module 29 to effectively monitor the system, other modules MUST adhere to these practices:
*   **Structured Logging:** All Lambdas must log in JSON format, including `requestId`, `traceId`, and `serviceName`.
*   **X-Ray Tracing:** API Gateway and all Lambdas must have Active Tracing enabled.
*   **Event Publishing (AI):** Modules interacting with Bedrock must publish an event to EventBridge containing prompt details, response details, and latency for the AI Evaluation Lambda to process.

### 3.2 Output Contracts
Module 29 provides the following resources for consumption by other modules or administrators:
*   **Alerts Topic:** `prajna-monitoring-alerts` (SNS Topic ARN exported to SSM). Other modules can publish critical, module-specific alerts here if needed.
*   **Dashboards:** Three predefined CloudWatch Dashboards (Infrastructure, Application, AI Quality) available in the AWS Console.
*   **Monitoring API:** REST API endpoints (`/monitoring/*`) for fetching health status, logs, traces, and metrics programmatically (e.g., for a custom admin frontend).

### 3.3 DynamoDB Data Model (AI Evaluation)
**Table:** `prajna-ai-evaluation`
*   **PK:** `evaluationId` (String)
*   **SK:** `timestamp` (String)
*   **GSIs:** `UserEvaluationIndex`, `PromptEvaluationIndex`, `QualityScoreIndex`, `CampusEvaluationIndex`
*   **Key Attributes:** `requestId`, `traceId`, `campus`, `qualityScore`, `hallucinationDetected`, `responseTime`.
