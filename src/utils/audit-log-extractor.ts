export interface AuditLogEntry {
  timestamp?: string;
  actorId?: string;
  role?: string;
  campus?: string;
  action?: string;
  comments?: string;
  correlationId?: string;
  [key: string]: any;
}

export interface ExtractedAuditInfo {
  auditEntries: AuditLogEntry[];
  promotedFields: {
    campus: string;
    actorId: string;
    role: string;
    facultyId?: string;
    timestamp?: string;      // ADDED — latest auditLog entry's timestamp, if present
    correlationId?: string;  // ADDED — latest auditLog entry's correlationId, if present
  };
}

export function extractAuditLog(
  newImage: Record<string, any>,
  oldImage: Record<string, any>,
  keys: Record<string, any>
): ExtractedAuditInfo {
  const image = Object.keys(newImage).length > 0 ? newImage : oldImage;

  // 1. Look for auditLog array
  let auditEntries: AuditLogEntry[] = [];
  if (Array.isArray(image.auditLog)) {
    auditEntries = image.auditLog;
  }

  // 2. Extract facultyId
  let facultyId: string | undefined = image.facultyId || keys.facultyId;
  if (!facultyId && keys.SK && typeof keys.SK === 'string' && keys.SK.startsWith('FACULTY#')) {
    facultyId = keys.SK.substring(8);
  }
  if (!facultyId && keys.PK && typeof keys.PK === 'string' && keys.PK.startsWith('FACULTY#')) {
    facultyId = keys.PK.substring(8);
  }

  // 3. Extract campus
  let campus: string = image.campus || image.campusId;
  if (!campus && keys.PK && typeof keys.PK === 'string' && keys.PK.startsWith('CAMPUS#')) {
    const campusPart = keys.PK.split('#')[1];
    if (campusPart) {
      campus = campusPart;
    }
  }
  if (!campus && keys.SK && typeof keys.SK === 'string' && keys.SK.startsWith('CAMPUS#')) {
    const campusPart = keys.SK.split('#')[1];
    if (campusPart) {
      campus = campusPart;
    }
  }

  // 4. Extract actorId and role
  let actorId: string = image.actorId || image.updatedBy || image.createdBy || 'SYSTEM';
  let role: string = image.role || 'SYSTEM';

  // 5. If we have auditLog entries, promote from the latest entry —
  //    this is the entry that corresponds to THIS stream event, since the
  //    array grows by exactly one element each time an action is appended.
  let timestamp: string | undefined;
  let correlationId: string | undefined = image.correlationId;

  if (auditEntries.length > 0) {
    const latestEntry = auditEntries[auditEntries.length - 1];
    if (latestEntry.campus) {
      campus = latestEntry.campus;
    }
    if (latestEntry.actorId || latestEntry.userId || latestEntry.approverId) {
      actorId = latestEntry.actorId || latestEntry.userId || latestEntry.approverId;
    }
    if (latestEntry.role) {
      role = latestEntry.role;
    }
    if (latestEntry.facultyId) {
      facultyId = latestEntry.facultyId;
    }
    if (latestEntry.timestamp) {
      timestamp = latestEntry.timestamp;
    }
    if (latestEntry.correlationId) {
      correlationId = latestEntry.correlationId;
    }
  }

  // Normalize final values
  campus = campus || 'UNKNOWN';
  actorId = actorId || 'SYSTEM';
  role = role || 'SYSTEM';

  return {
    auditEntries,
    promotedFields: {
      campus,
      actorId,
      role,
      facultyId,
      timestamp,
      correlationId,
    },
  };
}