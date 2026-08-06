import { AuditService } from '../src/services/AuditService';

describe('AuditService', () => {
  it('throws if AuditRepository is not configured', async () => {
    const service = new AuditService();
    await expect(service.writeOperationalAudit([])).rejects.toThrow('AuditRepository is not configured.');
  });

  it('delegates to AuditRepository when configured', async () => {
    const mockAuditRepo = { putBatch: jest.fn().mockResolvedValue(undefined) } as any;
    const service = new AuditService(mockAuditRepo);
    await service.writeOperationalAudit([]);
    expect(mockAuditRepo.putBatch).toHaveBeenCalledWith([]);
  });

  it('throws if ArchiveRepository is not configured', async () => {
    const service = new AuditService();
    await expect(service.archiveEvent('key', 'payload')).rejects.toThrow('ArchiveRepository is not configured.');
  });
});
