import { IAuditRepository, IArchiveRepository } from '../adapters/ports';
import { NormalizedAuditRecord } from '../utils/audit-record-builder';

export class AuditService {
  constructor(
    private readonly auditRepo?: IAuditRepository,
    private readonly archiveRepo?: IArchiveRepository
  ) {}

  /**
   * Persists normalized audit records to the operational data store.
   */
  async writeOperationalAudit(records: NormalizedAuditRecord[]): Promise<void> {
    if (!this.auditRepo) {
      throw new Error('AuditRepository is not configured.');
    }
    await this.auditRepo.putBatch(records);
  }

  /**
   * Archives a raw event payload for long-term compliance storage.
   */
  async archiveEvent(key: string, payload: string): Promise<void> {
    if (!this.archiveRepo) {
      throw new Error('ArchiveRepository is not configured.');
    }
    await this.archiveRepo.archive(key, payload);
  }
}
