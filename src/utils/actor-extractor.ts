export interface Actor {
  userId: string;
  role: string;
  campus: string;
}

/**
 * Extracts actor information from an EventBridge event detail payload.
 * Follows the convention that `actor` is embedded within the `detail` object.
 * Defaults to SYSTEM if absent.
 */
export function extractActorFromEvent(detail: any): Actor {
  if (detail && detail.actor) {
    return {
      userId: detail.actor.userId || 'SYSTEM',
      role: detail.actor.role || 'SYSTEM',
      campus: detail.actor.campus || 'UNKNOWN',
    };
  }
  return {
    userId: 'SYSTEM',
    role: 'SYSTEM',
    campus: 'UNKNOWN',
  };
}
