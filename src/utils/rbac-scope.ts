export type AllowedRole = 'IQAC' | 'ADMIN' | 'PROVC';
const ALLOWED_ROLES: readonly AllowedRole[] = ['IQAC', 'ADMIN', 'PROVC'];

const ALL_CAMPUSES = ['BENGALURU', 'VIZAG', 'HYDERABAD'] as const;
// NOTE: hardcoded per the tracking doc's known-risk flag (M28_Master_Tracking_Doc.md,
// gap "hardcoded campus list"). Swap for a Foundation-provided Campus enum if/when one
// is confirmed to exist — see the same tracking doc for the open question.

export interface AuthorizerClaims {
  userId: string;
  role: string;
  campusId: string; // may be CSV for IQAC, e.g. "BENGALURU,VIZAG"
  campus: string;
  departmentId: string;
  department: string;
  facultyId: string;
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
 * this specific API. See M28_Compliance_API_FINAL_SUMMARY.md §3, Blocker 2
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
    return [claims.campusId];
  }

  // IQAC — campusId may be a single value or CSV. Split defensively even
  // for the single-value case; splitting "VIZAG" on "," just returns ["VIZAG"].
  if (!claims.campusId) {
    throw new ForbiddenError('IQAC token missing campusId claim.');
  }
  return claims.campusId.split(',').map((c) => c.trim()).filter(Boolean);
}
