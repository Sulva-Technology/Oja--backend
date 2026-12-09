export type BookingStatus = 'pending' | 'accepted' | 'delivered' | 'completed' | 'cancelled' | 'disputed';
export type BookingActor = 'buyer' | 'worker' | 'admin' | 'system';

export const BOOKING_STATUSES: BookingStatus[] = ['pending', 'accepted', 'delivered', 'completed', 'cancelled', 'disputed'];

/**
 * The only legal status moves and who may make them. Everything money-related
 * (completed, refund-on-cancel, dispute resolution) additionally goes through
 * PaymentsService, which re-checks escrow state atomically.
 *
 *   pending ──worker──▶ accepted ──worker──▶ delivered ──buyer/system──▶ completed
 *      │                   │  │                  │
 *      └─buyer/worker─▶ cancelled ◀─worker*      └─buyer/worker─▶ disputed ──admin──▶ completed | cancelled
 *                          └──buyer/worker────────────────────────▶ disputed
 *   (* a worker cancelling after payment triggers a full refund; a buyer must open a dispute instead)
 */
const TRANSITIONS: Record<BookingStatus, Partial<Record<BookingStatus, BookingActor[]>>> = {
  pending: { accepted: ['worker'], cancelled: ['buyer', 'worker'] },
  accepted: { delivered: ['worker'], cancelled: ['buyer', 'worker'], disputed: ['buyer', 'worker'] },
  delivered: { completed: ['buyer', 'system'], disputed: ['buyer', 'worker'] },
  disputed: { completed: ['admin'], cancelled: ['admin'] },
  completed: {},
  cancelled: {},
};

export function canTransition(from: string, to: BookingStatus, actor: BookingActor): boolean {
  return !!TRANSITIONS[from as BookingStatus]?.[to]?.includes(actor);
}

export const isTerminal = (status: string) => status === 'completed' || status === 'cancelled';
