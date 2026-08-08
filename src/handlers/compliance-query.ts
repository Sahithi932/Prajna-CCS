import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { randomUUID } from 'crypto';
import { ComplianceQueryService } from '../services/ComplianceQueryService';
import { DynamoDBQueryRepository } from '../adapters/DynamoDBQueryRepository';
import { AuthorizerClaims, ForbiddenError } from '../utils/rbac-scope';
import { QueryFilters } from '../adapters/ports';

// Lazy-initialized singleton, same pattern as audit-consumer.ts/archive-handler.ts
let _service: ComplianceQueryService | undefined;
function getService(): ComplianceQueryService {
  if (!_service) {
    if (!process.env.AUDIT_TABLE_NAME) {
      throw new Error('AUDIT_TABLE_NAME environment variable is not defined.');
    }
    const repo = new DynamoDBQueryRepository(process.env.AUDIT_TABLE_NAME);
    _service = new ComplianceQueryService(repo);
  }
  return _service;
}

export function resetComplianceQueryService() {
  _service = undefined;
}

// Matches M13's documented error contract exactly (see documents/M28_Compliance_Query_API_Consolidated.md)
function errorResponse(statusCode: number, error: string, message: string, requestId: string): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ statusCode, error, message, requestId }),
  };
}

// ISO-8601 UTC datetime: YYYY-MM-DDTHH:MM:SS[.sss]Z
// Covers the EventBridge event.time format exactly.
const ISO8601_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

type ParseResult =
  | { ok: true; filters: QueryFilters }
  | { ok: false; message: string };

/**
 * Parse and validate query-string parameters.
 * Returns a discriminated union so the handler can return a clean 400
 * without ever touching the service layer on bad input.
 *
 * Validation rules:
 *  - from / to   : must be ISO-8601 UTC strings (YYYY-MM-DDTHH:MM:SSZ)
 *  - from ≤ to   : chronological sanity when both are present
 *  - limit       : must be a positive integer (≥ 1)
 */
function parseFilters(qs: APIGatewayProxyEvent['queryStringParameters']): ParseResult {
  const q = qs ?? {};

  // ── Date validation ─────────────────────────────────────────────────────────
  const from = q.from || undefined;
  const to   = q.to   || undefined;

  if (from && !ISO8601_REGEX.test(from)) {
    return { ok: false, message: `Invalid 'from' date format. Expected ISO-8601 UTC (e.g. 2026-07-01T00:00:00Z), got: "${from}"` };
  }
  if (to && !ISO8601_REGEX.test(to)) {
    return { ok: false, message: `Invalid 'to' date format. Expected ISO-8601 UTC (e.g. 2026-07-31T23:59:59Z), got: "${to}"` };
  }
  if (from && to && from > to) {
    return { ok: false, message: `'from' must be before or equal to 'to'. Got from=${from}, to=${to}` };
  }

  // ── Limit validation ────────────────────────────────────────────────────────
  // MAX_LIMIT is the single cap enforced at the handler layer (Bhanu §6.2).
  // The service and repo both respect this — no silent clamping anywhere.
  const MAX_LIMIT = 50;
  let limit: number | undefined;
  if (q.limit !== undefined && q.limit !== '') {
    // Strict integer check: reject '10abc', '1.5', '-1' with a 400.
    // parseInt('10abc') === 10 — that silent parse is the bug being fixed.
    if (!/^\d+$/.test(q.limit)) {
      return { ok: false, message: `Invalid 'limit'. Must be a positive integer (≥ 1, ≤ ${MAX_LIMIT}), got: "${q.limit}"` };
    }
    const parsed = parseInt(q.limit, 10);
    if (parsed < 1) {
      return { ok: false, message: `Invalid 'limit'. Must be ≥ 1, got: ${parsed}` };
    }
    if (parsed > MAX_LIMIT) {
      return { ok: false, message: `'limit' exceeds maximum allowed value of ${MAX_LIMIT}. Got: ${parsed}` };
    }
    limit = parsed;
  }


  return {
    ok: true,
    filters: {
      actorUserId: q.actorUserId || undefined,
      facultyId:   q.facultyId   || undefined,
      eventType:   q.eventType   || undefined,
      from,
      to,
      limit,
      cursor: q.cursor || undefined,
    },
  };
}

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const requestId = event.requestContext?.requestId ?? randomUUID();

  if (!process.env.AUDIT_TABLE_NAME) {
    return errorResponse(500, 'INTERNAL_ERROR', 'Service misconfigured.', requestId);
  }

  // Defensive check, not the primary auth mechanism — under normal operation,
  // M4's API Gateway invokes M3's Lambda authorizer before this handler ever
  // runs, and rejects invalid/missing/expired JWTs with a 401 at the gateway
  // level (this Lambda is never invoked in that case). This check guards
  // two separate failure modes that would otherwise reach this code:
  //   1. A misconfigured route where the authorizer was never attached.
  //   2. A cryptographically VALID JWT that's still missing required custom
  //      claims (role/campusId) — a real, previously-flagged platform risk,
  //      not hypothetical: M13's own integration contract calls out exactly
  //      this scenario as its highest-priority external dependency.
  // Identity is read only from this authorizer context — never from the
  // request body or query string (B-041).
  const authorizer = event.requestContext?.authorizer as unknown as AuthorizerClaims | undefined;

  if (!authorizer || !authorizer.userId || !authorizer.role) {
    return errorResponse(401, 'UNAUTHORIZED', 'Missing or invalid authorizer context.', requestId);
  }

  // ── Input validation (shift-left: reject bad input before hitting DynamoDB) ─
  const parsed = parseFilters(event.queryStringParameters);
  if (!parsed.ok) {
    return errorResponse(400, 'BAD_REQUEST', parsed.message, requestId);
  }

  try {
    const result = await getService().query(authorizer, parsed.filters);

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(result),
    };
  } catch (err) {
    if (err instanceof ForbiddenError) {
      // Structured WARN on every blocked unauthorized attempt — feeds M29,
      // per C10 and the design brief's explicit requirement. No PII beyond
      // userId/role/campus.
      console.warn(JSON.stringify({
        level: 'WARN',
        message: 'Blocked unauthorized compliance-query attempt',
        userId: authorizer.userId,
        role: authorizer.role,
        campus: authorizer.campusId,
        reason: err.reason,
        requestId,
      }));
      return errorResponse(403, 'FORBIDDEN', err.reason, requestId);
    }

    console.error(JSON.stringify({
      level: 'ERROR',
      message: 'Compliance query failed',
      error: String(err),
      requestId,
    }));
    return errorResponse(500, 'INTERNAL_ERROR', 'DynamoDB query failed.', requestId);
  }
};

