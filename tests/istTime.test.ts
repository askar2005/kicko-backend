import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySlotTimeStatus,
  getIstDateString,
  parseBookingDate,
  parseSlotWindowUtcMs,
  SlotValidationError,
} from '../src/utils/istTime';
import { ensureSlotsAreBookable, getTurfSlotSnapshot } from '../src/controllers/bookingController';

const makeIstDate = (isoIst: string): Date => new Date(`${isoIst}+05:30`);

const createMockPrisma = (overrides?: {
  activeSlots?: string[];
  blockedSlots?: Array<{ slot: string; date: string }>;
  ownerBookedSlots?: Array<{ slot: string; date: string; releaseAt: string }>;
  confirmedBookings?: Array<{ startTime: string; endTime: string }>;
}) => {
  const turf = {
    id: 'ant-turf-id',
    activeSlots: JSON.stringify(
      overrides?.activeSlots || [
        '09:00 - 10:00',
        '10:00 - 11:00',
        '11:00 - 12:00',
        '12:00 - 13:00',
        '13:00 - 14:00',
        '23:00 - 00:00',
      ]
    ),
    blockedSlots: JSON.stringify(overrides?.blockedSlots || []),
    ownerBookedSlots: JSON.stringify(overrides?.ownerBookedSlots || []),
  };

  return {
    turf: {
      findUnique: async () => turf,
      update: async () => turf,
    },
    booking: {
      findMany: async () => overrides?.confirmedBookings || [],
    },
  } as any;
};

test('1-2. IST date calculation & yesterday/today/tomorrow validation', () => {
  // 2026-12-30 11:30:00 IST (UTC is 06:00:00)
  const now = makeIstDate('2026-12-30T11:30:00');
  assert.equal(getIstDateString(now), '2026-12-30');

  const yesterday = classifySlotTimeStatus('2026-12-29', '18:00 - 19:00', now);
  assert.equal(yesterday.eligible, false);
  if (!yesterday.eligible) assert.equal(yesterday.code, 'PAST_DATE_NOT_ALLOWED');

  const tomorrow = classifySlotTimeStatus('2026-12-31', '09:00 - 10:00', now);
  assert.equal(tomorrow.eligible, true);
});

test('3-7. Completed, running, exact start boundary, and future slots on today', () => {
  const now = makeIstDate('2026-12-30T11:30:00');

  // 09:00 - 10:00 -> expired
  const completed = classifySlotTimeStatus('2026-12-30', '09:00 - 10:00', now);
  assert.equal(completed.eligible, false);
  if (!completed.eligible) assert.equal(completed.code, 'SLOT_EXPIRED');

  // 11:00 - 12:00 -> already started
  const running = classifySlotTimeStatus('2026-12-30', '11:00 - 12:00', now);
  assert.equal(running.eligible, false);
  if (!running.eligible) assert.equal(running.code, 'SLOT_ALREADY_STARTED');

  // Exact boundary: 11:30:00 IST -> slot 11:30 - 12:30 cannot be booked
  const exactBoundary = classifySlotTimeStatus('2026-12-30', '11:30 - 12:30', now);
  assert.equal(exactBoundary.eligible, false);
  if (!exactBoundary.eligible) assert.equal(exactBoundary.code, 'SLOT_ALREADY_STARTED');

  // Future slot: 12:00 - 13:00 -> eligible
  const future = classifySlotTimeStatus('2026-12-30', '12:00 - 13:00', now);
  assert.equal(future.eligible, true);
});

test('8 & 10-12. ensureSlotsAreBookable rejects past, started, booked, and mixed multi-slot requests', async () => {
  const now = makeIstDate('2026-12-30T11:30:00');
  const mockDb = createMockPrisma({
    confirmedBookings: [{ startTime: '13:00', endTime: '14:00' }],
  });

  // Past date rejected
  await assert.rejects(
    () => ensureSlotsAreBookable(mockDb, 'ant-turf-id', ['12:00 - 13:00'], '2026-12-29', now),
    (err: any) => err instanceof SlotValidationError && err.code === 'PAST_DATE_NOT_ALLOWED'
  );

  // Mixed multi-slot (one valid, one already started) rejected atomically
  await assert.rejects(
    () =>
      ensureSlotsAreBookable(
        mockDb,
        'ant-turf-id',
        ['11:00 - 12:00', '12:00 - 13:00'],
        '2026-12-30',
        now
      ),
    (err: any) => err instanceof SlotValidationError && err.code === 'SLOT_ALREADY_STARTED'
  );

  // Already booked future slot rejected
  await assert.rejects(
    () => ensureSlotsAreBookable(mockDb, 'ant-turf-id', ['13:00 - 14:00'], '2026-12-30', now),
    (err: any) => err instanceof SlotValidationError && err.code === 'SLOT_UNAVAILABLE'
  );

  // Valid future slot succeeds
  const snapshot = await ensureSlotsAreBookable(
    mockDb,
    'ant-turf-id',
    ['12:00 - 13:00'],
    '2026-12-30',
    now
  );
  assert.equal(snapshot.istDate, '2026-12-30');
});

test('15-17. Midnight rollover and overnight slots in IST regardless of UTC clock', () => {
  // 2026-12-30 18:45:00 UTC == 2026-12-31 00:15:00 IST (already Dec 31 in India!)
  const afterIstMidnight = new Date('2026-12-30T18:45:00.000Z');
  assert.equal(getIstDateString(afterIstMidnight), '2026-12-31');

  // Dec 30 is now yesterday in IST
  const dec30 = classifySlotTimeStatus('2026-12-30', '23:00 - 00:00', afterIstMidnight);
  assert.equal(dec30.eligible, false);
  if (!dec30.eligible) assert.equal(dec30.code, 'PAST_DATE_NOT_ALLOWED');

  // 23:00 - 00:00 on Dec 31 starts at 2026-12-31 23:00 IST and ends at 2027-01-01 00:00 IST
  const overnightWindow = parseSlotWindowUtcMs('2026-12-31', '23:00 - 00:00');
  assert.ok(overnightWindow);
  assert.equal(overnightWindow.endMs - overnightWindow.startMs, 60 * 60 * 1000);

  const dec31Overnight = classifySlotTimeStatus('2026-12-31', '23:00 - 00:00', afterIstMidnight);
  assert.equal(dec31Overnight.eligible, true);
});

test('Snapshot marks expired/started slots without overwriting confirmed bookings', async () => {
  const now = makeIstDate('2026-12-30T11:30:00');
  const mockDb = createMockPrisma({
    confirmedBookings: [{ startTime: '09:00', endTime: '10:00' }],
  });

  const snapshot = await getTurfSlotSnapshot(mockDb, 'ant-turf-id', '2026-12-30', now);
  const map = new Map(snapshot.slotStates.map((s) => [s.slot, s.state]));

  // Historical confirmed booking at 09:00 - 10:00 preserves BOOKED state
  assert.equal(map.get('09:00 - 10:00'), 'BOOKED');
  // Unbooked 10:00 - 11:00 is EXPIRED
  assert.equal(map.get('10:00 - 11:00'), 'EXPIRED');
  // Unbooked 11:00 - 12:00 is STARTED
  assert.equal(map.get('11:00 - 12:00'), 'STARTED');
  // Future 12:00 - 13:00 is OPEN
  assert.equal(map.get('12:00 - 13:00'), 'OPEN');
});

test('Strict calendar date validation rejects invalid dates like Feb 30', () => {
  assert.equal(parseBookingDate('2026-02-30'), null);
  assert.equal(parseBookingDate('2026-13-01'), null);
  assert.deepEqual(parseBookingDate('2026-12-30'), { year: 2026, month: 12, day: 30 });
});
