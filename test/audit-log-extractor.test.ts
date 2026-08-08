import { extractAuditLog } from '../src/utils/audit-log-extractor';

describe('extractAuditLog', () => {

  // ── Basic extraction ──────────────────────────────────────────────────────

  it('extracts campus from image.campus', () => {
    const result = extractAuditLog({ campus: 'BENGALURU' }, {}, {});
    expect(result.promotedFields.campus).toBe('BENGALURU');
  });

  it('extracts campus from image.campusId when campus absent', () => {
    const result = extractAuditLog({ campusId: 'VIZAG' }, {}, {});
    expect(result.promotedFields.campus).toBe('VIZAG');
  });

  it('extracts campus from PK key when CAMPUS# prefix', () => {
    const result = extractAuditLog({}, {}, { PK: 'CAMPUS#HYDERABAD' });
    expect(result.promotedFields.campus).toBe('HYDERABAD');
  });

  it('extracts campus from SK key when CAMPUS# prefix', () => {
    const result = extractAuditLog({}, {}, { SK: 'CAMPUS#BENGALURU' });
    expect(result.promotedFields.campus).toBe('BENGALURU');
  });

  it('defaults campus to UNKNOWN when not found anywhere', () => {
    const result = extractAuditLog({}, {}, {});
    expect(result.promotedFields.campus).toBe('UNKNOWN');
  });

  it('extracts actorId from image.actorId', () => {
    const result = extractAuditLog({ actorId: 'user-1' }, {}, {});
    expect(result.promotedFields.actorId).toBe('user-1');
  });

  it('extracts actorId from image.updatedBy when actorId absent', () => {
    const result = extractAuditLog({ updatedBy: 'user-2' }, {}, {});
    expect(result.promotedFields.actorId).toBe('user-2');
  });

  it('extracts actorId from image.createdBy as last resort', () => {
    const result = extractAuditLog({ createdBy: 'user-3' }, {}, {});
    expect(result.promotedFields.actorId).toBe('user-3');
  });

  it('defaults actorId to SYSTEM when not found', () => {
    const result = extractAuditLog({}, {}, {});
    expect(result.promotedFields.actorId).toBe('SYSTEM');
  });

  it('extracts role from image.role', () => {
    const result = extractAuditLog({ role: 'ADMIN' }, {}, {});
    expect(result.promotedFields.role).toBe('ADMIN');
  });

  it('defaults role to SYSTEM when not found', () => {
    const result = extractAuditLog({}, {}, {});
    expect(result.promotedFields.role).toBe('SYSTEM');
  });

  // ── facultyId extraction ──────────────────────────────────────────────────

  it('extracts facultyId from image.facultyId', () => {
    const result = extractAuditLog({ facultyId: 'fac-001' }, {}, {});
    expect(result.promotedFields.facultyId).toBe('fac-001');
  });

  it('extracts facultyId from keys.facultyId', () => {
    const result = extractAuditLog({}, {}, { facultyId: 'fac-002' });
    expect(result.promotedFields.facultyId).toBe('fac-002');
  });

  it('extracts facultyId from keys.SK with FACULTY# prefix', () => {
    const result = extractAuditLog({}, {}, { SK: 'FACULTY#fac-003' });
    expect(result.promotedFields.facultyId).toBe('fac-003');
  });

  it('extracts facultyId from keys.PK with FACULTY# prefix', () => {
    const result = extractAuditLog({}, {}, { PK: 'FACULTY#fac-004' });
    expect(result.promotedFields.facultyId).toBe('fac-004');
  });

  // ── auditLog array handling ───────────────────────────────────────────────

  it('returns empty auditEntries when no auditLog in image', () => {
    const result = extractAuditLog({ someField: 'x' }, {}, {});
    expect(result.auditEntries).toEqual([]);
  });

  it('returns auditEntries from image.auditLog array', () => {
    const log = [{ actorId: 'u1', campus: 'BENGALURU', role: 'HOD', timestamp: '2026-07-01T10:00:00Z' }];
    const result = extractAuditLog({ auditLog: log }, {}, {});
    expect(result.auditEntries).toHaveLength(1);
  });

  it('promotes campus from latest auditLog entry', () => {
    const log = [
      { campus: 'VIZAG' },
      { campus: 'BENGALURU' },
    ];
    const result = extractAuditLog({ campus: 'OLD', auditLog: log }, {}, {});
    expect(result.promotedFields.campus).toBe('BENGALURU');
  });

  it('promotes actorId from latest auditLog entry (actorId field)', () => {
    const log = [{ actorId: 'latest-user' }];
    const result = extractAuditLog({ actorId: 'old-user', auditLog: log }, {}, {});
    expect(result.promotedFields.actorId).toBe('latest-user');
  });

  it('promotes actorId from latest auditLog entry (userId field)', () => {
    const log = [{ userId: 'user-from-log' }];
    const result = extractAuditLog({ auditLog: log }, {}, {});
    expect(result.promotedFields.actorId).toBe('user-from-log');
  });

  it('promotes actorId from latest auditLog entry (approverId field)', () => {
    const log = [{ approverId: 'approver-1' }];
    const result = extractAuditLog({ auditLog: log }, {}, {});
    expect(result.promotedFields.actorId).toBe('approver-1');
  });

  it('promotes role from latest auditLog entry', () => {
    const log = [{ role: 'IQAC' }];
    const result = extractAuditLog({ role: 'HOD', auditLog: log }, {}, {});
    expect(result.promotedFields.role).toBe('IQAC');
  });

  it('promotes facultyId from latest auditLog entry', () => {
    const log = [{ facultyId: 'fac-log-001' }];
    const result = extractAuditLog({ auditLog: log }, {}, {});
    expect(result.promotedFields.facultyId).toBe('fac-log-001');
  });

  it('promotes timestamp from latest auditLog entry', () => {
    const log = [{ timestamp: '2026-07-15T12:00:00Z' }];
    const result = extractAuditLog({ auditLog: log }, {}, {});
    expect(result.promotedFields.timestamp).toBe('2026-07-15T12:00:00Z');
  });

  it('promotes correlationId from latest auditLog entry', () => {
    const log = [{ correlationId: 'corr-log-001' }];
    const result = extractAuditLog({ correlationId: 'old-corr', auditLog: log }, {}, {});
    expect(result.promotedFields.correlationId).toBe('corr-log-001');
  });

  // ── oldImage fallback ─────────────────────────────────────────────────────

  it('falls back to oldImage when newImage is empty', () => {
    const result = extractAuditLog({}, { campus: 'VIZAG', actorId: 'u-old' }, {});
    expect(result.promotedFields.campus).toBe('VIZAG');
    expect(result.promotedFields.actorId).toBe('u-old');
  });
});
