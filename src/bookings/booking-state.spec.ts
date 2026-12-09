import { BOOKING_STATUSES, BookingActor, BookingStatus, canTransition, isTerminal } from './booking-state';

const ACTORS: BookingActor[] = ['buyer', 'worker', 'admin', 'system'];

describe('booking state machine', () => {
  const allowed = (from: BookingStatus, to: BookingStatus) => ACTORS.filter((a) => canTransition(from, to, a)).sort();

  it('defines exactly the intended transitions', () => {
    expect(allowed('pending', 'accepted')).toEqual(['worker']);
    expect(allowed('pending', 'cancelled')).toEqual(['buyer', 'worker']);
    expect(allowed('accepted', 'delivered')).toEqual(['worker']);
    expect(allowed('accepted', 'cancelled')).toEqual(['buyer', 'worker']);
    expect(allowed('accepted', 'disputed')).toEqual(['buyer', 'worker']);
    expect(allowed('delivered', 'completed')).toEqual(['buyer', 'system']);
    expect(allowed('delivered', 'disputed')).toEqual(['buyer', 'worker']);
    expect(allowed('disputed', 'completed')).toEqual(['admin']);
    expect(allowed('disputed', 'cancelled')).toEqual(['admin']);
  });

  it('never lets a worker mark their own job completed or release money', () => {
    for (const from of BOOKING_STATUSES) expect(canTransition(from, 'completed', 'worker')).toBe(false);
  });

  it('never lets a buyer skip acceptance or delivery', () => {
    expect(canTransition('pending', 'completed', 'buyer')).toBe(false);
    expect(canTransition('accepted', 'completed', 'buyer')).toBe(false);
    expect(canTransition('pending', 'accepted', 'buyer')).toBe(false);
    expect(canTransition('accepted', 'delivered', 'buyer')).toBe(false);
  });

  it('treats completed and cancelled as terminal for everyone', () => {
    for (const from of ['completed', 'cancelled'] as const) {
      expect(isTerminal(from)).toBe(true);
      for (const to of BOOKING_STATUSES) for (const a of ACTORS) expect(canTransition(from, to, a)).toBe(false);
    }
  });

  it('a disputed booking can only be moved by an admin', () => {
    for (const to of BOOKING_STATUSES) for (const a of ['buyer', 'worker', 'system'] as const) expect(canTransition('disputed', to, a)).toBe(false);
  });

  it('rejects unknown states and self-transitions', () => {
    expect(canTransition('bogus', 'accepted', 'worker')).toBe(false);
    for (const s of BOOKING_STATUSES) for (const a of ACTORS) expect(canTransition(s, s, a)).toBe(false);
  });
});
