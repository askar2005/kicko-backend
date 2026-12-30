export const IST_TIMEZONE = 'Asia/Kolkata';
export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export type SlotTimeErrorCode =
  | 'INVALID_DATE'
  | 'INVALID_SLOT'
  | 'PAST_DATE_NOT_ALLOWED'
  | 'SLOT_EXPIRED'
  | 'SLOT_ALREADY_STARTED'
  | 'SLOT_UNAVAILABLE';

export class SlotValidationError extends Error {
  code: SlotTimeErrorCode;
  statusCode: number;

  constructor(code: SlotTimeErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = 'SlotValidationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * Returns the YYYY-MM-DD calendar date in Asia/Kolkata (+05:30) for the given Date.
 * Works identically regardless of the host server's local timezone.
 */
export const getIstDateString = (now: Date = new Date()): string => {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = pad2(ist.getUTCMonth() + 1);
  const day = pad2(ist.getUTCDate());
  return `${year}-${month}-${day}`;
};

/**
 * Parses and strictly validates a YYYY-MM-DD calendar date string.
 */
export const parseBookingDate = (
  dateStr: string
): { year: number; month: number; day: number } | null => {
  const trimmed = String(dateStr || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day };
};

const parseTimeHHMM = (timeStr: string): { hours: number; minutes: number } | null => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(timeStr.trim());
  if (!match) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;

  return { hours, minutes };
};

/**
 * Converts a booking date (YYYY-MM-DD) and slot label ("HH:MM - HH:MM")
 * in Asia/Kolkata (+05:30) into exact UTC epoch milliseconds.
 * Handles midnight/overnight end times (e.g. "23:00 - 00:00", "23:00 - 01:00").
 */
export const parseSlotWindowUtcMs = (
  dateStr: string,
  slotLabel: string
): { startMs: number; endMs: number; startTime: string; endTime: string } | null => {
  const parsedDate = parseBookingDate(dateStr);
  if (!parsedDate) return null;

  const normalized = slotLabel.replace(/\s*[-\u2013\u2014]\s*/, ' - ').trim();
  const parts = normalized.split(' - ');
  if (parts.length !== 2) return null;

  const start = parseTimeHHMM(parts[0]);
  const end = parseTimeHHMM(parts[1]);
  if (!start || !end) return null;

  const startMs =
    Date.UTC(parsedDate.year, parsedDate.month - 1, parsedDate.day, start.hours, start.minutes, 0, 0) -
    IST_OFFSET_MS;

  let endMs =
    Date.UTC(parsedDate.year, parsedDate.month - 1, parsedDate.day, end.hours, end.minutes, 0, 0) -
    IST_OFFSET_MS;

  // Overnight or midnight-ending slot (e.g. 23:00 - 00:00 or 23:00 - 01:00)
  if (endMs <= startMs) {
    endMs += 24 * 60 * 60 * 1000;
  }

  return {
    startMs,
    endMs,
    startTime: `${pad2(start.hours)}:${pad2(start.minutes)}`,
    endTime: `${pad2(end.hours)}:${pad2(end.minutes)}`,
  };
};

export type SlotTimeClassification =
  | { eligible: true; code: 'OPEN'; reason: null }
  | { eligible: false; code: SlotTimeErrorCode; reason: string };

/**
 * Determines whether a slot on `dateStr` is eligible for a new booking at `now`.
 * A slot is eligible ONLY when:
 *   1. `dateStr` is today or a future date in Asia/Kolkata, AND
 *   2. `slotStartDateTime > currentDateTime`.
 */
export const classifySlotTimeStatus = (
  dateStr: string,
  slotLabel: string,
  now: Date = new Date()
): SlotTimeClassification => {
  const parsedDate = parseBookingDate(dateStr);
  if (!parsedDate) {
    return {
      eligible: false,
      code: 'INVALID_DATE',
      reason: 'Invalid booking date format. Expected YYYY-MM-DD.',
    };
  }

  const todayIst = getIstDateString(now);
  if (dateStr.trim() < todayIst) {
    return {
      eligible: false,
      code: 'PAST_DATE_NOT_ALLOWED',
      reason: 'Past dates cannot be booked. Please select today or a future date.',
    };
  }

  const window = parseSlotWindowUtcMs(dateStr, slotLabel);
  if (!window) {
    return {
      eligible: false,
      code: 'INVALID_SLOT',
      reason: `Invalid time slot format: ${slotLabel}`,
    };
  }

  const nowMs = now.getTime();

  if (window.endMs <= nowMs) {
    return {
      eligible: false,
      code: 'SLOT_EXPIRED',
      reason: `Slot ${slotLabel} has already expired.`,
    };
  }

  if (window.startMs <= nowMs) {
    return {
      eligible: false,
      code: 'SLOT_ALREADY_STARTED',
      reason: `Slot ${slotLabel} has already started and is no longer available.`,
    };
  }

  return { eligible: true, code: 'OPEN', reason: null };
};
