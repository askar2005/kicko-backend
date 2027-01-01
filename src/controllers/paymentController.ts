import 'dotenv/config';
import { Request, Response, Router } from 'express';
import crypto from 'crypto';
import { Booking } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { razorpayClient, razorpayKeyId } from '../config/razorpay';
import { createBookingRecord, ensureSlotsAreBookable } from './bookingController';
import { SlotValidationError } from '../utils/istTime';

const router = Router();

type BookingSlot = {
  startTime: string;
  endTime: string;
};

const parseSlot = (slot: string): BookingSlot => {
  const normalized = slot.replace(/\s*[-\u2013\u2014]\s*/, ' - ').trim();
  const parts = normalized.split(' - ');

  if (parts.length !== 2) {
    throw new Error(`Invalid slot format: ${slot}`);
  }

  const [startTime, endTime] = parts.map((part) => part.trim());

  if (!startTime || !endTime) {
    throw new Error(`Invalid slot format: ${slot}`);
  }

  return { startTime, endTime };
};

const getErrorMessage = (error: unknown, fallback: string) => {
  const err = error as any;
  const raw =
    err?.error?.description ||
    err?.response?.data?.error?.description ||
    err?.message ||
    fallback;
  const text = String(raw);
  // Avoid leaking multi-line Prisma invocation snippets to the client
  if (text.includes('Invalid `') && text.includes('invocation')) {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines[lines.length - 1] || fallback;
  }
  return text;
};

const resolveBookingUser = async ({
  userId,
  guestName,
  guestEmail
}: {
  userId?: string;
  guestName?: string;
  guestEmail?: string;
}) => {
  if (userId) {
    const existingUser = await prisma.user.findUnique({ where: { id: userId } });
    if (existingUser) {
      return existingUser;
    }
  }

  const email = (guestEmail || `guest_${crypto.randomUUID()}@kicko.local`).trim();
  const name = (guestName || 'Guest User').trim() || 'Guest User';

  const existingGuest = await prisma.user.findUnique({ where: { email } });
  if (existingGuest) {
    return existingGuest;
  }

  return prisma.user.create({
    data: {
      name,
      email,
      phone: null
    }
  });
};

const calculateBookingPaymentDetails = (
  turf: any,
  slots: string[],
  isBogoActive: boolean,
  activeDiscounts: Array<{ id: string; slot: string; discountPercentage: number }>,
  priceOverrides: Record<string, number> = {}
) => {
  let slotPricesMap: Record<string, number> = {};
  try {
    if (turf.slotPrices) {
      const parsed = typeof turf.slotPrices === 'string' ? JSON.parse(turf.slotPrices) : turf.slotPrices;
      if (parsed && typeof parsed === 'object') {
        Object.entries(parsed).forEach(([slot, price]) => {
          const amount = Number(price);
          if (Number.isFinite(amount)) {
            slotPricesMap[slot.replace(/\s*[-\u2013\u2014]\s*/, ' - ').trim()] = amount;
          }
        });
      }
    }
  } catch (e) {
    console.error('Failed to parse slotPrices JSON:', e);
  }

  const slotItems = slots.map((slot) => {
    const norm = slot.replace(/\s*[-\u2013\u2014]\s*/, ' - ').trim();
    const overridePrice = priceOverrides[norm];
    const price = overridePrice !== undefined
      ? overridePrice
      : (slotPricesMap[norm] !== undefined ? slotPricesMap[norm] : Number(turf.pricePerHour || 1200));
    const discount = activeDiscounts.find((d) => d.slot === norm);
    return {
      slot: norm,
      price,
      slotDiscount: discount || null,
    };
  });

  const totalOriginalPrice = slotItems.reduce((sum, item) => sum + item.price, 0);

  if (isBogoActive && slots.length >= 2) {
    // BOGO Priority: BOGO overrides percentage discount on the 2nd slot
    const freeSlotItem = slotItems[1] || slotItems[slotItems.length - 1];
    const discountAmount = freeSlotItem.price;
    const payableAmount = Math.max(0, totalOriginalPrice - discountAmount);

    return {
      payableAmountInPaise: Math.round(payableAmount * 100),
      payableAmount,
      totalOriginalPrice,
      discountAmount,
      freeSlot: freeSlotItem.slot,
      isBogo: true,
      hasSlotDiscount: false,
      slotItems: slotItems.map((item) => ({ ...item, discountAmount: 0, percentage: 0 })),
    };
  }

  // Calculate percentage discounts for each slot
  let totalPercentageDiscountAmount = 0;
  const itemDiscounts = slotItems.map((item) => {
    if (item.slotDiscount) {
      const discAmt = (item.price * item.slotDiscount.discountPercentage) / 100;
      totalPercentageDiscountAmount += discAmt;
      return { ...item, discountAmount: discAmt, percentage: item.slotDiscount.discountPercentage };
    }
    return { ...item, discountAmount: 0, percentage: 0 };
  });

  const payableAmount = Math.max(0, totalOriginalPrice - totalPercentageDiscountAmount);

  return {
    payableAmountInPaise: Math.round(payableAmount * 100),
    payableAmount,
    totalOriginalPrice,
    discountAmount: totalPercentageDiscountAmount,
    freeSlot: null,
    isBogo: false,
    hasSlotDiscount: totalPercentageDiscountAmount > 0,
    slotItems: itemDiscounts,
  };
};

router.post('/create-order', async (req: Request, res: Response): Promise<any> => {
  try {
    const { turfId, date, slots, userId, guestName, guestEmail } = req.body as {
      turfId?: string;
      date?: string;
      slots?: string[];
      userId?: string;
      guestName?: string;
      guestEmail?: string;
    };

    if (!turfId || !date || !Array.isArray(slots) || slots.length === 0) {
      return res.status(400).json({ error: 'turfId, date, and slots are required' });
    }

    const user = await resolveBookingUser({ userId, guestName, guestEmail });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const turf = await prisma.turf.findUnique({ where: { id: turfId } });
    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    await ensureSlotsAreBookable(prisma, turfId, slots, date);

    // Check active BOGO offer for this turf and date
    const bogoOffer = await prisma.bOGOOffer.findFirst({
      where: {
        turfId,
        offerDate: date,
        isActive: true,
      }
    });

    // Check active slot percentage discounts for this turf and date
    const activeDiscounts = await prisma.slotDiscount.findMany({
      where: {
        turfId,
        date,
        isActive: true,
      }
    });

    const priceOverrideRows = await prisma.slotPriceOverride.findMany({
      where: { turfId, date },
      select: { slot: true, price: true },
    });
    const priceOverrides: Record<string, number> = {};
    for (const row of priceOverrideRows) {
      priceOverrides[row.slot.replace(/\s*[-\u2013\u2014]\s*/, ' - ').trim()] = Number(row.price);
    }

    const isBogoActive = Boolean(bogoOffer && slots.length >= 2);
    const paymentDetails = calculateBookingPaymentDetails(turf, slots, isBogoActive, activeDiscounts, priceOverrides);

    const amount = paymentDetails.payableAmountInPaise;

    // Handle 100% Discount / Zero Payable Amount (TEST 7)
    if (amount === 0) {
      const receipt = `KO_FREE_${Date.now().toString().slice(-8)}`;
      const bookingResults = await prisma.$transaction(async (tx) => {
        const createdBookings: Booking[] = [];
        for (let i = 0; i < slots.length; i++) {
          const slot = slots[i];
          const { startTime, endTime } = parseSlot(slot);
          const item = paymentDetails.slotItems[i];
          const booking = await createBookingRecord(tx, {
            userId: user.id,
            turfId: turfId as string,
            date: date as string,
            startTime,
            endTime,
            paymentOrderId: receipt,
            paymentId: 'FREE_100_PERCENT_DISCOUNT',
            paymentStatus: 'PAID',
            isBogo: false,
            discountAmount: item?.discountAmount || item?.price || 0,
            discountPercentage: item?.percentage || 100,
            slotDiscountId: item?.slotDiscount?.id || undefined,
            originalAmount: paymentDetails.totalOriginalPrice,
          });
          createdBookings.push(booking);
        }
        return createdBookings;
      });

      return res.status(200).json({
        isFree: true,
        message: '100% discount applied. Booking confirmed!',
        bookings: bookingResults,
        amount: 0,
        discountAmount: paymentDetails.totalOriginalPrice,
        originalAmount: paymentDetails.totalOriginalPrice,
      });
    }

    const receipt = `KO${Date.now().toString().slice(-8)}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

    const order = await razorpayClient.orders.create({
      amount,
      currency: 'INR',
      receipt,
      notes: {
        userId: user.id,
        turfId,
        date,
        slots: JSON.stringify(slots),
        isBogo: isBogoActive ? 'true' : 'false',
        bogoOfferId: bogoOffer?.id || '',
        freeSlot: paymentDetails.freeSlot || '',
        discountAmount: String(paymentDetails.discountAmount),
        originalAmount: String(paymentDetails.totalOriginalPrice)
      }
    });

    res.status(201).json({
      keyId: razorpayKeyId,
      order,
      amount,
      currency: 'INR',
      receipt,
      isBogo: paymentDetails.isBogo,
      hasSlotDiscount: paymentDetails.hasSlotDiscount,
      discountAmount: paymentDetails.discountAmount,
      originalAmount: paymentDetails.totalOriginalPrice,
      freeSlot: paymentDetails.freeSlot,
    });
  } catch (error: any) {
    if (error instanceof SlotValidationError) {
      return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('Create order error:', error);
    res.status(500).json({ error: getErrorMessage(error, 'Failed to create payment order') });
  }
});

router.post('/verify-payment', async (req: Request, res: Response): Promise<any> => {
  try {
    const { 
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      turfId,
      date,
      slots,
      userId,
      guestName,
      guestEmail
    } = req.body as {
      razorpay_order_id?: string;
      razorpay_payment_id?: string;
      razorpay_signature?: string;
      turfId?: string;
      date?: string;
      slots?: string[];
      userId?: string;
      guestName?: string;
      guestEmail?: string;
    };

    if (
      !razorpay_order_id ||
      !razorpay_payment_id ||
      !razorpay_signature ||
      !turfId ||
      !date ||
      !Array.isArray(slots) ||
      slots.length === 0
    ) {
      return res.status(400).json({ error: 'Missing payment verification data' });
    }

    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    const receivedSignature = Buffer.from(razorpay_signature);
    const calculatedSignature = Buffer.from(expectedSignature);

    if (
      receivedSignature.length !== calculatedSignature.length ||
      !crypto.timingSafeEqual(receivedSignature, calculatedSignature)
    ) {
      return res.status(400).json({ error: 'Invalid payment signature' });
    }

    const existingBookings = await prisma.booking.findMany({
      where: { paymentId: razorpay_payment_id }
    });

    if (existingBookings.length > 0) {
      return res.status(200).json({
        message: 'Payment already verified',
        bookings: existingBookings
      });
    }

    const user = await resolveBookingUser({ userId, guestName, guestEmail });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const turf = await prisma.turf.findUnique({ where: { id: turfId } });
    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    try {
      await ensureSlotsAreBookable(prisma, turfId, slots, date);
    } catch (validationError: any) {
      const code = validationError instanceof SlotValidationError ? validationError.code : 'SLOT_UNAVAILABLE';
      const reason = validationError?.message || 'Selected slot is no longer available for booking.';
      console.error('[PAYMENT_RECONCILIATION_REQUIRED]', {
        razorpay_order_id,
        razorpay_payment_id,
        turfId,
        date,
        slots,
        code,
        reason,
      });

      let refundInitiated = false;
      try {
        await razorpayClient.payments.refund(razorpay_payment_id, {
          notes: {
            reason,
            code,
            turfId: String(turfId),
            date: String(date),
          },
        });
        refundInitiated = true;
      } catch (refundError) {
        console.error('[PAYMENT_REFUND_FAILED]', {
          razorpay_payment_id,
          refundError,
        });
      }

      return res.status(409).json({
        error: refundInitiated
          ? `${reason} Your payment has been automatically queued for refund.`
          : `${reason} Your payment was received and flagged for manual refund reconciliation.`,
        code,
        paymentId: razorpay_payment_id,
        refundInitiated,
      });
    }

    // Check active BOGO offer for metadata logging
    const bogoOffer = await prisma.bOGOOffer.findFirst({
      where: {
        turfId,
        offerDate: date,
        isActive: true,
      }
    });

    // Check active slot percentage discounts for this turf and date
    const activeDiscounts = await prisma.slotDiscount.findMany({
      where: {
        turfId,
        date,
        isActive: true,
      }
    });

    const verifyOverrideRows = await prisma.slotPriceOverride.findMany({
      where: { turfId, date },
      select: { slot: true, price: true },
    });
    const verifyPriceOverrides: Record<string, number> = {};
    for (const row of verifyOverrideRows) {
      verifyPriceOverrides[row.slot.replace(/\s*[-\u2013\u2014]\s*/, ' - ').trim()] = Number(row.price);
    }

    const isBogoActive = Boolean(bogoOffer && slots.length >= 2);
    const paymentDetails = calculateBookingPaymentDetails(turf, slots, isBogoActive, activeDiscounts, verifyPriceOverrides);

    const bookingResults = await prisma.$transaction(
      async (tx) => {
        const createdBookings: Booking[] = [];

        for (let i = 0; i < slots.length; i++) {
          const slot = slots[i];
          const { startTime, endTime } = parseSlot(slot);
          const normSlot = slot.replace(/\s*[-\u2013\u2014]\s*/, ' - ').trim();
          const isThisSlotFree = isBogoActive && normSlot === paymentDetails.freeSlot;
          const item = paymentDetails.slotItems[i];

          const booking = await createBookingRecord(
            tx,
            {
              userId: user.id,
              turfId: turfId as string,
              date: date as string,
              startTime,
              endTime,
              paymentOrderId: razorpay_order_id,
              paymentId: razorpay_payment_id,
              paymentStatus: 'PAID',
              isBogo: isBogoActive,
              bogoOfferId: bogoOffer?.id || undefined,
              freeSlot: paymentDetails.freeSlot || undefined,
              discountAmount: isThisSlotFree
                ? paymentDetails.discountAmount
                : item
                ? item.discountAmount
                : 0,
              discountPercentage: item ? item.percentage : 0,
              slotDiscountId: item?.slotDiscount?.id || undefined,
              originalAmount: paymentDetails.totalOriginalPrice,
            },
            { skipAvailabilityCheck: true }
          );
          createdBookings.push(booking);
        }

        return createdBookings;
      },
      { maxWait: 10000, timeout: 20000 }
    );

    res.status(200).json({
      message: 'Payment verified and booking confirmed',
      bookings: bookingResults,
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      amount: paymentDetails.payableAmountInPaise,
      isBogo: paymentDetails.isBogo,
      hasSlotDiscount: paymentDetails.hasSlotDiscount,
      discountAmount: paymentDetails.discountAmount,
      originalAmount: paymentDetails.totalOriginalPrice,
      freeSlot: paymentDetails.freeSlot,
    });
  } catch (error: any) {
    console.error('Verify payment error:', error);
    res.status(500).json({ error: getErrorMessage(error, 'Failed to verify payment') });
  }
});

export default router;
