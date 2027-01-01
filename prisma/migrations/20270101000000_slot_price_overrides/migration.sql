-- CreateTable (non-destructive)
CREATE TABLE IF NOT EXISTS "SlotPriceOverride" (
    "id" TEXT NOT NULL,
    "turfId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "slot" TEXT NOT NULL,
    "price" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SlotPriceOverride_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SlotPriceOverride_turfId_date_slot_key" ON "SlotPriceOverride"("turfId", "date", "slot");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SlotPriceOverride_turfId_date_idx" ON "SlotPriceOverride"("turfId", "date");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'SlotPriceOverride_turfId_fkey'
  ) THEN
    ALTER TABLE "SlotPriceOverride"
    ADD CONSTRAINT "SlotPriceOverride_turfId_fkey"
    FOREIGN KEY ("turfId") REFERENCES "Turf"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
