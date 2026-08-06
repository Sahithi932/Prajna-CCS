# Module 28: Security & Audit Trail — API Contracts (for M4 / Neha)

**Date:** 2026-07-29  
**Author:** Sahithi (M28)  
**Recipient:** Neha (M4 — API Gateway & Routing)  
**Status:** Ready for review — confirm open items in §4 before freezing.

---

## 1. Endpoint Definition

| Field | Value |
|---|---|
| **Method** | `GET` |
| **Path** | `/compliance/audit` |
| **Auth** | M3 JWT authorizer — claims pass-through only. Role check happens **inside the Lambda**, not at the gateway level. |
| **Allowed Roles** | `IQAC`, `ADMIN`, `PROVC` — all other roles (e.g., `FACULTY`, `HOD`, `DIRECTOR`) receive `403`. |

### Query Parameters (all optional)

| Parameter | Type | Description |
|---|---|---|
| `actorUserId` | string | Filter by actor user ID |
| `facultyId` | string | Filter by faculty ID |
| `eventType` | string | Filter by event type (e.g., `ApprovalFinalized`) |
| `from` | ISO 8601 string | Start of time range |
| `to` | ISO 8601 string | End of time range |
| `limit` | number | Max records per page |
| `cursor` | string | Opaque, base64-encoded pagination token from a prior response |

> **Security note:** Campus scope is **never** a query parameter — it comes exclusively from the JWT claims (`campusId`). This is intentional IDOR prevention. Do not add a `campus` query param at the gateway level.

---

## 2. Response Shapes

### Success (`200`)
```json
{
  "records": [
    {
      "eventId": "abc-123",
      "eventType": "ApprovalFinalized",
      "eventSource": "prajna.approval",
      "actor": { "userId": "HOD-001", "role": "HOD", "campus": "VIZAG" },
      "facultyId": "FAC-102",
      "receivedAt": "2026-06-12T07:30:02.450Z"
    }
  ],
  "cursor": "<opaque-base64-token>",
  "count": 42
}
```

> `facultyId` is omitted when not present on the source event. `actor` is always present (may be `SYSTEM` or `UNKNOWN` for automated events — that is real information, not a bug).

### Error Responses

| Status | Body |
|---|---|
| `401` | `{ "statusCode": 401, "error": "UNAUTHORIZED", "message": "Missing or invalid authorizer context.", "requestId": "..." }` |
| `403` | `{ "statusCode": 403, "error": "FORBIDDEN", "message": "Role FACULTY is not permitted to query audit records.", "requestId": "..." }` |
| `500` | `{ "statusCode": 500, "error": "INTERNAL_ERROR", "message": "...", "requestId": "..." }` |

Error shape follows M13's convention.

---

## 3. Notes for M4 (Routing Integration)

### How to bind the route

M28 does **not** create its own `apigateway.Resource` / `Method`. Instead:

1. M28 publishes the Lambda's **ARN** to SSM at:
   ```
   /prajna/{stage}/security/compliance-query-fn-arn
   ```
   Path pattern: `/prajna/${stage}/${moduleId}/${routeId}-fn-arn` — `moduleId = security`, `routeId = compliance-query`.

2. M4's `resolve-routes.ts` reads that SSM path, gets the ARN, and imports the Lambda:
   ```typescript
   lambda.Function.fromFunctionArn(this, 'ComplianceQueryFn', arn)
   ```

3. M4 binds `GET /compliance/audit` to that Lambda integration on the next `cdk deploy`.

### Authorizer claims shape expected by M28

M28's Lambda reads the following from `event.requestContext.authorizer`:

```typescript
{
  userId: string;
  role: string;       // drives RBAC — IQAC / ADMIN / PROVC / anything-else
  campusId: string;   // may be CSV for IQAC, e.g. "BENGALURU,VIZAG"
  campus: string;
  departmentId: string;
  department: string;
  facultyId: string;
}
```

Only `userId`, `role`, and `campusId` are actively used by M28. The rest are accepted but unused in v1.

---

## 4. Open Items (confirm before go-live)

| # | Item | Owner | Status |
|---|---|---|---|
| 1 | **Route path** — `/compliance/audit` is assumed. Confirm M4's naming convention before freezing. Trivial to change on M28's side if it differs. | Neha (M4) | 🔴 Open |
| 2 | **M3 authorizer claims shape** — confirm `campusId` is present and CSV-formatted for IQAC users, as documented above. | M3 / Neha | 🔴 Open |
| 3 | **Throttling / WAF** — M28 has no opinion on throttle limits; apply at the gateway level per M4's standard policy. | Neha (M4) | 🟡 M4's call |

---

*Questions? Ping Sahithi on Slack. This doc supersedes any earlier M28 API notes shared before 2026-07-29.*
