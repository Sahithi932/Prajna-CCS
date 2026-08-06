import { NormalizedAuditRecord } from '../utils/audit-record-builder';
import { PrajnaAuditRecord } from './DynamoDBQueryRepository';

export interface IAuditRepository {
  put(record: NormalizedAuditRecord): Promise<void>;
  putBatch(records: NormalizedAuditRecord[]): Promise<void>;
}

export interface IArchiveRepository {
  archive(key: string, payload: string): Promise<void>;
}

export interface QueryFilters {
  actorUserId?: string;
  facultyId?: string;
  eventType?: string;
  from?: string; // ISO 8601
  to?: string;   // ISO 8601
  limit?: number;
  cursor?: string; // opaque, base64-encoded LastEvaluatedKey
}

export interface QueryResult {
  records: PrajnaAuditRecord[];
  cursor?: string;
}

export interface IAuditQueryRepository {
  /**
   * Query-only. There is no Scan method on this interface at all —
   * not "discouraged", structurally absent. Every implementation must
   * resolve to one or more DynamoDB Query calls, scoped by campus (the
   * security boundary), never a table-wide Scan.
   */
  queryByCampus(campus: string, filters: QueryFilters): Promise<QueryResult>;

}
