-- Safe, non-destructive migration for manual offline bookings and transaction mode
ALTER TABLE "Booking" ALTER COLUMN "userId" DROP NOT NULL;

ALTER TABLE "Booking"
ADD COLUMN IF NOT EXISTS "transactionMode" TEXT NOT NULL DEFAULT 'ONLINE',
ADD COLUMN IF NOT EXISTS "offlineCustomerName" TEXT,
ADD COLUMN IF NOT EXISTS "offlineCustomerPhone" TEXT,
ADD COLUMN IF NOT EXISTS "offlineCustomerEmail" TEXT,
ADD COLUMN IF NOT EXISTS "offlineAmount" DOUBLE PRECISION,
ADD COLUMN IF NOT EXISTS "createdByOwnerId" TEXT;
