// P4.2 CONFIRMED (Balaji integration guide §6-§7, commit 38657ea):
// Canonical role strings are: 'ADMIN', 'PROVC', 'IQAC'.
// The authorizer always emits "PROVC" regardless of whether the user's Cognito
// group is named PVC or PROVC — no defensive dual-check needed.
// DIRECTOR and HOD exist in the platform role table but are intentionally
// excluded from M28 compliance-query access per Bhanu's spec (3-role restriction).
export type AllowedRole = 'IQAC' | 'ADMIN' | 'PROVC';
const ALLOWED_ROLES: readonly AllowedRole[] = ['IQAC', 'ADMIN', 'PROVC'];

const ALL_CAMPUSES = ['BENGALURU', 'VIZAG', 'HYDERABAD'] as const;
// NOTE: hardcoded per the known-risk flag documented in documents/foundation-rules.md.
// Swap for a Foundation-provided Campus enum if/when one is confirmed to exist.

// P4.1 CONFIRMED (Balaji integration guide §5, commit 38657ea):
// Claim source: event.requestContext.authorizer (API Gateway REQUEST authorizer).
// These are the EXACT fields injected — no more, no less.
export interface AuthorizerClaims {
  principalId:  string;   // Same as userId (Cognito sub / custom:facultyId)
  userId:       string;   // Unique user identifier
  role:         string;   // One of: ADMIN, PROVC, IQAC, DIRECTOR, HOD, FACULTY
  campusId:     string;   // e.g. "BENGALURU" or "BENGALURU,VIZAG" for IQAC (CSV)
  campus:       string;   // e.g. "Bengaluru Campus" or "Bengaluru Campus,Vizag Campus"
  departmentId: string;   // e.g. "CSE", "ECE"
  department:   string;   // e.g. "Computer Science"
  facultyId:    string;   // Same as userId
}

export class ForbiddenError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'ForbiddenError';
  }
}

/**
 * Derives the list of campuses this caller is allowed to query, based on
 * role alone. Throws ForbiddenError for any role outside the 3 permitted —
 * per Bhanu's design brief §4.3/§5/§8 (3-role restriction), not the broader
 * 6-role table in §3.3, which describes the general audit-data model, not
 * this specific API. See documents/M28_Compliance_Query_API_Consolidated.md §3
 * for the full reasoning behind this decision.
 */
export function deriveAllowedCampuses(claims: AuthorizerClaims): string[] {
  const role = claims.role?.toUpperCase();

  if (!ALLOWED_ROLES.includes(role as AllowedRole)) {
    throw new ForbiddenError(
      `Role ${role || 'UNKNOWN'} is not permitted to query audit records.`
    );
  }

  if (role === 'ADMIN') {
    return [...ALL_CAMPUSES];
  }

  if (role === 'PROVC') {
    if (!claims.campusId) {
      throw new ForbiddenError('PROVC token missing campusId claim.');
    }
    // Normalize: uppercase + split (defensive CSV, same as IQAC branch)
    const normalized = claims.campusId.split(',').map((c) => c.trim().toUpperCase()).filter(Boolean);
    const invalid = normalized.filter((c) => !ALL_CAMPUSES.includes(c as any));
    if (invalid.length) {
      throw new ForbiddenError(`Unknown campus in token: ${invalid.join(', ')}`);
    }
    return normalized;
  }

  // IQAC — campusId may be a single value or CSV.
  if (!claims.campusId) {
    throw new ForbiddenError('IQAC token missing campusId claim.');
  }
  // Uppercase each value and reject any campus outside the allow-list.
  // An unknown campus is a broken token — return 403, not a silent empty result.
  const normalized = claims.campusId.split(',').map((c) => c.trim().toUpperCase()).filter(Boolean);
  const invalid = normalized.filter((c) => !ALL_CAMPUSES.includes(c as any));
  if (invalid.length) {
    throw new ForbiddenError(`Unknown campus in token: ${invalid.join(', ')}`);
  }
  return normalized;
}
